import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Sql } from 'postgres';
import { authenticate, requireClinic } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const formulaSchema = z.object({
  category: z.string().trim().min(1).max(50).default('未分类'),
  name: z.string().trim().min(1).max(200),
  diagnosis: z.string().trim().max(1000).default(''),
  processingType: z.enum(['none', 'decoction', 'paste', 'powder', 'pill', 'granule', 'teabag', 'capsule']).default('none'),
  pillSubtype: z.enum(['water', 'honey', 'concentrated', 'water_honey']).nullable().optional(),
  items: z.array(z.object({
    drugId: z.uuid(),
    singleDoseG: z.number().positive(),
    decoctionMethod: z.enum(['first', 'later', 'normal', 'package', 'separate', 'melt', 'infuse', 'crush', 'separate_pack', 'powder']).default('normal')
  })).min(1).max(200)
});

export const formulaRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/categories', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const db = await requestDb(request);
    return db`SELECT id, name, enabled, created_at, updated_at FROM clinic_formula_categories WHERE organization_id=${organizationId} ORDER BY enabled DESC, name`;
  });

  app.post('/categories', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const input = z.object({ name: z.string().trim().min(1).max(50) }).parse(request.body);
    const db = await requestDb(request);
    const [category] = await db`INSERT INTO clinic_formula_categories (organization_id, name, created_by, updated_by) VALUES (${organizationId}, ${input.name}, ${request.authUser.id}, ${request.authUser.id}) ON CONFLICT (organization_id, name) DO NOTHING RETURNING id, name, enabled`;
    if (!category) return reply.conflict('该常用方分类已存在');
    return reply.code(201).send(category);
  });

  app.patch('/categories/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({ name: z.string().trim().min(1).max(50).optional(), enabled: z.boolean().optional() }).refine(value => value.name !== undefined || value.enabled !== undefined).parse(request.body);
    const db = await requestDb(request);
    const [existing] = await db`SELECT name FROM clinic_formula_categories WHERE id=${id} AND organization_id=${organizationId}`;
    if (!existing) return reply.notFound('常用方分类不存在');
    const [category] = await db`UPDATE clinic_formula_categories SET name=COALESCE(${input.name ?? null}, name), enabled=COALESCE(${input.enabled ?? null}, enabled), updated_by=${request.authUser.id} WHERE id=${id} AND organization_id=${organizationId} RETURNING id, name, enabled`;
    if (!category) return reply.notFound('常用方分类不存在');
    if (input.name && input.name !== existing.name) {
      await db`UPDATE common_formulas SET category=${input.name}, updated_by=${request.authUser.id} WHERE organization_id=${organizationId} AND category=${existing.name} AND archived_at IS NULL`;
    }
    return category;
  });

  app.delete('/categories/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [category] = await db`SELECT name FROM clinic_formula_categories WHERE id=${id} AND organization_id=${organizationId}`;
    if (!category) return reply.notFound('常用方分类不存在');
    const [used] = await db`SELECT id FROM common_formulas WHERE organization_id=${organizationId} AND category=${category.name} AND archived_at IS NULL LIMIT 1`;
    if (used) return reply.conflict('该分类已被常用方使用，请先迁移或停用分类');
    await db`DELETE FROM clinic_formula_categories WHERE id=${id} AND organization_id=${organizationId}`;
    return reply.code(204).send();
  });

  // 企业公共常用方：诊所端只读引用（生成草稿时医生自主修改）。写入仅企业端（见 enterprise-formulas.ts）。
  app.get('/enterprise-shared', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const db = await requestDb(request);
    const formulas = await db`
      SELECT ef.id, ef.category, ef.name, ef.diagnosis, ef.processing_type, ef.pill_subtype, ef.updated_at
      FROM enterprise_formulas ef
      WHERE ef.archived_at IS NULL
      ORDER BY ef.category, ef.name
    `;
    const ids = formulas.map((x) => String(x.id));
    const items = ids.length
      ? await db`
          SELECT efi.formula_id, efi.sequence_no, efi.single_dose_g, efi.decoction_method,
                  d.id AS drug_id, d.name AS drug_name, d.internal_code, d.specification, d.origin
          FROM enterprise_formula_items efi
          JOIN drugs d ON d.id=efi.drug_id
          WHERE efi.formula_id IN ${db(ids)}
          ORDER BY efi.formula_id, efi.sequence_no`
      : [];
    return formulas.map((formula) => ({ ...formula, items: items.filter((item) => item.formulaId === formula.id) }));
  });

  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const db = await requestDb(request);
    const formulas = await db`SELECT * FROM common_formulas WHERE organization_id=${organizationId} AND archived_at IS NULL ORDER BY category, updated_at DESC`;
    const ids = formulas.map((x) => String(x.id));
    const items = ids.length
      ? await db`SELECT cfi.*, d.name AS drug_name, d.internal_code, d.specification, d.origin FROM common_formula_items cfi JOIN drugs d ON d.id=cfi.drug_id WHERE cfi.formula_id IN ${db(ids)} ORDER BY cfi.formula_id, cfi.sequence_no`
      : [];
    return formulas.map((formula) => ({ ...formula, items: items.filter((item) => item.formulaId === formula.id) }));
  });

  app.post('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const input = formulaSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    if (input.category !== '未分类') {
      const [category] = await db`SELECT id FROM clinic_formula_categories WHERE organization_id=${organizationId} AND name=${input.category} AND enabled=true`;
      if (!category) return reply.badRequest('请选择启用的常用方分类，或使用“未分类”');
    }
    const formula = await saveFormula(db, null, organizationId, operator.id, input);
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'create', targetType: 'formula', targetId: formula.id, detail: { name: input.name }, ip: operator.ip });
    return reply.code(201).send(formula);
  });

  app.put('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = formulaSchema.parse(request.body);
    const db = await requestDb(request);
    const [exists] = await db`SELECT id FROM common_formulas WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL`;
    if (!exists) return reply.notFound('常用方不存在');
    const operator = { id: request.authUser.id, ip: request.ip };
    if (input.category !== '未分类') {
      const [category] = await db`SELECT id FROM clinic_formula_categories WHERE organization_id=${organizationId} AND name=${input.category} AND enabled=true`;
      if (!category) return reply.badRequest('请选择启用的常用方分类，或使用“未分类”');
    }
    const formula = await saveFormula(db, id, organizationId, operator.id, input);
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'formula', targetId: id, detail: { name: input.name }, ip: operator.ip });
    return formula;
  });

  app.delete('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [formula] = await db`UPDATE common_formulas SET archived_at=now(), updated_by=${operator.id} WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL RETURNING id`;
    if (!formula) return reply.notFound('常用方不存在');
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'archive', targetType: 'formula', targetId: id, ip: operator.ip });
    return reply.code(204).send();
  });
};

