



import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Sql } from 'postgres';
import { requestDb } from '../services/db-scope.js';
import { authenticate, requireClinic, requirePermission } from '../auth.js';
import { writeAudit } from '../services/audit.js';

const draftSchema = z.object({
  id: z.uuid().optional(),
  patientId: z.uuid().nullable().optional(),
  title: z.string().trim().max(120).default('未命名草稿'),
  patientName: z.string().trim().max(80).default(''),
  patientPhone: z.string().trim().max(30).default(''),
  diagnosis: z.string().trim().max(1000).default(''),
  payload: z.record(z.string(), z.unknown())
});

export const draftRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  // 校验可选 patientId 是否归属当前机构（同一 requestDb 事务 / RLS 作用域内）。
  // patientId 为空允许；不存在/已归档/属他机构 → 回复 400 不写入。
  async function assertPatientBelongsToOrg(
    db: Sql,
    organizationId: string,
    patientId: string | null | undefined,
    reply: FastifyReply
  ): Promise<boolean> {
    if (!patientId) return true;
    const [patient] = await db<{ id: string }[]>`
      SELECT id FROM patients
      WHERE id=${patientId} AND organization_id=${organizationId} AND archived_at IS NULL
    `;
    if (!patient) {
      await reply.code(400).send({ error: 'VALIDATION_ERROR', code: 'PATIENT_NOT_IN_ORG', message: '患者不存在、已归档或不属于当前诊所', statusCode: 400 });
      return false;
    }
    return true;
  }

  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const query = z.object({ q: z.string().trim().max(100).default(''), limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    const pattern = `%${query.q}%`;
    const db = await requestDb(request);
    return db`
      SELECT d.id,d.patient_id,d.title,d.patient_name,d.patient_phone,d.diagnosis,d.payload,d.created_at,d.updated_at,u.name AS doctor_name
      FROM prescription_drafts d JOIN users u ON u.id=d.updated_by
      WHERE d.organization_id=${organizationId} AND d.archived_at IS NULL
        AND (${query.q}='' OR d.patient_name ILIKE ${pattern} OR d.patient_phone LIKE ${pattern} OR d.diagnosis ILIKE ${pattern})
      ORDER BY d.updated_at DESC LIMIT ${query.limit} OFFSET ${query.offset}
    `;
  });

  app.get('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [draft] = await db`
      SELECT d.*,u.name AS doctor_name
      FROM prescription_drafts d JOIN users u ON u.id=d.updated_by
      WHERE d.id=${id} AND d.organization_id=${organizationId} AND d.archived_at IS NULL
    `;
    if (!draft) return reply.notFound('草稿不存在');
    return draft;
  });

    app.post('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = draftSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const ok = await assertPatientBelongsToOrg(db, organizationId, input.patientId, reply);
    if (!ok) return;
    const [draft] = await db`
      INSERT INTO prescription_drafts (organization_id, patient_id, title, patient_name, patient_phone, diagnosis, payload, created_by, updated_by)
      VALUES (${organizationId}, ${input.patientId ?? null}, ${input.title || '未命名草稿'}, ${input.patientName}, ${input.patientPhone}, ${input.diagnosis}, ${JSON.stringify(input.payload)}::jsonb, ${operator.id}, ${operator.id})
      RETURNING *
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'create', targetType: 'prescription_draft', targetId: String(draft?.id), detail: { patientName: input.patientName }, ip: operator.ip });
    return reply.code(201).send(draft);
  });

        app.put('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = draftSchema.omit({ id: true }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [exists] = await db<{ id: string }[]>`
      SELECT id FROM prescription_drafts
      WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL
    `;
    if (!exists) return reply.notFound('草稿不存在');
    // asserted：字符串 patientId 校验归属；undefined（省略）与显式 null 均放行。
    const ok = await assertPatientBelongsToOrg(db, organizationId, input.patientId, reply);
    if (!ok) return;
    // PUT 语义：省略 patientId 字段 → 保持原绑定不变；显式 null → 清空绑定；字符串 → 校验后绑定。
    // 仅在调用方显式给出 patientId（string | null）时才更新该列；undefined（省略）不动 patient_id。
    const setPatientId = input.patientId !== undefined;
    const [draft] = await db`
      UPDATE prescription_drafts
      SET ${setPatientId ? db`patient_id=${input.patientId ?? null},` : db``}
        title=${input.title || '未命名草稿'}, patient_name=${input.patientName}, patient_phone=${input.patientPhone},
        diagnosis=${input.diagnosis}, payload=${JSON.stringify(input.payload)}::jsonb, updated_by=${operator.id}
      WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL
      RETURNING *
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'prescription_draft', targetId: id, detail: { patientName: input.patientName }, ip: operator.ip });
    return draft;
  });


  // 阶段 E：删除草稿属「历史处方」模块的修改操作，需 edit 权限（与前端 hasPermission('历史处方', true) 一致）。
  app.delete('/:id', { preHandler: requirePermission('历史处方', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [draft] = await db`UPDATE prescription_drafts SET archived_at=now(), updated_by=${operator.id} WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL RETURNING id`;
    if (!draft) return reply.notFound('草稿不存在');
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'archive', targetType: 'prescription_draft', targetId: id, ip: operator.ip });
    return reply.code(204).send();
  });
};
