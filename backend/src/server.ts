import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import sensible from '@fastify/sensible';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { resolve } from 'node:path';
import { config } from './config.js';
import { sql, closeDatabase } from './db.js';
import { registerAuthSupport } from './auth.js';
import { closeRequestDb } from './services/db-scope.js';
import { normalizeError } from './errors.js';
import { authRoutes } from './routes/auth.js';
import { patientRoutes } from './routes/patients.js';
import { visitRoutes } from './routes/visits.js';
import { processingOrderRoutes } from './routes/processing-orders.js';
import { organizationRoutes } from './routes/organizations.js';
import { memberRoutes } from './routes/members.js';
import { catalogRoutes } from './routes/catalog.js';
import { formulaRoutes } from './routes/formulas.js';
import { enterpriseFormulaRoutes } from './routes/enterprise-formulas.js';
import { prescriptionRoutes } from './routes/prescriptions.js';
import { treatmentRoutes } from './routes/treatments.js';
import { settingRoutes } from './routes/settings.js';
import { auditLogRoutes } from './routes/audit-logs.js';
import { statisticRoutes } from './routes/statistics.js';
import { draftRoutes } from './routes/drafts.js';
import { enterpriseRoutes } from './routes/enterprise.js';
import { startProcessingScheduler } from './services/processing-scheduler.js';
import { startCleanupTask } from './services/cleanup-task.js';
import { verifyCsrf } from './services/csrf.js';
import { miaoyingRoutes } from './routes/miaoying.js';
import { importRoutes } from './routes/imports.js';
import { uploadRoutes } from './routes/uploads.js';

const app = Fastify({ logger: config.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty' } } : true, trustProxy: config.TRUST_PROXY ? '127.0.0.1' : false });

await app.register(sensible);
await app.register(cookie);
await app.register(multipart, {
  limits: { files: 1, fileSize: 5 * 1024 * 1024, fields: 10, parts: 12 }
});
await app.register(cors, {
  origin: config.CORS_ORIGIN.split(',').map((origin) => origin.trim()),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
  credentials: true
});
await app.register(jwt, { secret: config.JWT_SECRET, cookie: { cookieName: config.COOKIE_NAME, signed: false } });
await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });
await registerAuthSupport(app);
app.addHook('preHandler', verifyCsrf);
app.addHook('onSend', async (_request, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:3000 http://localhost:3000; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  if (config.NODE_ENV === 'production') reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  return payload;
});

// 阶段 B：请求级 RLS 事务收尾（L1 修复）。
// 事务结果不再由 HTTP 状态码决定，而由「该请求的业务是否抛异常」决定：
//   - handler 未抛异常（包括业务主动 reply 4xx 的直接返回）→ 提交；
//   - handler 抛异常并流经 setErrorHandler → 其首个回调把 request.txRollback 置位 → 收尾时回滚。
// 故 onResponse 不再读取 reply.statusCode，唯一依据是 request.txRollback。
// 注意：不要在 onError 里处理——Fastify 禁止在 onError 中 send，且与错误处理器会冲突（FST_ERR_SEND_INSIDE_ONERR）。
// 未在请求中调用 requestDb()（未启用 RLS 的路由）时，request.rlsDb 为 undefined，这里直接跳过。
app.setErrorHandler((error, request, reply) => {
  // L1：凡异常流经统一错误处理器，即代表本请求业务执行失败 → 请求级事务应回滚。
  request.txRollback = true;
  const normalized = normalizeError(error);
  return reply.code(normalized.statusCode).send(normalized);
});

app.addHook('onResponse', async (request) => {
  const rollback = !!request.txRollback;
  await closeRequestDb(request, rollback);
});

// 未匹配到任何路由（含 /api 下不存在的资源）同样输出统一错误结构 NOT_FOUND。
// 注意：SERVE_STATIC=true 时下方分支会再 setNotFoundHandler 覆盖一次（负责 SPA 回退）。
app.setNotFoundHandler((request, reply) => {
  void reply.code(404).send({ error: 'NOT_FOUND', code: 'NOT_FOUND', message: '资源不存在', statusCode: 404 });
});

