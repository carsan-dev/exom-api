import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';

/** 1.5 GiB per natural UTC month unless MEDIA_FALLBACK_MAX_BYTES_PER_MONTH. */
export const DEFAULT_MEDIA_FALLBACK_MAX_BYTES_PER_MONTH = 1_610_612_736;

/** Natural UTC month key, `YYYY-MM`. */
export function utcMonthKey(nowMs: number): string {
  const date = new Date(nowMs);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Whole seconds until 00:00:00 UTC of the next month (at least 1). */
export function secondsUntilNextUtcMonth(nowMs: number): number {
  const date = new Date(nowMs);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

export interface ByteReservation {
  month: string;
  bytes: number;
}

function parseCap(value: string | undefined): number {
  if (value === undefined || value.trim() === '')
    return DEFAULT_MEDIA_FALLBACK_MAX_BYTES_PER_MONTH;
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  // An unparsable value fails closed (no budget) instead of silently using
  // the default, which could exceed what the operator meant to allow.
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) ? parsed : 0;
}

/**
 * Persisted monthly byte budget (MF-API-12). A reservation is one atomic
 * statement: the row lock taken by ON CONFLICT serialises concurrent
 * reservations and the WHERE is re-evaluated on the latest row, so the sum
 * can never exceed the cap. No read-modify-write.
 */
@Injectable()
export class MediaFallbackBudget {
  private readonly logger = new Logger(MediaFallbackBudget.name);
  readonly capBytes: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.capBytes = parseCap(
      config.get<string>('MEDIA_FALLBACK_MAX_BYTES_PER_MONTH'),
    );
  }

  /**
   * Reserve `bytes` in the month of `nowMs`. Returns null when the budget has
   * no room. Database failures propagate so the caller fails closed.
   */
  async reserve(bytes: number, nowMs: number): Promise<ByteReservation | null> {
    const month = utcMonthKey(nowMs);
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
    if (bytes === 0) return { month, bytes: 0 };
    if (bytes > this.capBytes) return null;
    const amount = BigInt(bytes);
    const cap = BigInt(this.capBytes);
    const rows = await this.prisma.$queryRaw<Array<{ bytes: bigint }>>`
      INSERT INTO "media_fallback_usage" ("month", "bytes", "updated_at")
      SELECT ${month}::varchar(7), ${amount}::bigint, CURRENT_TIMESTAMP
      WHERE ${amount}::bigint <= ${cap}::bigint
      ON CONFLICT ("month") DO UPDATE
        SET "bytes" = "media_fallback_usage"."bytes" + EXCLUDED."bytes",
            "updated_at" = CURRENT_TIMESTAMP
        WHERE "media_fallback_usage"."bytes" + EXCLUDED."bytes" <= ${cap}::bigint
      RETURNING "bytes"`;
    return rows.length === 1 ? { month, bytes } : null;
  }

  /**
   * Bytes still free in the month of `nowMs`. Read-only and advisory: it only
   * picks the Retry-After of a refusal; admission is decided by `reserve`.
   */
  async remaining(nowMs: number): Promise<number> {
    const month = utcMonthKey(nowMs);
    const rows = await this.prisma.$queryRaw<Array<{ bytes: bigint }>>`
      SELECT "bytes" FROM "media_fallback_usage"
      WHERE "month" = ${month}::varchar(7)`;
    const used = rows.length === 1 ? Number(rows[0].bytes) : 0;
    return Math.max(0, this.capBytes - used);
  }

  /**
   * Give back bytes that were reserved but not sent (client abort or upstream
   * error). Best effort: a failure keeps the counter higher, which is the
   * conservative direction. Clamped at 0.
   */
  async refund(reservation: ByteReservation, unsentBytes: number) {
    const amount = Math.min(unsentBytes, reservation.bytes);
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    try {
      await this.prisma.$executeRaw`
        UPDATE "media_fallback_usage"
        SET "bytes" = GREATEST("bytes" - ${BigInt(amount)}::bigint, 0),
            "updated_at" = CURRENT_TIMESTAMP
        WHERE "month" = ${reservation.month}::varchar(7)`;
    } catch {
      this.logger.warn('Media fallback budget refund failed; counter kept');
    }
  }
}
