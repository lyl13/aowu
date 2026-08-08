import type { FastifyInstance } from 'fastify';
import { sql } from '../db.js';
import { alert } from './alert.js';

/**
 * 后台清理任务：
 *   - `visit_completion_idempotency` 只增不清理 → 按保留期清理过期幂等记录，防数据膨胀。
 *   - `sessions` 过期/已吊销的行无限累积 → 清理过期会话（保留期由 REFRESH_TOKEN_MINUTES 给出窗口上限）。
 * 多实例安全：与处理调度类似，用 advisory lock 保证同一时刻只有一个实例执行清理。
 */
const CLEANUP_LOCK_KEY = 20260807_0002_0000;

const IDEMPOTENCY_RETENTION_DAYS = 30;   // 幂等键保留 30 天（超过访问令牌/刷新窗口足够）
const SESSION_RETENTION_DAYS = 30;         // 会话行保留 30 天

export function startCleanupTask(app: FastifyInstance, intervalMs = 60 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    void runCleanup(app);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function runCleanup(app: FastifyInstance): Promise<void> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    const [locked] = await db<{ ok: number }[]>`SELECT pg_try_advisory_xact_lock(${CLEANUP_LOCK_KEY})::int AS ok`;
    if (!locked || locked.ok !== 1) {
      await db.unsafe('COMMIT');
      return;
    }
    await db.unsafe(`SET LOCAL app.org_id = 'ROOT'`); // 清理全局，需 ROOT 旁路
    // 幂等表：删除 created_at 早于保留期的行（幂等键仅用于防重复提交，过期不再需要）。
    const idem = await db`
      DELETE FROM visit_completion_idempotency
      WHERE created_at < now() - make_interval(days => ${IDEMPOTENCY_RETENTION_DAYS})
    `;
    // 会话表：删除已过期且已吊销/过期的历史会话行（不含活跃会话）。
    const sess = await db`
      DELETE FROM sessions
      WHERE (revoked_at IS NOT NULL OR refresh_expires_at IS NULL OR refresh_expires_at < now())
        AND expires_at < now() - make_interval(days => ${SESSION_RETENTION_DAYS})
    `;
    await db.unsafe('COMMIT');
    if (idem.length || sess.length) {
      app.log.info({ event: 'cleanup_task', idempotencyDeleted: idem.length, sessionsDeleted: sess.length }, '后台清理完成');
    } else {
      app.log.debug({ event: 'cleanup_task' }, '后台清理：无需清理');
    }
  } catch (error) {
    try { await db.unsafe('ROLLBACK'); } catch { /* ignore */ }
    app.log.error({ event: 'cleanup_task_failed', err: error }, '后台清理任务失败');
    void alert('error', 'cleanup_task_failed', { error: (error as Error)?.message ?? error }, { log: app.log });
  } finally {
    db.release();
  }
}

