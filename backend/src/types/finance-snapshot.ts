/**
 * 财务快照 · 共享类型（020.2）
 *
 * 这些类型横跨 finance-query / finance-snapshot-builder / finance-snapshot 顶层编排，
 * 集中在此声明，避免跨模块重复定义或口径漂移。
 *
 * 核心概念（019.1 / 020.2）：
 *  - quantity = 财务计量数量（单位可由 unit 决定），≠ doses（M9）。
 *  - 快照 item 是对 prescription_items 的「财务复制」，金额/单价/单位/数量一律以
 *    生成时冻结的自有字段为准，不回查 prescription_items / drugs（M8 / 编码规则 6）。
 */
import type { Sql, TransactionSql } from 'postgres';

/**
 * 统一数据库句柄：既可是连接池 `Sql`，也可是请求级事务/保留连接 `TransactionSql`。
 * finance-service 一律以此声参，从而在「requestDb 事务（visits.ts）」与
 * 「sql.begin 事务（验证/编排）」均可用；不限定某一种具体类型。
 */
export type Db = Sql | TransactionSql;

/** 计价策略版本（resolvePolicyVersion 产出）——整体计价规则。 */
export interface ResolvedPolicyVersion {
  id: string;
  organizationId: string | null;
  versionNo: number;
  /** 患者计价倍率（可能 <1）。 */
  patientPriceMultiplier: number | null;
  /** 加工费：患者 / 企业默认价。 */
  defaultProcessingFeePatient: number;
  defaultProcessingFeeOrg: number;
  /** 快递费：患者 / 企业默认价。 */
  defaultExpressFeePatient: number;
  defaultExpressFeeOrg: number;
}

/** 一味药的价格来源类型（019.1 3.1）。 */
export type PriceSourceType = 'enterprise_default' | 'organization_override' | 'special_contract';

/** 查询层产出的「已定价处方明细行」。 */
export interface PricedPrescriptionItem {
  /** 复制自 prescription_items 的原始字段（快照展示 / 追溯）。 */
  prescriptionItemId?: string; // prescription_finance_snapshot_item 目前无此列，预留不用
  drugId: string;
  drugName: string;
  drugCodeSnapshot: string;
  externalCodeSnapshot?: string;
  specification: string;
  seq: number; // 继承 prescription_items.sequence_no（M3）

  /** 财务计量单位（饮片 'g' / 颗粒 '袋' / 胶囊 '粒'…），来源 drug.unit / 计价规则（M9）。 */
  unit: string;
  /** 财务计量数量（≠ doses）。饮片 = single_dose_g × doses；颗粒/胶囊 = 包装数量。 */
  quantity: number;
  /** 原始剂量字段，仅对按 g 计价有展示意义。 */
  singleDoseG: number | null;
  doses: number | null;
  decoctionMethod: string;

  /** 患者单价（经统一 roundMoney 后的展示价，可能 < 结算价）。 */
  patientUnitPrice: number;
  /** 企业结算单价。 */
  orgUnitPrice: number;
  /** 金额 = roundMoney(quantity × unit_price)。 */
  patientAmount: number;
  orgAmount: number;

  /** 逐味价格来源（唯一可信来源）。 */
  priceSourceType: PriceSourceType;
  priceSourceId: string;
  pricingRuleSnapshot: Record<string, unknown>;
}

/** 快照费用行（fixed seq 由 builder 依据 M10 指派）。 */
export interface PricedSnapshotFee {
  feeType: 'processing_fee' | 'express_fee';
  seq: number; // processing=1, express=2
  patientAmount: number;
  orgAmount: number;
  quantity: number;
  unitPatientPrice: number;
  unitOrgPrice: number;
}

/** 快照头组装（builder 产出 head 汇总）。 */
export interface SnapshotHead {
  drugPatientTotal: number;
  drugOrgTotal: number;
  feePatientTotal: number;
  feeOrgTotal: number;
  patientTotal: number;
  orgTotal: number;
  margin: number;
  marginFlag: 'POSITIVE' | 'NEGATIVE' | 'ZERO';
}
