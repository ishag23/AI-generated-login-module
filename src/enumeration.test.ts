import { createHash, scrypt } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService, hashPassword, wrapLegacyHash } from './auth';
import { FakeDatabase } from './fake-db';

// Count scrypt calls: the slow step is what an attacker could time.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, scrypt: vi.fn(actual.scrypt) };
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const GENERIC = 'Invalid email or password';

describe('login does not reveal which accounts exist', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(async () => {
    db = new FakeDatabase();
    auth = new AuthService(db);
    db.seed([
      { email: 'scrypt@example.com', password_hash: await hashPassword('right-password') },
      { email: 'legacy@example.com', password_hash: sha256('right-password') },
      { email: 'wrapped@example.com', password_hash: await wrapLegacyHash(sha256('right-password')) },
      { email: 'broken@example.com', password_hash: 'not-a-hash' },
    ]);
    vi.mocked(scrypt).mockClear();
  });

  it.each(['nobody', 'scrypt', 'legacy', 'wrapped', 'broken'])(
    'gives the same error and does one scrypt for %s@example.com',
    async (name) => {
      await expect(auth.login(`${name}@example.com`, 'wrong-password')).rejects.toThrow(
        new RegExp(`^${GENERIC}$`),
      );
      expect(scrypt).toHaveBeenCalledTimes(1);
    },
  );
});
