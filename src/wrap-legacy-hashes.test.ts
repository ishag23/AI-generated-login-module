import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import fixtures from '../fixtures/users-sample.json';
import { AuthService, hashPassword } from './auth';
import { FakeDatabase } from './fake-db';
import { wrapLegacyHashes } from './wrap-legacy-hashes';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('wrapping every legacy hash', () => {
  let db: FakeDatabase;
  let current: string;

  beforeEach(async () => {
    db = new FakeDatabase();
    current = await hashPassword('new-style');
    db.seed(fixtures);
    db.seed([
      { id: 50, email: 'legacy@example.com', password_hash: sha256('old-password') },
      { id: 51, email: 'current@example.com', password_hash: current },
      { id: 52, email: 'odd@example.com', password_hash: 'z'.repeat(64) },
    ]);
  });

  it('wraps legacy rows across batches and leaves the rest alone', async () => {
    await expect(wrapLegacyHashes(db, { batchSize: 2 })).resolves.toEqual({ wrapped: 6, skipped: 1 });

    const hashes = new Map(db.users.map((u) => [u.id, u.password_hash]));
    for (const id of [1, 2, 3, 4, 5, 50]) expect(hashes.get(id)).toMatch(/^scrypt-sha256\$/);
    expect(hashes.get(51)).toBe(current);
    expect(hashes.get(52)).toBe('z'.repeat(64));
  });

  it('is safe to run twice, and wrapped users can still log in', async () => {
    await wrapLegacyHashes(db);
    await expect(wrapLegacyHashes(db)).resolves.toEqual({ wrapped: 0, skipped: 1 });
    await expect(new AuthService(db).login('legacy@example.com', 'old-password')).resolves.toMatchObject({ id: 50 });
  });

  it('does not overwrite a hash that changed while the job was running', async () => {
    const original = db.query.bind(db);
    db.query = async (sql, params) => {
      if (sql.startsWith('UPDATE') && params?.[1] === 50) db.users.find((u) => u.id === 50)!.password_hash = current;
      return original(sql, params);
    };
    await expect(wrapLegacyHashes(db)).resolves.toMatchObject({ wrapped: 5 });
    expect(db.users.find((u) => u.id === 50)!.password_hash).toBe(current);
  });
});
