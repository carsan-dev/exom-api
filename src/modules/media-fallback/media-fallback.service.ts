import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetObjectCommand,
  HeadObjectCommand,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import type { Request, Response } from 'express';
import { Readable, Transform } from 'stream';
import type { TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';
import {
  isManagedUploadMimeType,
  UploadsService,
} from '../uploads/uploads.service';
import {
  MediaFallbackRejection,
  verifyPresignedRead,
  type VerifiedRead,
} from './presigned-read-verifier';
import {
  clientAddress,
  FixedWindowRateLimiter,
  StreamSlots,
} from './media-fallback-limits';
import {
  MediaFallbackBudget,
  secondsUntilNextUtcMonth,
  type ByteReservation,
} from './media-fallback-budget';

export const DEFAULT_MEDIA_FALLBACK_MAX_STREAMS = 8;
export const DEFAULT_MEDIA_FALLBACK_RATE_PER_MIN = 120;
const MAX_CACHE_SECONDS = 3600;
const BUSY_RETRY_AFTER_SECONDS = 5;
/** Budget refusal or failure that may clear soon (not "month exhausted"). */
const QUOTA_RETRY_AFTER_SECONDS = 60;

/** Test seam for time and stall limits; production uses the defaults. */
export const MEDIA_FALLBACK_TUNING = Symbol('MEDIA_FALLBACK_TUNING');
export interface MediaFallbackTuning {
  now: () => number;
  /** No byte moved for this long ⇒ the stream is cut and its slot freed. */
  idleTimeoutMs: number;
  /** R2 must answer with headers within this time. */
  firstByteTimeoutMs: number;
  /** Bytes reserved per budget statement (MF-D15 chunked reservation). */
  reserveChunkBytes: number;
  /** A budget statement that takes longer is abandoned (reserve fails closed). */
  budgetTimeoutMs: number;
}
const DEFAULT_TUNING: MediaFallbackTuning = {
  now: () => Date.now(),
  idleTimeoutMs: 60_000,
  firstByteTimeoutMs: 20_000,
  reserveChunkBytes: 8 * 1024 * 1024,
  budgetTimeoutMs: 3_000,
};

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\s*\d+\s*$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

class BudgetBoundError extends Error {}

/**
 * Settle with `promise`, or reject once `ms` have passed. The work itself
 * cannot be cancelled (Prisma has no per-statement cancel), so `onLate` gets
 * the outcome of an abandoned attempt to undo its effect.
 */
function within<T>(
  promise: Promise<T>,
  ms: number,
  onLate?: (late: Promise<T>) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      onLate?.(promise);
      reject(new BudgetBoundError('media fallback budget timeout'));
    }, ms);
    timer.unref();
    promise.then(
      (value) => {
        if (expired) return;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (expired) return;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new BudgetBoundError(''));
      },
    );
  });
}

/**
 * Single counting point for body bytes handed to the response (200 and 206,
 * complete or aborted), and the gate that keeps them within the budget
 * (MF-D15): no byte goes out unless it is covered by a reservation. When the
 * bytes handed over reach what is reserved, the transform holds its callback
 * (backpressure pauses R2) until the next chunk is reserved; a refusal or a
 * budget failure errors the pipeline, which cuts the response. Every earlier
 * reservation is fully consumed before the next one is taken, so the unsent
 * remainder always belongs to `last`. It also cuts streams that stop moving,
 * so a stalled client cannot hold a slot forever. Exported for unit tests.
 */
