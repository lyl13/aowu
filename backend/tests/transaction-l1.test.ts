import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

/**
 * L1 —— 请求级事务收尾不依赖 HTTP 状态码。
 *
 * 目标：事务「提交 / 回滚」只能由「业务是否真的抛异常」决定，与响应状态码解耦。
 *   - handler 未抛异常（含业务主动 reply 4xx 的直接返回，如 reply.notFound / reply.code(4xx).send）
 *     → 收尾提交；
 *   - handler 抛异常并流经 setErrorHandler → 置 request.txRollback → 收尾回滚。
 *
 * 本测试复刻 server.ts 中「setErrorHandler 打标记 + onResponse 按标记收尾」的钩子对，
 * 用独立的 stub 记录 closeRequestDb 收到的 rollback 布尔值，验证语义边界。无需连接数据库。
 */
function buildApp() {
  const app: FastifyInstance = Fastify({ logger: false });

  // 与 server.ts 相同的两段钩子：
  // 1) 统一错误处理器 → 打回滚标记（仅当真正抛异常时才会执行到）。
  app.setErrorHandler((error, request, reply) => {
    (request as FastifyRequest & { txRollback?: boolean }).txRollback = true;
    const status = typeof (error as { statusCode?: number }).statusCode === 'number'
      ? (error as { statusCode: number }).statusCode
      : 500;
    return reply.code(status).send({ error: String((error as Error).message ?? 'Internal Error') });
  });
  // 2) onResponse 收尾 → 只读 request.txRollback，不再读 reply.statusCode。
  app.addHook('onResponse', async (request, _reply) => {
    const rollback = !!(request as FastifyRequest & { txRollback?: boolean }).txRollback;
    records.push(rollback);
  });

  // ① 成功（200）→ 应提交
  app.get('/ok', async () => ({ ok: true }));
  // ② 业务主动 reply 4xx（不抛异常）→ 应提交
  app.get('/notfound', async (_req, reply) => {
    return reply.code(404).send({ error: 'NOT_FOUND' });
  });
  app.get('/conflict', async (_req, reply) => {
    return reply.code(409).send({ error: 'CONFLICT' });
  });
  // ③ 业务主动 reply 4xx（sensible 风格通知），仍不抛异常 → 应提交
  app.get('/sensible-notfound', async (_req, reply) => {
    return reply.status(404).send({ error: 'RESOURCE_NOT_FOUND' });
  });
  // ④ 抛异常 → 应回滚
  app.get('/throws', async () => {
    throw new Error('boom');
  });

  return app;
}

const records: boolean[] = [];

describe('L1 事务收尾：提交/回滚与 HTTP 状态码解耦', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    records.length = 0;
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('成功 200 → 提交（rollback=false）', async () => {
    const res = await app.inject({ method: 'GET', url: '/ok' });
    expect(res.statusCode).toBe(200);
    expect(records.at(-1)).toBe(false);
  });

  it('业务主动 reply 404 / 409（不抛异常）→ 提交（rollback=false）', async () => {
    const r404 = await app.inject({ method: 'GET', url: '/notfound' });
    expect(r404.statusCode).toBe(404);
    const r409 = await app.inject({ method: 'GET', url: '/conflict' });
    expect(r409.statusCode).toBe(409);
    const rs = await app.inject({ method: 'GET', url: '/sensible-notfound' });
    expect(rs.statusCode).toBe(404);
    // 三条业务性 4xx 都应提交，不误回滚。
    expect(records.slice(-3)).toEqual([false, false, false]);
  });

  it('handler 抛异常（走 setErrorHandler）→ 回滚（rollback=true）', async () => {
    const res = await app.inject({ method: 'GET', url: '/throws' });
    expect(res.statusCode).toBe(500);
    expect(records.at(-1)).toBe(true);
  });
});

