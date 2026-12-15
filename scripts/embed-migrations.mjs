// migrations/*.sql を、Worker が自分で当てるために TS のモジュールへ書き出す（issue #148）。
// パッケージは tsc でビルドするので、SQL を import できない。文への分け方は、wrangler と
// テストが当てるのと同じ readD1Migrations に任せる
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readD1Migrations } from '@cloudflare/vitest-plugin';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const migrations = await readD1Migrations(join(root, 'migrations'));

const body = [
  '// scripts/embed-migrations.mjs が migrations/*.sql から書き出す。手で編集しないこと',
  '',
  "import type { Migration } from './migrate';",
  '',
  'export const D1_MIGRATIONS: readonly Migration[] = [',
  ...migrations.map(({ name, queries }) => `  ${JSON.stringify({ name, queries })},`),
  '];',
  '',
].join('\n');

await writeFile(join(root, 'src', 'worker', 'd1-migrations.ts'), body);
