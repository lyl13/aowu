/**
 * 财务快照 · 纯组装（020.2 / M2, M3, M4, M10, S2）
 *
 * 本模块【禁止访问数据库、禁止查询】——只接受上层传参，做纯计算与组装：
 *  - 汇总 head（金额基于「ROUND 后的明细」，head 不复算、以明细求和为口径）；
 *  - 生成 head 的总计与 margin / margin_flag；
 *  - 生成 fee 两行（processing_fee / express_fee），seq 固定（M10），无费写 0；
 *  - 返回待插入 head / item / fee 的结构，由顶层编排负责顺序写入（M4：head→item→fee）。
 *
 * 金额：一律由上层经 roundMoney 冻结好的明细相加，本模块不自行二次舍入；
 *       但 head 求和后统一 roundMoney 一次，保证可逐行还原（019.1 5.1）。
 */
import { roundMoney } from './finance-rounding.js';
import type { PricedPrescriptionItem, PricedSnapshotFee, SnapshotHead } from '../types/finance-snapshot.js';

/** fee_type → seq 固定映射（M10），禁止动态排序。 */
export const FEE_SEQ: Record<'processing_fee' | 'express_fee', 1 | 2> = {
  processing_fee: 1,
  express_fee: 2,
};

export interface SnapshotBuildInput {
  organizationId: string;
  prescriptionId: string;
  policyVersionId: string | null;
  /** 深拷贝后的计价明细（上层已定价、已 roundMoney）。 */
  items: PricedPrescriptionItem[];
  /** 加工费（患者 / 企业）。来自策略默认费或处方实填。 */
  processingFeePatient: number;
  processingFeeOrg: number;
  /** 快递费（患者 / 企业）。 */
  expressFeePatient: number;
  expressFeeOrg: number;
  /** 事务固定时间（= frozen_at）。 */
  frozenAt: Date;
}

export interface BuiltSnapshot {
  head: {
    prescription_id: string;
    organization_id: string;
    policy_version_id: string | null;
    drug_patient_total: number;
    drug_org_total: number;
    fee_patient_total: number;
    fee_org_total: number;
    patient_total: number;
    org_total: number;
    margin: number;
    margin_flag: 'POSITIVE' | 'NEGATIVE' | 'ZERO';
    status: 'ACTIVE';
    data_quality_level: 'FULL';
    frozen_at: Date;
  };
  items: Array<{
    snapshot_id: string;
    seq: number;
    drug_id: string;
    drug_name: string | null;
    drug_code_snapshot: string | null;
    specification: string | null;
    unit: string | null;
    single_dose_g: number | null;
    doses: number | null;
    quantity: number;
    patient_unit_price: number;
    org_unit_price: number;
    patient_amount: number;
    org_amount: number;
    decoction_method: string | null;
    price_source_type: string | null;
    price_source_id: string | null;
    pricing_rule_snapshot: Record<string, unknown> | null;
  }>;
  fees: Array<{
    snapshot_id: string;
    seq: number;
    fee_type: string;
    patient_amount: number;
    org_amount: number;
    quantity: number;
    unit_patient_price: number;
    unit_org_price: number;
    note: string | null;
  }>;
}

function marginFlag(margin: number): SnapshotHead['marginFlag'] {
  if (margin > 0) return 'POSITIVE';
  if (margin < 0) return 'NEGATIVE';
  return 'ZERO';
}

/**
 * 组装一份快照（head + item + fee）。纯函数，不查库、不改库。
 * seq 继承自明细（调用方已赋 idx+1，M3）；fee seq 固定（M10）。
 */
export function buildSnapshot(input: SnapshotBuildInput): BuiltSnapshot {
  const { items } = input;

  // item 金额求和（明细金额已在 finance-query 逐行 roundMoney 冻结，head 基于此汇总）。
  const drugPatientTotal = roundMoney(items.reduce((sum, i) => sum + i.patientAmount, 0));
  const drugOrgTotal = roundMoney(items.reduce((sum, i) => sum + i.orgAmount, 0));

  // fee 两行（必存在，无费写 0，M10 seq 固定）。
  const processingFee: PricedSnapshotFee = {
    feeType: 'processing_fee',
    seq: FEE_SEQ.processing_fee,
    patientAmount: roundMoney(input.processingFeePatient),
    orgAmount: roundMoney(input.processingFeeOrg),
    quantity: 1,
    unitPatientPrice: roundMoney(input.processingFeePatient),
    unitOrgPrice: roundMoney(input.processingFeeOrg),
  };
  const expressFee: PricedSnapshotFee = {
    feeType: 'express_fee',
    seq: FEE_SEQ.express_fee,
    patientAmount: roundMoney(input.expressFeePatient),
    orgAmount: roundMoney(input.expressFeeOrg),
    quantity: 1,
    unitPatientPrice: roundMoney(input.expressFeePatient),
    unitOrgPrice: roundMoney(input.expressFeeOrg),
  };
  const feePatientTotal = roundMoney(processingFee.patientAmount + expressFee.patientAmount);
  const feeOrgTotal = roundMoney(processingFee.orgAmount + expressFee.orgAmount);

  const patientTotal = roundMoney(drugPatientTotal + feePatientTotal);
  const orgTotal = roundMoney(drugOrgTotal + feeOrgTotal);
  const margin = roundMoney(patientTotal - orgTotal);

  const head: BuiltSnapshot['head'] = {
    prescription_id: input.prescriptionId,
    organization_id: input.organizationId,
    policy_version_id: input.policyVersionId,
    drug_patient_total: drugPatientTotal,
    drug_org_total: drugOrgTotal,
    fee_patient_total: feePatientTotal,
    fee_org_total: feeOrgTotal,
    patient_total: patientTotal,
    org_total: orgTotal,
    margin,
    margin_flag: marginFlag(margin),
    status: 'ACTIVE',
    data_quality_level: 'FULL',
    frozen_at: input.frozenAt,
  };

  const snapItems: BuiltSnapshot['items'] = items.map((i) => ({
    snapshot_id: input.prescriptionId,
    seq: i.seq,
    drug_id: i.drugId,
    drug_name: i.drugName,
    drug_code_snapshot: i.drugCodeSnapshot,
    specification: i.specification,
    unit: i.unit,
    single_dose_g: i.singleDoseG,
    doses: i.doses,
    quantity: i.quantity,
    patient_unit_price: i.patientUnitPrice,
    org_unit_price: i.orgUnitPrice,
    patient_amount: i.patientAmount,
    org_amount: i.orgAmount,
    decoction_method: i.decoctionMethod,
    price_source_type: i.priceSourceType,
    price_source_id: i.priceSourceId,
    pricing_rule_snapshot: i.pricingRuleSnapshot,
  }));

  const fees: BuiltSnapshot['fees'] = [processingFee, expressFee].map((f) => ({
    snapshot_id: input.prescriptionId,
    seq: f.seq,
    fee_type: f.feeType,
    patient_amount: f.patientAmount,
    org_amount: f.orgAmount,
    quantity: f.quantity,
    unit_patient_price: f.unitPatientPrice,
    unit_org_price: f.unitOrgPrice,
    note: null,
  }));

  return { head, items: snapItems, fees };
}

/** 汇总全部费用行（患者/企业），供 head 一致性校验或外部聚合。 */
export function summarizeFees(fees: BuiltSnapshot['fees']): { patient: number; org: number } {
  return {
    patient: roundMoney(fees.reduce((sum, f) => sum + f.patient_amount, 0)),
    org: roundMoney(fees.reduce((sum, f) => sum + f.org_amount, 0)),
  };
}