app.get('/health', async () => { const [result] = await sql<{ ok: number }[]>`SELECT 1 AS ok`; return { status: result?.ok === 1 ? 'ok' : 'degraded', service: 'herbal-clinic-backend' }; });
await app.register(authRoutes, { prefix: '/api/auth' });
await app.register(organizationRoutes, { prefix: '/api/organizations' });
await app.register(memberRoutes, { prefix: '/api/members' });
await app.register(patientRoutes, { prefix: '/api/patients' });
await app.register(visitRoutes, { prefix: '/api/visits' });
await app.register(prescriptionRoutes, { prefix: '/api/prescriptions' });
await app.register(draftRoutes, { prefix: '/api/drafts' });
await app.register(catalogRoutes, { prefix: '/api/catalog' });
await app.register(formulaRoutes, { prefix: '/api/formulas' });
await app.register(enterpriseFormulaRoutes, { prefix: '/api/enterprise/formulas' });
await app.register(processingOrderRoutes, { prefix: '/api/processing-orders' });
await app.register(treatmentRoutes, { prefix: '/api/treatments' });
await app.register(settingRoutes, { prefix: '/api/settings' });
await app.register(auditLogRoutes, { prefix: '/api/audit-logs' });
await app.register(statisticRoutes, { prefix: '/api/statistics' });
await app.register(enterpriseRoutes, { prefix: '/api/enterprise' });
await app.register(miaoyingRoutes, { prefix: '/api/miaoying' });
await app.register(importRoutes, { prefix: '/api/enterprise/imports' });
await app.register(uploadRoutes, { prefix: '/api/uploads' });

// 对象存储：将本地上传目录以 /uploads 对外静态托管（上传接口返回的相对 URL 直接可访问）。
// UPLOAD_DIR 未配置时默认 backend/uploads；启动时确保目录存在。
{
  const uploadRoot = config.UPLOAD_DIR || resolve(process.cwd(), 'uploads');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(uploadRoot, { recursive: true }));
  try {
    await app.register(fastifyStatic, {
      root: uploadRoot,
      prefix: '/uploads/',
      decorateReply: false
    });
  } catch (error) {
    app.log.warn(`uploads 静态目录注册失败：${(error as Error)?.message ?? error}`);
  }
}

// #5 单进程托管前端静态文件（可选）：SERVE_STATIC=true 时启用。
// 前端已默认走同域相对路径 `/api`，故由本服务直接提供页面，/api 即为后端自身。
if (config.SERVE_STATIC) {
  const staticRoot = config.STATIC_DIR
    ? resolve(config.STATIC_DIR)
    : resolve(process.cwd(), '../download-package'); // 默认取 backend 上级的 download-package；可经 config.STATIC_DIR 覆盖
  await app.register(fastifyStatic, {
    root: staticRoot,
    prefix: '/'
  });
  // SPA 回退：GET 非 /api 路径找不到静态资源时回退到 index.html
  app.setNotFoundHandler((request, reply) => {
    if (request.method === 'GET' && !request.url.startsWith('/api/')) {
    void reply.type('text/html').sendFile('index.html');
      return;
}
    void reply.code(404).send({ error: 'NOT_FOUND', message: '资源不存在' });
  });
  app.log.info(`Static files served from ${staticRoot}`);
}

// L4：冷静期状态机独立后台任务（每 60s 扫描推进 cooling → awaiting_confirmation）。
// 优雅关闭时停止定时器，避免信号后仍尝试访问数据库。
const stopProcessingScheduler = startProcessingScheduler(app);

// 后台清理任务（每小时）：清理过期幂等记录与过期会话，防止数据膨胀。
const stopCleanupTask = startCleanupTask(app);

const shutdown = async (): Promise<void> => {
  stopProcessingScheduler();
  stopCleanupTask();
  await app.close();
  await closeDatabase();
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

await app.listen({ host: config.HOST, port: config.PORT });


