import { expect } from '@jest/globals';
import { Readable, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ByteReservation } from './media-fallback-budget';
import { BudgetedBody } from './media-fallback.service';

const KIB = 1024;
const PIECE = 64 * KIB;

/** Source of `count` pieces of 64 KiB (sizes deliberately not chunk-aligned). */
function source(count: number): Readable {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= count) {
        this.push(null);
        return;
      }
      sent += 1;
      this.push(Buffer.alloc(PIECE, 1));
    },
  });
}

interface Run {
  meter: BudgetedBody;
  asked: number[];
  out: number;
  /** Bytes out minus bytes reserved, worst case seen at any write. */
  maxOverdraft: number;
  error: unknown;
}

async function run(
  pieces: number,
  declaredLength: number,
  chunkBytes: number,
  reserve: (bytes: number, call: number) => Promise<ByteReservation | null>,
): Promise<Run> {
  const asked: number[] = [];
  const result: Run = {
    meter: new BudgetedBody(60_000, declaredLength, chunkBytes, (bytes) => {
      asked.push(bytes);
      return reserve(bytes, asked.length);
    }),
    asked,
    out: 0,
    maxOverdraft: Number.NEGATIVE_INFINITY,
    error: undefined,
  };
  const first = Math.min(declaredLength, chunkBytes);
  result.meter.grant({ month: '2026-11', bytes: first });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      result.out += chunk.length;
      result.maxOverdraft = Math.max(
        result.maxOverdraft,
        result.out - result.meter.reserved,
      );
      callback();
    },
  });
  try {
    await pipeline(source(pieces), result.meter.start(), sink);
  } catch (error) {
    result.error = error;
  }
  result.meter.destroy();
  await result.meter.settled();
  return result;
}

const grant = (bytes: number) =>
  Promise.resolve<ByteReservation | null>({ month: '2026-11', bytes });

describe('BudgetedBody (MF-D15 chunked reservation)', () => {
  it('reserves chunk by chunk, never letting out an unreserved byte', async () => {
    const r = await run(10, 10 * PIECE, 100 * KIB, grant);
    expect(r.error).toBeUndefined();
    expect(r.out).toBe(640 * KIB);
    // First 100 KiB granted up front; then 5 × 100 KiB and the 40 KiB tail.
    expect(r.asked).toEqual([
      100 * KIB,
      100 * KIB,
      100 * KIB,
      100 * KIB,
      100 * KIB,
      40 * KIB,
    ]);
    expect(r.maxOverdraft).toBeLessThanOrEqual(0);
    expect(r.meter.unsent).toBe(0);
  });

  it('stops exactly at the reserved bytes when a chunk is refused', async () => {
    const r = await run(10, 10 * PIECE, 100 * KIB, (bytes, call) =>
      call >= 3 ? Promise.resolve(null) : grant(bytes),
    );
    expect(r.error).toBeInstanceOf(Error);
    expect(r.out).toBe(300 * KIB);
    expect(r.meter.reserved).toBe(300 * KIB);
    expect(r.maxOverdraft).toBeLessThanOrEqual(0);
    expect(r.meter.unsent).toBe(0);
  });

  it('treats a failing budget statement as a refusal', async () => {
    const r = await run(10, 10 * PIECE, 100 * KIB, () =>
      Promise.reject(new Error('db down')),
    );
    expect(r.error).toBeInstanceOf(Error);
    expect(r.out).toBe(100 * KIB);
    expect(r.maxOverdraft).toBeLessThanOrEqual(0);
  });

  it('never forwards bytes beyond the declared length', async () => {
    // R2 declares 3 pieces but sends 10.
    const r = await run(10, 3 * PIECE, 100 * KIB, grant);
    expect(r.error).toBeInstanceOf(Error);
    expect(r.out).toBe(3 * PIECE);
    expect(r.meter.reserved).toBe(3 * PIECE);
  });

  it('records a grant that lands after the stream was destroyed, for refund', async () => {
    let land!: () => void;
    const meter = new BudgetedBody(60_000, 10 * PIECE, PIECE, (bytes) => {
      return new Promise<ByteReservation | null>((resolve) => {
        land = () => resolve({ month: '2026-11', bytes });
      });
    });
    meter.grant({ month: '2026-11', bytes: PIECE });
    const sink = new Writable({ write: (_c, _e, cb) => cb() });
    const flow = pipeline(source(10), meter.start(), sink).catch(
      () => undefined,
    );
    while (!land) await new Promise((resolve) => setImmediate(resolve));
    meter.destroy();
    await flow;
    const settled = meter.settled();
    land();
    await settled;
    expect(meter.reserved).toBe(2 * PIECE);
    expect(meter.unsent).toBe(PIECE);
    expect(meter.last).toEqual({ month: '2026-11', bytes: PIECE });
  });
});
