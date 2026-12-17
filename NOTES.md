# Notes: production review of the auth module

This module does **authentication** only (signup, login, password storage). It has no
authorization, sessions or tokens, so those are not covered by this review.

## Problems found, by severity

Line references are to the code as received (the first commit).

| # | Severity | Problem | Status |
|---|----------|---------|--------|
| 1 | Critical | SQL injection in the email lookup (`auth.ts:32`) | Fixed |
| 2 | Critical | Passwords stored as unsalted SHA-256 (`auth.ts:23`) | Fixed; run the wrap job |
| 3 | High | Case-sensitive email lookup on mixed-case data | Fixed |
| 4 | High | Login reveals which emails have accounts | Fixed for login; **signup still does** |
| 5 | Medium | Hash comparison not constant-time | Fixed |
| 6 | Medium | Two simultaneous signups can both succeed | Fixed; needs the unique index |
| 7 | Medium | No password rules | Fixed |
| 8 | Medium | Missing or non-string input crashed with `TypeError` | Fixed |
| 9 | Low | No limit on login attempts | Fixed per email; **per-IP limit still needed** |
| 10 | Low | No email length limit; passwords not Unicode-normalised | Fixed |
| 11 | Low | Fake database accepted injectable SQL, so tests hid #1 | Fixed |
| 12 | Low | README asks for Node 22.12+, machine default was 20 | `.nvmrc` added; tests pass on 20 and 22 |

### Why the critical ones matter
1. The email was pasted into the SQL string and `login()` did not validate it. An email such as
   `x' UNION SELECT 1, 'x', '<sha256 of "pw">' --` with password `pw` returned a row with a hash
   the attacker chose, logging them in as user 1. It also allowed reading or changing the table.
2. SHA-256 is very fast to guess and had no salt. A leaked table would give up most passwords. All
   ~40,000 existing rows use it, so simply switching would have locked everyone out.

## What I changed
- **Injection:** parameterised query; input type and length checks. The fake database now rejects
  any SQL containing a quoted value.
- **Hashing:** salted scrypt (N=2^15, r=8, p=1), stored with its settings. Old SHA-256 hashes still
  work and are upgraded on the next login. `wrapLegacyHashes()` protects the rest without needing
  anyone's password. Settings read from the database are limited (128 MiB, p ≤ 4).
- **Email case:** `lower(email)` lookup; new emails trimmed and lowercased. Case-variant duplicates
  already in the table each still reach their own account (up to 5 per address).
- **Enumeration:** one message, "Invalid email or password", and the same hashing work whether or
  not the account exists.
- **Signup race:** unique violation is reported as "account already exists".
- **Passwords:** 8 to 1024 characters for new ones, a short list of common passwords refused, the
  email refused as a password, Unicode normalised (NFKC). Existing passwords are not affected by
  the minimum or the list.
- **Attempt limit:** 10 per email per 15 minutes, then `TooManyAttemptsError`.

## Behaviour changes that callers must know about
- Old messages "No account found…" and "Incorrect password" are gone.
- `login()` can now throw `TooManyAttemptsError` (a subclass of `AuthError`): answer HTTP 429.
- New emails are stored in lowercase.
- Signup refuses weak passwords it used to accept.

## Still open
- **Signup enumeration.** "An account with this email already exists" reveals registered
  addresses. Fixing it needs an email verification flow that sends mail and changes what signup
  returns. That is a product decision, so I did not invent one.
- **Email verification, password reset, two-factor login:** none exist.
- **Per-IP rate limiting** in the HTTP layer. The per-email limit does not stop one password being
  tried against many accounts, or a flood of signups.
- **The attempt limit is in memory.** It is per process and resets on restart. With several
  servers, implement `LoginThrottle` over a shared store. Create one `AuthService` per process,
  not one per request. It also lets an attacker lock a known email out for 15 minutes.
- **The common-password list is very short.** A breached-password check would be better.

## Deploy checklist
1. Back up the `users` table.
2. Run steps 1 and 2 of `migrations/001_auth_hardening.sql` (column width, `lower(email)` index).
   New hashes are 130 characters, so a `VARCHAR(64)` column would break signup.
3. Confirm production really stores lowercase hex `sha256(password)`, no salt or pepper. The
   fixtures match that shape, but I could not confirm it.
4. Deploy the code. Allow ~45 ms of CPU (measured on my laptop) and 32 MiB of memory per hash.
5. Run `wrapLegacyHashes()` from a script with your database client (about 30 minutes).
6. Review duplicate emails, then run steps 3 and 4 of the migration.

**Rollback:** the old code cannot read the new hashes. Once users are upgraded or the job has run,
rolling back would lock them out, so keep `verifyPassword` in any rollback build.

## Verification
- 79 tests (7 original), passing on Node 20.16 and 22.22; typecheck clean.
- The injection and hashing tests were run against the original code: 33 of 35 failed there.
  Tests for email case, enumeration, the signup race, password rules and password hardening were
  also seen to fail before their fixes. The attempt limit and wrap job are new features.
- Run by hand against a temporary local PostgreSQL 17 with an **assumed** schema: migration,
  legacy upgrade, injection attempt, concurrent signup, index use, wrap job and attempt limit.
  The client was `psql`, not your production driver.

## Mistakes I caught in my own fixes
A second pass found that the first limits on stored scrypt settings still allowed a row to demand
gigabytes of memory, and that the job to wrap old hashes had been promised but not written. Both
are fixed.
