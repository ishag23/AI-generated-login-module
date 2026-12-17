import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService, verifyPassword } from './auth';
import { FakeDatabase } from './fake-db';

describe('password hardening', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it.each(['password', 'PassWord123', '12345678', 'qwerty123'])('refuses the common password %s', async (password) => {
    await expect(auth.signup('ana@example.com', password)).rejects.toThrow('too common');
    expect(db.users).toHaveLength(0);
  });

  it('refuses the email address as the password', async () => {
    await expect(auth.signup('ana@example.com', 'ANA@example.com')).rejects.toBeInstanceOf(AuthError);
  });

  // "é" can arrive as one code point or as "e" plus a combining accent, depending on the device.
  const composed = 'café-au-lait';
  const decomposed = 'café-au-lait';

  it('accepts either Unicode form of the same password', async () => {
    await auth.signup('ana@example.com', composed);
    await expect(auth.login('ana@example.com', decomposed)).resolves.toMatchObject({ id: 1 });
  });

  it('checks legacy hashes on the exact bytes, then normalises on upgrade', async () => {
    db.seed([{ email: 'old@example.com', password_hash: createHash('sha256').update(decomposed).digest('hex') }]);
    await expect(auth.login('old@example.com', decomposed)).resolves.toBeDefined();
    await expect(auth.login('old@example.com', composed)).resolves.toBeDefined();
  });

  it.each([
    ['needs 256 MiB of memory', 2 ** 18, 8, 1, 64],
    ['needs excessive CPU', 2 ** 10, 8, 16, 64],
    ['has an oversized key', 2 ** 10, 8, 1, 4096],
  ])('will not run a stored hash that %s', async (_why, N, r, p, keyLength) => {
    const salt = randomBytes(16);
    const key = scryptSync('pw', salt, keyLength, { N, r, p, maxmem: 2 ** 30 });
    const stored = ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
    // The password is right, so only the limits can make this false.
    await expect(verifyPassword('pw', stored)).resolves.toMatchObject({ ok: false });
  });
});
