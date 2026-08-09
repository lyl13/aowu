/**
 * 财务查询层（020.2）
 *
 * 职责：在完成接诊事务内，把「一张处方的明细」读取 + 定价 → 产出 PricedPrescriptionItem[]，
 *       供 finance-snapshot-builder 组装快照。本层只读数据、计算金额，不直接写快照表。
 *
 * 约束（编码冻结规则）：
 *  - 不得读取 app_settings 计算金额（计价唯一来源 = resolvePolicyVersion 解析的策略版本）；
 *  - 单价/金额一律经 finance-rounding.roundMoney（单源舍入）；
 *  - 数量 quantity 与单位 unit 在此一次算定并写定，禁止事后二次推导（M9）；
 *  - 返回的结构是「财务复制快照」输入，不 join prescription_items / drugs 反推金额。
 */
import { roundMoney } from './finance-rounding.js';
import type { Db, PricedPrescriptionItem, PriceSourceType, ResolvedPolicyVersion } from '../types/finance-snapshot.js';

/** 客户端传来的单味药输入（与 visits.ts prescriptionSchema items 对齐）。 */
export interface PrescriptionItemInput {
  drugId: string;
  singleDoseG: number;
  decoctionMethod: string;
}

/** 处方含有无效/已停用药品（由路由层映射为 HTTP 400，query 层保持无 HTTP 依赖）。 */
export class InvalidDrugError extends Error {
  constructor() {
    super('处方中存在无效或已停用药品');
    this.name = 'InvalidDrugError';
  }
}

/** 查询层入参：一张处方所需的定价上下文。 */
export interface PriceQueryContext {
  organizationId: string;
  /** 当前处方日服剂量（饮片按 g 计时，quantity = single_dose_g × doses）。 */
  doses: number;
  /** 计价策略版本（由 resolvePolicyVersion 在事务内解析后传入）。 */
  policy: ResolvedPolicyVersion;
}

interface DrugRow {
  id: string;
  name: string;
  internalCode: string;
  externalCode: string | null;
  specification: string;
  unit: string;
  settlementPrice: string; // numeric → string（postgres camel）
  customPatientUnitPrice: string | null; // odp.patient_unit_price
}

/** 一味药的价格来源判定（019.1 3.2 / V3 B.3）。 */
function classifySource(drug: DrugRow): { type: PriceSourceType; sourceId: string } {
  if (drug.customPatientUnitPrice != null) {
    return { type: 'organization_override', sourceId: drug.id };
  }
  return { type: 'enterprise_default', sourceId: drug.id };
}

/** 患者单价（019.1：自定义 > 倍率 > 结算价；单味不因 <1 钳制）。 */
function computePatientUnitPrice(
  drug: DrugRow,
  policy: ResolvedPolicyVersion
): number {
  if (drug.customPatientUnitPrice != null) return roundMoney(Number(drug.customPatientUnitPrice));
  if (policy.patientPriceMultiplier != null) {
    return roundMoney(Number(drug.settlementPrice) * policy.patientPriceMultiplier);
  }
  return roundMoney(Number(drug.settlementPrice));
}

/**
 * 计算一味药的财务计量数量与单位（M9）。
 *
 * 说明：当前数据模型 / API 仅以 single_dose_g 表达单次剂量，且现有种子药品计价单位均为 'g'。
 *      对于饮片（unit='g'），quantity = single_dose_g × doses。对于 unit != 'g' 的包装计价药物
 *      （颗粒/胶囊/袋装），本模型暂无独立「包装数量」输入字段，暂时也按 single_dose_g 折算，
 *      以保持与既有处方总额口径一致（不引入回归）；待未来补包装数量字段时再按 M9 精确分派。
 *      quantity/unit 在此一次写定，快照落库后不透传、不二次推导。
 */
function computeQuantity(item: PrescriptionItemInput, drug: DrugRow, doses: number): { quantity: number; unit: string } {
  const unit = drug.unit || 'g';
  return { quantity: roundMoney(item.singleDoseG * doses), unit };
}

/**
 * 定价一张处方：读取药品主档 + 机构价 → 产出 PricedPrescriptionItem[]。
 * 调用方需已确认药品存在/启用（本层仍做防御）。
 * 抛错（如药品缺失）由调用方/路由 throw，交由 L1 统一回滚。
 */
export async function pricePrescriptionItems(
  db: Db,
  inputs: PrescriptionItemInput[],
  ctx: PriceQueryContext
): Promise<PricedPrescriptionItem[]> {
  if (!inputs.length) return [];
  const drugIds = inputs.map((i) => i.drugId);
  const drugRows = await db<DrugRow[]>`
    SELECT d.id, d.name, d.internal_code, d.external_code, d.specification, d.unit,
           COALESCE(odp.settlement_price, d.settlement_price) AS settlement_price,
           odp.patient_unit_price AS custom_patient_unit_price
    FROM drugs d
    LEFT JOIN organization_drug_prices odp
      ON odp.drug_id = d.id AND odp.organization_id = ${ctx.organizationId}
    WHERE d.id IN ${db(drugIds)} AND d.enabled = true
      AND COALESCE(odp.hidden, false) = false
      AND (d.catalog_source='manual' OR EXISTS (SELECT 1 FROM organization_drug_availability oda WHERE oda.organization_id=${ctx.organizationId} AND oda.drug_id=d.id AND oda.available=true))
  `;
  const drugMap = new Map(drugRows.map((d) => [d.id, d]));
  if (drugMap.size !== inputs.length) {
    // 有药品未命中（无效/停用）——由路由层映射为 HTTP 400。
    throw new InvalidDrugError();
  }

  return inputs.map((input, idx) => {
    const drug = drugMap.get(input.drugId)!;
    const { quantity, unit } = computeQuantity(input, drug, ctx.doses);
    const patientUnitPrice = computePatientUnitPrice(drug, ctx.policy);
    const orgUnitPrice = roundMoney(Number(drug.settlementPrice));
    const source = classifySource(drug);
    return {
      drugId: drug.id,
      drugName: drug.name,
      drugCodeSnapshot: drug.internalCode,
      externalCodeSnapshot: drug.externalCode || '',
      specification: drug.specification,
      seq: idx + 1,
      unit,
      quantity,
      singleDoseG: input.singleDoseG,
      doses: ctx.doses,
      decoctionMethod: input.decoctionMethod,
      patientUnitPrice,
      orgUnitPrice,
      patientAmount: roundMoney(quantity * patientUnitPrice),
      orgAmount: roundMoney(quantity * orgUnitPrice),
      priceSourceType: source.type,
      priceSourceId: source.sourceId,
      pricingRuleSnapshot: {
        patientPriceMultiplier: ctx.policy.patientPriceMultiplier,
        patientUnitPriceMode: drug.customPatientUnitPrice != null ? 'organization_override' : 'multiplier_or_default',
        quantityUnit: unit,
      },
    };
  });
}
