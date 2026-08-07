import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  CORS_ORIGIN: z.string().default('http://127.0.0.1:5500'),
  // 是否由后端托管前端静态文件（单进程模式）。true 时需配合 STATIC_DIR 指向前端目录。
  SERVE_STATIC: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // 前端静态文件根目录（被托管的 build/export 目录），未指定时默认取项目里 download-package。
  STATIC_DIR: z.string().optional(),
  ENTERPRISE_PHONE: z.string().default('400-000-0000')
  ,COOKIE_NAME: z.string().default('hp_session')
  ,COOKIE_SECURE: z.enum(['true', 'false']).optional().transform((value) => value === undefined ? process.env.NODE_ENV === 'production' : value === 'true')
  ,MIAOYING_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true')
  ,MIAOYING_BASE_URL: z.string().url().default('http://miaoying.zxkang.com/api')
  ,MIAOYING_USERNAME: z.string().default('')
  ,MIAOYING_PASSWORD: z.string().default('')
  ,MIAOYING_CLIENT_ID: z.string().default('')
  ,MIAOYING_CLIENT_CERT: z.string().default('')
  ,MIAOYING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000)
  ,TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((value) => value === 'true')
});

export type AppConfig = z.infer<typeof schema>;
export const config: AppConfig = schema.parse(process.env);

if (config.NODE_ENV === 'production' && config.MIAOYING_ENABLED && !config.MIAOYING_BASE_URL.startsWith('https://')) {
  throw new Error('生产环境启用妙应接口时，MIAOYING_BASE_URL 必须使用 HTTPS');
}

