import { assertTestDatabase } from '../../../scripts/test-database.cjs';
import { ConfigService } from '@nestjs/config';
import { ManagedUploadStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from './uploads.service';

/**
 * MF-UP-1 / MF-D13: the upload fallback re-sends the bytes of an existing
 * session through `POST /uploads/sessions/:id/file` after a direct PUT that
 * reached R2 partially or completely. Real PostgreSQL for the receipts and an
 * explicit in-memory S3 that keeps part bytes and ETags, so a stale part or a
 * stale ETag would publish the wrong object.
 */
interface RemoteUpload {
  uploadId: string;
  contentType: string;
  parts: Map<number, Buffer>;
  aborted: boolean;
}

const url = process.env.TEST_DATABASE_URL;
(url ? describe : describe.skip)(
  'MF-UP-1 proxy fallback over a direct PUT with real PostgreSQL and simulated R2',
  () => {
    let pool: Pool, db: PrismaClient, uploads: UploadsService;
    const owners: string[] = [];
    const temps: string[] = [];
    // Pending multipart uploads by key, and published objects by key.
    const pending = new Map<string, RemoteUpload>();
    const objects = new Map<string, { body: Buffer; contentType: string }>();
    const calls: string[] = [];
    const originalSendDescriptor = Object.getOwnPropertyDescriptor(
      S3Client.prototype,
      'send',
    );
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
      'base64',
    );
    const etag = (body: Buffer) =>
      `"${createHash('md5').update(body).digest('hex')}"`;
    const missing = (name: string) =>
      Object.assign(new Error(name), {
        name,
        $metadata: { httpStatusCode: 404 },
      });
    async function bytesOf(body: unknown): Promise<Buffer> {
      if (Buffer.isBuffer(body)) return body;
      if (body instanceof Readable) {
        const chunks: Buffer[] = [];
        // fs.createReadStream without encoding yields Buffer chunks.
        for await (const chunk of body as AsyncIterable<Buffer>)
          chunks.push(chunk);
        return Buffer.concat(chunks);
      }
      throw Error('UNEXPECTED_BODY');
    }

    async function simulate(command: unknown): Promise<unknown> {
      if (!(command instanceof Object)) throw Error('INVALID_COMMAND');
      calls.push(command.constructor.name);
      if (command instanceof CreateMultipartUploadCommand) {
        const uploadId = randomUUID();
        pending.set(command.input.Key!, {
          uploadId,
          contentType: command.input.ContentType ?? '',
          parts: new Map(),
          aborted: false,
        });
        return { $metadata: {}, UploadId: uploadId };
      }
      if (command instanceof ListMultipartUploadsCommand) {
        return {
          $metadata: {},
          Uploads: [...pending.entries()]
            .filter(([key, u]) => key === command.input.Prefix && !u.aborted)
            .map(([Key, u]) => ({ Key, UploadId: u.uploadId })),
        };
      }
      if (command instanceof HeadObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw missing('NotFound');
        return {
          $metadata: {},
          ContentLength: object.body.length,
          ContentType: object.contentType,
        };
      }
      if (command instanceof GetObjectCommand) {
        const object = objects.get(command.input.Key!);
        if (!object) throw missing('NoSuchKey');
        const range = /^bytes=(\d+)-(\d+)$/.exec(command.input.Range ?? '');
        const body = range
          ? object.body.subarray(Number(range[1]), Number(range[2]) + 1)
          : object.body;
        return {
          $metadata: {},
          Body: { transformToByteArray: () => Promise.resolve(body) },
        };
      }
      if (
        command instanceof UploadPartCommand ||
        command instanceof ListPartsCommand ||
        command instanceof CompleteMultipartUploadCommand ||
        command instanceof AbortMultipartUploadCommand
      ) {
        const upload = pending.get(command.input.Key!);
        if (
          !upload ||
          upload.aborted ||
          upload.uploadId !== command.input.UploadId
        )
          throw missing('NoSuchUpload');
        if (command instanceof AbortMultipartUploadCommand) {
          upload.aborted = true;
          return { $metadata: {} };
        }
        if (command instanceof UploadPartCommand) {
          // Same part number: the new bytes replace the previous part.
          const body = await bytesOf(command.input.Body);
          if (body.length !== command.input.ContentLength)
            throw Error('CONTENT_LENGTH_MISMATCH');
          upload.parts.set(command.input.PartNumber!, body);
          return { $metadata: {}, ETag: etag(body) };
        }
        if (command instanceof ListPartsCommand) {
          return {
            $metadata: {},
            Parts: [...upload.parts.entries()].map(([PartNumber, body]) => ({
              PartNumber,
              ETag: etag(body),
              Size: body.length,
            })),
          };
        }
        const requested = command.input.MultipartUpload?.Parts ?? [];
        const assembled = requested.map((part) => {
          const body = upload.parts.get(part.PartNumber!);
          // R2/S3 reject a completion whose ETag is not the current part.
          if (!body || etag(body) !== part.ETag) throw Error('InvalidPart');
          return body;
        });
        objects.set(command.input.Key!, {
          body: Buffer.concat(assembled),
          contentType: upload.contentType,
        });
        pending.delete(command.input.Key!);
        return { $metadata: {}, ETag: '"multipart"' };
      }
      throw Error('UNEXPECTED_REMOTE_COMMAND');
    }

    async function owner(): Promise<string> {
      const id = randomUUID();
      owners.push(id);
      await db.user.create({
        data: {
          id,
          email: `${id}@example.test`,
          firebase_uid: id,
          role: Role.CLIENT,
        },
      });
      return id;
    }

    function tempFile(body: Buffer): string {
      const file = path.join(os.tmpdir(), `exom-mf-up-1-${randomUUID()}`);
      fs.writeFileSync(file, body);
      temps.push(file);
      return file;
    }

    /** A session whose PUT URL was issued (multipart created, part 1 open). */
    async function directSession(ownerId: string) {
      const session = await uploads.createSession(ownerId, Role.CLIENT, {
        purpose: 'AVATAR',
        mimeType: 'image/png',
        bytes: png.length,
        clientOperationId: `avatar:${randomUUID()}`,
      });
      expect(session).toMatchObject({ transport: 'direct' });
      const receipt = await db.uploadTransfer.findUniqueOrThrow({
        where: { id: session.upload_id },
      });
      const remote = pending.get(receipt.object_key!);
      expect(remote).toBeDefined();
      expect('upload_url' in session && session.upload_url).toContain(
        `uploadId=${remote!.uploadId}`,
      );
      return {
        id: session.upload_id,
        key: receipt.object_key!,
        remote: remote!,
      };
    }

    async function expectSingleCorrectObject(key: string, id: string) {
      expect([...objects.keys()]).toEqual([key]);
      expect(objects.get(key)!.body.equals(png)).toBe(true);
      expect(pending.size).toBe(0);
      expect(
        calls.filter((c) => c === 'CreateMultipartUploadCommand'),
      ).toHaveLength(1);
      expect(
        calls.filter((c) => c === 'CompleteMultipartUploadCommand'),
      ).toHaveLength(1);
      expect(
        await db.uploadTransfer.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ state: 'PUBLISHED', external_pending: null });
      expect(
        await db.managedUpload.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ status: ManagedUploadStatus.VERIFIED });
    }

    beforeAll(async () => {
      pool = new Pool({ connectionString: url, application_name: 'mf-up-1' });
      await assertTestDatabase(pool);
      db = new PrismaClient({ adapter: new PrismaPg(pool) });
    });
    beforeEach(() => {
      calls.length = 0;
      // Stub the Promise form used by the application; restore it afterwards.
      Object.defineProperty(S3Client.prototype, 'send', {
        value: jest.fn(simulate),
        configurable: true,
        writable: true,
      });
      uploads = new UploadsService(
        new ConfigService({
          NODE_ENV: 'production',
          R2_BUCKET_NAME: 'isolated-simulation',
          R2_ENDPOINT: 'https://storage.example.test',
          R2_ACCESS_KEY_ID: 'test',
          R2_SECRET_ACCESS_KEY: 'test',
        }),
        db as PrismaService,
      );
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      if (originalSendDescriptor)
        Object.defineProperty(
          S3Client.prototype,
          'send',
          originalSendDescriptor,
        );
      else Reflect.deleteProperty(S3Client.prototype, 'send');
      pending.clear();
      objects.clear();
      for (const file of temps.splice(0)) fs.rmSync(file, { force: true });
      await db.user.deleteMany({ where: { id: { in: owners } } });
      await db.uploadTransfer.deleteMany({
        where: { owner_id: { in: owners } },
      });
    });
    afterAll(async () => {
      await db.$disconnect();
      await pool.end();
    });

    it.each([
      ['partial: a truncated part 1 reached R2', png.subarray(0, 20)],
      ['complete: the full part 1 reached R2, without complete', png],
    ])(
      'proxy after a direct PUT (%s) overwrites part 1 and publishes one correct object',
      async (_label, directBytes) => {
        const ownerId = await owner();
        const { id, key, remote } = await directSession(ownerId);
        // The direct PUT to the presigned URL, as R2 recorded it.
        remote.parts.set(1, Buffer.from(directBytes));

        const result = await uploads.uploadSessionFile(
          ownerId,
          id,
          tempFile(png),
          png.length,
        );
        expect(result).toMatchObject({
          upload_id: id,
          status: 'VERIFIED',
          bytes: png.length,
        });
        expect(calls.filter((c) => c === 'UploadPartCommand')).toHaveLength(1);
        await expectSingleCorrectObject(key, id);

        // The client's own complete afterwards verifies the same object.
        await expect(
          uploads.completeSession(ownerId, id),
        ).resolves.toMatchObject({
          upload_id: id,
          status: 'VERIFIED',
          bytes: png.length,
        });
        await expectSingleCorrectObject(key, id);
      },
    );

    it('proxy after a direct PUT that never reached R2 uploads part 1 and publishes', async () => {
      const ownerId = await owner();
      const { id, key } = await directSession(ownerId);
      await expect(uploads.completeSession(ownerId, id)).rejects.toMatchObject({
        response: { code: 'UPLOAD_OBJECT_MISSING' },
      });
      await uploads.uploadSessionFile(ownerId, id, tempFile(png), png.length);
      await expectSingleCorrectObject(key, id);
    });

    it('MF-D13: complete first reconciles a finished direct PUT; the proxy then re-sends nothing', async () => {
      const ownerId = await owner();
      const { id, key, remote } = await directSession(ownerId);
      remote.parts.set(1, Buffer.from(png));
      await expect(uploads.completeSession(ownerId, id)).resolves.toMatchObject(
        { status: 'VERIFIED', bytes: png.length },
      );
      calls.length = 0;
      await expect(
        uploads.uploadSessionFile(ownerId, id, tempFile(png), png.length),
      ).resolves.toMatchObject({ upload_id: id, status: 'VERIFIED' });
      expect(calls).toEqual([]);
      expect(objects.get(key)!.body.equals(png)).toBe(true);
      expect([...objects.keys()]).toEqual([key]);
    });
  },
);
