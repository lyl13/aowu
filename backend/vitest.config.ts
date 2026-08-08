import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'vitest/config';

// 强制加载 .env.test（指向独立测试库），供集成测试使用。
// 用 override=true 覆盖默认的 .env 开发库连接，确保测试绝不误连开发/生产库。
// config.ts 内的 dotenv/config 对已存在的变量不覆盖，因此这里设置后不会被打回。
loadDotenv({ path: '.env.test', override: true, quiet: true });

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    // 集成测试安全要求：所有测试统一以 NODE_ENV=test 运行，
    // 使 db.ts 走 test 模式（max=2），并让测试内置的"禁止误连生产库"守卫成立。
    env: {
      NODE_ENV: 'test'
    }
  }
});

