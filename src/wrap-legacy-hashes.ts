import { type Database, isLegacyHash, wrapLegacyHash } from './auth';

/**
 * One-off job: protect every remaining unsalted sha256 hash without knowing any
 * password. Safe to run while the application is live, and to run again if it
 * stops part-way. About 30 minutes for 40,000 rows at ~45 ms per hash.
 *
 * Call it from a script that supplies your production Database, after the code
 * that understands `scrypt-sha256$` hashes is deployed.
 */
export async function wrapLegacyHashes(
  db: Database,
  { batchSize = 500 } = {},
): Promise<{ wrapped: number; skipped: number }> {
  let lastId = 0;
  let wrapped = 0;
  let skipped = 0;

  for (;;) {
    const rows = await db.query(
      'SELECT id, password_hash FROM users WHERE id > $1 AND length(password_hash) = 64 ORDER BY id LIMIT $2',
      [lastId, batchSize],
    );
    if (rows.length === 0) return { wrapped, skipped };

    for (const row of rows) {
      lastId = Number(row.id);
      const legacy = row.password_hash;
      if (typeof legacy !== 'string' || !isLegacyHash(legacy)) {
        skipped += 1; // 64 characters but not hex: leave it for a person to look at
        continue;
      }
      const updated = await db.query(
        'UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3 RETURNING id',
        [await wrapLegacyHash(legacy), row.id, legacy],
      );
      wrapped += updated.length;
    }
  }
}
