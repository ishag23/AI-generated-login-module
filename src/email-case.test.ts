import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import fixtures from '../fixtures/users-sample.json';
import { AuthError, AuthService } from './auth';
import { FakeDatabase } from './fake-db';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('email case and whitespace', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it.each(fixtures.map((u) => [u.email, u.id] as const))(
    'finds existing row %s however the user types it',
    async (stored, id) => {
      db.seed([{ id, email: stored, password_hash: sha256('pw-of-user') }]);
      for (const typed of [stored.toLowerCase(), stored.toUpperCase(), `  ${stored}  `]) {
        await expect(auth.login(typed, 'pw-of-user')).resolves.toEqual({ id, email: stored });
      }
    },
  );

  it('stores new emails trimmed and lowercased', async () => {
    const user = await auth.signup('  Ana.Silva@Example.COM ', 'secret123');
    expect(user.email).toBe('ana.silva@example.com');
  });

  it('refuses a case-variant of an existing account', async () => {
    db.seed([{ email: 'Marta.Lopez@Example.com', password_hash: sha256('x') }]);
    await expect(auth.signup('marta.lopez@example.com', 'secret123')).rejects.toBeInstanceOf(AuthError);
    expect(db.users).toHaveLength(1);
  });

  describe('case-variant duplicates already in the table', () => {
    beforeEach(() => {
      db.seed([
        { id: 1, email: 'Sam@Example.com', password_hash: sha256('first-password') },
        { id: 2, email: 'sam@example.com', password_hash: sha256('second-password') },
      ]);
    });

    it('logs each owner into their own account, whatever case they type', async () => {
      for (const typed of ['Sam@Example.com', 'sam@example.com', 'SAM@EXAMPLE.COM']) {
        await expect(auth.login(typed, 'first-password')).resolves.toMatchObject({ id: 1 });
        await expect(auth.login(typed, 'second-password')).resolves.toMatchObject({ id: 2 });
      }
    });

    it('rejects a password that matches neither', async () => {
      await expect(auth.login('sam@example.com', 'nope')).rejects.toBeInstanceOf(AuthError);
    });
  });
});
