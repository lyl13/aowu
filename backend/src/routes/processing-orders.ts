import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Sql } from 'postgres';
import { authenticate, requireClinic, requirePermission } from '../auth.js';
import { config } from '../config.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';
import { transitionProcessingOrder, type ProcessingAction } from '../services/processing-state.js';

async function promoteDueOrders(db: Sql, organizationId: string): Promise<void> {
  const first = await db`UPDATE processing_orders SET status='awaiting_confirmation', reminder_stage=1 WHERE organization_id=${organizationId} AND status='cooling' AND cooling_until<=now() RETURNING id`;
  for (const order of first) await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status) VALUES (${order.id},'first_reminder_due','cooling','awaiting_confirmation')`;
  const second = await db`UPDATE processing_orders SET status='awaiting_confirmation', reminder_stage=2 WHERE organization_id=${organizationId} AND status='suspended' AND second_reminder_at<=now() RETURNING id`;
  for (const order of second) await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status) VALUES (${order.id},'second_reminder_due','suspended','awaiting_confirmation')`;
}

export const processingOrderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  // 生产订单列表：查看权限（view 或 edit），clinic_admin 默认放行。
  app.get('/', { preHandler: requirePermission('生产订单') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const db = await requestDb(request);
    await promoteDueOrders(db, organizationId);
    const query = z.object({ status: z.string().optional() }).parse(request.query);
    return db`
      SELECT po.*, p.prescription_no, p.processing_type, p.total_amount, p.receiver, p.receiver_phone,
             v.patient_snapshot, u.name AS doctor_name
      FROM processing_orders po JOIN prescriptions p ON p.id=po.prescription_id
      JOIN visits v ON v.id=p.visit_id JOIN users u ON u.id=v.doctor_id
      WHERE po.organization_id=${organizationId} AND (${query.status ?? null}::text IS NULL OR po.status=${query.status ?? null})
      ORDER BY CASE po.status WHEN 'awaiting_confirmation' THEN 0 WHEN 'submission_failed' THEN 1 WHEN 'suspended' THEN 2 ELSE 3 END, po.created_at DESC
    `;
  });

  // 生产订单操作（提交/取消/暂挂/标记人工交接完成）：需编辑权限，clinic_admin 默认放行。
  app.post('/:id/action', { preHandler: requirePermission('生产订单', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ action: z.enum(['submit','cancel','suspend','mark_handover_done']), reason: z.string().trim().max(1000).optional(), handoverNote: z.string().trim().max(1000).optional() }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await promoteDueOrders(db, organizationId);
    const [order] = await db<{ id: string; prescriptionId: string; status: Parameters<typeof transitionProcessingOrder>[0]['status']; reminderStage: number }[]>`SELECT id,prescription_id,status,reminder_stage FROM processing_orders WHERE id=${id} AND organization_id=${organizationId} FOR UPDATE`;
    if (!order) throw app.httpErrors.notFound('代加工订单不存在');
    let next;
    try { next = transitionProcessingOrder(order, input.action as ProcessingAction); }
    catch (error) { throw app.httpErrors.conflict(error instanceof Error ? error.message : '状态不允许'); }
    if (input.action === 'submit') {
      // V1 妙应关闭：submit 统一进入 pending_handover（人工交接）。
      // 不生成虚假 external_order_no / miaoying_response_code / miaoying_response_message。
      const note = (input.handoverNote || input.reason || '').slice(0, 1000);
      await db`UPDATE processing_orders SET status='pending_handover',submitted_at=now(),handover_note=${note || null} WHERE id=${id}`;
      await db`INSERT INTO processing_order_events(processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},'handover_requested',${order.status},'pending_handover',${note || null},${operator.id})`;
      await writeAudit(db, { organizationId, operatorId: operator.id, action: 'handover_requested', targetType: 'processing_order', targetId: id, detail: { from: order.status, note }, ip: operator.ip });
      return { status: 'pending_handover', note };
    }
    if (input.action === 'mark_handover_done') {
      const note = (input.handoverNote || input.reason || '').slice(0, 1000);
      await db`UPDATE processing_orders SET status='handover_completed',handover_at=now(),handover_note=${note || null} WHERE id=${id}`;
      await db`INSERT INTO processing_order_events(processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},'handover_completed',${order.status},'handover_completed',${note || null},${operator.id})`;
      await writeAudit(db, { organizationId, operatorId: operator.id, action: 'handover_completed', targetType: 'processing_order', targetId: id, detail: { from: order.status, note }, ip: operator.ip });
      return { status: 'handover_completed', note };
    }
    const secondReminderAt = input.action === 'suspend' && next.status === 'suspended' ? new Date(Date.now() + 2 * 60 * 60 * 1000) : null;
    await db`UPDATE processing_orders SET status=${next.status}, suspended_at=${input.action==='suspend'?new Date():null}, second_reminder_at=${secondReminderAt}, cancelled_at=${input.action==='cancel'?new Date():null}, cancel_reason=${input.action==='cancel'?(input.reason||'未填写'):null} WHERE id=${id}`;
    await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},${input.action},${order.status},${next.status},${input.reason??null},${operator.id})`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: input.action, targetType: 'processing_order', targetId: id, detail: { from: order.status, to: next.status, reason: input.reason }, ip: operator.ip });
    return { status: next.status, secondReminderAt };
  });

  // 联系企业取消：需编辑权限。
  app.post('/:id/contact-enterprise', { preHandler: requirePermission('生产订单', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(1000) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [order] = await db<{ status: string }[]>`SELECT status FROM processing_orders WHERE id=${id} AND organization_id=${organizationId}`;
    if (!order) return reply.notFound('代加工订单不存在');
    if (order.status !== 'submitted') return reply.conflict('只有已提交生产的订单需要联系企业取消');
    await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},'contact_enterprise',${order.status},${order.status},${reason},${operator.id})`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'contact_enterprise', targetType: 'processing_order', targetId: id, detail: { reason }, ip: operator.ip });
    return { recorded: true, cancelled: false, enterprisePhone: config.ENTERPRISE_PHONE, message: '已记录联系请求，但不代表取消成功' };
  });
};
