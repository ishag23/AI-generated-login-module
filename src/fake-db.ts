import type { Database, Row } from './auth';

interface UserRecord {
  id: number;
  email: string;
  password_hash: string;
  [column: string]: unknown;
}

/**
 * Minimal in-memory stand-in for the users table. Supports the statement
 * shapes used by the auth module:
 *   SELECT <cols> FROM users WHERE lower(email) = lower($n) ORDER BY (email = $n) DESC, id LIMIT n
 *   INSERT INTO users (<cols>) VALUES ($n, ...) RETURNING <cols>
 *   UPDATE users SET password_hash = $n WHERE id = $n [AND password_hash = $n]
 *
 * Values must be passed as '$n' parameters. Any SQL containing a quoted
 * literal is rejected, so code that builds SQL by string concatenation
 * (an injection risk against the real database) fails in tests.
 */
export class FakeDatabase implements Database {
  readonly users: UserRecord[] = [];
  readonly log: { sql: string; params: unknown[] }[] = [];
  private nextId = 1;

  /** Insert rows directly, bypassing the auth module (e.g. legacy data). */
  seed(rows: Array<Partial<UserRecord> & { email: string; password_hash: string }>): void {
    for (const row of rows) {
      const id = row.id ?? this.nextId;
      this.users.push({ ...row, id });
      this.nextId = Math.max(this.nextId, id + 1);
    }
  }

  async query(sql: string, params: unknown[] = []): Promise<Row[]> {
    this.log.push({ sql, params });
    if (/['"]/.test(sql)) {
      throw new Error(`FakeDatabase: quoted literal in SQL, pass values as $n parameters: ${sql}`);
    }
    const text = sql.trim().replace(/\s+/g, ' ');

    const select = text.match(
      /^SELECT (.+) FROM users WHERE lower\(email\) = lower\((\$\d+)\) ORDER BY \(email = \2\) DESC, id LIMIT (\d+)$/i,
    );
    if (select) {
      const [, cols, raw, limit] = select;
      const email = String(this.resolve(raw, params));
      const matches = this.users
        .filter((u) => u.email.toLowerCase() === email.toLowerCase())
        .sort((a, b) => Number(b.email === email) - Number(a.email === email) || a.id - b.id);
      return matches.slice(0, Number(limit)).map((u) => this.pick(u, cols));
    }

    const insert = text.match(/^INSERT INTO users \((.+)\) VALUES \((.+)\) RETURNING (.+)$/i);
    if (insert) {
      const [, cols, values, returning] = insert;
      const names = cols.split(',').map((c) => c.trim());
      const raws = values.split(',').map((v) => v.trim());
      const record: UserRecord = { id: this.nextId++, email: '', password_hash: '' };
      names.forEach((name, i) => {
        record[name] = this.resolve(raws[i], params);
      });
      // Mirrors the unique index on lower(email).
      if (this.users.some((u) => u.email.toLowerCase() === record.email.toLowerCase())) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.users.push(record);
      return [this.pick(record, returning)];
    }

    const update = text.match(
      /^UPDATE users SET password_hash = (\$\d+) WHERE id = (\$\d+)(?: AND password_hash = (\$\d+))?$/i,
    );
    if (update) {
      const [, hashRaw, idRaw, oldRaw] = update;
      const id = Number(this.resolve(idRaw, params));
      const expected = oldRaw ? this.resolve(oldRaw, params) : undefined;
      for (const u of this.users) {
        if (u.id === id && (expected === undefined || u.password_hash === expected)) {
          u.password_hash = String(this.resolve(hashRaw, params));
        }
      }
      return [];
    }

    throw new Error(`FakeDatabase: unsupported query: ${sql}`);
  }

  private resolve(raw: string, params: unknown[]): unknown {
    if (!/^\$\d+$/.test(raw)) throw new Error(`FakeDatabase: expected a $n parameter, got: ${raw}`);
    return params[Number(raw.slice(1)) - 1];
  }

  private pick(record: UserRecord, cols: string): Row {
    if (cols.trim() === '*') return { ...record };
    const row: Row = {};
    for (const col of cols.split(',').map((c) => c.trim())) row[col] = record[col];
    return row;
  }
}
