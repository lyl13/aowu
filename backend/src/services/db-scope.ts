import type { FastifyRequest } from 'fastify';
import type { Sql } from 'postgres';
import { sql } from '../db.js';

/**
 * 阶段 B：请求级 RLS 作用域。
 *
 * 安全要求：RLS 依赖请求级 `app.org_id`，而该值必须在“跑在该连接上的当前事务”内生效，
 * 且事务结束（COMMIT/ROLLBACK）后 `SET LOCAL` 自动失效，回池的连接状态干净——
 * 这正是「防串实例 / 防跨请求串号」的关键。
 *
 * 实现：为单个请求惰性保留（reserve）一条专用连接并开启事务，事务内 `SET LOCAL app.org_id`。
 * 之后该请求的所有 DB 读写都走这条连接（同一事务），避免访问不同池连接导致 RLS 取不到机构号。
 * 未真正使用 RLS 的请求不会 reserve，避免无谓占用池连接（max=10）。
 */

/** ROOT 哨兵：企业账号（organization_id IS NULL）跨机构只读。 */
const ROOT = 'ROOT';

/**
 * 惰性获取当前请求的作用域数据库句柄（保留连接 + 已开启的事务，且已 SET LOCAL app.org_id）。
 * 首次调用时建立，后续复用缓存的连接。调用方用返回的 `db` 执行所有业务 SQL。
 *
 * @param orgOverride 可选：显式指定 app.org_id 值（如登录时 authUser 尚未就绪，需用待登录用户的机构）。
 *                    不传则取 request.authUser.organizationId（enterprise 为 null → ROOT）。
 */
export async function requestDb(request: FastifyRequest, orgOverride?: string | null): Promise<Sql> {
  if (request.rlsDb) return request.rlsDb;
  const db = await sql.reserve();
  await db.unsafe('BEGIN');
  const orgId = orgOverride !== undefined ? orgOverride : request.authUser?.organizationId ?? null;
  const value = orgId ?? ROOT; // orgId 服务端取自 users.organization_id（uuid），ROOT 为常量，安全内联
  await db.unsafe(`SET LOCAL app.org_id = '${value}'`);
  request.rlsDb = db;
  return db;
}

/**
 * 请求结束（onResponse）时收尾：提交或回滚事务并释放保留连接。
 * 幂等：已收尾过则直接返回。
 *
 * L1：`rollback` 不再由「HTTP 状态码」决定，而由 `request.txRollback` 传入——
 * 该标记仅由 server.ts 的 setErrorHandler 在 handler 抛异常时置位。
 * 即：事务提交与否只看本请求业务是否真的抛异常，与响应状态码解耦。
 */
export async function closeRequestDb(request: FastifyRequest, rollback: boolean): Promise<void> {
  const db = request.rlsDb;
  if (!db) return;
  try {
    if (rollback) {
      await db.unsafe('ROLLBACK');
    } else {
      await db.unsafe('COMMIT');
    }
  } catch (error) {
    // 事务已被错误中断等场景下 COMMIT 可能失败，尽力 ROLLBACK 复位连接。
    try { await db.unsafe('ROLLBACK'); } catch { /* ignore */ }
    if (error instanceof Error) request.log.error({ error }, 'closeRequestDb failed');
  } finally {
    db.release();
    delete request.rlsDb;
  }
}

