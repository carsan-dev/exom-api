import { expect } from '@jest/globals';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/http-exception.filter';
import { FirebaseAuthGuard } from '../../common/guards/firebase-auth.guard';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import {
  MediaFallbackBudget,
  type ByteReservation,
} from './media-fallback-budget';
import { FixedWindowRateLimiter } from './media-fallback-limits';
import { MediaFallbackController } from './media-fallback.controller';
import {
  MEDIA_FALLBACK_TUNING,
  MediaFallbackService,
  type MediaFallbackTuning,
} from './media-fallback.service';

const PATH = '/api/v1/media/r2';
const MAX_SECONDS = 21600;

interface FakeObject {
  contentType: string;
  size: number;
  data?: Buffer;
  /** Synthetic body: generated lazily, never held in memory. */
  synthetic?: boolean;
  /** Emit an upstream error after this many bytes. */
  failAfter?: number;
}

class FakeR2 {
  objects = new Map<string, FakeObject>();
  signals: AbortSignal[] = [];
  commands: Array<GetObjectCommand | HeadObjectCommand> = [];
  bodies: Array<Readable & { produced: number }> = [];
  /** Resolve GetObject only when this promise settles (abort tests). */
  hold: Promise<void> | null = null;
  failWith: Error | null = null;

  send = async (
    command: GetObjectCommand | HeadObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<Record<string, unknown>> => {
    this.commands.push(command);
    const signal = options?.abortSignal;
    if (signal) this.signals.push(signal);
    if (this.hold) {
      const hold = this.hold;
      await new Promise<void>((resolve, reject) => {
        void hold.then(resolve);
        signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    }
    if (this.failWith) throw this.failWith;
    const key = command.input.Key!;
    const object = this.objects.get(key);
    if (!object) {
      throw Object.assign(new Error(`NoSuchKey ${key}`), {
        name: command instanceof HeadObjectCommand ? 'NotFound' : 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      });
    }
    const meta = {
      ContentType: object.contentType,
      ETag: '"etag-1"',
      LastModified: new Date('2026-11-01T10:00:00Z'),
    };
    if (command instanceof HeadObjectCommand) {
      return { ...meta, ContentLength: object.size };
    }
    let start = 0;
    let end = object.size - 1;
    let ranged = false;
    const range = (command.input as { Range?: string }).Range;
    if (range) {
      ranged = true;
      const suffix = /^bytes=-(\d+)$/.exec(range);
      const bounded = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (suffix) start = Math.max(0, object.size - Number(suffix[1]));
      else if (bounded) {
        start = Number(bounded[1]);
        if (bounded[2]) end = Math.min(end, Number(bounded[2]));
      }
      if (start >= object.size) {
        throw Object.assign(new Error('InvalidRange'), {
          name: 'InvalidRange',
          $metadata: { httpStatusCode: 416 },
        });
      }
    }
    const length = end - start + 1;
    const body = this.body(object, start, length);
    return {
      ...meta,
      Body: body,
      ContentLength: length,
      ...(ranged
        ? { ContentRange: `bytes ${start}-${end}/${object.size}` }
        : {}),
    };
  };

  private body(object: FakeObject, start: number, length: number) {
    const chunk = Buffer.alloc(64 * 1024, 7);
    let sent = 0;
    const body = new Readable({
      read() {
        if (object.failAfter !== undefined && sent >= object.failAfter) {
          this.destroy(new Error('upstream reset X-Amz-Signature=leak'));
          return;
        }
        if (sent >= length) {
          this.push(null);
          return;
        }
        const size = Math.min(chunk.length, length - sent);
        const piece = object.synthetic
          ? chunk.subarray(0, size)
          : object.data!.subarray(start + sent, start + sent + size);
        sent += size;
        body.produced = sent;
        this.push(piece);
      },
    }) as Readable & { produced: number };
    body.produced = 0;
    this.bodies.push(body);
    return body;
  }
}

class FakeBudget {
  used = 0;
  cap = Number.MAX_SAFE_INTEGER;
  fail = false;
  reservations: number[] = [];
  refunds: number[] = [];
  /** Reserve calls received (admitted or not). */
  calls = 0;
  /** 1-based reserve call from which the database fails. */
  failFrom = Number.POSITIVE_INFINITY;
  /** 1-based reserve call from which the database does not answer. */
  hangFrom = Number.POSITIVE_INFINITY;
  /** Answers parked by `hangFrom`; calling one lets that statement commit. */
  parked: Array<() => void> = [];
  /** Refuse the next reservation once, as if a concurrent stream took the room. */
  refuseOnce = false;
  hangRefunds = false;
  reserve(bytes: number): Promise<ByteReservation | null> {
    this.calls += 1;
    if (this.fail || this.calls >= this.failFrom)
      return Promise.reject(new Error('db down'));
    if (this.calls >= this.hangFrom) {
      return new Promise((resolve) =>
        this.parked.push(() => resolve(this.admit(bytes))),
      );
    }
    if (this.refuseOnce) {
      this.refuseOnce = false;
      return Promise.resolve(null);
    }
    return Promise.resolve(this.admit(bytes));
  }
  private admit(bytes: number): ByteReservation | null {
    if (this.used + bytes > this.cap) return null;
    this.used += bytes;
    this.reservations.push(bytes);
    return { month: '2026-11', bytes };
  }
  remaining(): Promise<number> {
    return Promise.resolve(Math.max(0, this.cap - this.used));
  }
  refund(reservation: ByteReservation, unsent: number): Promise<void> {
    if (this.hangRefunds) return new Promise<void>(() => undefined);
    const amount = Math.min(unsent, reservation.bytes);
    if (amount > 0) {
      this.refunds.push(amount);
      this.used = Math.max(0, this.used - amount);
    }
    return Promise.resolve();
  }
}

function uploadsWith(values: Record<string, string>): UploadsService {
  const config = {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
  return new UploadsService(config, {} as PrismaService);
}

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  R2_BUCKET_NAME: 'test-bucket',
  R2_PUBLIC_URL: 'https://cdn.exom.test',
  R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  R2_ACCESS_KEY_ID: 'test-access-key',
  R2_SECRET_ACCESS_KEY: 'test-secret-key',
  R2_SIGNED_READ_EXPIRES_SECONDS: String(MAX_SECONDS),
  MEDIA_FALLBACK_ENABLED: 'true',
};

interface Harness {
  app: NestExpressApplication;
  uploads: UploadsService;
  r2: FakeR2;
  budget: FakeBudget;
  service: MediaFallbackService;
  clock: { now: number };
  sign: (key: string, expiresIn?: number) => Promise<string>;
  url: (presigned: string) => string;
}

async function createHarness(
  env: Record<string, string | undefined> = {},
  tuning: Partial<MediaFallbackTuning> = {},
): Promise<Harness> {
  const values: Record<string, string> = { ...BASE_ENV };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete values[key];
    else values[key] = value;
  }
  const uploads = uploadsWith(values);
  const r2 = new FakeR2();
  jest
    .spyOn(uploads.r2ReadAccess().client, 'send')
    .mockImplementation(r2.send as never);
  const budget = new FakeBudget();
  const clock = { now: Date.now() };
  const config = {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  };
  const testing = await Test.createTestingModule({
    controllers: [MediaFallbackController],
    providers: [
      MediaFallbackService,
      { provide: ConfigService, useValue: config },
      { provide: UploadsService, useValue: uploads },
      { provide: MediaFallbackBudget, useValue: budget },
      { provide: PrismaService, useValue: {} },
      {
        provide: MEDIA_FALLBACK_TUNING,
        useValue: { now: () => clock.now, ...tuning },
      },
      // The real global guard: the route must be reachable without a token.
      { provide: APP_GUARD, useClass: FirebaseAuthGuard },
    ],
  }).compile();
  const app = testing.createNestApplication<NestExpressApplication>({
    logger: false,
  });
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: ['https://admin.exom.test'], credentials: true });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor(uploads));
  await app.init();
  return {
    app,
    uploads,
    r2,
    budget,
    service: app.get(MediaFallbackService),
    clock,
    sign: async (key, expiresIn) =>
      (await uploads.getSignedReadUrl(`r2://${key}`, expiresIn))!,
    url: (presigned) => `${PATH}?src=${encodeURIComponent(presigned)}`,
  };
}

