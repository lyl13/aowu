import type { FastifyPluginAsync } from 'fastify';
import argon2 from 'argon2';
import { z } from 'zod';
import { authenticate, requireClinic, requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

export const organizationRoutes: FastifyPluginAsync = async (app) => {
  app.post('/', { preHandler: requireRole('enterprise_admin') }, async (request, reply) => {
    const input = z.object({ code: z.string().trim().min(2).max(30).regex(/^[A-Za-z0-9_-]+$/), name: z.string().trim().min(1).max(200), address: z.string().max(500).default(''), phone: z.string().max(30).default(''), adminName: z.string().trim().min(1).max(80), adminAccount: z.string().trim().min(2).max(50), temporaryPassword: z.string().min(8).max(128) }).parse(request.body);
    const passwordHash = await argon2.hash(input.temporaryPassword);
    const operator = { id: request.authUser.id, ip: request.ip };
    // requestDb 已在请求级事务内 SET LOCAL app.org_id（enterprise → ROOT），onResponse 统一提交。
    const db = await requestDb(request);
    const [organization] = await db<{ id: string }[]>`INSERT INTO organizations (code,name,address,phone) VALUES (${input.code},${input.name},${input.address},${input.phone}) RETURNING id,code,name`;
    if (!organization) throw app.httpErrors.internalServerError('创建诊所失败');
    const [admin] = await db`INSERT INTO users (organization_id,account,password_hash,name,role,must_change_password) VALUES (${organization.id},${input.adminAccount},${passwordHash},${input.adminName},'clinic_admin',true) RETURNING id,account,name,role`;
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'create', targetType: 'organization', targetId: organization.id, detail: { code: input.code, name: input.name }, ip: operator.ip });
    return reply.code(201).send({ organization, admin });
  });

  app.get('/current', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const db = await requestDb(request);
    const [organization] = await db`SELECT id,code,name,address,phone,logo_url,cooling_minutes,enabled,created_at,updated_at FROM organizations WHERE id=${organizationId}`;
    return organization;
  });

  app.patch('/current', { preHandler: requireRole('clinic_admin') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = z.object({ name: z.string().trim().min(1).max(200).optional(), address: z.string().max(500).optional(), phone: z.string().max(30).optional(), logoUrl: z.string().max(2_000_000).nullable().optional(), coolingMinutes: z.number().int().min(5).max(120).optional() }).parse(request.body);
    const db = await requestDb(request);
    const [current] = await db<Record<string, unknown>[]>`SELECT * FROM organizations WHERE id=${organizationId}`;
    if (!current) return reply.notFound('诊所不存在');
    const field = (camel: string, snake: string = camel) => current[camel] ?? current[snake];
    // logoUrl 支持显式传 null 清空，因此不能用 ?? 合并（?? 会把 null 当作空值丢弃）。
    const next = {
      name: input.name ?? String(field('name') ?? ''),
      address: input.address ?? String(field('address') ?? ''),
      phone: input.phone ?? String(field('phone') ?? ''),
      logoUrl: input.logoUrl !== undefined ? input.logoUrl : (field('logoUrl', 'logo_url') as string | null ?? null),
      coolingMinutes: input.coolingMinutes ?? Number(field('coolingMinutes', 'cooling_minutes') ?? 10)
    };
    const operator = { id: request.authUser.id, ip: request.ip };
    const [organization] = await db`UPDATE organizations SET name=${next.name as string},address=${next.address as string},phone=${next.phone as string},logo_url=${next.logoUrl as string|null},cooling_minutes=${next.coolingMinutes as number} WHERE id=${organizationId} RETURNING id,code,name,address,phone,logo_url,cooling_minutes`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'organization', targetId: organizationId, detail: input, ip: operator.ip });
    return organization;
  });
};

