import { defineConfig } from 'vitest/config';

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

