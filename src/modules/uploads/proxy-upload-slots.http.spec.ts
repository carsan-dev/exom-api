import { expect } from '@jest/globals';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../../common/filters/http-exception.filter';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';
import {
  DEFAULT_MAX_PROXY_UPLOADS,
  PROXY_UPLOAD_DRAIN_LIMIT_BYTES,
  PROXY_UPLOAD_MAX_DRAINS,
  PROXY_UPLOAD_RETRY_AFTER_SECONDS,
  ProxyUploadSlotsInterceptor,
  discardRequestBody,
  maxProxyUploads,
} from './proxy-upload-slots.interceptor';

// Same directory the controller's multer disk storage writes to.
const TEMP_DIR = path.join(os.tmpdir(), 'exom-legacy-uploads');
const ROUTE = (id: string) => `/api/v1/uploads/sessions/${id}/file`;

/** Stand-in for the global auth guard: the cap must never run before auth. */
@Injectable()
class TestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<http.IncomingMessage & { user?: unknown }>();
    if (req.headers.authorization !== 'Bearer ok')
      throw new UnauthorizedException('Token de autenticación requerido');
    req.user = {
      id: 'client-1',
      email: 'c@example.test',
      role: 'CLIENT',
      firebase_uid: 'c',
    };
    return true;
  }
}

interface Call {
  id: string;
  filePath: string;
  existedOnEntry: boolean;
  release: (outcome?: Error) => void;
}

function tempFiles(): Set<string> {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  return new Set(fs.readdirSync(TEMP_DIR).map((f) => path.join(TEMP_DIR, f)));
}

function newFiles(before: Set<string>): string[] {
  return [...tempFiles()].filter((f) => !before.has(f));
}

async function until(check: () => boolean, label: string, ms = 5000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function harness(values: Record<string, string | undefined>) {
  const calls: Call[] = [];
  const uploads = {
    uploadSessionFile: jest.fn(
      (_owner: string, id: string, filePath: string, bytes: number) =>
        new Promise((resolve, reject) => {
          calls.push({
            id,
            filePath,
            existedOnEntry: fs.existsSync(filePath),
            release: (outcome) =>
              outcome
                ? reject(outcome)
                : resolve({ upload_id: id, status: 'VERIFIED', bytes }),
          });
        }),
    ),
    createSession: jest.fn(),
    completeSession: jest.fn(),
  };
  const config = { get: (key: string) => values[key] };
  const testing = await Test.createTestingModule({
    controllers: [UploadsController],
    providers: [
      { provide: UploadsService, useValue: uploads },
      { provide: ConfigService, useValue: config },
      { provide: APP_GUARD, useClass: TestAuthGuard },
    ],
  }).compile();
  const app = testing.createNestApplication<NestExpressApplication>({
    logger: false,
  });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await new Promise<void>((resolve) =>
    app.getHttpServer().listen(0, '127.0.0.1', resolve),
  );
  const slots = app.get(ProxyUploadSlotsInterceptor, { strict: false });
  return { app, uploads, calls, slots };
}

type Harness = Awaited<ReturnType<typeof harness>>;

interface RawUpload {
  req: http.ClientRequest;
  /** Status code, or the client-side error code when the socket is cut. */
  outcome: Promise<number | string>;
}

/** A request whose body stays open until the test ends it. */
function rawUpload(
  h: Harness,
  id: string,
  headers: Record<string, string> = {},
): RawUpload {
  const { port } = h.app.getHttpServer().address() as AddressInfo;
  const boundary = 'exom-raw-boundary';
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: ROUTE(id),
    headers: {
      authorization: 'Bearer ok',
      'content-type': `multipart/form-data; boundary=${boundary}`,
      ...headers,
    },
  });
  const outcome = new Promise<number | string>((resolve) => {
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', (error: NodeJS.ErrnoException) =>
      resolve(error.code ?? error.message),
    );
    req.on('close', () => resolve('CLOSED'));
  });
  req.write(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
  );
  req.write(Buffer.alloc(64 * 1024, 4));
  return { req, outcome };
}

function upload(h: Harness, id: string, body = Buffer.alloc(1024, 1)) {
  return request(h.app.getHttpServer())
    .post(ROUTE(id))
    .set('Authorization', 'Bearer ok')
    .attach('file', body, 'clip.mp4');
}

describe('maxProxyUploads (MEDIA_FALLBACK_MAX_PROXY_UPLOADS)', () => {
  it('defaults to 3 and only accepts positive integers', () => {
    expect(DEFAULT_MAX_PROXY_UPLOADS).toBe(3);
    expect(maxProxyUploads(undefined)).toBe(3);
    expect(maxProxyUploads('')).toBe(3);
    expect(maxProxyUploads('0')).toBe(3);
    expect(maxProxyUploads('-2')).toBe(3);
    expect(maxProxyUploads('2.5')).toBe(3);
    expect(maxProxyUploads('abc')).toBe(3);
    expect(maxProxyUploads(' 5 ')).toBe(5);
    expect(maxProxyUploads('1')).toBe(1);
  });
});

