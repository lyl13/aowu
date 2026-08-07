import type { FastifyPluginAsync } from 'fastify';
import argon2 from 'argon2';
import { z } from 'zod';
import { requireClinic, requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const roleSchema = z.enum(['clinic_admin','doctor','assistant']);

export const memberRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireRole('clinic_admin'));

  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const db = await requestDb(request);
    return db`SELECT id,account,name,phone,role,permissions,must_change_password,enabled,last_login_at,created_at FROM users WHERE organization_id=${organizationId} ORDER BY created_at`;
  });

  app.post('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = z.object({ account: z.string().trim().min(2).max(50), name: z.string().trim().min(1).max(80), phone: z.string().max(30).default(''), role: roleSchema, permissions: z.record(z.string(), z.object({ view: z.boolean().optional(), edit: z.boolean().optional() })).default({}), temporaryPassword: z.string().min(8).max(128) }).parse(request.body);
    const passwordHash = await argon2.hash(input.temporaryPassword);
    const db = await requestDb(request);
    const operator = { id: request.authUser.id, ip: request.ip };
    const [member] = await db`INSERT INTO users (organization_id,account,password_hash,name,phone,role,permissions,must_change_password) VALUES (${organizationId},${input.account},${passwordHash},${input.name},${input.phone},${input.role},${db.json(input.permissions)},true) RETURNING id,account,name,phone,role,permissions,enabled`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'create', targetType: 'user', targetId: String(member?.id), detail: { account: input.account, role: input.role }, ip: operator.ip });
    return reply.code(201).send(member);
  });

  app.patch('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ name: z.string().trim().min(1).max(80).optional(), phone: z.string().max(30).optional(), role: roleSchema.optional(), permissions: z.record(z.string(), z.object({ view: z.boolean().optional(), edit: z.boolean().optional() })).optional(), enabled: z.boolean().optional(), temporaryPassword: z.string().min(8).max(128).optional() }).parse(request.body);
    const db = await requestDb(request);
    const [current] = await db<Record<string, unknown>[]>`SELECT * FROM users WHERE id=${id} AND organization_id=${organizationId}`;
    if (!current) return reply.notFound('成员不存在');
    const operator = { id: request.authUser.id, ip: request.ip };
    if (id === operator.id && input.enabled === false) return reply.conflict('不能停用当前登录账号');
    const next = { ...current, ...input }, passwordHash = input.temporaryPassword ? await argon2.hash(input.temporaryPassword) : current.passwordHash;
    const [member] = await db`UPDATE users SET name=${next.name as string},phone=${next.phone as string},role=${next.role as string},permissions=${JSON.stringify(next.permissions)}::jsonb,enabled=${next.enabled as boolean},password_hash=${passwordHash as string},must_change_password=${input.temporaryPassword?true:current.mustChangePassword as boolean} WHERE id=${id} AND organization_id=${organizationId} RETURNING id,account,name,phone,role,permissions,must_change_password,enabled`;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'user', targetId: id, detail: { ...input, temporaryPassword: input.temporaryPassword ? '[reset]' : undefined }, ip: operator.ip });
    return member;
  });
};
