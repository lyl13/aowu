import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic, requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const allowedKeys = ['print', 'security', 'clinicProfile', 'workflow', 'pricing'] as const;
const settingKeySchema = z.enum(allowedKeys);
const settingSchema = z.object({
  value: z.record(z.string(), z.unknown())
});

export const settingRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const db = await requestDb(request);
    const rows = await db`SELECT setting_key, setting_value, updated_at FROM app_settings WHERE organization_id=${organizationId} ORDER BY setting_key`;
    return Object.fromEntries(rows.map((row) => [row.settingKey, { value: row.settingValue, updatedAt: row.updatedAt }]));
  });

  app.get('/:key', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { key } = z.object({ key: settingKeySchema }).parse(request.params);
    const db = await requestDb(request);
    const [row] = await db`SELECT setting_key, setting_value, updated_at FROM app_settings WHERE organization_id=${organizationId} AND setting_key=${key}`;
    return row ? { key: row.settingKey, value: row.settingValue, updatedAt: row.updatedAt } : { key, value: {}, updatedAt: null };
  });

  app.put('/:key', { preHandler: requireRole('clinic_admin') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { key } = z.object({ key: settingKeySchema }).parse(request.params);
    const input = settingSchema.parse(request.body);
    if (key === 'pricing') {
      // 阶段 C：pricing 结构化校验。目前仅接受 patientPriceMultiplier = 非负有限数字（允许倍率<1，按定价需求）。
      const { patientPriceMultiplier } = input.value as { patientPriceMultiplier?: unknown };
      if (patientPriceMultiplier !== undefined) {
        if (typeof patientPriceMultiplier !== 'number' || !Number.isFinite(patientPriceMultiplier) || patientPriceMultiplier < 0 || patientPriceMultiplier > 10000) {
          return reply.badRequest('patientPriceMultiplier 必须是 0~10000 之间的数字');
        }
      }
    }
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [row] = await db`
      INSERT INTO app_settings (organization_id, setting_key, setting_value, updated_by)
      VALUES (${organizationId}, ${key}, ${JSON.stringify(input.value)}::jsonb, ${operator.id})
      ON CONFLICT (organization_id, setting_key)
      DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_by=EXCLUDED.updated_by
      RETURNING setting_key, setting_value, updated_at
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'setting', targetId: key, detail: { key }, ip: operator.ip });
    return { key: row?.settingKey, value: row?.settingValue, updatedAt: row?.updatedAt };
  });
};
