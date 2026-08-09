import type { FastifyPluginAsync } from 'fastify';
import argon2 from 'argon2';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';
import { desensitizeAuditRow } from '../services/desensitize.js';

const roleSchema = z.enum(['clinic_admin', 'doctor', 'assistant']);

export const enterpriseRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireRole('enterprise_admin'));

  // 企业端修改密码（自助）：验证当前密码 → 更新 → token_version+1 并吊销本账号全部会话。
  // 企业账号为单账号且不可删除/停用（见迁移 027），此接口是唯一受支持的改密入口。
  app.post('/password', async (request, reply) => {
    const input = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(128) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [row] = await db<{ passwordHash: string }[]>`SELECT password_hash FROM users WHERE id=${operator.id}`;
    if (!row || !(await argon2.verify(row.passwordHash, input.currentPassword))) return reply.badRequest('当前密码不正确');
    const passwordHash = await argon2.hash(input.newPassword);
    // 改密即失效：token_version + 1 + 吊销全部会话（含 access 与 refresh）。
    await db`UPDATE users SET password_hash=${passwordHash}, must_change_password=false, token_version=token_version+1 WHERE id=${operator.id}`;
    await db`UPDATE sessions SET revoked_at=now() WHERE user_id=${operator.id} AND revoked_at IS NULL`;
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_change_password', targetType: 'user', targetId: operator.id, ip: operator.ip });
    return { success: true };
  });



  app.get('/organizations', async (request) => {
    const db = await requestDb(request);
    return db`
    WITH user_counts AS (
      SELECT organization_id, COUNT(*)::int AS user_count FROM users GROUP BY organization_id
    ), prescription_counts AS (
      SELECT organization_id, COUNT(*)::int AS prescription_count FROM prescriptions GROUP BY organization_id
    )
    SELECT o.id,o.code,o.name,o.address,o.phone,o.enabled,o.created_at,
      COALESCE(uc.user_count,0)::int AS user_count,
      COALESCE(pc.prescription_count,0)::int AS prescription_count
    FROM organizations o
    LEFT JOIN user_counts uc ON uc.organization_id=o.id
    LEFT JOIN prescription_counts pc ON pc.organization_id=o.id
    ORDER BY o.created_at DESC
  `;
  });

  app.patch('/organizations/:id', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ name: z.string().trim().min(1).max(200).optional(), address: z.string().max(500).optional(), phone: z.string().max(30).optional(), enabled: z.boolean().optional() }).parse(request.body);
    const db = await requestDb(request);
    const [current] = await db<Record<string, unknown>[]>`SELECT * FROM organizations WHERE id=${id}`;
    if (!current) return reply.notFound('诊所不存在');
    const next = { ...current, ...input };
    const operator = { id: request.authUser.id, ip: request.ip };
    const [organization] = await db`
      UPDATE organizations SET name=${next.name as string},address=${next.address as string},phone=${next.phone as string},enabled=${next.enabled as boolean}
      WHERE id=${id} RETURNING id,code,name,address,phone,enabled,created_at
    `;
    await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_update', targetType: 'organization', targetId: id, detail: input, ip: operator.ip });
    return organization;
  });

  app.get('/organizations/:id/users', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    return db`SELECT id,account,name,phone,role,enabled,must_change_password,last_login_at,created_at FROM users WHERE organization_id=${id} ORDER BY created_at`;
  });

  app.post('/organizations/:id/users', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ account: z.string().trim().min(2).max(50), name: z.string().trim().min(1).max(80), phone: z.string().max(30).default(''), role: roleSchema.default('clinic_admin'), temporaryPassword: z.string().min(8).max(128) }).parse(request.body);
    const passwordHash = await argon2.hash(input.temporaryPassword);
    const db = await requestDb(request);
    const operator = { id: request.authUser.id, ip: request.ip };
    const [member] = await db`INSERT INTO users (organization_id,account,password_hash,name,phone,role,must_change_password) VALUES (${id},${input.account},${passwordHash},${input.name},${input.phone},${input.role},true) RETURNING id,account,name,phone,role,enabled,must_change_password`;
    await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_create_user', targetType: 'user', targetId: String(member?.id), detail: { account: input.account, role: input.role }, ip: operator.ip });
    return reply.code(201).send(member);
  });

  app.patch('/users/:id', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ name: z.string().trim().min(1).max(80).optional(), phone: z.string().max(30).optional(), role: roleSchema.optional(), enabled: z.boolean().optional(), temporaryPassword: z.string().min(8).max(128).optional() }).parse(request.body);
    const db = await requestDb(request);
    const [current] = await db<Record<string, unknown>[]>`SELECT * FROM users WHERE id=${id} AND organization_id IS NOT NULL`;
    if (!current) return reply.notFound('成员不存在');
    const next = { ...current, ...input }, passwordHash = input.temporaryPassword ? await argon2.hash(input.temporaryPassword) : current.passwordHash;
    const operator = { id: request.authUser.id, ip: request.ip };
    // 重置密码（temporaryPassword）时 bump token_version + 吊销已登记会话：
    // 该用户所有旧 JWT 立即失效，并被迫重新登录、走"首登强制改密"。
    // requestDb 已在请求级事务内 SET LOCAL app.org_id（ROOT），onResponse 统一提交/回滚，不再嵌套 begin。
    const [m] = await db`
      UPDATE users SET name=${next.name as string},phone=${next.phone as string},role=${next.role as string},enabled=${next.enabled as boolean},password_hash=${passwordHash as string},must_change_password=${input.temporaryPassword ? true : (current.mustChangePassword as boolean)},token_version=${input.temporaryPassword ? db`token_version + 1` : (current.tokenVersion as number)}
      WHERE id=${id} RETURNING id,organization_id,account,name,phone,role,enabled,must_change_password
    `;
    if (input.temporaryPassword) {
      await db`UPDATE sessions SET revoked_at = now() WHERE user_id = ${id} AND revoked_at IS NULL`;
    }
    const member = m;
    await writeAudit(db, { organizationId: String(member?.organizationId), operatorId: operator.id, action: 'enterprise_update_user', targetType: 'user', targetId: id, detail: { ...input, temporaryPassword: input.temporaryPassword ? '[reset]' : undefined }, ip: operator.ip });
    return member;
  });

  app.get('/drugs', async (request) => {
    const query = z.object({ q: z.string().trim().max(100).default('') }).parse(request.query), pattern = `%${query.q}%`;
    const db = await requestDb(request);
    return db`SELECT id,internal_code,external_code,name,specification,origin,unit,settlement_price,enabled,created_at,updated_at FROM drugs WHERE ${query.q}='' OR name ILIKE ${pattern} OR internal_code ILIKE ${pattern} OR COALESCE(external_code,'') ILIKE ${pattern} ORDER BY name`;
  });

  app.post('/drugs', async (request, reply) => {
    const input = z.object({ internalCode: z.string().trim().min(1).max(80), externalCode: z.string().trim().max(80).default(''), name: z.string().trim().min(1).max(120), specification: z.string().trim().max(120).default(''), origin: z.string().trim().max(120).default(''), unit: z.string().trim().min(1).max(20).default('g'), settlementPrice: z.number().min(0).max(10000).default(0), enabled: z.boolean().default(true) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [drug] = await db`INSERT INTO drugs (internal_code,external_code,name,specification,origin,unit,settlement_price,enabled) VALUES (${input.internalCode},${input.externalCode},${input.name},${input.specification},${input.origin},${input.unit},${input.settlementPrice},${input.enabled}) RETURNING *`;
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_create_drug', targetType: 'drug', targetId: String(drug?.id), detail: { name: input.name }, ip: operator.ip });
    return reply.code(201).send(drug);
  });

  app.patch('/drugs/:id', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ internalCode: z.string().trim().min(1).max(80).optional(), externalCode: z.string().trim().max(80).optional(), name: z.string().trim().min(1).max(120).optional(), specification: z.string().trim().max(120).optional(), origin: z.string().trim().max(120).optional(), unit: z.string().trim().min(1).max(20).optional(), settlementPrice: z.number().min(0).max(10000).optional(), enabled: z.boolean().optional() }).parse(request.body);
    const db = await requestDb(request);
    const [current] = await db<Record<string, unknown>[]>`SELECT * FROM drugs WHERE id=${id}`;
    if (!current) return reply.notFound('药品不存在');
    const next = { ...current, ...input };
    const operator = { id: request.authUser.id, ip: request.ip };
    const [drug] = await db`UPDATE drugs SET internal_code=${next.internalCode as string},external_code=${next.externalCode as string},name=${next.name as string},specification=${next.specification as string},origin=${next.origin as string},unit=${next.unit as string},settlement_price=${next.settlementPrice as number},enabled=${next.enabled as boolean} WHERE id=${id} RETURNING *`;
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_update_drug', targetType: 'drug', targetId: id, detail: input, ip: operator.ip });
    return drug;
  });

  app.get('/organizations/:id/prices', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    return db`
            SELECT d.id,d.name,d.internal_code,d.external_code,d.unit,d.specification,d.origin,d.settlement_price AS default_settlement_price,
        odp.settlement_price AS clinic_settlement_price,odp.patient_unit_price,odp.updated_at
      FROM drugs d LEFT JOIN organization_drug_prices odp ON odp.drug_id=d.id AND odp.organization_id=${id}
      WHERE d.enabled=true ORDER BY d.name
    `;
  });

  app.put('/organizations/:id/prices/:drugId', async (request) => {
    const { id, drugId } = z.object({ id: z.uuid(), drugId: z.uuid() }).parse(request.params);
    const input = z.object({ settlementPrice: z.number().min(0).max(10000) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await db`INSERT INTO organization_drug_prices (organization_id,drug_id,settlement_price,updated_by) VALUES (${id},${drugId},${input.settlementPrice},${operator.id}) ON CONFLICT (organization_id,drug_id) DO UPDATE SET settlement_price=EXCLUDED.settlement_price,updated_by=EXCLUDED.updated_by,updated_at=now()`;
    await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_update_price', targetType: 'drug', targetId: drugId, detail: input, ip: operator.ip });
    return { success: true };
  });

  // 按诊所批量配价（Excel/粘贴导入）。列：药品编码、诊所结算价、患者单价(可空)。
  // 药品编码按 drugs.internal_code 匹配（trim、忽略大小写）。返回匹配/未匹配汇总。
  app.post('/organizations/:id/prices/import', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({
      rows: z.array(z.object({
        drugCode: z.string().trim().min(1).max(80),
        settlementPrice: z.number().min(0).max(10000)
      })).max(2000)
    }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    if (!input.rows.length) return reply.badRequest('导入列表为空');

    const codes = [...new Set(input.rows.map((r) => r.drugCode.toLowerCase()))];
    const drugMap = new Map<string, string>();
    for (const code of codes) {
      const [d] = await db<{ id: string }[]>`SELECT id FROM drugs WHERE LOWER(internal_code)=${code} AND enabled=true`;
      if (d) drugMap.set(code, d.id);
    }

    let matched = 0;
    const unmatchedCodes = new Set<string>();
    for (const row of input.rows) {
      const drugId = drugMap.get(row.drugCode.toLowerCase());
      if (!drugId) { unmatchedCodes.add(row.drugCode); continue; }
      await db`INSERT INTO organization_drug_prices (organization_id,drug_id,settlement_price,updated_by)
        VALUES (${id},${drugId},${row.settlementPrice},${operator.id})
        ON CONFLICT (organization_id,drug_id) DO UPDATE SET settlement_price=EXCLUDED.settlement_price,updated_by=EXCLUDED.updated_by,updated_at=now()`;
      matched++;
    }

    if (matched) {
      await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_import_prices', targetType: 'organization', targetId: id, detail: { matched, total: input.rows.length, unmatched: [...unmatchedCodes].slice(0, 50) }, ip: request.ip });
    }
    return {
      total: input.rows.length,
      matched,
      unmatched: unmatchedCodes.size,
      unmatchedCodes: [...unmatchedCodes].slice(0, 100)
    };
  });

    app.get('/organizations/:id/workflow', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [row] = await db`SELECT setting_value,updated_at FROM app_settings WHERE organization_id=${id} AND setting_key='workflow'`;
    return row ? { value: row.settingValue, updatedAt: row.updatedAt } : { value: {}, updatedAt: null };
  });

  // 每诊所邮寄结算费（企业设结算价三档；诊所再加价作利润）。
  app.get('/organizations/:id/delivery', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [row] = await db`SELECT setting_value FROM app_settings WHERE organization_id=${id} AND setting_key='delivery'`;
    const value = (row?.settingValue || {}) as Record<string, unknown>;
    return {
      tiers: {
        city: Number((value.tiers as any)?.city ?? 10),
        province: Number((value.tiers as any)?.province ?? 15),
        nation: Number((value.tiers as any)?.nation ?? 30)
      },
      patientTiers: {
        city: Number((value.patientTiers as any)?.city ?? (value.tiers as any)?.city ?? 10),
        province: Number((value.patientTiers as any)?.province ?? (value.tiers as any)?.province ?? 15),
        nation: Number((value.patientTiers as any)?.nation ?? (value.tiers as any)?.nation ?? 30)
      },
      markup: Number(value.markup ?? 0)
    };
  });

  // 企业端设置某诊所三档邮寄结算价（不覆盖诊所 markup）。
  app.put('/organizations/:id/delivery', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({
      city: z.number().min(0).max(10000),
      province: z.number().min(0).max(10000),
      nation: z.number().min(0).max(10000)
    }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [existing] = await db`SELECT setting_value FROM app_settings WHERE organization_id=${id} AND setting_key='delivery'`;
    const current = (existing?.settingValue || {}) as Record<string, unknown>;
    const next = { tiers: { city: input.city, province: input.province, nation: input.nation }, patientTiers: current.patientTiers ?? { city: input.city, province: input.province, nation: input.nation }, markup: Number(current.markup ?? 0) };
    await db`
      INSERT INTO app_settings (organization_id,setting_key,setting_value,updated_by)
      VALUES (${id},'delivery',${JSON.stringify(next)}::jsonb,${operator.id})
      ON CONFLICT (organization_id,setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_by=EXCLUDED.updated_by,updated_at=now()
    `;
    await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_update_delivery', targetType: 'organization', targetId: id, detail: { tiers: { city: input.city, province: input.province, nation: input.nation } }, ip: request.ip });
    return next;
  });

  app.put('/organizations/:id/workflow', async (request) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ expressFee: z.number().min(0).max(10000).default(0), expressCompany: z.string().trim().max(50).default('EMS'), enterprisePhone: z.string().trim().max(50).default('') }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [row] = await db`
      INSERT INTO app_settings (organization_id,setting_key,setting_value,updated_by)
      VALUES (${id},'workflow',${JSON.stringify(input)}::jsonb,${operator.id})
      ON CONFLICT (organization_id,setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_by=EXCLUDED.updated_by,updated_at=now()
      RETURNING setting_value,updated_at
    `;
    await writeAudit(db, { organizationId: id, operatorId: operator.id, action: 'enterprise_update_workflow', targetType: 'setting', targetId: 'workflow', detail: input, ip: operator.ip });
    return { value: row?.settingValue, updatedAt: row?.updatedAt };
  });

  app.get('/processing-orders', async (request) => {
    const db = await requestDb(request);
    return db`
    SELECT po.id,po.status,po.cooling_until,po.created_at,po.submitted_at,po.submission_error,o.code AS organization_code,o.name AS organization_name,p.id AS prescription_id,p.prescription_no,p.processing_type,p.total_amount,v.patient_snapshot,u.name AS doctor_name
    FROM processing_orders po JOIN organizations o ON o.id=po.organization_id JOIN prescriptions p ON p.id=po.prescription_id JOIN visits v ON v.id=p.visit_id JOIN users u ON u.id=v.doctor_id
    ORDER BY po.created_at DESC LIMIT 200
  `;
  });

    // 企业月度财务对账：统一读不可变财务快照（冻结口径，SOT = prescription_finance_snapshot.org_total，016 不可变保护），
  // 替代按 prescription_items 实时重算，消除两套口径对不上的问题。
  //   - drug_settlement_amount = snapshot.drug_org_total（企业应收药品结算额）
  //   - express_amount        = snapshot 中 express_fee 的企业口径金额
  //   - payable_amount        = snapshot.org_total（企业应付/结算总额 = drug_org + fee_org）
  // 兼容：对尚无快照的历史处方（未回填），降级为原实时重算口径，保证报表不丢单。
  app.get('/finance/range', async (request) => {
    const query = z.object({ from: z.iso.date(), to: z.iso.date() }).refine((value) => value.from <= value.to, { message: '开始日期不能晚于结束日期' }).parse(request.query);
    const db = await requestDb(request);
    return db`
      WITH ranged_rx AS (
        SELECT p.id,p.organization_id,p.completed_at,p.express_fee,
               s.prescription_id AS snapshot_id,
               s.drug_org_total,
               s.org_total,
               ef.org_amount AS express_org_amount,
               COALESCE(SUM(pi.single_dose_g * p.doses * COALESCE(pi.settlement_unit_price, pi.patient_unit_price)),0) AS recompute_drug
        FROM prescriptions p
        LEFT JOIN prescription_finance_snapshot s ON s.prescription_id = p.id
        LEFT JOIN prescription_finance_snapshot_fee ef
               ON ef.snapshot_id = s.prescription_id AND ef.fee_type = 'express_fee'
        LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
        WHERE p.status='completed'
          AND p.processing_type <> 'prescription_only'
          AND p.completed_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai')
          AND p.completed_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai') + INTERVAL '1 day')
        GROUP BY p.id, p.organization_id, p.completed_at, p.express_fee,
                 s.prescription_id, s.drug_org_total, s.org_total, ef.org_amount
      )
      SELECT o.id AS organization_id,o.code AS organization_code,o.name AS organization_name,
        COUNT(mr.id)::int AS prescription_count,
        COALESCE(SUM(COALESCE(mr.drug_org_total, mr.recompute_drug)),0)::numeric(12,2) AS drug_settlement_amount,
        COALESCE(SUM(COALESCE(mr.express_org_amount, mr.express_fee)),0)::numeric(12,2) AS express_amount,
        COALESCE(SUM(COALESCE(mr.org_total, mr.recompute_drug + COALESCE(mr.express_fee,0))),0)::numeric(12,2) AS payable_amount
      FROM organizations o
      LEFT JOIN ranged_rx mr ON mr.organization_id=o.id
      GROUP BY o.id
      ORDER BY payable_amount DESC,o.created_at DESC
    `;
  });

  // 兼容旧前端月度请求；新前端统一使用 /finance/range。
  app.get('/finance/monthly', async (request, reply) => {
    const query = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }).parse(request.query);
    const from = `${query.month}-01`;
    const db = await requestDb(request);
    const [next] = await db<{ date: string }[]>`SELECT ((${from}::date + INTERVAL '1 month - 1 day')::date)::text AS date`;
    // 内部直接复用请求上下文会丢失认证/RLS，会导致 app.inject 返回 401。
    // 为兼容旧调用，明确提示前端迁移至日期范围接口。
    return reply.redirect(`/enterprise/finance/range?from=${from}&to=${next?.date}`, 307);
  });

    app.get('/audit-logs', async (request) => {
    const db = await requestDb(request);
    const rows = await db`
    SELECT al.id,al.organization_id,o.name AS organization_name,al.action,al.target_type,al.target_id,al.detail,al.ip,al.created_at,u.name AS operator_name,u.account AS operator_account
    FROM audit_logs al LEFT JOIN organizations o ON o.id=al.organization_id LEFT JOIN users u ON u.id=al.operator_id
        ORDER BY al.created_at DESC LIMIT 300
  `;
    return rows.map(desensitizeAuditRow);
  });

  // 企业端 · 今日处方上传实时看板统计。
  // 口径：以 processing_order_events 里「提交生产」的动作事件（成功='submit'，失败='submission_failed'）按当天聚合。
  app.get('/upload-stats', async (request) => {
    const query = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(request.query);
    const day = query.date ?? new Date().toISOString().slice(0, 10);
    const db = await requestDb(request);
    const picked = await db<{ success: number; failed: number }[]>`
      SELECT
        COUNT(*) FILTER (WHERE e.event_type='submit')::int AS success,
        COUNT(*) FILTER (WHERE e.event_type='submission_failed')::int AS failed
      FROM processing_order_events e
      JOIN processing_orders po ON po.id = e.processing_order_id
      WHERE e.event_type IN ('submit','submission_failed') AND (e.created_at AT TIME ZONE 'Asia/Shanghai')::date = ${day}::date
    `;
    const success = Number(picked[0]?.success || 0);
    const failed = Number(picked[0]?.failed || 0);
    const reasons = await db<{ reason: string | null; count: number }[]>`
      SELECT po.submission_error AS reason, COUNT(*)::int AS count
      FROM processing_order_events e
      JOIN processing_orders po ON po.id = e.processing_order_id
      WHERE e.event_type='submission_failed' AND (e.created_at AT TIME ZONE 'Asia/Shanghai')::date = ${day}::date
        AND po.submission_error IS NOT NULL AND po.submission_error <> ''
      GROUP BY po.submission_error
      ORDER BY count DESC
      LIMIT 20
    `;
    const byOrganization = await db<{ organizationName: string; organizationCode: string; success: number; failed: number }[]>`
      SELECT o.name AS organization_name, o.code AS organization_code,
        COUNT(*) FILTER (WHERE e.event_type='submit')::int AS success,
        COUNT(*) FILTER (WHERE e.event_type='submission_failed')::int AS failed
      FROM processing_order_events e
      JOIN processing_orders po ON po.id = e.processing_order_id
      JOIN organizations o ON o.id = po.organization_id
      WHERE e.event_type IN ('submit','submission_failed') AND (e.created_at AT TIME ZONE 'Asia/Shanghai')::date = ${day}::date
      GROUP BY o.id, o.name, o.code
      ORDER BY (COUNT(*) FILTER (WHERE e.event_type='submit') + COUNT(*) FILTER (WHERE e.event_type='submission_failed')) DESC
    `;
    return {
      date: day,
      total: success + failed,
      success,
      failed,
      failReasons: reasons.map((r) => ({ reason: r.reason || '未知原因', count: r.count })),
      byOrganization
    };
  });
};
