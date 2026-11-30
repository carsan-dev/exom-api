import { expect } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import {
  MediaFallbackRejection,
  PRESIGNED_GET_OBJECT_PARAMS,
  verifyPresignedRead,
} from './presigned-read-verifier';

const ENDPOINT = 'https://account.r2.cloudflarestorage.com';
const MAX_SECONDS = 21600;

function uploadsWith(overrides: Record<string, string> = {}): UploadsService {
  const values: Record<string, string> = {
    NODE_ENV: 'production',
    R2_BUCKET_NAME: 'test-bucket',
    R2_PUBLIC_URL: 'https://cdn.exom.test',
    R2_ENDPOINT: ENDPOINT,
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    R2_SIGNED_READ_EXPIRES_SECONDS: String(MAX_SECONDS),
    ...overrides,
  };
  const config = {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
  return new UploadsService(config, {} as PrismaService);
}

function signatureOf(url: string): string {
  return new URL(url).searchParams.get('X-Amz-Signature')!;
}

function amzDateMs(url: string): number {
  const raw = new URL(url).searchParams.get('X-Amz-Date')!;
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw)!;
  return Date.UTC(
    +match[1],
    +match[2] - 1,
    +match[3],
    +match[4],
    +match[5],
    +match[6],
  );
}

async function expectRejected(
  promise: Promise<unknown>,
  status: number,
  reason?: string,
) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MediaFallbackRejection);
  expect((error as MediaFallbackRejection).status).toBe(status);
  if (reason) expect((error as MediaFallbackRejection).reason).toBe(reason);
}

