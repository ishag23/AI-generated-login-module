# Notes: production review of the auth module

## Problems found, by severity

### Critical (block the release)

1. **SQL injection in `findByEmail`** (`src/auth.ts`, original line 32). The email was
   interpolated into the SQL string, and `login()` did no validation at all. A payload such as
   `x' UNION SELECT 1, 'x', '<sha256 of "pw">' --` with password `pw` returns a row whose hash the
   attacker chose, so they log in as user 1. Against the real database it also allows reading or
   modifying the whole `users` table. Signup was exposed too, because the email regex allows `'`.
   **Fixed.**
2. **Unsalted, fast SHA-256 password hashing.** GPUs try billions of SHA-256 guesses a second, and
   identical passwords produce identical hashes. If the table leaks, most of the ~40,000 passwords
   can be cracked. All existing rows use this format, so a naive switch would lock every user out.
   **Fixed, keeping existing users working (see below).**

### High

3. **Case-sensitive email lookup on mixed-case data.** The fixtures include
   `Marta.Lopez@Example.com` and `OLGA.IVANOVA@EXAMPLE.COM`. Typing a different case gives
   "No account found", and signup allows a case-variant duplicate account. Fix: look up with
   `lower(email) = lower($1)` (plus a functional index on `lower(email)` for 40k rows), and
   normalise new emails. *Not fixed yet.*
4. **Account enumeration.** "No account found" and "Incorrect password" are distinguishable, and
   login is faster when the user does not exist, because no hash is computed. Now that hashing is
   deliberately slow, that timing gap is large. Fix: one generic error plus a dummy hash
   verification when the user is missing. *Not fixed yet.*

### Medium

5. **Non-constant-time hash comparison** (`!==`). *Fixed as part of #2* (`timingSafeEqual`).
6. **Signup check-then-insert race.** Concurrent signups can both pass the existence check. This
   needs a unique constraint on email, with the unique violation (23505) mapped to `AuthError`. I
   can't see the schema. *Not fixed.*
7. **No password policy.** A 1-character password is accepted and there is no maximum length.
   *Not fixed.*
8. **Non-string input crashed with a `TypeError`** instead of an `AuthError` (e.g. `password`
   missing from a JSON body). *Fixed as part of #1* (input type and length checks).

### Low / notes

9. No rate limiting or lockout on login, so brute force is possible. This belongs in the HTTP
   layer, but it must exist before this goes live.
10. No maximum email length (254) was enforced (*fixed*). Passwords are not Unicode-normalised.
11. The tests and the fake DB hid #1: the fake DB accepted inline quoted literals, so injectable
    SQL passed every test. *Fixed*: the fake DB now rejects any quoted literal.

## What I changed

### #1 SQL injection
- `findByEmail` uses a parameterised query: `WHERE email = $1`.
- `login()` and `signup()` reject non-string or over-long (>254) emails and non-string or empty
  passwords with `AuthError`, before touching the DB. This is defence in depth; the parameter is
  the real fix.
- `FakeDatabase` throws on any SQL containing a quote, so string-built SQL fails the test suite
  from now on.

### #2 Password hashing
- New hashes use **scrypt** (built into Node, no native dependency, async so it does not block the
  event loop). Settings: N=2^15, r=8, p=1, a random 16-byte salt, and a 64-byte key. They are
  stored as `scrypt$N$r$p$<salt>$<key>`, so the settings can be raised later.
- `verifyPassword` understands three formats:
  - `scrypt$…`: current.
  - `<64 hex>`: legacy unsalted SHA-256. Compared in constant time.
  - `scrypt-sha256$…`: a legacy hash wrapped in scrypt by a migration (see below).
- **Upgrade on login:** when a legacy or outdated hash verifies, it is re-hashed with scrypt via
  `UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3`. The old-hash
  condition avoids overwriting a password changed concurrently. If the update fails, the error is
  logged and the login still succeeds; it is retried on the next login.
- `wrapLegacyHash(hex)` lets a one-off migration protect **all** legacy rows now, without
  knowing passwords: `password_hash = scrypt(existing_sha256_hex)`. Without it, users who never
  log in again keep a crackable hash forever.
- Unknown, null or corrupt stored hashes are rejected as "Incorrect password" instead of throwing.
  The scrypt settings parsed from the DB are bounds-checked, so a bad row can't trigger a huge
  memory allocation.

### Tests added (`src/auth.test.ts`, 28 new, 35 total)
- Injection: the UNION payload cannot log in, classic payloads are treated as data, the email is
  always passed as a parameter, an email containing `'` is stored as typed, the fake DB rejects
  literals, and malformed input gives `AuthError` without a DB call.
- Hashing: the scrypt format is used and salts differ, wrong passwords are rejected, legacy
  SHA-256 users (including the anonymised fixture rows) can log in and are upgraded exactly once,
  wrong passwords leave legacy hashes untouched, the stored hash itself is not accepted as a
  password, a failed upgrade still logs in, a concurrently changed hash is not overwritten,
  wrapped hashes work and are upgraded, and unusable stored hashes are rejected cleanly.
- I checked the tests against the original `auth.ts`: 33 of 35 fail there and all 35 pass on the
  fix.

## Must verify before deploying (assumptions)
- **`password_hash` column width.** New hashes are ~130 characters. If the column is `CHAR(64)` or
  `VARCHAR(64)`, it must be widened first or every signup fails.
- **Legacy format.** I assumed the current production code stores lowercase hex
  `sha256(password)` with no salt or pepper. The fixtures match that shape, but I could not
  confirm it.
- **Rollback.** Once rows are upgraded to `scrypt$…`, the old production code can't verify them.
  Rolling back after deploy would lock those users out, so a rollback plan needs this module, or
  at least its verify function, kept.
- **Load.** scrypt at these settings costs ~50–100 ms of CPU and 32 MiB of memory per login or
  signup. Size the servers accordingly, and add rate limiting (#9).

## Recommended migration (not run)
A one-off job that, for each row whose `password_hash` matches `^[0-9a-f]{64}$`, sets it to
`wrapLegacyHash(password_hash)`. It is idempotent, safe to run while the new code is live, and
removes the crackable hashes immediately.