// requestDb 已在请求级事务内（事务内做 SET LOCAL），onResponse 统一提交/回滚；
// 因此本函数直接在传入的 db 上执行业务写入，不再嵌套独立事务。
async function saveFormula(
  db: Sql,
  id: string | null,
  organizationId: string,
  userId: string,
  input: z.infer<typeof formulaSchema>
): Promise<z.infer<typeof formulaSchema> & { id: string }> {
    let formulaId = id;
    if (id) {
      await db`
        UPDATE common_formulas SET category=${input.category}, name=${input.name}, diagnosis=${input.diagnosis}, processing_type=${input.processingType},
          pill_subtype=${input.pillSubtype ?? null}, updated_by=${userId}
        WHERE id=${id} AND organization_id=${organizationId}
      `;
    } else {
      const [row] = await db<{ id: string }[]>`
        INSERT INTO common_formulas (organization_id, category, name, diagnosis, processing_type, pill_subtype, created_by, updated_by)
        VALUES (${organizationId}, ${input.category}, ${input.name}, ${input.diagnosis}, ${input.processingType}, ${input.pillSubtype ?? null}, ${userId}, ${userId})
        RETURNING id
      `;
      formulaId = row?.id ?? null;
    }
    if (!formulaId) throw new Error('保存常用方失败');
    await db`DELETE FROM common_formula_items WHERE formula_id=${formulaId}`;
    for (const [itemIndex, item] of input.items.entries()) {
      await db`
        INSERT INTO common_formula_items (formula_id, sequence_no, drug_id, single_dose_g, decoction_method)
        VALUES (${formulaId}, ${itemIndex + 1}, ${item.drugId}, ${item.singleDoseG}, ${item.decoctionMethod})
      `;
    }
    return { id: formulaId, ...input };
}
