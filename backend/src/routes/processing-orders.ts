import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Sql } from 'postgres';
import { authenticate, requireClinic } from '../auth.js';
import { config } from '../config.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';
import { alert } from '../services/alert.js';
import { transitionProcessingOrder, type ProcessingAction } from '../services/processing-state.js';
import { buildOrderPayload, MiaoyingError, pushOrder } from '../services/miaoying.js';

async function promoteDueOrders(db: Sql, organizationId: string): Promise<void> {
  const first = await db`UPDATE processing_orders SET status='awaiting_confirmation', reminder_stage=1 WHERE organization_id=${organizationId} AND status='cooling' AND cooling_until<=now() RETURNING id`;
  for (const order of first) await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status) VALUES (${order.id},'first_reminder_due','cooling','awaiting_confirmation')`;
  const second = await db`UPDATE processing_orders SET status='awaiting_confirmation', reminder_stage=2 WHERE organization_id=${organizationId} AND status='suspended' AND second_reminder_at<=now() RETURNING id`;
  for (const order of second) await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status) VALUES (${order.id},'second_reminder_due','suspended','awaiting_confirmation')`;
}

export const processingOrderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/', async (request, reply) => {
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

  app.post('/:id/action', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ action: z.enum(['submit','cancel','suspend']), reason: z.string().trim().max(1000).optional() }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await promoteDueOrders(db, organizationId);
    const [order] = await db<{ id: string; prescriptionId: string; status: Parameters<typeof transitionProcessingOrder>[0]['status']; reminderStage: number }[]>`SELECT id,prescription_id,status,reminder_stage FROM processing_orders WHERE id=${id} AND organization_id=${organizationId} FOR UPDATE`;
    if (!order) throw app.httpErrors.notFound('代加工订单不存在');
    let next;
    try { next = transitionProcessingOrder(order, input.action as ProcessingAction); }
    catch (error) { throw app.httpErrors.conflict(error instanceof Error ? error.message : '状态不允许'); }
    if (input.action === 'submit') {
      try {
        const payload = await buildOrderPayload(db, order.prescriptionId, organizationId);
        const response = await pushOrder(payload);
        const externalOrderNo = String((response.data as Record<string, unknown> | undefined)?.orderNo || (response.data as Record<string, unknown> | undefined)?.id || '');
        await db`UPDATE processing_orders SET status='submitted',submitted_at=now(),external_order_no=${externalOrderNo},submission_error=NULL,submission_attempts=submission_attempts+1,last_submission_at=now(),miaoying_response_code=${String(response.code || 200)},miaoying_response_message=${String(response.msg || response.message || '成功')} WHERE id=${id}`;
        await db`INSERT INTO processing_order_events(processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},'submitted',${order.status},'submitted','妙应已确认接收',${operator.id})`;
        await writeAudit(db, { organizationId, operatorId: operator.id, action: 'submitted', targetType: 'processing_order', targetId: id, detail: { externalOrderNo }, ip: operator.ip });
        return { status: 'submitted', externalOrderNo };
            } catch (error) {
        const message = error instanceof Error ? error.message : '妙应提交失败';
        const code = error instanceof MiaoyingError ? error.code : 'MIAOYING_SUBMISSION_FAILED';
        await db`UPDATE processing_orders SET status='submission_failed',submission_error=${message},submission_attempts=submission_attempts+1,last_submission_at=now(),miaoying_response_code=${code},miaoying_response_message=${message} WHERE id=${id}`;
        await db`INSERT INTO processing_order_events(processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},'submission_failed',${order.status},'submission_failed',${message},${operator.id})`;
        await writeAudit(db, { organizationId, operatorId: operator.id, action: 'submit_failed', targetType: 'processing_order', targetId: id, detail: { code, message }, ip: operator.ip });
        void alert('error', 'miaoying_submission_failed', { processingOrderId: id, code, message }, { log: app.log });
        return reply.code(502).send({ error: code, code, status: 'submission_failed', message, statusCode: 502 });
      }
    }
    const secondReminderAt = input.action === 'suspend' && next.status === 'suspended' ? new Date(Date.now() + 2 * 60 * 60 * 1000) : null;
    await db`UPDATE processing_orders SET status=${next.status}, suspended_at=${input.action==='suspend'?new Date():null}, second_reminder_at=${secondReminderAt}, cancelled_at=${input.action==='cancel'?new Date():null}, cancel_reason=${input.action==='cancel'?(input.reason||'未填写'):null} WHERE id=${id}`;
    await db`INSERT INTO processing_order_events (processing_order_id,event_type,from_status,to_status,reason,operator_id) VALUES (${id},${input.action},${order.status},${next.status},${input.reason??null},${operator.id})`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: input.action, targetType: 'processing_order', targetId: id, detail: { from: order.status, to: next.status, reason: input.reason }, ip: operator.ip });
    return { status: next.status, secondReminderAt };
  });

  app.post('/:id/contact-enterprise', async (request, reply) => {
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
