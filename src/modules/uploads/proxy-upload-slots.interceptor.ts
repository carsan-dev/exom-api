import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { Observable, finalize } from 'rxjs';
import { StreamSlots } from '../media-fallback/media-fallback-limits';

/** Free instance: 512 MB RAM, ephemeral disk, small database pool. */
export const DEFAULT_MAX_PROXY_UPLOADS = 3;
/** A proxied upload holds its slot for seconds to minutes. */
export const PROXY_UPLOAD_RETRY_AFTER_SECONDS = 10;

/**
 * Largest legitimate body: multer's 250 MiB file limit plus 1 MiB for the
 * multipart framing (boundaries and part headers take well under 1 KiB for
 * the single `file` field). Anything larger fails multer anyway.
 */
export const PROXY_UPLOAD_DRAIN_LIMIT_BYTES = 251 * 1024 * 1024;
/**
 * Rejected requests whose body may be read and discarded at the same time.
 * A drain costs no disk and only a stream buffer, but each one ingests up to
 * the limit above for nothing. 4 covers a burst of legitimate retries against
 * the default cap of 3 uploads (they get a readable 503 and Retry-After);
 * beyond that the socket is cut without reading, so a flood of oversized or
 * endless bodies cannot keep the instance busy.
 */
export const PROXY_UPLOAD_MAX_DRAINS = 4;

/** Declared `Content-Length`, or undefined when absent or not a number. */
function declaredLength(req: Request): number | undefined {
  const value = req.headers['content-length'];
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Read and discard the body of a rejected request, without disk or buffering,
 * so the client receives the 503 instead of a connection reset (Node closes
 * a socket that still has unread request bytes). A body beyond `limitBytes`
 * cannot be a valid upload: the socket is destroyed instead of read forever.
 * Settles on end, client abort, error or that cut-off.
 */
export function discardRequestBody(
  req: Pick<Request, 'readableEnded' | 'destroyed' | 'on' | 'resume'> & {
    destroy(): unknown;
  },
  limitBytes = PROXY_UPLOAD_DRAIN_LIMIT_BYTES,
): Promise<void> {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > limitBytes) {
        req.destroy();
        resolve();
      }
    });
    req.on('end', () => resolve());
    req.on('close', () => resolve());
    req.on('error', () => resolve());
    req.resume();
  });
}

/** `MEDIA_FALLBACK_MAX_PROXY_UPLOADS`: positive integer, else the default. */
export function maxProxyUploads(value: string | undefined): number {
  if (value === undefined || !/^\s*\d+\s*$/.test(value))
    return DEFAULT_MAX_PROXY_UPLOADS;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_PROXY_UPLOADS;
}

/**
 * Per-instance cap of concurrent proxied uploads (MF-UP-2, MF-R2).
 *
 * Each admitted request may write up to 250 MB to the ephemeral disk and then
 * pins database connections for the whole `UploadPart` (transfer lock). The
 * cap therefore has to run before multer reads the body: list this
 * interceptor BEFORE `FileInterceptor` in `@UseInterceptors`. Guards (auth)
 * still run first. A rejected request never reaches multer or the session:
 * no temp file is created; its body is discarded in memory before the 503,
 * unless it declares more than any valid upload or too many rejected bodies
 * are already draining: then the socket is cut without reading.
 *
 * The slot is released when the inner pipeline settles: success, service
 * error, multer error (including client abort, which multer turns into an
 * error after removing its partial file) or unsubscription. The controller
 * deletes its temp file before that point.
 *
 * Independent of `MEDIA_FALLBACK_ENABLED`: it protects the instance on an
 * endpoint that already exists, whether or not clients use it as fallback.
 */
@Injectable()
export class ProxyUploadSlotsInterceptor implements NestInterceptor {
  readonly max: number;
  private readonly slots: StreamSlots;
  private readonly drains = new StreamSlots(PROXY_UPLOAD_MAX_DRAINS);

  constructor(config: ConfigService) {
    this.max = maxProxyUploads(
      config.get<string>('MEDIA_FALLBACK_MAX_PROXY_UPLOADS'),
    );
    this.slots = new StreamSlots(this.max);
  }

  get active(): number {
    return this.slots.active;
  }

  /** Rejected requests whose body is being discarded right now. */
  get draining(): number {
    return this.drains.active;
  }

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const release = this.slots.tryAcquire();
    if (!release) {
      const http = context.switchToHttp();
      const req = http.getRequest<Request>();
      const declared = declaredLength(req);
      const drained =
        declared !== undefined && declared > PROXY_UPLOAD_DRAIN_LIMIT_BYTES
          ? null
          : this.drains.tryAcquire();
      if (!drained) {
        // Not worth reading: cut now. The client sees a reset, not the 503.
        req.destroy();
      } else {
        try {
          await discardRequestBody(req);
        } finally {
          drained();
        }
      }
      http
        .getResponse<Response>()
        .setHeader('Retry-After', String(PROXY_UPLOAD_RETRY_AFTER_SECONDS));
      throw new ServiceUnavailableException({
        code: 'UPLOAD_PROXY_BUSY',
        message: 'Demasiadas subidas en curso; reintenta más tarde',
      });
    }
    try {
      return next.handle().pipe(finalize(release));
    } catch (error) {
      release();
      throw error;
    }
  }
}
