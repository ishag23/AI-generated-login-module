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
   normalise new emails. **Fixed.**
4. **Account enumeration.** "No account found" and "Incorrect password" are distinguishable, and
   login is faster when the user does not exist, because no hash is computed. Now that hashing is
   deliberately slow, that timing gap is large. Fix: one generic error plus a dummy hash
   verification when the user is missing. **Fixed for login** (see the signup caveat below).

### Medium

5. **Non-constant-time hash comparison** (`!==`). *Fixed as part of #2* (`timingSafeEqual`).
6. **Signup check-then-insert race.** Concurrent signups can both pass the existence check. This
   needs a unique constraint on email, with the unique violation (23505) mapped to `AuthError`. I
   can't see the schema. **Fixed in code; needs the unique index in `migrations/`.**
7. **No password policy.** A 1-character password is accepted and there is no maximum length.
   **Fixed.**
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

### #3 Email case
- Lookup is `WHERE lower(email) = lower($1)`; new signups are stored trimmed and lowercased.
  Existing rows are not rewritten.
- The old code allowed case-variant duplicates, so there may be some already. Login checks the
  password against up to 5 of them (exact match first, then oldest), so each owner still reaches
  their own account.

### #4 Account enumeration
- One message, "Invalid email or password", for an unknown email and a wrong password. **Any
  client that matched on the old messages must be updated.**
- Every failed login does one scrypt's worth of work, including for a missing account or a legacy
  or unreadable hash, so timing does not give it away.
- **Still open:** `signup()` says "An account with this email already exists". Hiding that needs an
  email verification flow, which changes how signup behaves, so it is a product decision.
- Addresses with case-variant duplicates do more than one scrypt. This goes away once they are merged.

### #6 Signup race
- A unique violation (23505) on insert becomes the usual duplicate-account `AuthError`, after
  confirming the email is the thing that exists. Other errors pass through unchanged.
- The code alone does not close the race: step 4 of the migration does.

### #7 Password rules
- New passwords must be 8 to 1024 characters. Login enforces only the maximum, so existing short
  passwords still work. A user whose existing password is over 1024 characters could not log in.
- There is no blocklist of common passwords (`password123` is accepted). Worth adding.

### Tests
59 in total (7 original): injection and hashing in `src/auth.test.ts`, plus
`src/email-case.test.ts`, `src/enumeration.test.ts` and `src/signup-rules.test.ts`. The new tests
for each fix were run and seen to fail before the fix was applied. The automated tests use the
in-memory fake.

I also ran the migration and the auth code once, by hand, against a temporary local PostgreSQL 17
with an **assumed** schema and the fixture rows: the migration applied, legacy login and upgrade
worked (the new hash is 130 characters), the injection payload was rejected, a concurrent signup
hit the unique index and returned the duplicate-account error, and the lookup used the index.
This used `psql` as the client, not your production driver or schema.

## Must verify before deploying (assumptions)
- **Apply `migrations/001_auth_hardening.sql`.** Steps 1 and 2 before deploy, 3 and 4 after
  reviewing duplicates.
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

## Recommended hash migration (not run)
A one-off job that, for each row whose `password_hash` matches `^[0-9a-f]{64}$`, sets it to
`wrapLegacyHash(password_hash)`. It is idempotent, safe to run while the new code is live, and
removes the crackable hashes immediately.
