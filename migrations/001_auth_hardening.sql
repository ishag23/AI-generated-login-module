-- PostgreSQL. Not run on any real environment. Apply by hand, one step at a time, on a copy first.
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block.

-- Step 1 (before deploy): new hashes are about 130 characters. Check the column type
-- and widen it if it is CHAR(n) or a short VARCHAR(n).
ALTER TABLE users ALTER COLUMN password_hash TYPE text;

-- Step 2 (before deploy): without this every login scans the whole table.
CREATE INDEX CONCURRENTLY users_email_lower_idx ON users (lower(email));

-- Step 3: list accounts that differ only by email case. Decide by hand which to keep
-- (merge or rename). The new code lets each of them keep logging in meanwhile.
SELECT lower(email) AS email, array_agg(id ORDER BY id) AS ids
FROM users
GROUP BY lower(email)
HAVING count(*) > 1;

-- Step 4 (once step 3 returns no rows): stops duplicate signups, including concurrent ones.
-- If this fails it leaves an INVALID index behind: drop it before retrying.
CREATE UNIQUE INDEX CONCURRENTLY users_email_lower_key ON users (lower(email));
DROP INDEX CONCURRENTLY users_email_lower_idx;