function amzDateMs(url: string): number {
  const raw = new URL(url).searchParams.get('X-Amz-Date')!;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw)!;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const VIDEO_KEY = 'exercise-video/coach-1/clip.mp4';
const VIDEO = Buffer.from(
  Array.from({ length: 1000 }, (_, index) => index % 251),
);

describe('GET/HEAD /api/v1/media/r2 (F1)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: VIDEO.length,
      data: VIDEO,
    });
  });

  afterEach(async () => {
    await h.app.close();
    jest.restoreAllMocks();
  });

  it('MF-API-1: streams a valid presigned object with MF-D5 headers and no token', async () => {
    const presigned = await h.sign(VIDEO_KEY);
    const response = await request(h.app.getHttpServer())
      .get(h.url(presigned))
      .set('Origin', 'https://admin.exom.test')
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(response.status).toBe(200);
    expect(Buffer.compare(response.body as Buffer, VIDEO)).toBe(0);
    expect(response.headers['content-type']).toBe('video/mp4');
    expect(response.headers['content-length']).toBe('1000');
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.headers['etag']).toBe('"etag-1"');
    expect(response.headers['last-modified']).toBe(
      'Sun, 01 Nov 2026 10:00:00 GMT',
    );
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; sandbox",
    );
    expect(response.headers['cache-control']).toBe('private, max-age=3600');
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers['cross-origin-resource-policy']).toBeUndefined();
    expect(response.headers['access-control-allow-origin']).toBe(
      'https://admin.exom.test',
    );
    const [command] = h.r2.commands;
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({ Bucket: 'test-bucket', Key: VIDEO_KEY });
    expect(h.budget.reservations).toEqual([1000]);
    expect(h.budget.refunds).toEqual([]);
    expect(h.service.slots.active).toBe(0);
  });

  it('MF-D5: caps max-age at the remaining validity and neutralises other types', async () => {
    const presigned = await h.sign(VIDEO_KEY, 600);
    h.clock.now = amzDateMs(presigned) + 100_000;
    let response = await request(h.app.getHttpServer()).get(h.url(presigned));
    expect(response.headers['cache-control']).toBe('private, max-age=500');

    h.r2.objects.set('meal-image/x/evil.svg', {
      contentType: 'image/svg+xml',
      size: 4,
      data: Buffer.from('<svg'),
    });
    h.clock.now = Date.now();
    response = await request(h.app.getHttpServer()).get(
      h.url(await h.sign('meal-image/x/evil.svg')),
    );
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['content-disposition']).toBe('attachment');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('MF-API-2: forwards Range and answers 206/416 with exact lengths', async () => {
    const target = h.url(await h.sign(VIDEO_KEY));
    const server = h.app.getHttpServer();
    const cases: Array<[string, string, number, number]> = [
      ['bytes=0-99', 'bytes 0-99/1000', 100, 0],
      ['bytes=400-599', 'bytes 400-599/1000', 200, 400],
      ['bytes=-500', 'bytes 500-999/1000', 500, 500],
      ['bytes=990-', 'bytes 990-999/1000', 10, 990],
    ];
    for (const [range, contentRange, length, offset] of cases) {
      const response = await request(server)
        .get(target)
        .set('Range', range)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      expect(response.status).toBe(206);
      expect(response.headers['content-range']).toBe(contentRange);
      expect(response.headers['content-length']).toBe(String(length));
      expect(
        Buffer.compare(
          response.body as Buffer,
          VIDEO.subarray(offset, offset + length),
        ),
      ).toBe(0);
    }
    const unsatisfiable = await request(server)
      .get(target)
      .set('Range', 'bytes=5000-');
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers['content-range']).toBe('bytes */1000');
    // Multi-range and malformed ranges are not forwarded: full 200.
    for (const range of ['bytes=0-1,5-6', 'bytes=9-3', 'items=0-1']) {
      h.r2.commands = [];
      const full = await request(server).get(target).set('Range', range);
      expect(full.status).toBe(200);
      expect(full.headers['content-length']).toBe('1000');
      expect(h.r2.commands[0].input).toEqual({
        Bucket: 'test-bucket',
        Key: VIDEO_KEY,
      });
    }
    expect(h.service.slots.active).toBe(0);
  });

  it('MF-API-2: HEAD returns headers without a body and never reads the object', async () => {
    const response = await request(h.app.getHttpServer()).head(
      h.url(await h.sign(VIDEO_KEY)),
    );
    expect(response.status).toBe(200);
    expect(response.headers['content-length']).toBe('1000');
    expect(response.headers['content-type']).toBe('video/mp4');
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.text ?? '').toBe('');
    expect(h.r2.commands).toHaveLength(1);
    expect(h.r2.commands[0]).toBeInstanceOf(HeadObjectCommand);
    // HEAD consumes no budget and gives its slot back.
    expect(h.budget.reservations).toEqual([]);
    expect(h.budget.calls).toBe(0);
    expect(h.service.slots.active).toBe(0);
  });

  it('maps a missing object to 404 and other storage errors to a generic 502', async () => {
    const server = h.app.getHttpServer();
    const missing = await request(server).get(
      h.url(await h.sign('exercise-video/coach-1/missing.mp4')),
    );
    expect(missing.status).toBe(404);
    h.r2.failWith = Object.assign(
      new Error('AccessDenied for https://bucket/key?X-Amz-Signature=abc'),
      { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } },
    );
    const failed = await request(server).get(h.url(await h.sign(VIDEO_KEY)));
    expect(failed.status).toBe(502);
    expect(JSON.stringify(failed.body)).not.toContain('AccessDenied');
    expect(JSON.stringify(failed.body)).not.toContain('X-Amz');
    expect(h.budget.reservations).toEqual([]);
  });

  it('MF-API-3: refuses tampered or foreign URLs with 403/400 without calling R2', async () => {
    const server = h.app.getHttpServer();
    const presigned = await h.sign(VIDEO_KEY);
    const signature = new URL(presigned).searchParams.get('X-Amz-Signature')!;
    const altered =
      signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0');
    const cases: Array<[string, number]> = [
      [h.url(presigned.replace(signature, altered)), 403],
      [h.url(presigned.replace('clip.mp4', 'other.mp4')), 403],
      [h.url(presigned.replace('test-bucket.', 'other-bucket.')), 403],
      [h.url(`${presigned}&response-content-type=text%2Fhtml`), 403],
      [h.url(await h.sign(VIDEO_KEY, MAX_SECONDS + 1)), 403],
      [PATH, 400],
      [`${PATH}?src=`, 400],
      [`${h.url(presigned)}&x=1`, 400],
      [`${h.url(presigned)}&src=${encodeURIComponent(presigned)}`, 400],
    ];
    for (const [target, status] of cases) {
      const response = await request(server).get(target);
      expect(response.status).toBe(status);
    }
    expect(h.r2.commands).toHaveLength(0);
    expect(h.budget.reservations).toEqual([]);
  });

  it('MF-API-4: refuses expired URLs and other credentials without calling R2', async () => {
    const server = h.app.getHttpServer();
    const presigned = await h.sign(VIDEO_KEY, 60);
    h.clock.now = amzDateMs(presigned) + 60_000;
    expect((await request(server).get(h.url(presigned))).status).toBe(403);
    h.clock.now = Date.now();
    const foreign = uploadsWith({
      ...BASE_ENV,
      R2_SECRET_ACCESS_KEY: 'another-secret',
    });
    const other = (await foreign.getSignedReadUrl(`r2://${VIDEO_KEY}`))!;
    expect((await request(server).get(h.url(other))).status).toBe(403);
    expect(h.r2.commands).toHaveLength(0);
  });

  it('MF-API-8: logs and error bodies never contain src, the query or the signature', async () => {
    const captured: string[] = [];
    const capture = (...args: unknown[]) => {
      captured.push(
        args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '),
      );
    };
    for (const method of ['log', 'error', 'warn', 'debug', 'verbose'] as const)
      jest.spyOn(Logger.prototype, method).mockImplementation(capture);
    for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const)
      jest.spyOn(console, method).mockImplementation(capture);

    const server = h.app.getHttpServer();
    const presigned = await h.sign(VIDEO_KEY);
    const signature = new URL(presigned).searchParams.get('X-Amz-Signature')!;
    const bodies: string[] = [];
    const record = (response: request.Response) => {
      bodies.push(response.text ?? '');
      expect(response.status).toBeGreaterThanOrEqual(400);
      const path = (response.body as { path: string }).path;
      expect(path).not.toContain('?');
      expect(path.toLowerCase().replace(/\/+$/, '')).toBe(PATH);
    };
    record(
      await request(server).get(
        h.url(presigned.replace(signature, '0'.repeat(64))),
      ),
    );
    record(
      await request(server).get(
        `${PATH}/?src=${encodeURIComponent(presigned)}&x=1`,
      ),
    );
    record(await request(server).get(`/API/V1/Media/R2?src=x&y=${signature}`));
    record(
      await request(server).get(h.url(await h.sign('meal-image/missing.jpg'))),
    );
    h.r2.failWith = Object.assign(new Error(`upstream ${presigned}`), {
      name: 'InternalError',
      $metadata: { httpStatusCode: 500 },
    });
    record(await request(server).get(h.url(presigned)));
    h.r2.failWith = null;
    h.budget.fail = true;
    record(await request(server).get(h.url(presigned)));
    h.budget.fail = false;
    // Upstream error after headers: the response is cut, nothing is logged.
    h.r2.objects.set('exercise-video/coach-1/broken.mp4', {
      contentType: 'video/mp4',
      size: 1_000_000,
      synthetic: true,
      failAfter: 200_000,
    });
    await request(server)
      .get(h.url(await h.sign('exercise-video/coach-1/broken.mp4')))
      .catch(() => undefined);
    await waitFor(() => h.service.slots.active === 0);

    expect(bodies.length).toBe(6);
    for (const text of [...bodies, ...captured]) {
      expect(text).not.toContain('X-Amz-Signature');
      expect(text).not.toContain('X-Amz-Credential');
      expect(text).not.toContain(signature);
      expect(text).not.toContain('src=');
      expect(text).not.toContain('test-access-key');
    }
  });
});

