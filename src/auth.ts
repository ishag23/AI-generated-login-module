import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { type LoginThrottle, MemoryLoginThrottle } from './login-throttle';

export type Row = Record<string, unknown>;

export interface Database {
  query(sql: string, params?: unknown[]): Promise<Row[]>;
}

export interface User {
  id: number;
  email: string;
}

export interface Logger {
  warn(message: string, error?: unknown): void;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Too many login attempts for one address. HTTP layers should answer 429. */
export class TooManyAttemptsError extends AuthError {
  constructor() {
    super('Too many attempts. Try again later.');
    this.name = 'TooManyAttemptsError';
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
// The minimum applies to new passwords only, so existing users are not locked out.
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
// A floor, not a full breached-password check.
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', 'passw0rd', '12345678', '123456789', '1234567890', '11111111',
  '00000000', 'qwertyuiop', 'qwerty123', '1q2w3e4r', 'iloveyou', 'sunshine', 'princess', 'football',
  'baseball', 'welcome1', 'abc12345', 'letmein123', 'trustno1', 'superman', 'starwars', 'computer',
  'whatever', 'admin123',
]);

// ---------------------------------------------------------------------------
// Password hashing
//
// Stored formats in users.password_hash:
//   scrypt$N$r$p$<salt b64>$<key b64>         current format, scrypt(password)
//   scrypt-sha256$N$r$p$<salt b64>$<key b64>  scrypt(sha256hex(password)): a legacy
//                                             hash wrapped in place by a migration
//   <64 hex chars>                            legacy unsalted sha256(password)
//
// The two legacy formats are upgraded to the current one on the next successful login.
// ---------------------------------------------------------------------------

const SCRYPT_PARAMS = { N: 2 ** 15, r: 8, p: 1 } as const;
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const LEGACY_SHA256 = /^[0-9a-f]{64}$/i;
// Ceilings for settings read from the database, so a corrupt or hostile row cannot exhaust the server.
const MAX_SCRYPT_MEMORY = 128 * 1024 * 1024;
const MAX_SCRYPT_P = 4;
const MAX_KEY_BYTES = 128;
const DUMMY_SALT = randomBytes(SALT_BYTES);
// One message for "no such account" and "wrong password".
const BAD_CREDENTIALS = 'Invalid email or password';

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** Postgres SQLSTATE for a violated unique constraint. */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function deriveKey(secret: string, salt: Buffer, keyLength: number, params: ScryptParams): Promise<Buffer> {
  // scrypt needs about 128 * N * r bytes; allow twice that so Node's default limit doesn't reject it.
  const maxmem = 256 * params.N * params.r;
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, keyLength, { ...params, maxmem }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Do the work of one scrypt check, so that failing fast doesn't reveal anything about the account. */
async function spendHashTime(password: string): Promise<void> {
  await deriveKey(password, DUMMY_SALT, KEY_BYTES, SCRYPT_PARAMS);
}

async function encodeScrypt(prefix: 'scrypt' | 'scrypt-sha256', secret: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(secret, salt, KEY_BYTES, SCRYPT_PARAMS);
  const { N, r, p } = SCRYPT_PARAMS;
  return [prefix, N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** The same characters can be typed as different byte sequences on different devices. */
function normalisePassword(password: string): string {
  return password.normalize('NFKC');
}

/** Hash a password in the current format. */
export function hashPassword(password: string): Promise<string> {
  return encodeScrypt('scrypt', normalisePassword(password));
}

export function isLegacyHash(stored: string): boolean {
  return LEGACY_SHA256.test(stored);
}

/**
 * Wrap an existing unsalted sha256 hex hash in scrypt, without knowing the password.
 * Intended for a one-off migration over the users table so legacy hashes are
 * protected even for users who never log in again.
 */
export function wrapLegacyHash(legacySha256Hex: string): Promise<string> {
  if (!isLegacyHash(legacySha256Hex)) {
    throw new Error('Not a legacy sha256 hex hash');
  }
  return encodeScrypt('scrypt-sha256', legacySha256Hex.toLowerCase());
}

function parseScrypt(stored: string): { prefix: string; params: ScryptParams; salt: Buffer; key: Buffer } | null {
  const parts = stored.split('$');
  if (parts.length !== 6) return null;
  const [prefix, nRaw, rRaw, pRaw, saltB64, keyB64] = parts;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  const valid =
    Number.isInteger(N) && N >= 2 ** 10 && N <= 2 ** 20 && (N & (N - 1)) === 0 &&
    Number.isInteger(r) && r >= 1 && r <= 32 &&
    Number.isInteger(p) && p >= 1 && p <= MAX_SCRYPT_P &&
    128 * N * r <= MAX_SCRYPT_MEMORY;
  if (!valid) return null;
  const salt = Buffer.from(saltB64, 'base64');
  const key = Buffer.from(keyB64, 'base64');
  if (salt.length === 0 || key.length < 16 || key.length > MAX_KEY_BYTES) return null;
  return { prefix, params: { N, r, p }, salt, key };
}

/**
 * Check a password against a stored hash in any supported format.
 * Returns whether it matched and whether the stored hash should be replaced
 * with one in the current format.
 */
export async function verifyPassword(
  password: string,
  stored: unknown,
): Promise<{ ok: boolean; needsRehash: boolean }> {
  if (typeof stored !== 'string') {
    await spendHashTime(password);
    return { ok: false, needsRehash: false };
  }

  if (LEGACY_SHA256.test(stored)) {
    const expected = Buffer.from(stored, 'hex');
    const actual = createHash('sha256').update(password, 'utf8').digest();
    const ok = timingSafeEqual(actual, expected);
    // A successful legacy login pays the scrypt cost when the hash is upgraded.
    if (!ok) await spendHashTime(password);
    return { ok, needsRehash: true };
  }

  const parsed = parseScrypt(stored);
  if (!parsed || (parsed.prefix !== 'scrypt' && parsed.prefix !== 'scrypt-sha256')) {
    await spendHashTime(password);
    return { ok: false, needsRehash: false };
  }
  // Wrapped legacy hashes were made from the raw bytes, so they must not be normalised.
  const secret = parsed.prefix === 'scrypt-sha256' ? sha256Hex(password) : normalisePassword(password);
  const actual = await deriveKey(secret, parsed.salt, parsed.key.length, parsed.params);
  const ok = timingSafeEqual(actual, parsed.key);
  const outdated =
    parsed.prefix !== 'scrypt' ||
    parsed.params.N !== SCRYPT_PARAMS.N ||
    parsed.params.r !== SCRYPT_PARAMS.r ||
    parsed.params.p !== SCRYPT_PARAMS.p;
  return { ok, needsRehash: outdated };
}

// ---------------------------------------------------------------------------

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger = console,
    // The default lives as long as this instance: create one AuthService per process,
    // or pass in a shared throttle.
    private readonly throttle: LoginThrottle = new MemoryLoginThrottle(),
  ) {}

  /**
   * Case-insensitive lookup. Existing data may already hold case-variants of one
   * address, so this returns every candidate: the exact match first, then oldest.
   */
  private findByEmail(email: string): Promise<Row[]> {
    return this.db.query(
      'SELECT id, email, password_hash FROM users WHERE lower(email) = lower($1) ORDER BY (email = $1) DESC, id LIMIT 5',
      [email],
    );
  }

  async signup(email: string, password: string): Promise<User> {
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (address.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(address)) {
      throw new AuthError('Invalid email address');
    }
    if (typeof password !== 'string' || !password) {
      throw new AuthError('Password is required');
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      throw new AuthError(`Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`);
    }

    const lowered = password.toLowerCase();
    if (COMMON_PASSWORDS.has(lowered) || lowered === address) {
      throw new AuthError('This password is too common or easy to guess');
    }

    const existing = await this.findByEmail(address);
    if (existing.length > 0) {
      throw new AuthError('An account with this email already exists');
    }

    const passwordHash = await hashPassword(password);
    let rows: Row[];
    try {
      rows = await this.db.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
        [address, passwordHash],
      );
    } catch (err) {
      // Another signup for this address may have won since the check above.
      // Needs the unique index in migrations/ to be applied.
      if (isUniqueViolation(err) && (await this.findByEmail(address)).length > 0) {
        throw new AuthError('An account with this email already exists');
      }
      throw err;
    }

    return { id: Number(rows[0].id), email: String(rows[0].email) };
  }

  async login(email: string, password: string): Promise<User> {
    const address = typeof email === 'string' ? email.trim() : '';
    if (!address || address.length > MAX_EMAIL_LENGTH) {
      throw new AuthError('Invalid email address');
    }
    if (typeof password !== 'string' || !password) {
      throw new AuthError('Password is required');
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new AuthError(BAD_CREDENTIALS);
    }

    const throttleKey = address.toLowerCase();
    if (!(await this.throttle.attempt(throttleKey))) {
      throw new TooManyAttemptsError();
    }

    const candidates = await this.findByEmail(address);
    if (candidates.length === 0) {
      await spendHashTime(password);
      throw new AuthError(BAD_CREDENTIALS);
    }

    for (const user of candidates) {
      const { ok, needsRehash } = await verifyPassword(password, user.password_hash);
      if (!ok) continue;
      if (needsRehash) {
        await this.upgradeHash(user, password);
      }
      // With case-variant duplicates, one owner's success must not reset the count for another's account.
      if (candidates.length === 1) {
        await this.clearAttempts(throttleKey);
      }
      return { id: Number(user.id), email: String(user.email) };
    }
    throw new AuthError(BAD_CREDENTIALS);
  }

  /** A throttle outage must not fail a login that has already been verified. */
  private async clearAttempts(key: string): Promise<void> {
    try {
      await this.throttle.reset(key);
    } catch (err) {
      this.logger.warn('Could not reset the login attempt count', err);
    }
  }

  /**
   * Replace a legacy hash with one in the current format. Failure is logged but
   * never blocks a login that has already been verified; it is retried next login.
   * The WHERE clause on the old hash avoids overwriting a password changed meanwhile.
   */
  private async upgradeHash(user: Row, password: string): Promise<void> {
    try {
      await this.db.query(
        'UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3',
        [await hashPassword(password), user.id, user.password_hash],
      );
    } catch (err) {
      this.logger.warn(`Password hash upgrade failed for user ${String(user.id)}`, err);
    }
  }
}
