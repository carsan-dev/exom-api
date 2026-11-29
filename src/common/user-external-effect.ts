import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// Serialize external requests with client deletion. All IDs are locked in the
// same order as deletion; the callback must not open another User write TX.
// The effect receives that transaction: its reads/writes should use it instead
// of the pool, so the effect never waits for a second connection while this
// one (and its locks) stays pinned during the external request.
export function withLiveUsers<T>(
  prisma: PrismaService,
  ids: string[],
  effect: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await lockLiveUsers(tx, ids);
      return effect(tx);
    },
    { timeout: 300000 },
  );
}

// The user locks of withLiveUsers, for a transaction that the caller already
// owns (one connection instead of nesting a second transaction). Take them
// before any other lock of that transaction: users first, as client deletion.
export async function lockLiveUsers(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ids: string[],
): Promise<void> {
  for (const id of [...new Set(ids)].sort()) {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM users WHERE id = ${id} FOR KEY SHARE`;
    if (!rows.length)
      throw new NotFoundException('La cuenta ya no está disponible');
  }
}