export class BudgetedBody extends Transform {
  /** Bytes handed to the response. Invariant: `bytes <= reserved`. */
  bytes = 0;
  /** Bytes reserved for this response, all chunks included. */
  reserved = 0;
  /** Latest reservation; it holds every reserved byte not yet handed over. */
  last: ByteReservation | null = null;
  private pending: Promise<void> | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly idleTimeoutMs: number,
    private readonly declaredLength: number,
    private readonly chunkBytes: number,
    private readonly reserveNext: (
      bytes: number,
    ) => Promise<ByteReservation | null>,
  ) {
    super();
  }

  grant(reservation: ByteReservation): void {
    this.last = reservation;
    this.reserved += reservation.bytes;
  }

  /** Reserved bytes that were never handed to the response. */
  get unsent(): number {
    return this.reserved - this.bytes;
  }

  /** Resolves once no reservation is in flight (bounded by its timeout). */
  async settled(): Promise<void> {
    while (this.pending) await this.pending.catch(() => undefined);
  }

  /** Start the idle watchdog once the body is about to flow. */
  start(): this {
    this.arm();
    return this;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.arm();
    let offset = 0;
    const drain = (): void => {
      while (offset < chunk.length) {
        const allowance = this.reserved - this.bytes;
        if (allowance <= 0) {
          this.reserveMore(drain, callback);
          return;
        }
        const take = Math.min(allowance, chunk.length - offset);
        this.bytes += take;
        this.push(
          offset === 0 && take === chunk.length
            ? chunk
            : chunk.subarray(offset, offset + take),
        );
        offset += take;
      }
      callback();
    };
    drain();
  }

  private reserveMore(resume: () => void, callback: TransformCallback): void {
    const want = Math.min(
      Math.max(1, Math.floor(this.chunkBytes)),
      this.declaredLength - this.reserved,
    );
    if (want <= 0) {
      // R2 sent more than it declared: never forward unreserved bytes.
      callback(new BudgetBoundError('media fallback body over length'));
      return;
    }
    // A failed or timed-out statement counts as a refusal: fail closed.
    const step = this.reserveNext(want)
      .catch(() => null)
      .then((reservation) => {
        // Recorded even if the response is already gone, so it is refunded.
        if (reservation) this.grant(reservation);
        this.pending = null;
        if (this.destroyed) return;
        if (!reservation || reservation.bytes <= 0) {
          callback(new BudgetBoundError('media fallback budget exhausted'));
          return;
        }
        resume();
      });
    this.pending = step;
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    clearTimeout(this.timer);
    callback(error);
  }

  override _flush(callback: TransformCallback): void {
    clearTimeout(this.timer);
    callback();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.destroy(new Error('media fallback stream idle')),
      this.idleTimeoutMs,
    );
    this.timer.unref();
  }
}

function errorStatus(error: unknown): number | undefined {
  const metadata = (error as { $metadata?: { httpStatusCode?: unknown } })
    ?.$metadata;
  return typeof metadata?.httpStatusCode === 'number'
    ? metadata.httpStatusCode
    : undefined;
}

function errorName(error: unknown): string | undefined {
  const name = (error as { name?: unknown })?.name;
  return typeof name === 'string' ? name : undefined;
}

/** Only a single well-formed byte range is forwarded; anything else ⇒ 200. */
function forwardableRange(value: string | string[] | undefined) {
  if (typeof value !== 'string') return undefined;
  const range = value.trim();
  const bounded = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(range);
  if (bounded) {
    if (bounded[2] !== '' && Number(bounded[2]) < Number(bounded[1]))
      return undefined;
    return range;
  }
  return /^bytes=-\d{1,15}$/.test(range) ? range : undefined;
}

@Injectable()
export class MediaFallbackService {
  private readonly logger = new Logger(MediaFallbackService.name);
  readonly enabled: boolean;
  readonly slots: StreamSlots;
  readonly limiter: FixedWindowRateLimiter;
  private readonly tuning: MediaFallbackTuning;

  constructor(
    config: ConfigService,
    private readonly uploads: UploadsService,
    private readonly budget: MediaFallbackBudget,
    @Optional()
    @Inject(MEDIA_FALLBACK_TUNING)
    tuning?: Partial<MediaFallbackTuning>,
  ) {
    this.tuning = { ...DEFAULT_TUNING, ...tuning };
    this.enabled =
      config.get<string>('MEDIA_FALLBACK_ENABLED', '').trim().toLowerCase() ===
      'true';
    this.slots = new StreamSlots(
      positiveInt(
        config.get<string>('MEDIA_FALLBACK_MAX_STREAMS'),
        DEFAULT_MEDIA_FALLBACK_MAX_STREAMS,
      ),
    );
    this.limiter = new FixedWindowRateLimiter(
      positiveInt(
        config.get<string>('MEDIA_FALLBACK_RATE_PER_MIN'),
        DEFAULT_MEDIA_FALLBACK_RATE_PER_MIN,
      ),
    );
  }

