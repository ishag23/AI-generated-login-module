import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService } from './auth';
import { FakeDatabase } from './fake-db';

describe('concurrent signup', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it('creates one account and gives the loser a normal AuthError', async () => {
    const results = await Promise.allSettled([
      auth.signup('ana@example.com', 'first-password'),
      auth.signup('ANA@example.com', 'second-password'),
    ]);
    expect(db.users).toHaveLength(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [loser] = results.filter((r) => r.status === 'rejected');
    expect(loser.reason).toBeInstanceOf(AuthError);
    expect(loser.reason.message).toBe('An account with this email already exists');
  });

  it.each([
    ['a different database error', Object.assign(new Error('connection reset'), { code: '08006' })],
    ['a unique violation on something other than email', Object.assign(new Error('users_pkey'), { code: '23505' })],
  ])('does not disguise %s as a duplicate account', async (_name, failure) => {
    const original = db.query.bind(db);
    db.query = async (sql, params) => {
      if (sql.startsWith('INSERT')) throw failure;
      return original(sql, params);
    };
    await expect(auth.signup('ana@example.com', 'secret123')).rejects.toBe(failure);
  });
});

describe('password length rules', () => {
  let db: FakeDatabase;
  let auth: AuthService;

  beforeEach(() => {
    db = new FakeDatabase();
    auth = new AuthService(db);
  });

  it.each([1, 7, 1025])('refuses a new password of %i characters', async (length) => {
    await expect(auth.signup('ana@example.com', 'a'.repeat(length))).rejects.toThrow('between 8 and 1024');
    expect(db.users).toHaveLength(0);
  });

  it.each([8, 1024])('accepts a new password of %i characters', async (length) => {
    await expect(auth.signup('ana@example.com', 'a'.repeat(length))).resolves.toMatchObject({ id: 1 });
  });

  it('still lets an existing user with a short password log in', async () => {
    db.seed([{ email: 'old@example.com', password_hash: createHash('sha256').update('abc').digest('hex') }]);
    await expect(auth.login('old@example.com', 'abc')).resolves.toMatchObject({ email: 'old@example.com' });
  });

  it('rejects an over-long login password before doing any work', async () => {
    await expect(auth.login('ana@example.com', 'a'.repeat(10_000))).rejects.toThrow('Invalid email or password');
    expect(db.log).toHaveLength(0);
  });
});
