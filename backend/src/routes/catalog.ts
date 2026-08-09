import type { FastifyPluginAsync } from 'fastify';
import type { Sql } from 'postgres';
import { z } from 'zod';
import { authenticate, requireClinic, requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';
import { patientUnitPrice } from '../services/pricing.js';

/** 读取诊所患者计价倍率。未配置时返回 null（保持旧行为）。 */
async function loadPatientPriceMultiplier(db: Sql, organizationId: string): Promise<number | null> {
  const [row] = await db`
    SELECT setting_value FROM app_settings
    WHERE organization_id=${organizationId} AND setting_key='pricing'
  `;
  const value = row?.settingValue as Record<string, unknown> | undefined;
  const multiplier = value?.patientPriceMultiplier;
  return typeof multiplier === 'number' && multiplier > 0 ? multiplier : null;
}

export const catalogRoutes: FastifyPluginAsync = async (app) => {
  // 药品目录：患者单价默认「结算价 × 倍率」，操作员自定义 patient_unit_price 时优先（最终决定权）。
  // 该规则与 services/pricing.ts 的 patientUnitPrice() 一致，保证展示与入账口径不脱节。
  app.get('/', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const query = z.object({ q: z.string().trim().max(100).default(''), includeHidden: z.coerce.boolean().default(false) }).parse(request.query);
    const pattern = `%${query.q}%`;
    const db = await requestDb(request);
    const multiplier = await loadPatientPriceMultiplier(db, organizationId);
        const rows = await db<{
      id: string; internalCode: string | null; externalCode: string | null; name: string;
      specification: string | null; origin: string | null; hidden: boolean | null; unit: string | null; settlementPrice: string;
      customPatientUnitPrice: string | null; customPriceUpdatedAt: Date | null;
      miaoyingDecoctionMethod: string; miaoyingSpecialRequirement: string;
    }[]>`
            SELECT d.id, d.internal_code, d.external_code, d.name, d.specification, d.origin, d.unit,d.miaoying_decoction_method,d.miaoying_special_requirement,
        COALESCE(odp.settlement_price, d.settlement_price) AS settlement_price,
        odp.patient_unit_price AS custom_patient_unit_price,
        COALESCE(odp.hidden, false) AS hidden,
        odp.updated_at AS custom_price_updated_at
      FROM drugs d
      LEFT JOIN organization_drug_prices odp ON odp.drug_id=d.id AND odp.organization_id=${organizationId}
      WHERE d.enabled=true
        AND (${query.includeHidden}=true OR COALESCE(odp.hidden, false)=false)
        AND (d.catalog_source='manual' OR EXISTS (SELECT 1 FROM organization_drug_availability oda WHERE oda.organization_id=${organizationId} AND oda.drug_id=d.id AND oda.available=true))
        AND (${query.q}='' OR d.name ILIKE ${pattern} OR d.internal_code ILIKE ${pattern})
      ORDER BY d.name
    `;
    return rows.map((row) => ({
            id: row.id,
      internalCode: row.internalCode,
      externalCode: row.externalCode,
      name: row.name,
      specification: row.specification,
      origin: row.origin,
      hidden: row.hidden,
      unit: row.unit,
      miaoyingDecoctionMethod: row.miaoyingDecoctionMethod,
      miaoyingSpecialRequirement: row.miaoyingSpecialRequirement,
      settlementPrice: row.settlementPrice,
      customPatientUnitPrice: row.customPatientUnitPrice,
      // 与 pricing.ts 的 patientUnitPrice() 一致：操作员自定义优先，其次按倍率，兜底结算价。
      patientUnitPrice: patientUnitPrice(
        {
          settlementUnitPrice: Number(row.settlementPrice),
          patientUnitPrice: row.customPatientUnitPrice != null ? Number(row.customPatientUnitPrice) : null
        },
        { patientPriceMultiplier: multiplier }
      ),
      customPriceUpdatedAt: row.customPriceUpdatedAt
    }));
  });

  // 诊所自定义患者单价。
  app.put('/:drugId/price', { preHandler: requireRole('clinic_admin') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { drugId } = z.object({ drugId: z.uuid() }).parse(request.params);
    const { patientUnitPrice } = z.object({ patientUnitPrice: z.number().min(0).max(10000) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await db`
      INSERT INTO organization_drug_prices (organization_id, drug_id, patient_unit_price, updated_by)
      VALUES (${organizationId}, ${drugId}, ${patientUnitPrice}, ${operator.id})
      ON CONFLICT (organization_id, drug_id)
      DO UPDATE SET patient_unit_price=EXCLUDED.patient_unit_price, updated_by=EXCLUDED.updated_by, updated_at=now()
    `;
    await writeAudit(db, {
      organizationId, operatorId: operator.id, action: 'update_price', targetType: 'drug', targetId: drugId, detail: { patientUnitPrice }, ip: operator.ip
    });
    return { success: true };
  });

  // 企业为诊所设置某药品的结算单价。
  app.put('/:drugId/settlement-price', { preHandler: requireRole('enterprise_admin') }, async (request, reply) => {
    const { drugId } = z.object({ drugId: z.uuid() }).parse(request.params);
    const input = z.object({ organizationCode: z.string().trim().min(1), settlementPrice: z.number().min(0).max(10000) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [organization] = await db<{ id: string }[]>`SELECT id FROM organizations WHERE code=${input.organizationCode} AND enabled=true`;
    if (!organization) return reply.notFound('诊所不存在');
    await db`
      INSERT INTO organization_drug_prices (organization_id, drug_id, settlement_price, updated_by)
      VALUES (${organization.id}, ${drugId}, ${input.settlementPrice}, ${operator.id})
      ON CONFLICT (organization_id, drug_id)
      DO UPDATE SET settlement_price=EXCLUDED.settlement_price, updated_by=EXCLUDED.updated_by, updated_at=now()
    `;
        await writeAudit(db, {
      organizationId: organization.id, operatorId: operator.id, action: 'update_settlement_price', targetType: 'drug', targetId: drugId,
      detail: { organizationCode: input.organizationCode, settlementPrice: input.settlementPrice }, ip: operator.ip
    });
    return { success: true };
  });

  // 诊所级隐藏/启用药品（clinic_admin）。仅对本诊所生效，不改企业 drugs.enabled。
  app.put('/:drugId/visibility', { preHandler: requireRole('clinic_admin') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { drugId } = z.object({ drugId: z.uuid() }).parse(request.params);
    const { hidden } = z.object({ hidden: z.boolean() }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [drug] = await db`SELECT id FROM drugs WHERE id=${drugId} AND enabled=true`;
    if (!drug) return reply.notFound('药品不存在或已停用');
    await db`
      INSERT INTO organization_drug_prices (organization_id, drug_id, hidden, updated_by)
      VALUES (${organizationId}, ${drugId}, ${hidden}, ${operator.id})
      ON CONFLICT (organization_id, drug_id)
      DO UPDATE SET hidden=EXCLUDED.hidden, updated_by=EXCLUDED.updated_by, updated_at=now()
    `;
        await writeAudit(db, {
      organizationId, operatorId: operator.id, action: hidden ? 'hide_drug' : 'unhide_drug', targetType: 'drug', targetId: drugId, detail: { hidden }, ip: operator.ip
    });
    return { success: true, drugId, hidden };
  });

  // 诊所设置邮寄费加价（markup）。仅本诊所生效，不影响企业设置的三档结算价。读企业 tiers + 本诊所 markup。
  app.get('/delivery', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const db = await requestDb(request);
    const [row] = await db`SELECT setting_value FROM app_settings WHERE organization_id=${organizationId} AND setting_key='delivery'`;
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

  app.put('/delivery/markup', { preHandler: requireRole('clinic_admin') }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const input = z.object({ markup: z.number().min(0).max(10000).optional(), patientTiers: z.object({ city: z.number().min(0).max(10000), province: z.number().min(0).max(10000), nation: z.number().min(0).max(10000) }).optional() }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [existing] = await db`SELECT setting_value FROM app_settings WHERE organization_id=${organizationId} AND setting_key='delivery'`;
    const current = (existing?.settingValue || {}) as Record<string, unknown>;
    const tiers = current.tiers ?? { city: 10, province: 15, nation: 30 };
    const next = { tiers, patientTiers: input.patientTiers ?? current.patientTiers ?? tiers, markup: Number(input.markup ?? current.markup ?? 0) };
    await db`
      INSERT INTO app_settings (organization_id,setting_key,setting_value,updated_by)
      VALUES (${organizationId},'delivery',${JSON.stringify(next)}::jsonb,${operator.id})
      ON CONFLICT (organization_id,setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_by=EXCLUDED.updated_by,updated_at=now()
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update_delivery_markup', targetType: 'setting', targetId: 'delivery', detail: input, ip: operator.ip });
    return next;
  });
};