  /**
   * Serve `GET|HEAD /media/r2?src=<presigned>`. Every failure before the body
   * starts is an HttpException with a generic message; nothing derived from
   * `src` or from R2 errors reaches logs or bodies (MF-D7).
   */
  async serve(req: Request, res: Response, method: 'GET' | 'HEAD') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'no-store');

    if (!this.enabled) {
      throw new ServiceUnavailableException('Respaldo de medios desactivado');
    }
    const now = this.tuning.now();
    const rate = this.limiter.hit(clientAddress(req), now);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      throw new HttpException(
        'Demasiadas peticiones de medios',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const verified = await this.verify(req, now);
    const release = this.slots.tryAcquire();
    if (!release) {
      res.setHeader('Retry-After', String(BUSY_RETRY_AFTER_SECONDS));
      throw new ServiceUnavailableException('Respaldo de medios ocupado');
    }
    try {
      if (method === 'HEAD') await this.head(res, verified, now);
      else await this.stream(req, res, verified, now);
    } finally {
      release();
    }
  }

  private async verify(req: Request, now: number): Promise<VerifiedRead> {
    const query = new URL(req.originalUrl ?? req.url, 'http://local')
      .searchParams;
    const names = [...query.keys()];
    if (names.length !== 1 || names[0] !== 'src') {
      throw new BadRequestException('URL de medio no válida');
    }
    try {
      return await verifyPresignedRead(
        query.get('src') ?? '',
        this.uploads.r2ReadAccess(),
        now,
      );
    } catch (error) {
      if (error instanceof MediaFallbackRejection && error.status === 400) {
        throw new BadRequestException('URL de medio no válida');
      }
      throw new ForbiddenException('URL de medio no válida');
    }
  }

  private setObjectHeaders(
    res: Response,
    object: {
      ContentType?: string;
      ContentLength?: number;
      ContentRange?: string;
      ETag?: string;
      LastModified?: Date;
    },
    verified: VerifiedRead,
    now: number,
  ) {
    if (isManagedUploadMimeType(object.ContentType)) {
      res.setHeader(
        'Content-Type',
        object.ContentType!.split(';', 1)[0].trim().toLowerCase(),
      );
    } else {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment');
    }
    if (typeof object.ContentLength === 'number') {
      res.setHeader('Content-Length', String(object.ContentLength));
    }
    if (object.ContentRange)
      res.setHeader('Content-Range', object.ContentRange);
    res.setHeader('Accept-Ranges', 'bytes');
    if (object.ETag) res.setHeader('ETag', object.ETag);
    if (object.LastModified instanceof Date) {
      res.setHeader('Last-Modified', object.LastModified.toUTCString());
    }
    const remaining = Math.floor((verified.expiresAtMs - now) / 1000);
    res.setHeader(
      'Cache-Control',
      `private, max-age=${Math.max(0, Math.min(remaining, MAX_CACHE_SECONDS))}`,
    );
  }

  private async head(res: Response, verified: VerifiedRead, now: number) {
    const access = this.uploads.r2ReadAccess();
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    const timer = setTimeout(
      () => abort.abort(),
      this.tuning.firstByteTimeoutMs,
    );
    try {
      const object = await access.client.send(
        new HeadObjectCommand({ Bucket: access.bucket, Key: verified.key }),
        { abortSignal: abort.signal },
      );
      this.setObjectHeaders(res, object, verified, now);
      res.status(200).end();
    } catch (error) {
      if (res.destroyed) return;
      throw this.upstreamError(error, abort.signal.aborted);
    } finally {
      clearTimeout(timer);
      res.off('close', onClose);
    }
  }

  private async stream(
    req: Request,
    res: Response,
    verified: VerifiedRead,
    now: number,
  ) {
    const access = this.uploads.r2ReadAccess();
    const range = forwardableRange(req.headers.range);
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) abort.abort();
    };
    res.on('close', onClose);
    let body: Readable | undefined;
    let meter: BudgetedBody | undefined;
    try {
      const timer = setTimeout(
        () => abort.abort(),
        this.tuning.firstByteTimeoutMs,
      );
      let object: GetObjectCommandOutput;
      try {
        object = await access.client.send(
          new GetObjectCommand({
            Bucket: access.bucket,
            Key: verified.key,
            ...(range ? { Range: range } : {}),
          }),
          { abortSignal: abort.signal },
        );
      } catch (error) {
        if (res.destroyed) return;
        if (errorStatus(error) === 416 || errorName(error) === 'InvalidRange') {
          await this.setUnsatisfiedRange(res, verified);
          throw new HttpException(
            'Rango no satisfacible',
            HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
          );
        }
        throw this.upstreamError(error, abort.signal.aborted);
      } finally {
        clearTimeout(timer);
      }
      if (object.Body instanceof Readable) body = object.Body;
      if (res.destroyed) return;
      const length = object.ContentLength;
      if (!body || typeof length !== 'number' || length < 0) {
        throw new BadGatewayException('Almacenamiento no disponible');
      }

      // MF-API-12 / MF-D15: the first chunk is reserved before any body byte
      // is read or sent (fail closed); the rest is reserved as it is sent.
      const chunkBytes = Math.max(1, Math.floor(this.tuning.reserveChunkBytes));
      const firstBytes = Math.min(length, chunkBytes);
      meter = new BudgetedBody(
        this.tuning.idleTimeoutMs,
        length,
        chunkBytes,
        (bytes) => this.reserveBounded(bytes),
      );
      let first: ByteReservation | null;
      try {
        first = await this.reserveBounded(firstBytes);
      } catch {
        body.destroy();
        this.logger.warn('Media fallback budget unavailable; request refused');
        res.setHeader('Retry-After', String(QUOTA_RETRY_AFTER_SECONDS));
        throw new ServiceUnavailableException(
          'Respaldo de medios no disponible',
        );
      }
      if (!first) {
        body.destroy();
        res.setHeader(
          'Retry-After',
          String(await this.exhaustedRetryAfter(firstBytes)),
        );
        throw new ServiceUnavailableException('Cupo de medios agotado');
      }
      meter.grant(first);
      if (res.destroyed) return;

      this.setObjectHeaders(res, object, verified, now);
      res.status(object.ContentRange ? 206 : 200);
      try {
        await pipeline(body, meter.start(), res);
      } catch {
        // Client abort, upstream error, idle cut or budget refusal after
        // headers: nothing can be reported in-band any more; cut the
        // response and make sure both sockets are released.
        abort.abort();
        if (!res.destroyed) res.destroy();
      }
    } finally {
      res.off('close', onClose);
      if (body && !body.destroyed) body.destroy();
      if (meter) {
        meter.destroy();
        // A chunk reservation still in flight is bounded by budgetTimeoutMs;
        // wait for it so a late grant is part of the refund below.
        await meter.settled();
        if (meter.last && meter.unsent > 0) {
          await this.refundBounded(meter.last, meter.unsent);
        }
      }
    }
  }

  /**
   * `budget.reserve` bounded by `budgetTimeoutMs` so a slow database cannot
   * hold the slot and the R2 socket. Prisma cannot cancel the statement, so
   * on timeout it is abandoned: the caller fails closed and, if it commits
   * later, the reservation is given back in full (best effort; a failed give
   * back only keeps the counter high, the conservative direction).
   */
  private reserveBounded(bytes: number): Promise<ByteReservation | null> {
    let attempt: Promise<ByteReservation | null>;
    try {
      attempt = this.budget.reserve(bytes, this.tuning.now());
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new BudgetBoundError(''),
      );
    }
    return within(attempt, this.tuning.budgetTimeoutMs, (late) => {
      void late.then(
        (reservation) =>
          reservation && reservation.bytes > 0
            ? this.refundBounded(reservation, reservation.bytes)
            : undefined,
        () => undefined,
      );
    });
  }

  /** `budget.refund` bounded by `budgetTimeoutMs`; never throws. */
  private async refundBounded(
    reservation: ByteReservation,
    unsent: number,
  ): Promise<void> {
    try {
      await within(
        this.budget.refund(reservation, unsent),
        this.tuning.budgetTimeoutMs,
      );
    } catch {
      this.logger.warn('Media fallback budget refund failed; counter kept');
    }
  }

  /**
   * The first chunk was refused. Only when what is left of the month cannot
   * hold it does the client wait for the next month; otherwise the room was
   * taken by streams in flight that may still give it back, so retry soon.
   */
  private async exhaustedRetryAfter(firstBytes: number): Promise<number> {
    let remaining: number | null = null;
    try {
      remaining = await within(
        this.budget.remaining(this.tuning.now()),
        this.tuning.budgetTimeoutMs,
      );
    } catch {
      remaining = null;
    }
    return remaining !== null && remaining < firstBytes
      ? secondsUntilNextUtcMonth(this.tuning.now())
      : QUOTA_RETRY_AFTER_SECONDS;
  }

  private async setUnsatisfiedRange(res: Response, verified: VerifiedRead) {
    const access = this.uploads.r2ReadAccess();
    try {
      const head = await access.client.send(
        new HeadObjectCommand({ Bucket: access.bucket, Key: verified.key }),
        { abortSignal: AbortSignal.timeout(this.tuning.firstByteTimeoutMs) },
      );
      if (typeof head.ContentLength === 'number') {
        res.setHeader('Content-Range', `bytes */${head.ContentLength}`);
      }
    } catch {
      // Optional header; the 416 itself is still correct.
    }
  }

  private upstreamError(error: unknown, aborted: boolean): HttpException {
    if (errorStatus(error) === 404 || errorName(error) === 'NoSuchKey') {
      return new NotFoundException('Medio no encontrado');
    }
    if (aborted) return new GatewayTimeoutException('Almacenamiento lento');
    return new BadGatewayException('Almacenamiento no disponible');
  }
}
