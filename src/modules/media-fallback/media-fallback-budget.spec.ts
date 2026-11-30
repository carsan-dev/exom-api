import { expect } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_MEDIA_FALLBACK_MAX_BYTES_PER_MONTH,
  MediaFallbackBudget,
  secondsUntilNextUtcMonth,
  utcMonthKey,
} from './media-fallback-budget';

function sqlOf(call: unknown[]): string {
  return (call[0] as TemplateStringsArray).join('?');
}

function budgetWith(cap: string | undefined) {
  const prisma = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const config = {
    get: (key: string) =>
      key === 'MEDIA_FALLBACK_MAX_BYTES_PER_MONTH' ? cap : undefined,
  } as unknown as ConfigService;
  return {
    prisma,
    budget: new MediaFallbackBudget(prisma as unknown as PrismaService, config),
  };
}

describe('MediaFallbackBudget logic (MF-API-12)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses natural UTC months and counts down to the next one', () => {
    expect(utcMonthKey(Date.UTC(2026, 10, 30, 23, 59, 59))).toBe('2026-11');
    expect(utcMonthKey(Date.UTC(2026, 11, 1, 0, 0, 0))).toBe('2026-12');
    expect(utcMonthKey(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).toBe(
      '2026-12',
    );
    expect(utcMonthKey(Date.UTC(2027, 0, 1))).toBe('2027-01');
    expect(secondsUntilNextUtcMonth(Date.UTC(2026, 11, 31, 23, 59, 0))).toBe(
      60,
    );
    expect(
      secondsUntilNextUtcMonth(Date.UTC(2026, 10, 30, 23, 59, 59, 500)),
    ).toBe(1);
    expect(secondsUntilNextUtcMonth(Date.UTC(2026, 1, 1))).toBe(28 * 86400);
  });

  it('defaults to 1.5 GiB and fails closed on an unparsable cap', () => {
    expect(DEFAULT_MEDIA_FALLBACK_MAX_BYTES_PER_MONTH).toBe(1610612736);
    expect(budgetWith(undefined).budget.capBytes).toBe(1610612736);
    expect(budgetWith('').budget.capBytes).toBe(1610612736);
    expect(budgetWith('1048576').budget.capBytes).toBe(1048576);
    expect(budgetWith('1.5GB').budget.capBytes).toBe(0);
    expect(budgetWith('-1').budget.capBytes).toBe(0);
  });

  it('reserves with one atomic conditional upsert keyed by month', async () => {
    const { prisma, budget } = budgetWith('1000');
    prisma.$queryRaw.mockResolvedValue([{ bytes: 600n }]);
    await expect(budget.reserve(600, Date.UTC(2026, 10, 15))).resolves.toEqual({
      month: '2026-11',
      bytes: 600,
    });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const call = prisma.$queryRaw.mock.calls[0] as unknown[];
    const sql = sqlOf(call);
    expect(sql).toContain('INSERT INTO "media_fallback_usage"');
    expect(sql).toContain('ON CONFLICT ("month") DO UPDATE');
    expect(sql).toContain(
      'WHERE "media_fallback_usage"."bytes" + EXCLUDED."bytes" <= ?::bigint',
    );
    expect(sql).toContain('RETURNING "bytes"');
    expect(call.slice(1)).toEqual(['2026-11', 600n, 600n, 1000n, 1000n]);
  });

  it('returns null when the statement updates nothing (cap reached)', async () => {
    const { prisma, budget } = budgetWith('1000');
    prisma.$queryRaw.mockResolvedValue([]);
    await expect(budget.reserve(500, Date.now())).resolves.toBeNull();
  });

  it('refuses requests larger than the cap or invalid without touching the DB', async () => {
    const { prisma, budget } = budgetWith('1000');
    await expect(budget.reserve(1001, Date.now())).resolves.toBeNull();
    await expect(budget.reserve(-1, Date.now())).resolves.toBeNull();
    await expect(budget.reserve(1.5, Date.now())).resolves.toBeNull();
    await expect(budget.reserve(0, Date.UTC(2026, 0, 2))).resolves.toEqual({
      month: '2026-01',
      bytes: 0,
    });
    const zero = budgetWith('0');
    await expect(zero.budget.reserve(1, Date.now())).resolves.toBeNull();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(zero.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('propagates database errors so the caller fails closed', async () => {
    const { prisma, budget } = budgetWith('1000');
    prisma.$queryRaw.mockRejectedValue(new Error('connection refused'));
    await expect(budget.reserve(10, Date.now())).rejects.toThrow(
      'connection refused',
    );
  });

  it('reports the room left in the month, read-only and never negative', async () => {
    const { prisma, budget } = budgetWith('1000');
    prisma.$queryRaw.mockResolvedValueOnce([{ bytes: 700n }]);
    await expect(budget.remaining(Date.UTC(2026, 10, 15))).resolves.toBe(300);
    const call = prisma.$queryRaw.mock.calls[0] as unknown[];
    expect(sqlOf(call)).toMatch(
      /^\s*SELECT "bytes" FROM "media_fallback_usage"/,
    );
    expect(call.slice(1)).toEqual(['2026-11']);
    prisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(budget.remaining(Date.now())).resolves.toBe(1000);
    prisma.$queryRaw.mockResolvedValueOnce([{ bytes: 5000n }]);
    await expect(budget.remaining(Date.now())).resolves.toBe(0);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('refunds unsent bytes of the reservation month, clamped at zero', async () => {
    const { prisma, budget } = budgetWith('1000');
    await budget.refund({ month: '2026-11', bytes: 600 }, 250);
    const call = prisma.$executeRaw.mock.calls[0] as unknown[];
    expect(sqlOf(call)).toContain('GREATEST("bytes" - ?::bigint, 0)');
    expect(call.slice(1)).toEqual([250n, '2026-11']);
    // Never more than what was reserved, nothing for 0 or negatives.
    await budget.refund({ month: '2026-11', bytes: 600 }, 900);
    expect((prisma.$executeRaw.mock.calls[1] as unknown[])[1]).toBe(600n);
    await budget.refund({ month: '2026-11', bytes: 600 }, 0);
    await budget.refund({ month: '2026-11', bytes: 600 }, -5);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it('swallows refund failures (conservative) without leaking details', async () => {
    const { prisma, budget } = budgetWith('1000');
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    prisma.$executeRaw.mockRejectedValue(new Error('db secret detail'));
    await expect(
      budget.refund({ month: '2026-11', bytes: 600 }, 100),
    ).resolves.toBeUndefined();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});
