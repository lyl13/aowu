import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Sql } from 'postgres';
import { requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const formulaSchema = z.object({
  category: z.string().trim().max(50).default('通用'),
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

// 企业公共常用方：仅 enterprise_admin 可写。public 方为全体诊所共享，无 organization_id、不参与诊所 RLS（类比 drugs）。
export const enterpriseFormulaRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireRole('enterprise_admin'));

  app.get('/', async (request) => {
    const q = z.object({ q: z.string().trim().max(100).default('') }).parse(request.query);
    const pattern = `%${q.q}%`;
    const db = await requestDb(request);
    const formulas = await db`
      SELECT ef.*, u.name AS updated_by_name
      FROM enterprise_formulas ef
      LEFT JOIN users u ON u.id=ef.updated_by
      WHERE ef.archived_at IS NULL
        AND (${q.q}='' OR ef.name ILIKE ${pattern} OR ef.category ILIKE ${pattern})
      ORDER BY ef.category, ef.name
    `;
    const ids = formulas.map((x) => String(x.id));
    const items = ids.length
      ? await db`
          SELECT efi.*, d.name AS drug_name, d.internal_code, d.specification, d.origin
          FROM enterprise_formula_items efi
          JOIN drugs d ON d.id=efi.drug_id
          WHERE efi.formula_id IN ${db(ids)}
          ORDER BY efi.formula_id, efi.sequence_no`
      : [];
    return formulas.map((formula) => ({ ...formula, items: items.filter((item) => item.formulaId === formula.id) }));
  });

  app.post('/', async (request, reply) => {
    const input = formulaSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const formula = await saveEnterpriseFormula(db, null, operator.id, input);
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_create_formula', targetType: 'enterprise_formula', targetId: formula.id, detail: { name: input.name, category: input.category }, ip: request.ip });
    return reply.code(201).send(formula);
  });

  app.put('/:id', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = formulaSchema.parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [exists] = await db`SELECT id FROM enterprise_formulas WHERE id=${id} AND archived_at IS NULL`;
    if (!exists) return reply.notFound('公共常用方不存在');
    const formula = await saveEnterpriseFormula(db, id, operator.id, input);
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_update_formula', targetType: 'enterprise_formula', targetId: id, detail: { name: input.name, category: input.category }, ip: request.ip });
    return formula;
  });

  app.delete('/:id', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [formula] = await db`
      UPDATE enterprise_formulas SET archived_at=now(), updated_by=${operator.id}
      WHERE id=${id} AND archived_at IS NULL RETURNING id
    `;
    if (!formula) return reply.notFound('公共常用方不存在');
    await writeAudit(db, { organizationId: null, operatorId: operator.id, action: 'enterprise_archive_formula', targetType: 'enterprise_formula', targetId: id, ip: request.ip });
    return reply.code(204).send();
  });
};

// requestDb 已在请求级事务内做 SET LOCAL 并统一提交/回滚，本函数直接复用 db，不嵌套独立事务。
// 更新即「直接替换」（Q53）：企业更新公共方时先删旧 items 再插新。
async function saveEnterpriseFormula(
  db: Sql,
  id: string | null,
  userId: string,
  input: z.infer<typeof formulaSchema>
): Promise<z.infer<typeof formulaSchema> & { id: string }> {
  let formulaId = id;
  if (id) {
    await db`
      UPDATE enterprise_formulas SET category=${input.category}, name=${input.name}, diagnosis=${input.diagnosis},
        processing_type=${input.processingType}, pill_subtype=${input.pillSubtype ?? null}, updated_by=${userId}
      WHERE id=${id}
    `;
  } else {
    const [row] = await db<{ id: string }[]>`
      INSERT INTO enterprise_formulas (category, name, diagnosis, processing_type, pill_subtype, created_by, updated_by)
      VALUES (${input.category}, ${input.name}, ${input.diagnosis}, ${input.processingType}, ${input.pillSubtype ?? null}, ${userId}, ${userId})
      RETURNING id
    `;
    formulaId = row?.id ?? null;
  }
  if (!formulaId) throw new Error('保存公共常用方失败');
  await db`DELETE FROM enterprise_formula_items WHERE formula_id=${formulaId}`;
  for (const [itemIndex, item] of input.items.entries()) {
    await db`
      INSERT INTO enterprise_formula_items (formula_id, sequence_no, drug_id, single_dose_g, decoction_method)
      VALUES (${formulaId}, ${itemIndex + 1}, ${item.drugId}, ${item.singleDoseG}, ${item.decoctionMethod})
    `;
  }
  return { id: formulaId, ...input };
}
