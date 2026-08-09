import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

import { roundMoney } from '../services/pricing.js';
import { getTransactionTimestamp } from '../services/finance-timestamp.js';
import { resolvePolicyVersion } from '../services/finance-pricing-version.js';
import { pricePrescriptionItems, InvalidDrugError } from '../services/finance-query.js';
import { createFinanceSnapshot } from '../services/finance-snapshot.js';
import { buildSnapshot } from '../services/finance-snapshot-builder.js';
import type { Sql } from 'postgres';

type DeliveryTier = 'city' | 'province' | 'nation';

function deliveryTier(region: string, address: string): DeliveryTier {
  const text = `${region} ${address}`;
  if (/西安市|西安/.test(text)) return 'city';
  if (/陕西省/.test(text)) return 'province';
  return 'nation';
}

/** 快递费用由服务端按收货地及当前诊所配置计算，客户端传入金额不作为计价依据。 */
async function resolveDeliveryFees(db: Sql, organizationId: string, region: string, address: string): Promise<{ patient: number; org: number }> {
  const [row] = await db`SELECT setting_value FROM app_settings WHERE organization_id=${organizationId} AND setting_key='delivery'`;
  const value = (row?.settingValue || {}) as { tiers?: Partial<Record<DeliveryTier, number>>; patientTiers?: Partial<Record<DeliveryTier, number>>; markup?: number };
  const tier = deliveryTier(region, address);
  const org = Number(value.tiers?.[tier] ?? (tier === 'city' ? 10 : tier === 'province' ? 15 : 30));
  // 兼容旧版统一 markup；新版本优先读取诊所按档患者收费价。
  const patient = Number(value.patientTiers?.[tier] ?? (org + Number(value.markup ?? 0)));
  return { patient: roundMoney(patient), org: roundMoney(org) };
}

/** 在事务中做一次「完成接诊」幂等：命中则返回历史响应。 */
async function idempotencyHit<T extends object>(
  transaction: Sql,
  organizationId: string,
  key: string | undefined | null,
  build: () => Promise<T>
): Promise<{ result: T; replayed: boolean }> {
  if (!key) return { result: await build(), replayed: false };
  const [existing] = await transaction`
    SELECT response FROM visit_completion_idempotency
    WHERE organization_id=${organizationId} AND idempotency_key=${key}
  `;
  if (existing) return { result: existing.response as T, replayed: true };
  const result = await build();
  await transaction`
    INSERT INTO visit_completion_idempotency (organization_id, idempotency_key, response)
    VALUES (${organizationId}, ${key}, ${JSON.stringify(result)}::jsonb)
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING
  `;
  return { result, replayed: false };
}

const itemSchema = z.object({
  drugId: z.uuid(),
  singleDoseG: z.number().positive().max(10000),
  decoctionMethod: z.enum(['first', 'later', 'normal']).default('normal'),
  specialRequirement: z.enum(['', '4', '5', '8', '11']).default('')
});

const prescriptionSchema = z.object({
  usage: z.enum(['internal', 'external']).default('internal'),
  doses: z.number().int().positive().max(365),
  packetsPerDose: z.number().int().positive().max(20).default(1),
  specificationMl: z.number().int().min(50).max(250).default(200),
  secondFry: z.boolean().default(false),
  concentrated: z.boolean().default(false),
  requirements: z.string().max(2000).default(''),
  processingType: z.enum(['none','decoction','concentrate','paste','powder','pill','granule','teabag','capsule','dispense_only','prescription_only']).default('none'),
  pillSubtype: z.enum(['water','honey','concentrated','water_honey']).nullable().optional(),
  clinicProcessingFee: z.number().min(0).default(0),
  expressFee: z.number().min(0).default(0),
  receiver: z.string().max(80).default(''),
  receiverPhone: z.string().max(30).default(''),
  receiverRegion: z.string().max(200).default(''),
  receiverAddress: z.string().max(500).default(''),
  settlementMode: z.enum(['paid_confirmed','clinic_guarantee']).nullable().optional(),
  items: z.array(itemSchema).min(1).max(200)
}).superRefine((value, context) => {
  // 仅抓药也要配送；仅开方和无加工方式不需要收件资料。
  if (!['none', 'prescription_only'].includes(value.processingType)) {
    if (!value.settlementMode) context.addIssue({ code: 'custom', message: '代加工处方必须选择已收款或诊所担保', path: ['settlementMode'] });
    if (!value.receiver || !/^1\d{10}$/.test(value.receiverPhone) || !value.receiverAddress) context.addIssue({ code: 'custom', message: '代加工处方必须填写完整收件信息', path: ['receiver'] });
  }
});

