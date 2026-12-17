import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthError, AuthService, TooManyAttemptsError } from './auth';
import { FakeDatabase } from './fake-db';
import { MemoryLoginThrottle } from './login-throttle';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('login attempt limit', () => {
  let db: FakeDatabase;
  let auth: AuthService;
  let now: number;

  beforeEach(() => {
    db = new FakeDatabase();
    now = 0;
    const throttle = new MemoryLoginThrottle({ maxAttempts: 3, windowMs: 1000, now: () => now });
    auth = new AuthService(db, console, throttle);
    db.seed([{ email: 'ana@example.com', password_hash: sha256('right-password') }]);
  });

  const fail = (email = 'ana@example.com') => expect(auth.login(email, 'wrong')).rejects.toBeInstanceOf(AuthError);

  it('blocks further attempts, even with the right password and in another case', async () => {
    for (let i = 0; i < 3; i++) await fail();
    const queries = db.log.length;
    await expect(auth.login('ANA@example.com', 'right-password')).rejects.toBeInstanceOf(TooManyAttemptsError);
    expect(db.log).toHaveLength(queries); // blocked before any database or hashing work
  });

  it('allows attempts again once the window has passed', async () => {
    for (let i = 0; i < 3; i++) await fail();
    now = 1000;
    await expect(auth.login('ana@example.com', 'right-password')).resolves.toMatchObject({ id: 1 });
  });

  it('clears the count after a successful login', async () => {
    for (let round = 0; round < 3; round++) {
      await fail();
      await fail();
      await expect(auth.login('ana@example.com', 'right-password')).resolves.toMatchObject({ id: 1 });
    }
  });

  it('counts attempts made in parallel', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => auth.login('ana@example.com', 'wrong')),
    );
    const blocked = results.filter((r) => r.status === 'rejected' && r.reason instanceof TooManyAttemptsError);
    expect(blocked).toHaveLength(7);
  });

  it('limits unknown emails the same way, so the limit reveals nothing', async () => {
    for (let i = 0; i < 3; i++) await fail('nobody@example.com');
    await expect(auth.login('nobody@example.com', 'x')).rejects.toBeInstanceOf(TooManyAttemptsError);
  });

  it('cannot be reset by logging in to a case-variant of the same address', async () => {
    db.seed([{ email: 'Ana@example.com', password_hash: sha256('attacker-password') }]);
    await fail();
    await fail();
    await auth.login('ana@example.com', 'attacker-password'); // third attempt
    await expect(auth.login('ana@example.com', 'guess')).rejects.toBeInstanceOf(TooManyAttemptsError);
  });

  it('does not grow without bound', async () => {
    const throttle = new MemoryLoginThrottle({ maxAttempts: 1, maxKeys: 2 });
    await throttle.attempt('a');
    await throttle.attempt('b');
    await throttle.attempt('c'); // pushes out the oldest entry
    expect(await throttle.attempt('c')).toBe(false);
    expect(await throttle.attempt('a')).toBe(true);
  });
});
