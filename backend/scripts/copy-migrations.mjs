// 将顶层 migrations/ 复制到 dist/migrations，供编译后的 migrate.js 使用。
import { cp, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const source = resolve(root, 'migrations');
const target = resolve(root, 'dist/migrations');

try {
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true });
  console.log(`Copied migrations -> ${target}`);
} catch (error) {
  console.error('Failed to copy migrations:', error);
  process.exitCode = 1;
}