const completeVisitSchema = z.object({
  patientId: z.uuid(),
  /** 客户端幂等键：同一键重复提交返回首次结果，避免重复开方。 */
  idempotencyKey: z.string().trim().max(64).optional(),
    diagnosis: z.string().trim().min(1).max(1000),
  chiefComplaint: z.string().trim().max(1000).default(''),
  presentHistory: z.string().trim().max(2000).default(''),
  medicalHistory: z.string().trim().max(2000).default(''),
  advice: z.string().trim().max(2000).default(''),
  prescriptions: z.array(prescriptionSchema).max(10).default([]),
  treatments: z.array(z.object({
    treatmentItemId: z.uuid(),
    quantity: z.number().positive().max(10000)
  })).max(100).default([])
}).superRefine((value, context) => {
  if (!value.prescriptions.length && !value.treatments.length) {
    context.addIssue({ code: 'custom', message: '至少需要一张处方或一个治疗理疗项目', path: ['prescriptions'] });
  }
});

export const visitRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.post('/complete', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = completeVisitSchema.parse(request.body);
    // 阶段 B：requestDb 已在请求级事务内 SET LOCAL app.org_id（本机构），
    // 本次接诊的所有表写入/读取（patients/visits/prescriptions 等均 FORCE RLS）都在同作用域内完成。
        const db = await requestDb(request);
    const operator = { id: request.authUser.id, ip: request.ip };
    const { result: visitResult, replayed } = await idempotencyHit(db, organizationId, input.idempotencyKey, async () =>
      buildVisitCompletion(db, input, organizationId, app, operator)
    );
    const result = replayed ? { ...visitResult, replayed: true } : visitResult;
    return reply.code(201).send(result);
  });

    /** 在给定事务内构造一次「完成接诊」的全部业务写入（含财务快照生成，事务内原子）。 */
  async function buildVisitCompletion(
    tx: Sql,
    input: z.infer<typeof completeVisitSchema>,
    organizationId: string,
    app: any,
    operator: { id: string; ip: string }
  ) {
    // M5：事务建立（requestDb → BEGIN）后获取事务固定时间；全程复用，禁 new Date()。
    const txTimestamp = await getTransactionTimestamp(tx);

    const [organization] = await tx<{ coolingMinutes: number }[]>`SELECT cooling_minutes FROM organizations WHERE id=${organizationId} AND enabled=true FOR SHARE`;
    const [patient] = await tx<Record<string, unknown>[]>`SELECT * FROM patients WHERE id=${input.patientId} AND organization_id=${organizationId} AND archived_at IS NULL FOR SHARE`;
    if (!organization || !patient) throw app.httpErrors.badRequest('诊所或患者不存在');

    // M7：最终计价来源 = pricing_policy_version（机构两步查询，禁 OR）；不再读 app_settings。
    const policy = await resolvePolicyVersion(tx, organizationId, txTimestamp);

        const [visit] = await tx<{ id: string }[]>`
      INSERT INTO visits (organization_id, patient_id, doctor_id, status, diagnosis, chief_complaint, present_history, medical_history, advice, patient_snapshot, completed_at)
      VALUES (${organizationId}, ${input.patientId}, ${operator.id}, 'completed', ${input.diagnosis}, ${input.chiefComplaint}, ${input.presentHistory}, ${input.medicalHistory}, ${input.advice}, ${JSON.stringify(patient)}::jsonb, ${txTimestamp}) RETURNING id
    `;
    if (!visit) throw app.httpErrors.internalServerError('创建接诊记录失败');

    const created: Array<{ prescriptionId: string; prescriptionNo: string; processingOrderId: string | null }> = [];
    let treatmentTotal = 0;

    const dateStamp = txTimestamp.toISOString().slice(0, 10).replaceAll('-', '');
    for (const [index, prescription] of input.prescriptions.entries()) {
      const prescriptionId = randomUUID();
      const prescriptionNo = `${dateStamp}-${visit.id.slice(0, 8)}-${index + 1}`;

      // 查询层：读取药品 + 机构价，按策略版本定价（M9 quantity/unit；禁整体保底 itemAmounts）。
      const mergedItems = [...prescription.items.reduce((map, item) => {
        const key = `${item.drugId}|${item.decoctionMethod}|${item.specialRequirement}`;
        const existing = map.get(key);
        if (existing) existing.singleDoseG += item.singleDoseG;
        else map.set(key, { ...item });
        return map;
      }, new Map<string, (typeof prescription.items)[number]>()).values()];
      const requiresMiddle = !['none', 'prescription_only'].includes(prescription.processingType);

      let pricedItems;
      try {
        pricedItems = await pricePrescriptionItems(
          tx,
          mergedItems.map((i) => ({ drugId: i.drugId, singleDoseG: i.singleDoseG, decoctionMethod: i.decoctionMethod })),
          { organizationId, doses: prescription.doses, policy }
        );
      } catch (error) {
        if (error instanceof InvalidDrugError) {
          throw app.httpErrors.badRequest('处方中存在无效或已停用药品');
        }
        throw error;
      }

      // fee 两线：patient 侧沿用既有 total_amount 口径（非 none 才叠加）；org 侧用策略默认企业成本。
      if (prescription.processingType === 'prescription_only') {
        pricedItems = pricedItems.map((item) => ({ ...item, patientUnitPrice: 0, orgUnitPrice: 0, patientAmount: 0, orgAmount: 0 }));
      }
      const noned = requiresMiddle;
      const patientProcessing = noned ? prescription.clinicProcessingFee : 0;
      const delivery = noned ? await resolveDeliveryFees(tx, organizationId, prescription.receiverRegion, prescription.receiverAddress) : { patient: 0, org: 0 };
      const patientExpress = delivery.patient;
      const orgProcessing = noned ? policy.defaultProcessingFeeOrg : 0;
      const orgExpress = noned ? delivery.org : 0;

            // 预算 head（纯内存，与 createFinanceSnapshot 内部同源同输入，金额恒等），
      // 用于 prescriptions.total_amount（须先于快照落库，因快照 FK 依赖 prescriptions 已存在）。
      const builtPreview = buildSnapshot({
        organizationId,
        prescriptionId,
        policyVersionId: policy.id,
        items: pricedItems,
        processingFeePatient: patientProcessing,
        processingFeeOrg: orgProcessing,
        expressFeePatient: patientExpress,
        expressFeeOrg: orgExpress,
        frozenAt: txTimestamp,
      });
      const totalAmount = builtPreview.head.patient_total;

      await tx`
        INSERT INTO prescriptions (id, organization_id, visit_id, prescription_no, status, usage, doses, packets_per_dose, specification_ml,
          second_fry, concentrated, requirements, processing_type, pill_subtype, clinic_processing_fee, express_fee, receiver,
          receiver_phone, receiver_region, receiver_address, total_amount, completed_at)
        VALUES (${prescriptionId}, ${organizationId}, ${visit.id}, ${prescriptionNo}, 'completed', ${prescription.usage}, ${prescription.doses},
          ${prescription.packetsPerDose}, ${prescription.specificationMl}, ${prescription.secondFry}, ${prescription.concentrated}, ${prescription.requirements},
          ${prescription.processingType}, ${prescription.pillSubtype ?? null}, ${patientProcessing}, ${patientExpress}, ${prescription.receiver},
          ${prescription.receiverPhone}, ${prescription.receiverRegion}, ${prescription.receiverAddress}, ${totalAmount}, ${txTimestamp})
      `;

      // prescription_items：仍写患者/结算两线单价与患者口径金额（输入即 pricedItems，财务复制一致）。
      for (const pi of pricedItems) {
        const specialRequirement = mergedItems[pi.seq - 1]?.specialRequirement ?? '';
        await tx`INSERT INTO prescription_items (prescription_id, sequence_no, drug_id, drug_name_snapshot, drug_code_snapshot, external_code_snapshot, single_dose_g, decoction_method, special_requirement, patient_unit_price, settlement_unit_price, amount)
          VALUES (${prescriptionId}, ${pi.seq}, ${pi.drugId}, ${pi.drugName}, ${pi.drugCodeSnapshot}, ${pi.externalCodeSnapshot || ''}, ${pi.singleDoseG}, ${pi.decoctionMethod}, ${specialRequirement}, ${pi.patientUnitPrice}, ${pi.orgUnitPrice}, ${pi.patientAmount})`;
      }

      // 生成财务快照（此时 prescriptions 已插入，FK 满足）：head→item→fee 顺序写；
      // 失败 throw → L1 整体回滚。金额由同源 buildSnapshot 保证与 prescriptions.total_amount 恒等。
      await createFinanceSnapshot(tx, {
        organizationId,
        prescriptionId,
        policyVersionId: policy.id,
        items: pricedItems,
        processingFeePatient: patientProcessing,
        processingFeeOrg: orgProcessing,
        expressFeePatient: patientExpress,
        expressFeeOrg: orgExpress,
        frozenAt: txTimestamp,
      });

      let processingOrderId: string | null = null;
      if (requiresMiddle) {
        processingOrderId = randomUUID();
        // 冷却期限基于事务时间轴计算（M5），不用墙钟。
        const coolingUntil = new Date(txTimestamp.getTime() + organization.coolingMinutes * 60_000);
        await tx`INSERT INTO processing_orders (id, organization_id, prescription_id, status, settlement_mode, cooling_minutes, cooling_until, created_by)
          VALUES (${processingOrderId}, ${organizationId}, ${prescriptionId}, 'cooling', ${prescription.settlementMode!}, ${organization.coolingMinutes}, ${coolingUntil}, ${operator.id})`;
        await tx`INSERT INTO processing_order_events (processing_order_id, event_type, to_status, operator_id) VALUES (${processingOrderId}, 'created', 'cooling', ${operator.id})`;
      }
      created.push({ prescriptionId, prescriptionNo, processingOrderId });
    }

    if (input.treatments.length) {
      const treatmentIds = input.treatments.map((item) => item.treatmentItemId);
      const treatments = await tx<{ id: string; name: string; unit: string; price: string }[]>`
        SELECT id,name,unit,price FROM treatment_items
        WHERE organization_id=${organizationId} AND id IN ${tx(treatmentIds)} AND enabled=true AND archived_at IS NULL
      `;
      if (treatments.length !== new Set(treatmentIds).size) throw app.httpErrors.badRequest('治疗理疗项目不存在或已停用');
      const treatmentMap = new Map(treatments.map((item) => [item.id, item]));
      for (const [index, item] of input.treatments.entries()) {
        const treatment = treatmentMap.get(item.treatmentItemId);
        if (!treatment) continue;
        const unitPrice = Number(treatment.price), amount = roundMoney(unitPrice * item.quantity);
        treatmentTotal = roundMoney(treatmentTotal + amount);
        await tx`
          INSERT INTO visit_treatments (visit_id,treatment_item_id,treatment_name_snapshot,unit_snapshot,quantity,unit_price,amount,sequence_no)
          VALUES (${visit.id},${item.treatmentItemId},${treatment.name},${treatment.unit},${item.quantity},${unitPrice},${amount},${index + 1})
        `;
      }
    }
    if (!input.prescriptions.length && treatmentTotal > 0) {
      const prescriptionId = randomUUID(), prescriptionNo = `${dateStamp}-${visit.id.slice(0, 8)}-1`;
      await tx`
        INSERT INTO prescriptions (id, organization_id, visit_id, prescription_no, status, usage, doses, packets_per_dose, specification_ml,
          second_fry, concentrated, requirements, processing_type, pill_subtype, total_amount, completed_at)
        VALUES (${prescriptionId}, ${organizationId}, ${visit.id}, ${prescriptionNo}, 'completed', 'internal', 1, 1, 200,
          false, false, '治疗理疗项目', 'none', null, ${treatmentTotal}, ${txTimestamp})
      `;
      created.push({ prescriptionId, prescriptionNo, processingOrderId: null });
    }
    await writeAudit(tx, { organizationId, operatorId: operator.id, action: 'complete', targetType: 'visit', targetId: visit.id, detail: { prescriptionCount: created.length }, ip: operator.ip });
    return { visitId: visit.id, prescriptions: created };
  }

  app.get('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [visit] = await db`SELECT * FROM visits WHERE id=${id} AND organization_id=${organizationId}`;
    if (!visit) return reply.notFound('接诊记录不存在');
    const prescriptions = await db`SELECT * FROM prescriptions WHERE visit_id=${id} AND organization_id=${organizationId} ORDER BY created_at`;
    const prescriptionIds = prescriptions.map((item) => String(item.id));
    const items = prescriptionIds.length ? await db`SELECT * FROM prescription_items WHERE prescription_id IN ${db(prescriptionIds)} ORDER BY prescription_id, sequence_no` : [];
    const treatments = await db`SELECT * FROM visit_treatments WHERE visit_id=${id} ORDER BY sequence_no`;
    return { visit, prescriptions: prescriptions.map((prescription) => ({ ...prescription, items: items.filter((item) => item.prescriptionId === prescription.id) })), treatments };
  });
};
