import { readdir, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, closeDatabase } from './db.js';

// 基于 import.meta.url 定位迁移目录，避免依赖进程 cwd（后者在线上从其它目录运行时极易踩坑）。
// 源码运行（tsx）：../migrations → backend/migrations
// 编译运行（dist/src/migrate.js）：../migrations → dist/migrations（build 时由脚本复制）
const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = resolve(currentDir, '../migrations');

async function migrate(): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    const [existing] = await sql<{ name: string }[]>`SELECT name FROM schema_migrations WHERE name = ${file}`;
    if (existing) continue;
    const source = await readFile(resolve(migrationsDirectory, file), 'utf8');
    await sql.begin(async (transaction) => {
      await transaction.unsafe(source);
      await transaction`INSERT INTO schema_migrations (name) VALUES (${file})`;
    });
    console.log(`Applied ${file}`);
  }
}

migrate().finally(closeDatabase).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

