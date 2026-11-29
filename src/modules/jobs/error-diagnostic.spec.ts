import { Prisma } from '@prisma/client';
import { DatabaseError } from 'pg';
import { FirebaseMessagingError } from 'firebase-admin/messaging';
import { errorDiagnostic } from './error-diagnostic';

const secret = 'ana.perez@example.com token=AAAA.bbbb.CCCC';

// Same shape as @prisma/driver-adapter-utils DriverAdapterError (Prisma 7.10):
// name 'DriverAdapterError' and the adapter payload as `cause`.
function driverAdapterError(payload: Record<string, unknown>) {
  return Object.assign(new Error(secret), {
    name: 'DriverAdapterError',
    cause: payload,
  });
}

function withCode(code: unknown, message = secret) {
  return Object.assign(new Error(message), { code });
}

describe('errorDiagnostic', () => {
  it('maps the two pg-pool timeout messages by exact comparison', () => {
    expect(
      errorDiagnostic(new Error('timeout exceeded when trying to connect')),
    ).toEqual({ errorClass: 'Error', code: 'POOL_CONNECT_TIMEOUT' });
    expect(
      errorDiagnostic(
        new Error('Connection terminated due to connection timeout'),
      ),
    ).toEqual({ errorClass: 'Error', code: 'CONNECTION_TIMEOUT' });
    // Not exact: no code and no message echo.
    expect(
      errorDiagnostic(
        new Error(`timeout exceeded when trying to connect ${secret}`),
      ),
    ).toEqual({ errorClass: 'Error', code: undefined });
  });

  it('finds a pool timeout wrapped as cause (Prisma/adapter wrapping)', () => {
    const wrapped = new Error(`Invalid invocation ${secret}`, {
      cause: new Error('timeout exceeded when trying to connect'),
    });
    expect(errorDiagnostic(wrapped)).toEqual({
      errorClass: 'Error',
      code: 'POOL_CONNECT_TIMEOUT',
    });
  });

  it('uses the Prisma known request code', () => {
    const error = new Prisma.PrismaClientKnownRequestError(secret, {
      code: 'P2028',
      clientVersion: 'test',
    });
    expect(errorDiagnostic(error)).toEqual({
      errorClass: 'PrismaClientKnownRequestError',
      code: 'P2028',
    });
  });

  it('uses the SQLSTATE or kind of a Prisma 7 driver adapter error', () => {
    expect(
      errorDiagnostic(
        driverAdapterError({
          kind: 'postgres',
          code: '55P03',
          severity: 'ERROR',
          message: secret,
          detail: secret,
          column: undefined,
          hint: undefined,
          originalCode: '55P03',
          originalMessage: secret,
        }),
      ),
    ).toEqual({ errorClass: 'DriverAdapterError', code: '55P03' });
    expect(
      errorDiagnostic(driverAdapterError({ kind: 'ConnectionClosed' })),
    ).toEqual({ errorClass: 'DriverAdapterError', code: 'ConnectionClosed' });
  });

  it('uses pg DatabaseError SQLSTATE, Node system and Firebase codes', () => {
    const database = new DatabaseError(secret, 0, 'error');
    database.code = '40P01';
    expect(errorDiagnostic(database)).toEqual({
      errorClass: 'error',
      code: '40P01',
    });
    expect(errorDiagnostic(withCode('ECONNRESET'))).toEqual({
      errorClass: 'Error',
      code: 'ECONNRESET',
    });
    // The constructor is internal in the typings; build the real class.
    const firebase: unknown = Reflect.construct(FirebaseMessagingError, [
      { code: 'registration-token-not-registered', message: secret },
    ]);
    expect(errorDiagnostic(firebase)).toEqual({
      errorClass: 'Error',
      code: 'messaging/registration-token-not-registered',
    });
  });

  it('drops codes outside the allowlist and never returns message data', () => {
    for (const code of [secret, 'a'.repeat(65), 'x y', '', 42]) {
      const result = errorDiagnostic(withCode(code));
      expect(result.code).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('example.com');
    }
    const named = Object.assign(new Error(secret), { name: secret });
    expect(errorDiagnostic(named)).toEqual({
      errorClass: 'Error',
      code: undefined,
    });
  });

  it('bounds the cause walk, including cycles, and handles non-errors', () => {
    const cyclic = new Error(secret) as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(errorDiagnostic(cyclic)).toEqual({
      errorClass: 'Error',
      code: undefined,
    });
    let deep: unknown = withCode('ETIMEDOUT');
    for (let i = 0; i < 10; i++) deep = new Error(secret, { cause: deep });
    expect(errorDiagnostic(deep).code).toBeUndefined();
    expect(errorDiagnostic(secret)).toEqual({
      errorClass: 'unknown',
      code: undefined,
    });
    expect(errorDiagnostic(undefined)).toEqual({
      errorClass: 'unknown',
      code: undefined,
    });
  });
});