describe('media fallback switches, limits and budget (MF-API-7, MF-API-12)', () => {
  let h: Harness;
  afterEach(async () => {
    await h?.app.close();
    jest.restoreAllMocks();
  });

  it('is off by default and when MEDIA_FALLBACK_ENABLED is not "true"', async () => {
    for (const value of [undefined, 'false', '0', '', 'yes']) {
      h = await createHarness({ MEDIA_FALLBACK_ENABLED: value });
      expect(h.service.enabled).toBe(false);
      const response = await request(h.app.getHttpServer()).get(
        h.url(await h.sign(VIDEO_KEY)),
      );
      expect(response.status).toBe(503);
      expect(h.r2.commands).toHaveLength(0);
      await h.app.close();
    }
    h = await createHarness({ MEDIA_FALLBACK_ENABLED: 'TRUE' });
    expect(h.service.enabled).toBe(true);
  });

  it('defaults to 8 concurrent streams and 120 requests per minute', () => {
    const values: Record<string, string> = { ...BASE_ENV };
    const service = new MediaFallbackService(
      { get: (k: string, d?: string) => values[k] ?? d } as never,
      uploadsWith(values),
      new FakeBudget() as never,
    );
    const releases = Array.from({ length: 8 }, () =>
      service.slots.tryAcquire(),
    );
    expect(releases.every(Boolean)).toBe(true);
    expect(service.slots.tryAcquire()).toBeNull();
    for (let n = 0; n < 120; n++)
      expect(service.limiter.hit('ip', 0).allowed).toBe(true);
    expect(service.limiter.hit('ip', 0).allowed).toBe(false);
  });

  it('rate-limits per client address with 429 + Retry-After, then recovers', async () => {
    h = await createHarness({ MEDIA_FALLBACK_RATE_PER_MIN: '2' });
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: 10,
      data: VIDEO,
    });
    const target = h.url(await h.sign(VIDEO_KEY));
    const server = h.app.getHttpServer();
    const from = (ip: string) =>
      request(server).get(target).set('CF-Connecting-IP', ip);
    expect((await from('203.0.113.1')).status).toBe(200);
    expect((await from('203.0.113.1')).status).toBe(200);
    const limited = await from('203.0.113.1');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
    // Another client is unaffected; X-Forwarded-For is used without CF header.
    expect((await from('203.0.113.2')).status).toBe(200);
    expect(
      (
        await request(server)
          .get(target)
          .set('X-Forwarded-For', '198.51.100.7, 10.0.0.1')
      ).status,
    ).toBe(200);
    h.clock.now += 60_000;
    expect((await from('203.0.113.1')).status).toBe(200);
  });

  it('keeps the limiter memory bounded and purges expired windows', () => {
    const limiter = new FixedWindowRateLimiter(1, 60_000, 100);
    for (let n = 0; n < 5000; n++) limiter.hit(`k${n}`, 1000);
    expect(limiter.trackedKeys).toBeLessThanOrEqual(100);
    limiter.hit('late', 1000 + 60_000);
    expect(limiter.trackedKeys).toBe(1);
  });

  it('caps concurrent streams with 503 + Retry-After and frees the slot on abort', async () => {
    h = await createHarness({ MEDIA_FALLBACK_MAX_STREAMS: '1' });
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: 10,
      data: VIDEO,
    });
    let open!: () => void;
    h.r2.hold = new Promise<void>((resolve) => (open = resolve));
    await new Promise<void>((resolve) =>
      h.app.getHttpServer().listen(0, '127.0.0.1', resolve),
    );
    const { port } = h.app.getHttpServer().address() as AddressInfo;
    const target = h.url(await h.sign(VIDEO_KEY));
    const first = http.get({ host: '127.0.0.1', port, path: target });
    first.on('error', () => undefined);
    await waitFor(() => h.service.slots.active === 1);

    const busy = await request(h.app.getHttpServer()).get(target);
    expect(busy.status).toBe(503);
    expect(busy.headers['retry-after']).toBe('5');

    // Client goes away while R2 has not answered: the R2 call is aborted.
    first.destroy();
    await waitFor(() => h.service.slots.active === 0);
    expect(h.r2.signals[0].aborted).toBe(true);
    h.r2.hold = null;
    open();
    expect((await request(h.app.getHttpServer()).get(target)).status).toBe(200);
    expect(h.service.slots.active).toBe(0);
  });

  it('MF-API-12: no budget ⇒ 503 + Retry-After to next UTC month, body never read', async () => {
    h = await createHarness();
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: 1000,
      data: VIDEO,
    });
    h.budget.cap = 1500;
    const target = h.url(await h.sign(VIDEO_KEY));
    const server = h.app.getHttpServer();
    expect((await request(server).get(target)).status).toBe(200);
    const refused = await request(server).get(target);
    expect(refused.status).toBe(503);
    const date = new Date(h.clock.now);
    const nextMonth = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      1,
    );
    expect(Number(refused.headers['retry-after'])).toBe(
      Math.ceil((nextMonth - h.clock.now) / 1000),
    );
    expect(h.r2.bodies[1].produced).toBe(0);
    expect(h.r2.bodies[1].destroyed).toBe(true);
    // A range that fits is still served from the same budget.
    const ranged = await request(server).get(target).set('Range', 'bytes=0-99');
    expect(ranged.status).toBe(206);
    expect(h.budget.used).toBe(1100);
    expect(h.service.slots.active).toBe(0);
  });

  it('MF-API-12: database failure while reserving fails closed with 503', async () => {
    h = await createHarness();
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: 1000,
      data: VIDEO,
    });
    h.budget.fail = true;
    const response = await request(h.app.getHttpServer()).get(
      h.url(await h.sign(VIDEO_KEY)),
    );
    expect(response.status).toBe(503);
    // Transient: a short retry, never "come back next month".
    expect(response.headers['retry-after']).toBe('60');
    expect(h.r2.bodies[0].produced).toBe(0);
    expect(h.service.slots.active).toBe(0);
  });

  it('MF-API-12: a refusal while room remains for the first chunk ⇒ short Retry-After', async () => {
    h = await createHarness();
    h.r2.objects.set(VIDEO_KEY, {
      contentType: 'video/mp4',
      size: 1000,
      data: VIDEO,
    });
    h.budget.cap = 1500;
    h.budget.refuseOnce = true;
    const response = await request(h.app.getHttpServer()).get(
      h.url(await h.sign(VIDEO_KEY)),
    );
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('60');
    expect(h.r2.bodies[0].produced).toBe(0);
    expect(h.r2.bodies[0].destroyed).toBe(true);
    expect(h.service.slots.active).toBe(0);
  });
});

