import { assertTestDatabase } from '../../../scripts/test-database.cjs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import type { PrismaService } from '../../prisma/prisma.service';
import { MediaFallbackBudget, utcMonthKey } from './media-fallback-budget';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
suite('MF-API-12 media fallback budget on PostgreSQL', () => {
  // Far-future months owned by this run only; removed in afterAll.
  const year = 9000 + (process.pid % 900);
  const at = (month: number) => Date.UTC(year, month, 15);
  const months = [0, 1, 2, 3, 4].map((m) => utcMonthKey(at(m)));
  let pools: Pool[];
  let clients: PrismaClient[];

  const budget = (client: PrismaClient, cap: number) =>
    new MediaFallbackBudget(
      client as unknown as PrismaService,
      {
        get: () => String(cap),
      } as unknown as ConfigService,
    );

  const usage = async (month: string) => {
    const rows = await pools[0].query<{ bytes: string }>(
      'SELECT bytes::text FROM media_fallback_usage WHERE month = $1',
      [month],
    );
    return rows.rows.length ? Number(rows.rows[0].bytes) : null;
  };

  beforeAll(async () => {
    pools = [0, 1, 2].map(
      (n) =>
        new Pool({
          connectionString: url,
          application_name: `mf-budget-${process.pid}-${n}`,
          max: 10,
        }),
    );
    await assertTestDatabase(pools[0]);
    clients = pools.map(
      (pool) => new PrismaClient({ adapter: new PrismaPg(pool) }),
    );
    await pools[0].query(
      'DELETE FROM media_fallback_usage WHERE month = ANY($1)',
      [months],
    );
  });

  afterAll(async () => {
    await pools?.[0]
      .query('DELETE FROM media_fallback_usage WHERE month = ANY($1)', [months])
      .catch(() => undefined);
    await Promise.all((clients ?? []).map((client) => client.$disconnect()));
    await Promise.all((pools ?? []).map((pool) => pool.end()));
  });

  it('never exceeds the cap with simultaneous first reservations of a month', async () => {
    const budgets = clients.map((client) => budget(client, 1000));
    const results = await Promise.all(
      Array.from({ length: 45 }, (_, n) =>
        budgets[n % budgets.length].reserve(100, at(0)),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await usage(months[0])).toBe(1000);
  });

  it('admits exactly the reservations that fit near the limit', async () => {
    await pools[0].query(
      'INSERT INTO media_fallback_usage (month, bytes) VALUES ($1, 900)',
      [months[1]],
    );
    const budgets = clients.map((client) => budget(client, 1000));
    const sizes = Array.from({ length: 60 }, (_, n) => 1 + ((n * 7) % 37));
    const results = await Promise.all(
      sizes.map((size, n) => budgets[n % budgets.length].reserve(size, at(1))),
    );
    const admitted = results.reduce((sum, r) => sum + (r?.bytes ?? 0), 0);
    const final = await usage(months[1]);
    expect(final).toBe(900 + admitted);
    expect(final).toBeLessThanOrEqual(1000);
    // Saturated: the smallest refused request no longer fits.
    const smallestRefused = Math.min(
      ...sizes.filter((_, n) => results[n] === null),
    );
    expect(final! + smallestRefused).toBeGreaterThan(1000);
  });

  it('keeps refunds atomic and clamped at zero while reservations race', async () => {
    const budgets = clients.map((client) => budget(client, 1000));
    const first = await budgets[0].reserve(400, at(2));
    expect(first).toEqual({ month: months[2], bytes: 400 });
    await Promise.all([
      ...Array.from({ length: 10 }, (_, n) =>
        budgets[n % 3].refund(first!, 400),
      ),
      ...Array.from({ length: 10 }, (_, n) =>
        budgets[n % 3].reserve(50, at(2)),
      ),
    ]);
    const final = await usage(months[2]);
    expect(final).toBeGreaterThanOrEqual(0);
    expect(final).toBeLessThanOrEqual(1000);
    // Explicit clamp: an oversized refund cannot push the counter negative.
    await pools[0].query(
      'UPDATE media_fallback_usage SET bytes = 10 WHERE month = $1',
      [months[2]],
    );
    await budgets[1].refund({ month: months[2], bytes: 400 }, 400);
    expect(await usage(months[2])).toBe(0);
  });

  it('MF-D15: streams reserving chunk by chunk never exceed the cap together', async () => {
    const budgets = clients.map((client) => budget(client, 1000));
    // 12 concurrent "streams" of 400 bytes each (4800 > cap), reserving 64
    // bytes at a time like the service does. A third of them are cut 10
    // bytes into their last chunk and give back the unsent part of it.
    const stream = async (n: number) => {
      const b = budgets[n % budgets.length];
      let reservedTotal = 0;
      let last: { month: string; bytes: number } | null = null;
      while (reservedTotal < 400) {
        const r = await b.reserve(Math.min(64, 400 - reservedTotal), at(4));
        if (!r) break;
        last = r;
        reservedTotal += r.bytes;
      }
      const unsent = last && n % 3 === 0 ? last.bytes - 10 : 0;
      if (last && unsent > 0) await b.refund(last, unsent);
      return reservedTotal - Math.max(0, unsent);
    };
    const sent = await Promise.all(
      Array.from({ length: 12 }, (_, n) => stream(n)),
    );
    const final = await usage(months[4]);
    expect(final).toBeLessThanOrEqual(1000);
    expect(final).toBe(sent.reduce((a, b) => a + b, 0));
    expect(await budgets[0].remaining(at(4))).toBe(1000 - final!);
  });

  it('starts each natural UTC month from zero', async () => {
    const b = budget(clients[0], 1000);
    expect(await b.reserve(1000, at(0))).toBeNull(); // month 0 is full
    expect(await b.reserve(1000, at(3))).toEqual({
      month: months[3],
      bytes: 1000,
    });
    expect(await usage(months[3])).toBe(1000);
  });

  it('enforces the table constraints', async () => {
    await expect(
      pools[0].query(
        'INSERT INTO media_fallback_usage (month, bytes) VALUES ($1, 0)',
        [`${year}-13`],
      ),
    ).rejects.toThrow(/media_fallback_usage_month_check/);
    await expect(
      pools[0].query(
        'UPDATE media_fallback_usage SET bytes = -1 WHERE month = $1',
        [months[3]],
      ),
    ).rejects.toThrow(/media_fallback_usage_bytes_check/);
  });
});