describe('discardRequestBody', () => {
  it('reads to the end without buffering and settles', async () => {
    // autoDestroy off: only an explicit cut-off may destroy the stream.
    const body = new PassThrough({ autoDestroy: false });
    const destroy = jest.spyOn(body, 'destroy');
    const done = discardRequestBody(
      body as unknown as Parameters<typeof discardRequestBody>[0],
      1024,
    );
    body.write(Buffer.alloc(512));
    body.end(Buffer.alloc(512));
    await done;
    // Exactly at the limit: read to the end, never cut off.
    expect(destroy).not.toHaveBeenCalled();
  });

  it('destroys the stream once more than the limit arrives', async () => {
    const body = new PassThrough({ autoDestroy: false });
    const done = discardRequestBody(
      body as unknown as Parameters<typeof discardRequestBody>[0],
      1024,
    );
    body.write(Buffer.alloc(1025));
    await done;
    expect(body.destroyed).toBe(true);
  });

  it('settles immediately for an already consumed or destroyed request', async () => {
    const ended = new PassThrough();
    ended.end();
    ended.resume();
    await new Promise((r) => ended.once('end', r));
    await discardRequestBody(
      ended as unknown as Parameters<typeof discardRequestBody>[0],
    );
    const destroyed = new PassThrough();
    destroyed.destroy();
    await discardRequestBody(
      destroyed as unknown as Parameters<typeof discardRequestBody>[0],
    );
  });
});