const CHUNK = 8 * 1024 * 1024;

describe('MF-API-6: streaming without buffering', () => {
  const SIZE = 300 * 1024 * 1024;
  let h: Harness;
  let port: number;

  beforeEach(async () => {
    h = await createHarness({}, { idleTimeoutMs: 1500 });
    h.r2.objects.set('exercise-video/coach-1/huge.mp4', {
      contentType: 'video/mp4',
      size: SIZE,
      synthetic: true,
    });
    await new Promise<void>((resolve) =>
      h.app.getHttpServer().listen(0, '127.0.0.1', resolve),
    );
    port = (h.app.getHttpServer().address() as AddressInfo).port;
  });

  afterEach(async () => {
    await h.app.close();
    jest.restoreAllMocks();
  });

  it('serves 300 MB with bounded lag between produced and received bytes', async () => {
    const target = h.url(await h.sign('exercise-video/coach-1/huge.mp4'));
    let received = 0;
    let maxLag = 0;
    const heapBefore = process.memoryUsage().heapUsed;
    await new Promise<void>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: target }, (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-length']).toBe(String(SIZE));
          res.on('data', (chunk: Buffer) => {
            received += chunk.length;
            maxLag = Math.max(maxLag, h.r2.bodies[0].produced - received);
          });
          res.on('end', resolve);
          res.on('error', reject);
        })
        .on('error', reject);
    });
    expect(received).toBe(SIZE);
    // Backpressure: the source never runs ahead by more than socket buffers.
    expect(maxLag).toBeLessThan(16 * 1024 * 1024);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(
      100 * 1024 * 1024,
    );
    // Reserved chunk by chunk (8 MiB by default), exactly what was sent.
    expect(h.budget.reservations.length).toBe(Math.ceil(SIZE / CHUNK));
    expect(Math.max(...h.budget.reservations)).toBe(CHUNK);
    expect(h.budget.used).toBe(SIZE);
    expect(h.budget.refunds).toEqual([]);
    expect(h.service.slots.active).toBe(0);
  }, 120_000);

  it('stops reading when the client stalls and aborts R2 when it disconnects', async () => {
    const target = h.url(await h.sign('exercise-video/coach-1/huge.mp4'));
    let client!: http.ClientRequest;
    const response = await new Promise<http.IncomingMessage>((resolve) => {
      client = http.get({ host: '127.0.0.1', port, path: target }, resolve);
    });
    client.on('error', () => undefined);
    response.on('error', () => undefined);
    await new Promise<void>((resolve) =>
      response.once('data', () => resolve()),
    );
    response.pause();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const produced = h.r2.bodies[0].produced;
    expect(produced).toBeLessThan(16 * 1024 * 1024);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(h.r2.bodies[0].produced).toBe(produced);

    client.destroy();
    await waitFor(() => h.service.slots.active === 0);
    expect(h.r2.signals[0].aborted).toBe(true);
    expect(h.r2.bodies[0].destroyed).toBe(true);
    // Only the current chunk was outstanding: its unsent part goes back and
    // what stays counted is at most what was read from R2.
    expect(h.budget.refunds.length).toBeLessThanOrEqual(1);
    expect(h.budget.refunds[0] ?? 0).toBeLessThanOrEqual(CHUNK);
    const reserved = h.budget.reservations.reduce((a, b) => a + b, 0);
    expect(reserved).toBeLessThanOrEqual(h.r2.bodies[0].produced + CHUNK);
    expect(h.budget.used).toBe(reserved - (h.budget.refunds[0] ?? 0));
    expect(h.budget.used).toBeLessThanOrEqual(h.r2.bodies[0].produced);
  }, 60_000);

  it('cuts a stalled stream after the idle timeout and frees its slot', async () => {
    const target = h.url(await h.sign('exercise-video/coach-1/huge.mp4'));
    let client!: http.ClientRequest;
    const response = await new Promise<http.IncomingMessage>((resolve) => {
      client = http.get({ host: '127.0.0.1', port, path: target }, resolve);
    });
    client.on('error', () => undefined);
    response.on('error', () => undefined);
    await new Promise<void>((resolve) =>
      response.once('data', () => resolve()),
    );
    response.pause();
    expect(h.service.slots.active).toBe(1);
    await waitFor(() => h.service.slots.active === 0, 10_000);
    expect(h.r2.bodies[0].destroyed).toBe(true);
    // At most the current chunk was outstanding; what stays counted was read.
    expect(h.budget.refunds.length).toBeLessThanOrEqual(1);
    expect(h.budget.refunds[0] ?? 0).toBeLessThanOrEqual(CHUNK);
    expect(h.budget.used).toBeLessThanOrEqual(h.r2.bodies[0].produced);
    client.destroy();
  }, 60_000);

  it('releases the slot and refunds when R2 fails mid-stream', async () => {
    h.r2.objects.set('exercise-video/coach-1/broken.mp4', {
      contentType: 'video/mp4',
      size: 10 * 1024 * 1024,
      synthetic: true,
      failAfter: 1024 * 1024,
    });
    const target = h.url(await h.sign('exercise-video/coach-1/broken.mp4'));
    await new Promise<void>((resolve) => {
      const client = http.get(
        { host: '127.0.0.1', port, path: target },
        (res) => {
          res.on('data', () => undefined);
          res.on('error', () => resolve());
          res.on('close', () => resolve());
        },
      );
      client.on('error', () => resolve());
    });
    await waitFor(() => h.service.slots.active === 0);
    expect(h.budget.refunds).toHaveLength(1);
    expect(h.budget.used).toBeLessThanOrEqual(2 * 1024 * 1024);
  }, 60_000);
});

