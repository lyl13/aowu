import type { FastifyInstance } from 'fastify';
import { sql } from '../db.js';

/**
 * L4：冷静期状态机独立后台任务。
 *
 * 问题背景：原先「冷静期已到 → 待确认」这一状态迁移，依赖"有人打开代加工列表 / 执行操作"时才由
 * promoteDueOrders() 触发，无人访问时订单会一直滞留在 cooling，即使 cooling_until 早已到期。
 *
 * 本任务每 60 秒扫描一次，把 `status='cooling' && cooling_until<=now()` 的订单主动推进到
 * `awaiting_confirmation`（reminder_stage=1），不依赖任何用户访问页面。
 *
 * 幂等 / 不重复生成 event：
 *   - 单条 SQL（data-modifying CTE）内"原子改状态 + 写事件"，两步要么都成功要么整体回滚；
 *   - UPDATE 以 `status='cooling'` 为过滤条件，某订单一旦被推进，其 status 不再是 cooling，
 *     后续扫描不会再次命中 → 每单至多推进一次、至多产生一条 `first_reminder_due` 事件；
 *   - 与请求路径里的 promoteDueOrders 复用同一迁移条件（status='cooling' AND cooling_until<=now()），
 *     两者并发时也靠行锁 + 状态条件互斥去重，绝不会重复推进或重复生成 event。
 *
 * RLS：processing_orders 为 `FORCE ROW LEVEL SECURITY`（且子表 processing_order_events 不上 RLS）。
 *   后台任务没有用户会话，故在事务内 `SET LOCAL app.org_id='ROOT'`（企业旁路，用于全局写推进）；
 *   事务结束（COMMIT/ROLLBACK）后 SET LOCAL 自动失效，连接回池后状态干净，不影响其它请求的隔离。
 */
export function startProcessingScheduler(app: FastifyInstance, intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    void runPromoteCoolingOrders(app);
  }, intervalMs);
  // unref：不因其而阻止进程退出；优雅关闭时仍显式 clearInterval。
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * 扫描并推进「冷静期已到期」的代加工订单（cooling → awaiting_confirmation）。
 * 可独立测试/手动触发；依赖 app.log 输出日志。
 */
export async function runPromoteCoolingOrders(app: FastifyInstance): Promise<void> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    await db.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
    // data-modifying CTE：原子完成"改状态 + 写事件"，只有被推进的行才会插入事件。
    const affected = await db`
      WITH promoted AS (
        UPDATE processing_orders
        SET status = 'awaiting_confirmation', reminder_stage = 1
        WHERE status = 'cooling' AND cooling_until <= now()
        RETURNING id
      )
      INSERT INTO processing_order_events (processing_order_id, event_type, from_status, to_status)
      SELECT id, 'first_reminder_due', 'cooling', 'awaiting_confirmation' FROM promoted
    `;
    await db.unsafe('COMMIT');
    const count = affected.length;
    if (count > 0) {
      app.log.info({ event: 'cooling_period_promoted', count }, `冷静期到期，${count} 条订单推进为待确认`);
    } else {
      app.log.debug({ event: 'cooling_period_scan' }, '冷静期扫描：无到期订单');
    }
  } catch (error) {
    try { await db.unsafe('ROLLBACK'); } catch { /* ignore */ }
    app.log.error({ event: 'cooling_period_scan_failed', err: error }, '冷静期后台任务执行失败');
  } finally {
    db.release();
  }
}
