// 通过 psql 执行 run_cleanup.sql（绕过 RLS 问题）
import { execSync } from 'child_process';
import { config } from '../src/config.js';
import { writeFileSync, unlinkSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

// 读取 run_cleanup.sql 并添加 COMMIT
const rawSql = readFileSync(resolve(__dirname, 'run_cleanup.sql'), 'utf8');
// Remove the final -- Auto-rollback comment, add COMMIT
const finalSql = rawSql.replace(/-- Auto-rollback.*$/m, 'COMMIT;\n');

const tmpFile = resolve(__dirname, '_cleanup_tmp.sql');
writeFileSync(tmpFile, finalSql, 'utf8');

try {
  const dbUrl = new URL(config.DATABASE_URL);
  const psql = '"C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe"';
  const cmd = `${psql} -v ON_ERROR_STOP=1 -U ${decodeURIComponent(dbUrl.username)} -d ${dbUrl.pathname.slice(1)} -f "${tmpFile}"`;
  
  console.log('Executing cleanup via psql...');
  execSync(cmd, {
    env: { ...process.env, PGPASSWORD: decodeURIComponent(dbUrl.password) },
    stdio: 'inherit',
  });
  console.log('Done.');
} finally {
  unlinkSync(tmpFile);
}