interface RawResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  received: number;
  /** The body ended normally (not cut). */
  complete: boolean;
}

/** GET over a real socket, reading everything that arrives. */
function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const client = http.get(
      { host: '127.0.0.1', port, path, headers },
      (res) => {
        let received = 0;
        let settled = false;
        const done = (complete: boolean) => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            received,
            complete,
          });
        };
        res.on('data', (chunk: Buffer) => (received += chunk.length));
        res.on('end', () => done(res.complete));
        res.on('error', () => done(false));
        res.on('close', () => done(res.complete));
      },
    );
    client.on('error', reject);
  });
}

describe('MF-D15: budget reserved chunk by chunk with bounded waits', () => {
  const KIB = 1024;
  const MIB = 1024 * KIB;
  const BIG_KEY = 'exercise-video/coach-1/big.mp4';
  let h: Harness | undefined;
  let port: number;

  async function start(
    size: number,
    tuning: Partial<MediaFallbackTuning> = {},
    extra: Partial<FakeObject> = {},
  ): Promise<{ harness: Harness; target: string }> {
    const harness = await createHarness({}, tuning);
    h = harness;
    harness.r2.objects.set(BIG_KEY, {
      contentType: 'video/mp4',
      size,
      synthetic: true,
      ...extra,
    });
    await new Promise<void>((resolve) =>
      harness.app.getHttpServer().listen(0, '127.0.0.1', resolve),
    );
    port = (harness.app.getHttpServer().address() as AddressInfo).port;
    return { harness, target: harness.url(await harness.sign(BIG_KEY)) };
  }

  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

  afterEach(async () => {
    for (const release of h?.budget.parked ?? []) release();
    await h?.app.close();
    h = undefined;
    jest.restoreAllMocks();
  });

  it('serves Range 0- of a big video in full while another one is held open, never over the cap', async () => {
    const SIZE = 64 * MIB;
    const { harness: s, target } = await start(SIZE, {
      reserveChunkBytes: MIB,
      idleTimeoutMs: 30_000,
    });
    // Whole-object reservations (previous behaviour) would need 128 MiB.
    s.budget.cap = 100 * MIB;

    let first!: http.ClientRequest;
    const held = await new Promise<http.IncomingMessage>((resolve) => {
      first = http.get(
        {
          host: '127.0.0.1',
          port,
          path: target,
          headers: { Range: 'bytes=0-' },
        },
        resolve,
      );
    });
    first.on('error', () => undefined);
    held.on('error', () => undefined);
    await new Promise<void>((resolve) => held.once('data', () => resolve()));
    held.pause();
    expect(held.statusCode).toBe(206);

    const full = await rawGet(port, target, { Range: 'bytes=0-' });
    expect(full.status).toBe(206);
    expect(full.headers['content-range']).toBe(`bytes 0-${SIZE - 1}/${SIZE}`);
    expect(full.received).toBe(SIZE);
    expect(full.complete).toBe(true);
    expect(Math.max(...s.budget.reservations)).toBeLessThanOrEqual(MIB);
    expect(s.budget.used).toBeLessThanOrEqual(s.budget.cap);

    first.destroy();
    await waitFor(() => s.service.slots.active === 0);
    expect(s.budget.used).toBe(
      sum(s.budget.reservations) - sum(s.budget.refunds),
    );
    expect(s.budget.used).toBeGreaterThanOrEqual(SIZE);
    expect(s.budget.used).toBeLessThanOrEqual(SIZE + s.r2.bodies[0].produced);
  }, 60_000);

  it('cuts the response cleanly when the budget runs out mid-stream', async () => {
    const { harness: s, target } = await start(2 * MIB, {
      reserveChunkBytes: 256 * KIB,
    });
    s.budget.cap = MIB;
    const result = await rawGet(port, target);
    // The first chunk fits, so the response starts...
    expect(result.status).toBe(200);
    expect(result.headers['content-length']).toBe(String(2 * MIB));
    // ...and is cut once the cap is reached: not one unreserved byte.
    expect(result.complete).toBe(false);
    expect(result.received).toBeLessThanOrEqual(MIB);
    await waitFor(() => s.service.slots.active === 0);
    expect(s.budget.used).toBeLessThanOrEqual(MIB);
    expect(s.budget.reservations).toEqual([
      256 * KIB,
      256 * KIB,
      256 * KIB,
      256 * KIB,
    ]);
    // Every reserved byte was handed over: nothing to give back.
    expect(sum(s.budget.refunds)).toBe(0);
    expect(result.received).toBeLessThanOrEqual(s.budget.used);
    expect(s.r2.bodies[0].destroyed).toBe(true);
    expect(s.r2.signals[0].aborted).toBe(true);
  }, 30_000);

  it('cuts the response and frees the slot when the database fails on a later chunk', async () => {
    const { harness: s, target } = await start(2 * MIB, {
      reserveChunkBytes: 256 * KIB,
    });
    s.budget.failFrom = 3;
    const result = await rawGet(port, target);
    expect(result.status).toBe(200);
    expect(result.complete).toBe(false);
    expect(result.received).toBeLessThanOrEqual(512 * KIB);
    await waitFor(() => s.service.slots.active === 0);
    expect(s.budget.reservations).toEqual([256 * KIB, 256 * KIB]);
    expect(s.budget.used).toBe(512 * KIB);
    expect(s.r2.bodies[0].destroyed).toBe(true);
  }, 30_000);

  it('refunds only the reserved bytes that were not sent', async () => {
    const { harness: s, target } = await start(
      2 * MIB,
      { reserveChunkBytes: MIB },
      { failAfter: 1536 * KIB },
    );
    const result = await rawGet(port, target);
    expect(result.complete).toBe(false);
    await waitFor(() => s.service.slots.active === 0);
    // Two chunks reserved, R2 broke half way through the second one: only
    // the unsent part of that second chunk goes back.
    expect(s.budget.reservations).toEqual([MIB, MIB]);
    expect(s.budget.refunds).toHaveLength(1);
    expect(s.budget.refunds[0]).toBeGreaterThanOrEqual(512 * KIB);
    expect(s.budget.refunds[0]).toBeLessThan(MIB);
    expect(s.budget.used).toBe(2 * MIB - s.budget.refunds[0]);
    expect(s.budget.used).toBeGreaterThan(MIB);
    expect(s.budget.used).toBeLessThanOrEqual(1536 * KIB);
    expect(result.received).toBeLessThanOrEqual(s.budget.used);
  }, 30_000);

  it('a database that does not answer the first chunk fails closed within the timeout', async () => {
    const { harness: s, target } = await start(MIB, { budgetTimeoutMs: 100 });
    s.budget.hangFrom = 1;
    const started = Date.now();
    const result = await rawGet(port, target);
    expect(result.status).toBe(503);
    expect(result.headers['retry-after']).toBe('60');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(s.service.slots.active).toBe(0);
    expect(s.r2.bodies[0].produced).toBe(0);
    expect(s.r2.bodies[0].destroyed).toBe(true);
    // The statement commits after we gave up: it is given back in full.
    s.budget.parked.shift()!();
    await waitFor(() => s.budget.refunds.length === 1);
    expect(s.budget.refunds).toEqual([MIB]);
    expect(s.budget.used).toBe(0);
  }, 30_000);

  it('a database that does not answer a later chunk cuts the response and frees the slot', async () => {
    const { harness: s, target } = await start(2 * MIB, {
      reserveChunkBytes: 256 * KIB,
      budgetTimeoutMs: 100,
    });
    s.budget.hangFrom = 2;
    const result = await rawGet(port, target);
    expect(result.status).toBe(200);
    expect(result.complete).toBe(false);
    expect(result.received).toBeLessThanOrEqual(256 * KIB);
    await waitFor(() => s.service.slots.active === 0);
    expect(s.r2.bodies[0].destroyed).toBe(true);
    s.budget.parked.shift()!();
    await waitFor(() => s.budget.refunds.length === 1);
    expect(s.budget.used).toBe(256 * KIB);
  }, 30_000);

  it('a refund that does not answer never keeps the slot', async () => {
    const { harness: s, target } = await start(
      2 * MIB,
      { reserveChunkBytes: MIB, budgetTimeoutMs: 100 },
      { failAfter: 512 * KIB },
    );
    s.budget.hangRefunds = true;
    const result = await rawGet(port, target);
    expect(result.complete).toBe(false);
    await waitFor(() => s.service.slots.active === 0, 2000);
  }, 30_000);

  it('R2 not answering in time ⇒ 504 for GET and HEAD, slots freed, nothing reserved', async () => {
    const { harness: s, target } = await start(MIB, {
      firstByteTimeoutMs: 100,
    });
    s.r2.hold = new Promise<void>(() => undefined);
    const get = await rawGet(port, target);
    expect(get.status).toBe(504);
    expect(s.service.slots.active).toBe(0);
    expect(s.r2.signals[0].aborted).toBe(true);
    const head = await request(s.app.getHttpServer()).head(target);
    expect(head.status).toBe(504);
    expect(s.service.slots.active).toBe(0);
    expect(s.r2.signals[1].aborted).toBe(true);
    expect(s.budget.calls).toBe(0);
  }, 30_000);
});
