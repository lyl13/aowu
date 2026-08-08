import type { FastifyInstance } from 'fastify';
import { sql } from '../db.js';
import { alert } from './alert.js';

// 冷静期后台扫描用的全局 advisory lock key（多实例下保证同一时刻只有一个实例执行扫描，
// 避免多个进程重复推进/重复生成 event）。
const COOLING_SCAN_LOCK_KEY = 20260807_0001_0000; // 两个 32 位段组成的自定义锁常量（int8）
export function startProcessingScheduler(app: FastifyInstance, intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    void runPromoteCoolingOrders(app);
  }, intervalMs);
  // unref：不因其而阻止进程退出；优雅关闭时仍显式 clearInterval。
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function runPromoteCoolingOrders(app: FastifyInstance): Promise<void> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    // 多实例互斥：try 拿 advisory lock，拿不到说明已有其它实例在扫，本次直接跳过。
    // 注意：advisory lock 是本连接事务级（session-level 锁保持到显式 release / 会话结束），
    // 事务内取得后若某实例异常未 release，会因连接回池被 postgres.js 复位而释放。
    const [locked] = await db<{ ok: number }[]>`SELECT pg_try_advisory_xact_lock(${COOLING_SCAN_LOCK_KEY})::int AS ok`;
    if (!locked || locked.ok !== 1) {
    await db.unsafe('COMMIT');
      app.log.debug({ event: 'cooling_period_scan_skipped' }, '冷静期扫描：另一实例正在执行，本次跳过');
      return;
    }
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
    void alert('error', 'cooling_period_scan_failed', { error: (error as Error)?.message ?? error }, { log: app.log });
  } finally {
    db.release();
  }
}


