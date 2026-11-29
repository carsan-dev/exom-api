/**
 * Log-only diagnostic of a work failure. Messages may carry tokens, addresses
 * or provider responses, so only the error class and a code that passes the
 * allowlist are returned. Never persist it: `durable_work.last_error` keeps
 * its own contract codes.
 */
export interface ErrorDiagnostic {
  errorClass: string;
  code: string | undefined;
}

const SAFE_CODE = /^[A-Za-z0-9_./-]{1,64}$/;
const SAFE_CLASS = /^[A-Za-z0-9_]{1,64}$/;
const MAX_CAUSE_DEPTH = 5;

// pg-pool/pg produce these without a code; compare exactly, never echo them.
const MESSAGE_CODES = new Map([
  ['timeout exceeded when trying to connect', 'POOL_CONNECT_TIMEOUT'],
  ['Connection terminated due to connection timeout', 'CONNECTION_TIMEOUT'],
]);

// Typed views, not string-keyed access: no message is ever copied out.
interface ErrorFields {
  message?: unknown;
  name?: unknown;
  code?: unknown;
  cause?: unknown;
}
interface DriverAdapterPayload {
  originalCode?: unknown;
  code?: unknown;
  kind?: unknown;
}

function safeCode(code: unknown): string | null {
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : null;
}

// `undefined` means "no candidate here, look at the cause"; `null` means the
// candidate was found but is not safe to log.
function candidate(value: object): string | null | undefined {
  const { message, name, code, cause } = value as ErrorFields;
  if (typeof message === 'string' && MESSAGE_CODES.has(message))
    return MESSAGE_CODES.get(message);
  // Prisma 7 DriverAdapterError: payload in `cause` (SQLSTATE or adapter kind).
  if (
    name === 'DriverAdapterError' &&
    typeof cause === 'object' &&
    cause !== null
  ) {
    const payload = cause as DriverAdapterPayload;
    return safeCode(payload.originalCode ?? payload.code ?? payload.kind);
  }
  // Prisma known errors (P20xx), pg DatabaseError (SQLSTATE), Node system
  // errors (ECONNRESET...) and Firebase (`messaging/...`) all expose `code`.
  if (code === undefined || code === null) return undefined;
  return safeCode(code);
}

export function errorDiagnostic(error: unknown): ErrorDiagnostic {
  const name = error instanceof Error ? error.name : undefined;
  const errorClass =
    name === undefined ? 'unknown' : SAFE_CLASS.test(name) ? name : 'Error';
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) break;
    const code = candidate(current);
    if (code !== undefined) return { errorClass, code: code ?? undefined };
    current = (current as ErrorFields).cause;
  }
  return { errorClass, code: undefined };
}
