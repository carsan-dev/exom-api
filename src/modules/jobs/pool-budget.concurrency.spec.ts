import { assertTestDatabase } from '../../../scripts/test-database.cjs';
import { Logger } from '@nestjs/common';
import { Notification, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaService } from '../../prisma/prisma.service';
import { databasePoolConfig } from '../../prisma/pool-config';
import { JobsService, enqueueWork, WORK_CONCURRENCY } from './jobs.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsSchedulerService } from '../notifications/notifications-scheduler.service';
import { AutoAssignmentMaterializerService } from '../assignments/auto-assignment-materializer.service';
import { LastSetVideoPolicyService } from '../assignments/last-set-video-policy.service';

const sendMock = jest.fn<Promise<string>, [{ token: string }]>();
jest.mock('firebase-admin', () => ({ messaging: () => ({ send: sendMock }) }));
const url = process.env.TEST_DATABASE_URL;
const integration = url ? describe : describe.skip;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Production-shaped pool budget: the real pool config (default max 10) with a
 * short connect timeout. Worst case of one instance: WORK_CONCURRENCY slots,
 * three FCM items blocked in the provider call and one schedule item
 * reconciling the same clients.
 */
integration('Pool budget of durable work (FCM + schedule reconcile)', () => {
  const tag = `pool-budget-${process.pid}`;
  const sender = `${tag}-admin`;
  const clients = Array.from({ length: 6 }, (_, i) => `${tag}-client-${i}`);
  const fcmRecipients = clients.slice(0, WORK_CONCURRENCY - 1);
  const reconcileKey = `${tag}:reconcile`;
  let pool: Pool;
  let monitor: Pool;
  let db: PrismaClient;
  let isolated = false;
  let poolMax: number | undefined;

  beforeAll(async () => {
    const config = databasePoolConfig({
      DATABASE_URL: url,
      DATABASE_SSL_MODE: 'disable',
      DATABASE_POOL_CONNECTION_TIMEOUT_MS: '2000',
    });
    poolMax = config.max;
    pool = new Pool(config);
    monitor = new Pool({ connectionString: url, max: 1 });
    await assertTestDatabase(pool);
    await assertTestDatabase(monitor);
    isolated = true;
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    Object.assign(db, { postgresqlPool: pool });
    await db.user.create({
      data: {
        id: sender,
        firebase_uid: sender,
        email: `${sender}@example.test`,
        role: Role.SUPER_ADMIN,
      },
    });
    await db.user.createMany({
      data: clients.map((id) => ({
        id,
        firebase_uid: id,
        email: `${id}@example.test`,
        role: Role.CLIENT,
        fcm_token: `token-${id}`,
      })),
    });
  });

  afterAll(async () => {
    if (isolated) {
      const owners = [sender, ...clients];
      await db.notification.deleteMany({
        where: {
          OR: [{ sender_id: { in: owners } }, { recipient_id: { in: owners } }],
        },
      });
      await db.durableWork.deleteMany({
        where: {
          OR: [{ key: { startsWith: tag } }, { owner_id: { in: owners } }],
        },
      });
      await db.user.deleteMany({ where: { id: { in: owners } } });
    }
    await db?.$disconnect();
    if (pool && !pool.ended) await pool.end();
    await monitor?.end();
  });

  it('keeps FCM items and the schedule reconcile within the pool (no wait, no ambiguous retry)', async () => {
    expect(poolMax).toBe(10); // production default, not a test value
    const jobs = new JobsService(db as PrismaService);
    const notifications = new NotificationsService(db as PrismaService, jobs);
    notifications.onModuleInit();
    const scheduler = new NotificationsSchedulerService(
      db as PrismaService,
      notifications,
      new AutoAssignmentMaterializerService(
        db as PrismaService,
        new LastSetVideoPolicyService(db as PrismaService),
      ),
      jobs,
    );
    const now = new Date();
    const today = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    // Same call the NOTIFICATION_SCHEDULE handler makes for active clients.
    jobs.register('POOL_BUDGET_RECONCILE', () =>
      scheduler['reconcileDateForClients'](clients, today),
    );
    const created: Notification[] = [];
    for (const recipient of fcmRecipients)
      created.push(
        await db.notification.create({
          data: {
            sender_id: sender,
            recipient_id: recipient,
            title: 'pool budget',
            body: 'pool budget',
            // Exercises the authorization recheck inside the external effect.
            requires_client_role: true,
          },
        }),
      );
    await enqueueWork(db, reconcileKey, 'POOL_BUDGET_RECONCILE', {});

    const warnings: string[] = [];
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((message: unknown) => {
        warnings.push(String(message));
      });
    let peakInUse = 0;
    let peakWaiting = 0;
    const sample = () => {
      peakInUse = Math.max(peakInUse, pool.totalCount - pool.idleCount);
      // pg-pool also queues requests while a new connection is being opened;
      // only waiters of a full pool (no connection can be added) count here.
      if (pool.totalCount >= 10)
        peakWaiting = Math.max(peakWaiting, pool.waitingCount);
    };
    pool.on('acquire', sample);
    const sampler = setInterval(sample, 1);

    const allInside = gate();
    const release = gate();
    let inside = 0;
    sendMock.mockReset().mockImplementation(async ({ token }) => {
      if (++inside === fcmRecipients.length) allInside.release();
      await release.promise;
      return `accepted-${token}`;
    });
    try {
      const fcm = created.map((notification) => jobs.runKey(notification.id));
      // Every FCM item now holds its guard and its withLiveUsers transaction,
      // including FOR KEY SHARE on its recipient, during the provider call.
      await allInside.promise;
      const reconcile = jobs.runKey(reconcileKey);
      // Wait until reconcile transactions hold pool connections and block on
      // the recipients' rows (FOR UPDATE vs FOR KEY SHARE): a real interleaving.
      let blocked = 0;
      for (let i = 0; i < 500 && blocked < 2; i++) {
        const { rows } = await monitor.query<{ n: number }>(
          'SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()',
        );
        blocked = rows[0].n;
        if (blocked < 2) await sleep(10);
      }
      expect(blocked).toBeGreaterThanOrEqual(2);
      release.release();
      const outcomes = await Promise.allSettled([...fcm, reconcile]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(
        Array(outcomes.length).fill('fulfilled'),
      );
    } finally {
      release.release();
      clearInterval(sampler);
      pool.removeListener('acquire', sample);
      warn.mockRestore();
    }

    // Saturation shows up as pool waiters and RETRY/FAILED warnings (with
    // their diagnostic code); one object so a failure prints all of them.
    expect({ peakInUse, peakWaiting, warnings }).toEqual({
      peakInUse: expect.any(Number) as number,
      peakWaiting: 0,
      warnings: [],
    });
    // 3 FCM x (guard + tx) + schedule guard + 2 reconcile transactions.
    expect(peakInUse).toBeLessThanOrEqual(9);
    expect(sendMock).toHaveBeenCalledTimes(fcmRecipients.length);
    for (const notification of created) {
      expect(
        await db.notification.findUniqueOrThrow({
          where: { id: notification.id },
        }),
      ).toMatchObject({
        status: 'SENT',
        provider_message_id: `accepted-token-${notification.recipient_id}`,
      });
      expect(
        await db.durableWork.findUniqueOrThrow({
          where: { key: notification.id },
        }),
      ).toMatchObject({ status: 'DONE', attempts: 1 });
    }
    expect(
      await db.durableWork.findUniqueOrThrow({ where: { key: reconcileKey } }),
    ).toMatchObject({ status: 'DONE', attempts: 1 });
  }, 60_000);

  it('keeps SENT when the live-users transaction fails after provider acceptance (no duplicate push)', async () => {
    const jobs = new JobsService(db as PrismaService);
    const notifications = new NotificationsService(db as PrismaService, jobs);
    notifications.onModuleInit();
    const notification = await db.notification.create({
      data: {
        sender_id: sender,
        recipient_id: clients[5],
        title: 'accepted then tx lost',
        body: 'accepted then tx lost',
      },
    });
    // Deterministic transaction failure after the effect: the callback of the
    // live-users transaction (guard + effect) runs for real, then fails once the
    // provider has accepted, so PostgreSQL rolls the transaction back exactly as
    // a failed or expired commit would. The connection stays healthy.
    sendMock.mockReset().mockResolvedValue('accepted-then-tx-lost');
    const realTransaction = db.$transaction.bind(db) as (
      callback: (tx: unknown) => Promise<unknown>,
      options?: unknown,
    ) => Promise<unknown>;
    const transaction = jest.spyOn(db, '$transaction').mockImplementation(((
      callback: (tx: unknown) => Promise<unknown>,
      options?: unknown,
    ) =>
      realTransaction(async (tx) => {
        const sent = sendMock.mock.calls.length;
        const result = await callback(tx);
        if (sendMock.mock.calls.length > sent) throw new Error('commit-failed');
        return result;
      }, options)) as never);
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      await jobs.runKey(notification.id);
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(
        await db.notification.findUniqueOrThrow({
          where: { id: notification.id },
        }),
      ).toMatchObject({
        status: 'SENT',
        provider_message_id: 'accepted-then-tx-lost',
      });
      // Retry: the work item is due again but the notification is already SENT.
      await db.durableWork.update({
        where: { key: notification.id },
        data: { next_attempt_at: new Date(0), lease_until: null },
      });
      sendMock.mockReset();
      await jobs.runKey(notification.id);
      expect(sendMock).not.toHaveBeenCalled();
      expect(
        await db.durableWork.findUniqueOrThrow({
          where: { key: notification.id },
        }),
      ).toMatchObject({ status: 'DONE' });
    } finally {
      transaction.mockRestore();
      error.mockRestore();
      warn.mockRestore();
    }
  }, 60_000);
});
