import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1_MIGRATIONS } from '../src/worker/d1-migrations';
import { applyMigrations, ensureMigrated, MIGRATION_RETRY_MS, type Migration } from '../src/worker/migrate';

describe('D1_MIGRATIONS', () => {
  it('migrations/ をすべて書き出してある', () => {
    // TEST_MIGRATIONS は、書き出しのスクリプトと同じ readD1Migrations が migrations/ を読んだもの
    // （vitest.config.ts）。食い違えば、src/worker/d1-migrations.ts の書き出し忘れ
    // （`npm run migrations:embed`）
    expect(D1_MIGRATIONS).toEqual(env.TEST_MIGRATIONS);
  });
});

describe('applyMigrations', () => {
  const extra: Migration = {
    name: '9999_migrate_test.sql',
    queries: ['CREATE TABLE migrate_test (id INTEGER)', 'INSERT INTO migrate_test VALUES (1)'],
  };

  afterEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DROP TABLE IF EXISTS migrate_test'),
      env.DB.prepare('DELETE FROM d1_migrations WHERE name = ?').bind(extra.name),
    ]);
  });

  async function rowsOf(): Promise<number> {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM migrate_test').first<{ n: number }>();
    return row?.n ?? 0;
  }

  it('CLI で当てた記録を引き継ぎ、当たっていないものだけを当てて記録を残す', async () => {
    // テストの D1 には、setupFiles（applyD1Migrations）が CLI と同じ表に記録を残して当ててある。
    // 既存のものを当て直すと CREATE が「既にある」で落ちる
    await applyMigrations(env.DB, [...D1_MIGRATIONS, extra]);

    expect(await rowsOf()).toBe(1);
    const recorded = await env.DB.prepare('SELECT name FROM d1_migrations WHERE name = ?').bind(extra.name).first();
    expect(recorded).not.toBeNull();
  });

  it('当て直さない', async () => {
    await applyMigrations(env.DB, [extra]);
    // 2 回目で CREATE が走ると「既にある」で落ち、INSERT が走ると行が 2 つになる
    await applyMigrations(env.DB, [extra]);

    expect(await rowsOf()).toBe(1);
  });

  it('同時に当てても 1 回しか当たらず、どちらも失敗しない', async () => {
    // Worker の要求と DO の alarm が、別の isolate で同時に「未適用」と読んでから当てに行ったとき
    await Promise.all([applyMigrations(env.DB, [extra]), applyMigrations(env.DB, [extra])]);

    expect(await rowsOf()).toBe(1);
  });

  it('途中で落ちた 1 本は、記録も文も残さない', async () => {
    const broken: Migration = {
      name: extra.name,
      queries: ['CREATE TABLE migrate_test (id INTEGER)', 'THIS IS NOT SQL'],
    };

    await expect(applyMigrations(env.DB, [broken])).rejects.toThrow();
    const table = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name = 'migrate_test'").first();
    expect(table).toBeNull();
    const recorded = await env.DB.prepare('SELECT name FROM d1_migrations WHERE name = ?').bind(extra.name).first();
    expect(recorded).toBeNull();
  });
});

describe('ensureMigrated', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('失敗しても例外にせず、間を空けてから当て直し、当て終えたら D1 を引かない', async () => {
    // このファイルでは、まだ誰も ensureMigrated を呼んでいない（isolate の中の状態は当てていない）
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const broken = {
      prepare() {
        calls++;
        throw new Error('D1 is unavailable');
      },
    } as unknown as D1Database;

    await expect(ensureMigrated(broken)).resolves.toBeUndefined();
    expect(calls).toBe(1);
    // 空ける間は、当てに行かない
    await ensureMigrated(broken);
    expect(calls).toBe(1);

    vi.setSystemTime(1_000_000 + MIGRATION_RETRY_MS);
    const prepare = vi.spyOn(env.DB, 'prepare');
    await ensureMigrated(env.DB);
    expect(prepare).toHaveBeenCalled();
    prepare.mockClear();
    await ensureMigrated(env.DB);
    expect(prepare).not.toHaveBeenCalled();
  });
});
