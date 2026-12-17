import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import fixtures from '../fixtures/users-sample.json';
import { AuthError, AuthService, hashPassword, verifyPassword, wrapLegacyHash } from './auth';
import { FakeDatabase } from './fake-db';

describe('AuthService', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it('signs up a new user', async () => {
    const user = await auth.signup('ana@example.com', 'correct horse battery staple');
    expect(user).toEqual({ id: 1, email: 'ana@example.com' });
  });

  it('does not store the plain-text password', async () => {
    await auth.signup('ana@example.com', 'correct horse battery staple');
    expect(db.users[0].password_hash).not.toContain('correct horse');
  });

  it('rejects an invalid email', async () => {
    await expect(auth.signup('not-an-email', 'secret123')).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects a duplicate signup', async () => {
    await auth.signup('ana@example.com', 'secret123');
    await expect(auth.signup('ana@example.com', 'another-secret')).rejects.toBeInstanceOf(AuthError);
  });

  it('logs in with the right password', async () => {
    await auth.signup('ana@example.com', 'secret123');
    const user = await auth.login('ana@example.com', 'secret123');
    expect(user.email).toBe('ana@example.com');
  });

  it('rejects a wrong password', async () => {
    await auth.signup('ana@example.com', 'secret123');
    await expect(auth.login('ana@example.com', 'wrong')).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects an unknown user', async () => {
    await expect(auth.login('nobody@example.com', 'secret123')).rejects.toBeInstanceOf(AuthError);
  });
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('SQL injection', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it('does not let a UNION payload in the email log in as another user', async () => {
    await auth.signup('victim@example.com', 'victim-password');
    // Against the old code this made the query return a row with a hash the attacker chose.
    const payload = `x' UNION SELECT 1, 'victim@example.com', '${sha256('pw')}' --`;
    await expect(auth.login(payload, 'pw')).rejects.toBeInstanceOf(AuthError);
  });

  it.each([
    `' OR '1'='1`,
    `a@b.co'; DROP TABLE users; --`,
    `nobody@example.com' OR email LIKE '%`,
  ])('treats %s as plain data on login', async (payload) => {
    await auth.signup('victim@example.com', 'victim-password');
    await expect(auth.login(payload, 'victim-password')).rejects.toThrow('Invalid email or password');
    expect(db.users).toHaveLength(1);
  });

  it('passes the email as a parameter, never in the SQL text', async () => {
    const email = `o'brien@example.com`;
    await auth.signup(email, 'secret123');
    await auth.login(email, 'secret123');
    for (const { sql, params } of db.log) {
      expect(sql).not.toContain('brien');
      if (sql.startsWith('SELECT')) expect(params).toEqual([email]);
    }
  });

  it('stores an email containing a quote exactly as typed', async () => {
    const user = await auth.signup(`o'brien@example.com`, 'secret123');
    expect(user.email).toBe(`o'brien@example.com`);
    expect(db.users[0].email).toBe(`o'brien@example.com`);
  });

  it('fake database rejects SQL with inline literals, so concatenated SQL fails tests', async () => {
    await expect(db.query(`SELECT id FROM users WHERE email = 'a@b.co'`)).rejects.toThrow(/quoted literal/);
  });

  it.each([
    [undefined, 'pw'],
    [123, 'pw'],
    ['a'.repeat(255) + '@x.co', 'pw'],
    ['a@b.co', undefined],
  ])('rejects malformed login input (%s, %s) with AuthError', async (email, password) => {
    await expect(auth.login(email as string, password as string)).rejects.toBeInstanceOf(AuthError);
    expect(db.log).toHaveLength(0);
  });
});

