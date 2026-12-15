import { D1_MIGRATIONS } from './d1-migrations';

/**
 * D1 のマイグレーションを Worker 自身が当てる（issue #148。理由は docs/package.md）。
 * 記録先は wrangler / cf と同じ `d1_migrations`（同じ列）なので、CLI で当てた分は当て直さない
 */

export interface Migration {
  name: string;
  queries: string[];
}

const TABLE = 'd1_migrations';

/**
 * まだ当たっていないマイグレーションを当てる。1 本ごとに、文と記録の INSERT を 1 つの
 * `batch()` にまとめる（D1 の batch はトランザクションなので、途中で落ちても半端に残らない）。
 *
 * 別の isolate が同時に同じ 1 本を当てることがある（Worker の要求と DO の alarm が重なったとき）。
 * 後から来た方は CREATE が「既にある」で失敗して丸ごと巻き戻るので、記録を読み直し、当たって
 * いれば先へ進む
 */
export async function applyMigrations(db: D1Database, migrations: readonly Migration[]): Promise<void> {
  const applied = await appliedNames(db);
  if (migrations.every((m) => applied.has(m.name))) return;

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
    )
    .run();
  const record = db.prepare(`INSERT INTO ${TABLE} (name) VALUES (?)`);
  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    try {
      await db.batch([...migration.queries.map((query) => db.prepare(query)), record.bind(migration.name)]);
    } catch (err) {
      if (!(await appliedNames(db)).has(migration.name)) throw err;
    }
  }
}

/** 当たっているマイグレーションの名前。表がまだ無ければ空 */
async function appliedNames(db: D1Database): Promise<Set<string>> {
  try {
    const { results } = await db.prepare(`SELECT name FROM ${TABLE}`).all<{ name: string }>();
    return new Set(results.map((row) => row.name));
  } catch (err) {
    if (/no such table/i.test(String(err))) return new Set();
    throw err;
  }
}

/** 失敗した後、当て直すまで空ける時間 */
export const MIGRATION_RETRY_MS = 30_000;

let migrated = false;
let retryAt = 0;

/**
 * isolate ごとに、当て終えるまで当てる。**当て終えたら、要求のたびに D1 を引かない。**
 *
 * - 当て終えたかどうかだけを覚え、Promise は覚えない。ほかの要求が作った Promise を待つと、
 *   その要求が途中で切れたときに、待っている要求も止まる。当て終える前に要求が重なれば、
 *   それぞれが当てに行く（applyMigrations は同時に当てても 1 回しか当たらない）
 * - **失敗しても例外にしない**（ログに残す）。D1 が一時的に使えないだけで、D1 を使わない画面の
 *   アセットや、DO の alarm の期限の処理まで止めないため。D1 を使う処理は、それぞれで失敗する。
 *   要求のたびに当て直さないよう、`MIGRATION_RETRY_MS` だけ空ける
 */
export async function ensureMigrated(db: D1Database): Promise<void> {
  if (migrated || Date.now() < retryAt) return;
  try {
    await applyMigrations(db, D1_MIGRATIONS);
    migrated = true;
  } catch (err) {
    retryAt = Date.now() + MIGRATION_RETRY_MS;
    console.error('wema-kake: failed to apply D1 migrations; retrying later', err);
  }
}