describe('verifyPresignedRead (MF-D2)', () => {
  const key = 'exercise-video/coach-1/a b+c%é.mp4';
  let uploads: UploadsService;
  let send: jest.SpyInstance;

  beforeEach(() => {
    uploads = uploadsWith();
    send = jest.spyOn(uploads.r2ReadAccess().client, 'send');
  });

  afterEach(() => {
    // MF-API-3: verification never reaches R2, valid or not.
    expect(send).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('MF-API-5: pins the exact parameter set produced by the installed SDK', async () => {
    const url = (await uploads.getSignedReadUrl(`r2://${key}`))!;
    const names = [...new URL(url).searchParams.keys()].sort();
    expect(names).toEqual([...PRESIGNED_GET_OBJECT_PARAMS].sort());
    expect(names).toEqual([
      'X-Amz-Algorithm',
      'X-Amz-Content-Sha256',
      'X-Amz-Credential',
      'X-Amz-Date',
      'X-Amz-Expires',
      'X-Amz-Signature',
      'X-Amz-SignedHeaders',
      'x-amz-checksum-mode',
      'x-id',
    ]);
  });

  it('MF-API-5: accepts a real virtual-host URL from getSignedReadUrl', async () => {
    const url = (await uploads.getSignedReadUrl(`r2://${key}`))!;
    expect(new URL(url).hostname).toBe(
      'test-bucket.account.r2.cloudflarestorage.com',
    );
    const verified = await verifyPresignedRead(
      url,
      uploads.r2ReadAccess(),
      Date.now(),
    );
    expect(verified.key).toBe(key);
    expect(verified.expiresAtMs).toBe(amzDateMs(url) + MAX_SECONDS * 1000);
  });

  it('MF-API-5: accepts a real path-style URL from getSignedReadUrl', async () => {
    // The SDK switches to path-style for buckets that cannot be a TLS host label.
    uploads = uploadsWith({ R2_BUCKET_NAME: 'test.bucket' });
    send = jest.spyOn(uploads.r2ReadAccess().client, 'send');
    const url = (await uploads.getSignedReadUrl(`r2://${key}`))!;
    expect(new URL(url).hostname).toBe('account.r2.cloudflarestorage.com');
    expect(new URL(url).pathname.startsWith('/test.bucket/')).toBe(true);
    const verified = await verifyPresignedRead(
      url,
      uploads.r2ReadAccess(),
      Date.now(),
    );
    expect(verified.key).toBe(key);
  });

  it('MF-API-3: rejects a signature with one altered character', async () => {
    const url = (await uploads.getSignedReadUrl(`r2://${key}`))!;
    const signature = signatureOf(url);
    for (let index = 0; index < signature.length; index += 7) {
      const replacement = signature[index] === 'a' ? 'b' : 'a';
      const altered =
        signature.slice(0, index) + replacement + signature.slice(index + 1);
      await expectRejected(
        verifyPresignedRead(
          url.replace(signature, altered),
          uploads.r2ReadAccess(),
          Date.now(),
        ),
        403,
        'signature',
      );
    }
    // Wrong length and non-hex signatures fail closed before comparison.
    await expectRejected(
      verifyPresignedRead(
        url.replace(signature, signature.slice(1)),
        uploads.r2ReadAccess(),
        Date.now(),
      ),
      403,
    );
    await expectRejected(
      verifyPresignedRead(
        url.replace(signature, signature.toUpperCase()),
        uploads.r2ReadAccess(),
        Date.now(),
      ),
      403,
    );
  });

  it('MF-API-3: rejects a changed key carrying the original signature', async () => {
    const url = (await uploads.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
    const swapped = url.replace(
      '/meal-image/a/one.jpg',
      '/meal-image/a/two.jpg',
    );
    expect(swapped).not.toBe(url);
    await expectRejected(
      verifyPresignedRead(swapped, uploads.r2ReadAccess(), Date.now()),
      403,
      'signature',
    );
  });

  it('MF-API-3: rejects foreign hosts, buckets, schemes and URL decorations', async () => {
    const url = (await uploads.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
    const access = uploads.r2ReadAccess();
    const now = Date.now();
    const cases: Array<[string, string]> = [
      [url.replace('test-bucket.', 'other-bucket.'), 'host'],
      [url.replace('account.r2', 'other.r2'), 'host'],
      [url.replace('r2.cloudflarestorage.com', 'evil.example'), 'host'],
      [url.replace('https://', 'http://'), 'scheme'],
      [url.replace('.com/', '.com:8443/'), 'host'],
      [url.replace('https://', 'https://user:pass@'), 'host'],
      [`${url}#fragment`, 'host'],
      // The same signature moved to the path-style form of the same object.
      [
        url.replace(
          'https://test-bucket.account.r2.cloudflarestorage.com/',
          'https://account.r2.cloudflarestorage.com/test-bucket/',
        ),
        'signature',
      ],
      // WHATWG URL already folds `..`; a backslash survives and is refused.
      [url.replace('/meal-image/a/one.jpg', '/meal-image/a%5Cone.jpg'), 'key'],
    ];
    for (const [candidate, reason] of cases) {
      await expectRejected(
        verifyPresignedRead(candidate, access, now),
        403,
        reason,
      );
    }
  });

  it('MF-API-3: rejects extra, missing or duplicated query parameters', async () => {
    const url = (await uploads.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
    const access = uploads.r2ReadAccess();
    const now = Date.now();
    const withoutChecksum = url.replace('&x-amz-checksum-mode=ENABLED', '');
    expect(withoutChecksum).not.toBe(url);
    for (const candidate of [
      `${url}&response-content-type=text%2Fhtml`,
      `${url}&response-content-disposition=inline`,
      `${url}&extra=1`,
      `${url}&x-id=GetObject`,
      withoutChecksum,
      url.replace('x-id=GetObject', 'x-id=PutObject'),
      url.replace(
        'X-Amz-SignedHeaders=host',
        'X-Amz-SignedHeaders=host%3Brange',
      ),
    ]) {
      await expectRejected(verifyPresignedRead(candidate, access, now), 403);
    }
  });

  it('MF-API-3: rejects X-Amz-Expires above R2_SIGNED_READ_EXPIRES_SECONDS', async () => {
    const url = (await uploads.getSignedReadUrl(
      'r2://meal-image/a/one.jpg',
      MAX_SECONDS + 1,
    ))!;
    await expectRejected(
      verifyPresignedRead(url, uploads.r2ReadAccess(), Date.now()),
      403,
      'expires',
    );
    // Validly signed but shorter than the maximum still verifies.
    const shorter = (await uploads.getSignedReadUrl(
      'r2://meal-image/a/one.jpg',
      60,
    ))!;
    await expect(
      verifyPresignedRead(shorter, uploads.r2ReadAccess(), Date.now()),
    ).resolves.toMatchObject({ key: 'meal-image/a/one.jpg' });
  });

  it('MF-API-4: rejects an expired URL at the exact boundary (controlled clock)', async () => {
    const url = (await uploads.getSignedReadUrl(
      'r2://meal-image/a/one.jpg',
      60,
    ))!;
    const signedAt = amzDateMs(url);
    const access = uploads.r2ReadAccess();
    await expect(
      verifyPresignedRead(url, access, signedAt + 59_999),
    ).resolves.toMatchObject({ expiresAtMs: signedAt + 60_000 });
    await expectRejected(
      verifyPresignedRead(url, access, signedAt + 60_000),
      403,
      'expired',
    );
    await expectRejected(
      verifyPresignedRead(url, access, signedAt + 7 * 86_400_000),
      403,
      'expired',
    );
    // A signing date far in the future is not something this API produces.
    await expectRejected(
      verifyPresignedRead(url, access, signedAt - 3_600_000),
      403,
      'date',
    );
  });

  it('MF-API-4: rejects URLs signed with another credential', async () => {
    const otherSecret = uploadsWith({ R2_SECRET_ACCESS_KEY: 'other-secret' });
    const otherKeyId = uploadsWith({ R2_ACCESS_KEY_ID: 'other-access-key' });
    for (const signer of [otherSecret, otherKeyId]) {
      const url = (await signer.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
      await expectRejected(
        verifyPresignedRead(url, uploads.r2ReadAccess(), Date.now()),
        403,
        'signature',
      );
    }
  });

  it('rejects missing, oversized, malformed and wrapped sources', async () => {
    const access = uploads.r2ReadAccess();
    const now = Date.now();
    await expectRejected(verifyPresignedRead('', access, now), 400);
    await expectRejected(verifyPresignedRead('not a url', access, now), 400);
    await expectRejected(
      verifyPresignedRead(`https://x/${'a'.repeat(5000)}`, access, now),
      400,
    );
    const url = (await uploads.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
    const wrapped = `https://api.exom.test/api/v1/media/r2?src=${encodeURIComponent(url)}`;
    await expectRejected(verifyPresignedRead(wrapped, access, now), 403);
  });

  it('fails closed when R2 is not configured', async () => {
    const unconfigured = uploadsWith({ R2_ENDPOINT: '', R2_BUCKET_NAME: '' });
    const url = (await uploads.getSignedReadUrl('r2://meal-image/a/one.jpg'))!;
    await expectRejected(
      verifyPresignedRead(url, unconfigured.r2ReadAccess(), Date.now()),
      403,
    );
    const invalidMax = uploadsWith({ R2_SIGNED_READ_EXPIRES_SECONDS: 'abc' });
    await expectRejected(
      verifyPresignedRead(url, invalidMax.r2ReadAccess(), Date.now()),
      403,
    );
  });
});

describe('extractManagedFileKey with fallback URLs (MF-D14, MF-API-9)', () => {
  const uploads = uploadsWith();

  it('unwraps …/media/r2?src= to the same key as the presigned URL', async () => {
    const key = 'meal-image/owner-1/f 1+é.jpg';
    const presigned = (await uploads.getSignedReadUrl(`r2://${key}`))!;
    const fallback = `https://api.exommethod.com/api/v1/media/r2?src=${encodeURIComponent(presigned)}`;
    expect(uploads.extractManagedFileKey(presigned)).toBe(key);
    expect(uploads.extractManagedFileKey(fallback)).toBe(key);
    // The write path used by diets/meals/exercises/profile compares by key.
    expect(
      uploads.referencesSame(`https://cdn.exom.test/${key}`, fallback),
    ).toBe(true);
    // A fallback URL is re-signed as a normal R2 URL, never echoed back.
    const resigned = (await uploads.getSignedReadUrl(fallback))!;
    expect(new URL(resigned).hostname).toBe(
      'test-bucket.account.r2.cloudflarestorage.com',
    );
    expect(uploads.extractManagedFileKey(resigned)).toBe(key);
  });

  it('does not unwrap nested, ambiguous or unrelated wrappers', async () => {
    const presigned = (await uploads.getSignedReadUrl(
      'r2://meal-image/owner-1/a.jpg',
    ))!;
    const wrap = (value: string) =>
      `https://api.exommethod.com/api/v1/media/r2?src=${encodeURIComponent(value)}`;
    expect(uploads.extractManagedFileKey(wrap(wrap(presigned)))).toBeNull();
    expect(
      uploads.extractManagedFileKey(
        `${wrap(presigned)}&src=${encodeURIComponent(presigned)}`,
      ),
    ).toBeNull();
    expect(uploads.extractManagedFileKey(`${wrap(presigned)}&x=1`)).toBeNull();
    expect(
      uploads.extractManagedFileKey(wrap('https://evil.example/a.jpg')),
    ).toBeNull();
    expect(
      uploads.extractManagedFileKey(
        `https://api.exommethod.com/api/v1/other?src=${encodeURIComponent(presigned)}`,
      ),
    ).toBeNull();
    // Existing behaviour is unchanged for ordinary managed URLs.
    expect(
      uploads.extractManagedFileKey('https://cdn.exom.test/meal-image/x.jpg'),
    ).toBe('meal-image/x.jpg');
    expect(uploads.extractManagedFileKey('r2://meal-image/x.jpg')).toBe(
      'meal-image/x.jpg',
    );
    expect(
      uploads.extractManagedFileKey('https://other.test/a.jpg'),
    ).toBeNull();
  });
});
