import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic, requirePermission } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const treatmentSchema = z.object({
  name: z.string().trim().min(1).max(120),
  unit: z.string().trim().min(1).max(20).default('次'),
  price: z.number().min(0).max(100000),
  enabled: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(100000).default(0)
});

export const treatmentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const db = await requestDb(request);
    return db`
      SELECT id,name,unit,price,enabled,sort_order,created_at,updated_at
      FROM treatment_items
      WHERE organization_id=${organizationId} AND archived_at IS NULL
      ORDER BY sort_order, created_at
    `;
  });

  // 阶段 E：理疗项目写操作属「治疗理疗」模块的修改，需 edit 权限。
  app.post('/', { preHandler: requirePermission('治疗理疗', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = treatmentSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [item] = await db`
      INSERT INTO treatment_items (organization_id,name,unit,price,enabled,sort_order,created_by,updated_by)
      VALUES (${organizationId},${input.name},${input.unit},${input.price},${input.enabled},${input.sortOrder},${operator.id},${operator.id})
      RETURNING id,name,unit,price,enabled,sort_order,created_at,updated_at
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'create', targetType: 'treatment', targetId: String(item?.id), detail: { name: input.name, price: input.price }, ip: operator.ip });
    return reply.code(201).send(item);
  });

  app.put('/:id', { preHandler: requirePermission('治疗理疗', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = treatmentSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [item] = await db`
      UPDATE treatment_items SET name=${input.name},unit=${input.unit},price=${input.price},enabled=${input.enabled},sort_order=${input.sortOrder},updated_by=${operator.id}
      WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL
      RETURNING id,name,unit,price,enabled,sort_order,created_at,updated_at
    `;
    if (!item) return reply.notFound('治疗理疗项目不存在');
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'treatment', targetId: id, detail: { name: input.name, price: input.price }, ip: operator.ip });
    return item;
  });

  app.delete('/:id', { preHandler: requirePermission('治疗理疗', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [item] = await db`UPDATE treatment_items SET archived_at=now(),updated_by=${operator.id} WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL RETURNING id,name`;
    if (!item) return reply.notFound('治疗理疗项目不存在');
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'archive', targetType: 'treatment', targetId: id, detail: { name: item.name }, ip: operator.ip });
    return reply.code(204).send();
  });
};
