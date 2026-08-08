import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { desensitizeAuditRow } from '../services/desensitize.js';

export const auditLogRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const query = z.object({
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
      operator: z.string().trim().max(80).default(''),
      action: z.string().trim().max(80).default(''),
      targetType: z.string().trim().max(80).default(''),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0)
    }).parse(request.query);
    const operatorPattern = `%${query.operator}%`, actionPattern = `%${query.action}%`, targetPattern = `%${query.targetType}%`;
    const db = await requestDb(request);
    const rows = await db`
      SELECT al.id,al.action,al.target_type,al.target_id,al.detail,al.ip,al.created_at,u.name AS operator_name,u.account AS operator_account
      FROM audit_logs al LEFT JOIN users u ON u.id=al.operator_id
      WHERE al.organization_id=${organizationId}
        AND (${query.from ?? null}::date IS NULL OR al.created_at>=(${query.from ?? null}::date AT TIME ZONE 'Asia/Shanghai'))
        AND (${query.to ?? null}::date IS NULL OR al.created_at<((${query.to ?? null}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day'))
        AND (${query.operator}='' OR u.name ILIKE ${operatorPattern} OR u.account ILIKE ${operatorPattern})
        AND (${query.action}='' OR al.action ILIKE ${actionPattern})
        AND (${query.targetType}='' OR al.target_type ILIKE ${targetPattern})
      ORDER BY al.created_at DESC LIMIT ${query.limit} OFFSET ${query.offset}
    `;
    // 脱敏 ip 与 detail 中的敏感字段（手机号/地址/证件等）。
    return rows.map(desensitizeAuditRow);
  });
};

