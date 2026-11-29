import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { timingSafeEqual } from 'crypto';
import type { R2ReadAccess } from '../uploads/uploads.service';

/**
 * Exact query parameters that `getSignedUrl(GetObjectCommand)` produces with
 * the installed SDK (@aws-sdk/s3-request-presigner 3.1013.0). Anything else,
 * notably `response-*` overrides, is refused (MF-D2, MF-R4: an SDK upgrade
 * that changes the format fails closed and is caught by the pinning test).
 */
export const PRESIGNED_GET_OBJECT_PARAMS: readonly string[] = [
  'X-Amz-Algorithm',
  'X-Amz-Content-Sha256',
  'X-Amz-Credential',
  'X-Amz-Date',
  'X-Amz-Expires',
  'X-Amz-Signature',
  'X-Amz-SignedHeaders',
  'x-amz-checksum-mode',
  'x-id',
];

const MAX_SOURCE_LENGTH = 4096;
// Tolerated clock difference for a signing date slightly ahead of this clock.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export type MediaFallbackRejectionReason =
  | 'source'
  | 'unconfigured'
  | 'scheme'
  | 'host'
  | 'key'
  | 'parameters'
  | 'expires'
  | 'date'
  | 'expired'
  | 'signature';

/** Verification failure. The reason is for tests only; never sent or logged. */
export class MediaFallbackRejection extends Error {
  constructor(
    readonly status: 400 | 403,
    readonly reason: MediaFallbackRejectionReason,
  ) {
    super(`media fallback rejected: ${reason}`);
  }
}

export interface VerifiedRead {
  key: string;
  /** Instant at which the presigned URL stops being valid. */
  expiresAtMs: number;
}

function reject(reason: MediaFallbackRejectionReason): never {
  throw new MediaFallbackRejection(reason === 'source' ? 400 : 403, reason);
}

function parseAmzDate(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(ms);
  // Refuse non-canonical dates such as month 13 that Date.UTC would roll over.
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  )
    return null;
  return ms;
}

/**
 * Accept `src` only if it is a presigned GetObject URL that this API itself
 * would produce now for the configured bucket and credentials (MF-D1/MF-D2).
 * The signature is recomputed locally; R2 is never contacted here.
 */
export async function verifyPresignedRead(
  src: string,
  access: R2ReadAccess,
  nowMs: number,
): Promise<VerifiedRead> {
  if (!src || src.length > MAX_SOURCE_LENGTH) reject('source');
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return reject('source');
  }

  let endpoint: URL | null = null;
  try {
    endpoint = access.endpoint ? new URL(access.endpoint) : null;
  } catch {
    endpoint = null;
  }
  const max = access.maxSignedReadSeconds;
  if (
    !endpoint ||
    endpoint.protocol !== 'https:' ||
    !access.bucket ||
    !Number.isSafeInteger(max) ||
    max <= 0
  )
    reject('unconfigured');

  if (url.protocol !== 'https:') reject('scheme');
  if (url.username || url.password || url.hash || url.port !== endpoint.port)
    reject('host');
  const endpointPath = endpoint.pathname.replace(/\/$/, '');
  const virtualHost =
    url.hostname === `${access.bucket}.${endpoint.hostname}` &&
    url.pathname.startsWith(`${endpointPath}/`);
  const pathStyle =
    url.hostname === endpoint.hostname &&
    url.pathname.startsWith(`${endpointPath}/${access.bucket}/`);
  if (!virtualHost && !pathStyle) reject('host');

  // Same normalisation as every other managed URL (rejects `\`, `..`, empty).
  const key = access.extractKey(src);
  if (!key) reject('key');

  const params = new Map<string, string>();
  for (const [name, value] of url.searchParams) {
    if (params.has(name)) reject('parameters');
    params.set(name, value);
  }
  if (
    params.size !== PRESIGNED_GET_OBJECT_PARAMS.length ||
    PRESIGNED_GET_OBJECT_PARAMS.some((name) => !params.has(name))
  )
    reject('parameters');

  const expiresRaw = params.get('X-Amz-Expires')!;
  if (!/^[1-9]\d{0,6}$/.test(expiresRaw)) reject('expires');
  const expiresIn = Number(expiresRaw);
  if (expiresIn > max) reject('expires');

  const signedAt = parseAmzDate(params.get('X-Amz-Date')!);
  if (signedAt === null || signedAt > nowMs + MAX_FUTURE_SKEW_MS)
    reject('date');
  const expiresAtMs = signedAt + expiresIn * 1000;
  if (nowMs >= expiresAtMs) reject('expired');

  const signature = params.get('X-Amz-Signature')!;
  if (!/^[0-9a-f]{64}$/.test(signature)) reject('signature');

  let expected: URL;
  try {
    expected = new URL(
      await getSignedUrl(
        access.client,
        new GetObjectCommand({ Bucket: access.bucket, Key: key }),
        { signingDate: new Date(signedAt), expiresIn },
      ),
    );
  } catch {
    return reject('signature');
  }

  // Every component other than the signature must be byte-identical to what
  // this API signs now: credential scope, flags, host style and encoded path.
  if (expected.origin !== url.origin || expected.pathname !== url.pathname)
    reject('signature');
  for (const name of PRESIGNED_GET_OBJECT_PARAMS) {
    if (name === 'X-Amz-Signature') continue;
    if (expected.searchParams.get(name) !== params.get(name))
      reject('signature');
  }
  const expectedSignature = Buffer.from(
    expected.searchParams.get('X-Amz-Signature') ?? '',
    'utf8',
  );
  const actualSignature = Buffer.from(signature, 'utf8');
  if (
    expectedSignature.length !== actualSignature.length ||
    !timingSafeEqual(expectedSignature, actualSignature)
  )
    reject('signature');

  return { key, expiresAtMs };
}