describe('password hashing', () => {
  let db: FakeDatabase;
  let auth: AuthService;
  let warnings: unknown[];

  beforeEach(() => {
    db = new FakeDatabase();
    warnings = [];
    auth = new AuthService(db, { warn: (msg) => warnings.push(msg) });
  });

  it('stores new passwords as salted scrypt', async () => {
    await auth.signup('ana@example.com', 'same-password');
    await auth.signup('bo@example.com', 'same-password');
    const [a, b] = db.users.map((u) => u.password_hash);
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b); // different salts
    expect(a).not.toContain(sha256('same-password'));
  });

  it('rejects a wrong password against a scrypt hash', async () => {
    await auth.signup('ana@example.com', 'secret123');
    await expect(auth.login('ana@example.com', 'secret124')).rejects.toThrow('Invalid email or password');
  });

  describe('existing users with legacy sha256 hashes', () => {
    beforeEach(() => {
      db.seed(fixtures);
      db.seed([{ id: 100, email: 'legacy@example.com', password_hash: sha256('old-password') }]);
    });

    it('can still log in, and the hash is upgraded to scrypt', async () => {
      const user = await auth.login('legacy@example.com', 'old-password');
      expect(user).toEqual({ id: 100, email: 'legacy@example.com' });

      const row = db.users.find((u) => u.id === 100)!;
      expect(row.password_hash).toMatch(/^scrypt\$/);

      // Logs in again with the upgraded hash, and does not rewrite it a second time.
      const updatesBefore = db.log.filter((q) => q.sql.startsWith('UPDATE')).length;
      await auth.login('legacy@example.com', 'old-password');
      expect(db.log.filter((q) => q.sql.startsWith('UPDATE')).length).toBe(updatesBefore);
    });

    it('accepts an uppercase legacy hex hash', async () => {
      db.seed([{ id: 101, email: 'upper@example.com', password_hash: sha256('pw-upper').toUpperCase() }]);
      await expect(auth.login('upper@example.com', 'pw-upper')).resolves.toMatchObject({ id: 101 });
    });

    it('rejects a wrong password and leaves the legacy hash untouched', async () => {
      await expect(auth.login('legacy@example.com', 'wrong')).rejects.toThrow('Invalid email or password');
      expect(db.users.find((u) => u.id === 100)!.password_hash).toBe(sha256('old-password'));
      // Also for the real-looking production rows.
      await expect(auth.login('jon.silva@example.com', 'guess')).rejects.toThrow('Invalid email or password');
      expect(db.users[0].password_hash).toBe(fixtures[0].password_hash);
    });

    it('rejects logging in with the stored hash itself as the password', async () => {
      await expect(auth.login('legacy@example.com', sha256('old-password'))).rejects.toThrow('Invalid email or password');
    });

    it('still logs the user in if the upgrade write fails', async () => {
      const original = db.query.bind(db);
      db.query = async (sql, params) => {
        if (sql.startsWith('UPDATE')) throw new Error('connection reset');
        return original(sql, params);
      };
      await expect(auth.login('legacy@example.com', 'old-password')).resolves.toMatchObject({ id: 100 });
      expect(warnings).toHaveLength(1);
      expect(db.users.find((u) => u.id === 100)!.password_hash).toBe(sha256('old-password'));
    });

    it('does not overwrite a hash that changed between read and upgrade', async () => {
      const original = db.query.bind(db);
      db.query = async (sql, params) => {
        if (sql.startsWith('UPDATE')) db.users.find((u) => u.id === 100)!.password_hash = 'changed-elsewhere';
        return original(sql, params);
      };
      await auth.login('legacy@example.com', 'old-password');
      expect(db.users.find((u) => u.id === 100)!.password_hash).toBe('changed-elsewhere');
    });
  });

  describe('legacy hashes wrapped in scrypt by migration', () => {
    it('logs in with a wrapped hash and upgrades it to plain scrypt', async () => {
      const wrapped = await wrapLegacyHash(sha256('old-password'));
      expect(wrapped).toMatch(/^scrypt-sha256\$/);
      db.seed([{ id: 7, email: 'wrapped@example.com', password_hash: wrapped }]);

      await expect(auth.login('wrapped@example.com', 'old-password')).resolves.toMatchObject({ id: 7 });
      expect(db.users[0].password_hash).toMatch(/^scrypt\$/);
    });

    it('rejects a wrong password, and the old sha256 value itself, against a wrapped hash', async () => {
      const legacy = sha256('old-password');
      db.seed([{ id: 7, email: 'wrapped@example.com', password_hash: await wrapLegacyHash(legacy) }]);
      await expect(auth.login('wrapped@example.com', 'wrong')).rejects.toThrow('Invalid email or password');
      await expect(auth.login('wrapped@example.com', legacy)).rejects.toThrow('Invalid email or password');
    });

    it('can wrap every fixture row', async () => {
      for (const row of fixtures) {
        await expect(wrapLegacyHash(row.password_hash)).resolves.toMatch(/^scrypt-sha256\$/);
      }
      expect(() => wrapLegacyHash('not-a-hash')).toThrow('Not a legacy sha256 hex hash');
    });
  });

  it.each([
    [null],
    [''],
    ['bcrypt-or-something-else'],
    ['scrypt$1048577$8$1$c2FsdA==$a2V5a2V5a2V5a2V5a2V5'], // N not a power of two / too large
    ['scrypt$32768$8$1$$'],
  ])('rejects login against an unusable stored hash %s without throwing a non-AuthError', async (stored) => {
    db.seed([{ id: 9, email: 'odd@example.com', password_hash: stored as string }]);
    await expect(auth.login('odd@example.com', 'anything')).rejects.toThrow('Invalid email or password');
  });

  it('verifyPassword flags only outdated formats for rehash', async () => {
    expect(await verifyPassword('pw', sha256('pw'))).toEqual({ ok: true, needsRehash: true });
    expect(await verifyPassword('pw', await hashPassword('pw'))).toEqual({ ok: true, needsRehash: false });
  });
});