describe('POST /uploads/sessions/:id/file concurrency cap (MF-UP-2)', () => {
  let h: Harness;
  afterEach(async () => {
    for (const call of h.calls) call.release();
    await h.app.close();
  });

  it('rejects over the cap with 503 + Retry-After before multer writes, without touching the session or other temp files', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const before = tempFiles();
    const first = upload(h, 'session-a').then((r) => r);
    await until(() => h.calls.length === 1, 'first upload admitted');
    expect(h.slots.active).toBe(1);
    const inFlight = h.calls[0].filePath;
    expect(fs.existsSync(inFlight)).toBe(true);

    // A large body: rejected before multer, so nothing reaches the disk.
    const rejected = await upload(
      h,
      'session-b',
      Buffer.alloc(8 * 1024 * 1024, 2),
    );
    expect(rejected.status).toBe(503);
    expect(rejected.headers['retry-after']).toBe(
      String(PROXY_UPLOAD_RETRY_AFTER_SECONDS),
    );
    expect(rejected.body).toMatchObject({
      statusCode: 503,
      code: 'UPLOAD_PROXY_BUSY',
    });
    // The session service was never reached for the rejected request.
    expect(h.uploads.uploadSessionFile).toHaveBeenCalledTimes(1);
    expect(h.uploads.createSession).not.toHaveBeenCalled();
    expect(h.uploads.completeSession).not.toHaveBeenCalled();
    // Only the admitted request's temp file exists, and it is untouched.
    expect(newFiles(before)).toEqual([inFlight]);
    expect(fs.existsSync(inFlight)).toBe(true);
    expect(h.slots.active).toBe(1);

    h.calls[0].release();
    const ok = await first;
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ upload_id: 'session-a' });
    expect(fs.existsSync(inFlight)).toBe(false);
    expect(h.slots.active).toBe(0);

    // The freed slot admits the next request.
    const next = upload(h, 'session-c').then((r) => r);
    await until(() => h.calls.length === 2, 'next upload admitted');
    h.calls[1].release();
    expect((await next).status).toBe(200);
    expect(h.slots.active).toBe(0);
    expect(newFiles(before)).toEqual([]);
  });

  it('applies always, independently of MEDIA_FALLBACK_ENABLED, with the default cap', async () => {
    h = await harness({ MEDIA_FALLBACK_ENABLED: 'false' });
    const pending = [1, 2, 3].map((n) => upload(h, `s-${n}`).then((r) => r));
    await until(() => h.calls.length === 3, 'three admitted');
    const fourth = await upload(h, 's-4');
    expect(fourth.status).toBe(503);
    expect(h.uploads.uploadSessionFile).toHaveBeenCalledTimes(3);
    for (const call of h.calls) call.release();
    for (const res of await Promise.all(pending)) expect(res.status).toBe(200);
    expect(h.slots.active).toBe(0);
  });

  it('runs after authentication: an anonymous request is 401 even when saturated', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const first = upload(h, 'session-a').then((r) => r);
    await until(() => h.calls.length === 1, 'first upload admitted');
    const anonymous = await request(h.app.getHttpServer())
      .post(ROUTE('session-b'))
      .attach('file', Buffer.alloc(16), 'clip.mp4');
    expect(anonymous.status).toBe(401);
    h.calls[0].release();
    expect((await first).status).toBe(200);
  });

  it('releases the slot and deletes the temp file when the service fails', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const before = tempFiles();
    const failing = upload(h, 'session-a').then((r) => r);
    await until(() => h.calls.length === 1, 'admitted');
    expect(h.calls[0].existedOnEntry).toBe(true);
    h.calls[0].release(
      new ConflictException({
        code: 'UPLOAD_EXPIRED',
        message: 'La sesión de subida ha caducado',
      }),
    );
    const res = await failing;
    expect(res.status).toBe(409);
    expect(h.slots.active).toBe(0);
    expect(newFiles(before)).toEqual([]);
  });

  it('releases the slot when the request has no file (400)', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const res = await request(h.app.getHttpServer())
      .post(ROUTE('session-a'))
      .set('Authorization', 'Bearer ok')
      .field('other', 'x');
    expect(res.status).toBe(400);
    expect(h.slots.active).toBe(0);
    expect(h.uploads.uploadSessionFile).not.toHaveBeenCalled();
  });

  it('releases the slot and removes temp files when multer throws (file count limit)', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const before = tempFiles();
    const res = await request(h.app.getHttpServer())
      .post(ROUTE('session-a'))
      .set('Authorization', 'Bearer ok')
      .attach('file', Buffer.alloc(64 * 1024, 1), 'a.mp4')
      .attach('file', Buffer.alloc(64 * 1024, 2), 'b.mp4');
    expect(res.status).toBe(400);
    expect(h.uploads.uploadSessionFile).not.toHaveBeenCalled();
    await until(() => h.slots.active === 0, 'slot released');
    await until(() => newFiles(before).length === 0, 'temp files removed');
  });

  it('releases the slot and removes the partial temp file when the client aborts mid-body', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const before = tempFiles();
    const { port } = h.app.getHttpServer().address() as AddressInfo;
    const boundary = 'exom-abort-boundary';
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: ROUTE('session-a'),
      headers: {
        authorization: 'Bearer ok',
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
    });
    req.on('error', () => undefined);
    req.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
    );
    req.write(Buffer.alloc(256 * 1024, 3));
    await until(
      () => h.slots.active === 1 && newFiles(before).length === 1,
      'multer writing',
    );
    req.destroy();
    await until(() => h.slots.active === 0, 'slot released after abort');
    await until(() => newFiles(before).length === 0, 'partial file removed');
    expect(h.uploads.uploadSessionFile).not.toHaveBeenCalled();

    // The instance keeps admitting uploads afterwards.
    const next = upload(h, 'session-b').then((r) => r);
    await until(() => h.calls.length === 1, 'admitted after abort');
    h.calls[0].release();
    expect((await next).status).toBe(200);
  });

  it('cuts a rejected request at once when its declared Content-Length exceeds any valid upload', async () => {
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const before = tempFiles();
    const first = upload(h, 'session-a').then((r) => r);
    await until(() => h.calls.length === 1, 'first upload admitted');
    const oversized = rawUpload(h, 'session-b', {
      'content-length': String(PROXY_UPLOAD_DRAIN_LIMIT_BYTES + 1),
    });
    try {
      // Cut without reading the body: the client never sees a status code.
      const outcome = await oversized.outcome;
      expect(typeof outcome).toBe('string');
      expect(h.slots.draining).toBe(0);
      expect(h.uploads.uploadSessionFile).toHaveBeenCalledTimes(1);
      expect(newFiles(before)).toEqual([h.calls[0].filePath]);
    } finally {
      oversized.req.destroy();
    }
    h.calls[0].release();
    expect((await first).status).toBe(200);
  });

  it('bounds concurrent drains: over the limit the socket is cut, the drained ones still get 503', async () => {
    expect(PROXY_UPLOAD_MAX_DRAINS).toBe(4);
    h = await harness({ MEDIA_FALLBACK_MAX_PROXY_UPLOADS: '1' });
    const first = upload(h, 'session-a').then((r) => r);
    await until(() => h.calls.length === 1, 'first upload admitted');
    const drains = Array.from({ length: PROXY_UPLOAD_MAX_DRAINS }, (_, i) =>
      rawUpload(h, `drain-${i}`),
    );
    let extra: RawUpload | undefined;
    try {
      await until(
        () => h.slots.draining === PROXY_UPLOAD_MAX_DRAINS,
        'drains in progress',
      );
      extra = rawUpload(h, 'drain-extra');
      expect(typeof (await extra.outcome)).toBe('string');
      expect(h.slots.draining).toBe(PROXY_UPLOAD_MAX_DRAINS);

      for (const drain of drains)
        drain.req.end('\r\n--exom-raw-boundary--\r\n');
      const outcomes = await Promise.all(drains.map((d) => d.outcome));
      expect(outcomes).toEqual(Array(PROXY_UPLOAD_MAX_DRAINS).fill(503));
      expect(h.slots.draining).toBe(0);
      expect(h.uploads.uploadSessionFile).toHaveBeenCalledTimes(1);
    } finally {
      for (const drain of drains) drain.req.destroy();
      extra?.req.destroy();
    }
    h.calls[0].release();
    expect((await first).status).toBe(200);
    expect(h.slots.active).toBe(0);
  });
});
