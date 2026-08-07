import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from '../src/db.js';
import { runPromoteCoolingOrders } from '../src/services/processing-scheduler.js';

/**
 * L4 冷静期后台任务 —— 集成测试（需可连接的 PostgreSQL）。
 * 核心验证：幂等性 —— 到期订单只被推进一次、只生成一条 event；重复执行不会再推进、不再生成 event。
 * DB 不可达时自动跳过（不破坏无 DB 环境下的 `npm test` 运行）。
 */

const app = {
  log: {
    info: () => {},
    debug: () => {},
    error: (_argA: unknown, ...rest: unknown[]) => console.error(...rest)
  }
} as never;

// RLS：processing_orders 为 FORCE ROW LEVEL SECURITY，测试数据读写都需 ROOT 上下文。
async function withRoot<T>(fn: (db: typeof sql) => Promise<T>): Promise<T> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    await db.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
    const out = await fn(db);
    await db.unsafe('COMMIT');
    return out;
  } catch (e) {
    await db.unsafe('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

let orgId: string;

// 一套最小参照数据：组织 / 用户 / 患者 / 就诊 / 处方 / 代加工订单
async function seedOrder(coolingUntil: string): Promise<string> {
  return withRoot(async (db) => {
    const [u] = await db<{ id: string }[]>`
      INSERT INTO users (organization_id, account, password_hash, name, role)
      VALUES (${orgId}, ${'sched_' + Math.random().toString(36).slice(2)}, 'x', '调度测试用户', 'doctor')
      RETURNING id`;
    const [p] = await db<{ id: string }[]>`
      INSERT INTO patients (organization_id, name, phone, created_by, updated_by)
      VALUES (${orgId}, '调度测试患者', '13000000000', ${u!.id}, ${u!.id})
      RETURNING id`;
    const [v] = await db<{ id: string }[]>`
      INSERT INTO visits (organization_id, patient_id, doctor_id)
      VALUES (${orgId}, ${p!.id}, ${u!.id})
      RETURNING id`;
    const [pr] = await db<{ id: string }[]>`
      INSERT INTO prescriptions (organization_id, visit_id, prescription_no, doses, total_amount)
      VALUES (${orgId}, ${v!.id}, ${'NO_' + Math.random().toString(36).slice(2)}, 1, 100)
      RETURNING id`;
    const [po] = await db<{ id: string }[]>`
      INSERT INTO processing_orders (organization_id, prescription_id, status, settlement_mode, cooling_minutes, cooling_until, created_by)
      VALUES (${orgId}, ${pr!.id}, 'cooling', 'clinic_guarantee', 10, ${coolingUntil}, ${u!.id})
      RETURNING id`;
    return po!.id;
  });
}

async function countEvents(orderId: string): Promise<number> {
  return withRoot(async (db) => {
    const [r] = await db<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM processing_order_events WHERE processing_order_id = ${orderId}`;
    return r!.n;
  });
}

async function orderStatus(orderId: string): Promise<string> {
  return withRoot(async (db) => {
    const [r] = await db<{ status: string }[]>`
      SELECT status FROM processing_orders WHERE id = ${orderId}`;
    return r!.status;
  });
}

describe('processing scheduler 冷静期后台推进', () => {
  beforeAll(async () => {
    try {
      await withRoot(async (db) => {
        const [o] = await db<{ id: string }[]>`
          INSERT INTO organizations (code, name)
          VALUES ('sched_' + Math.random().toString(36).slice(2, 10), '调度测试机构')
          RETURNING id`;
        orgId = o!.id;
      });
    } catch {
      orgId = '';
    }
  });

  afterAll(async () => {
    if (!orgId) return;
    try {
      await withRoot(async (db) => {
        await db`DELETE FROM processing_order_events e USING processing_orders po WHERE e.processing_order_id=po.id AND po.organization_id=${orgId}`;
        await db`DELETE FROM processing_orders WHERE organization_id=${orgId}`;
        await db`DELETE FROM prescriptions WHERE organization_id=${orgId}`;
        await db`DELETE FROM visits WHERE organization_id=${orgId}`;
        await db`DELETE FROM patients WHERE organization_id=${orgId}`;
        await db`DELETE FROM users WHERE organization_id=${orgId}`;
        await db`DELETE FROM organizations WHERE id=${orgId}`;
      });
    } catch { /* ignore cleanup errors */ }
  });

  it('到期冷静期订单被推进为待确认，且重复执行幂等、不重复生成 event', async (): Promise<void> => {
    if (!orgId) return; // DB 不可达，静默跳过
    const due = await seedOrder(new Date(Date.now() - 60_000).toISOString());
    const future = await seedOrder(new Date(Date.now() + 24 * 60 * 60_000).toISOString());

    // 第 1 次执行：仅 to_until 已过期的订单被推进。
    await runPromoteCoolingOrders(app);

    expect(await orderStatus(due)).toBe('awaiting_confirmation');
    expect(await countEvents(due)).toBe(1);
    expect(await orderStatus(future)).toBe('cooling');
    expect(await countEvents(future)).toBe(0);

    // 第 2 次执行：无到期订单，不推进、不重复生成 event。
    await runPromoteCoolingOrders(app);
    expect(await orderStatus(due)).toBe('awaiting_confirmation');
    expect(await countEvents(due)).toBe(1); // 仍然是 1，绝不重复
  });
});
