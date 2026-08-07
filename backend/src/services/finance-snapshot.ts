/**
 * 财务快照 · 顶层编排（020.2 九 / 四）
 *
 * 职责：在「完成接诊」的同一 requestDb 事务内，把一份已定价的处方明细写入财务快照三张表：
 *   prescription_finance_snapshot（head）→ _item → _fee，严格顺序（M4），不并行、不异步。
 *
 * 约束（编码冻结规则）：
 *  - 不得读取实时价格 / 不得依赖 app_settings / 不得 join prescription_items·drugs 反推金额；
 *  - 金额必须已经 finance-rounding.roundMoney 冻结（本编排不二次算钱）；
 *  - 时间用调用方传入的 txTimestamp（M5/M6）；
 *  - 失败一律 throw（异常流经 setErrorHandler → txRollback → 整体回滚，L1）。
 *
 * 注意：本编排复用同一 db 事务（调用方传入），【禁止】新开连接 / 嵌套 sql.begin。
 */
import type { Db, PricedPrescriptionItem } from '../types/finance-snapshot.js';
import { buildSnapshot, type BuiltSnapshot } from './finance-snapshot-builder.js';
import { assertSnapshotConsistent } from './finance-consistency.js';

export interface SnapshotWriteInput {
  organizationId: string;
  prescriptionId: string;
  /** 计价策略版本 id（仅追溯引用，不参与重算）。 */
  policyVersionId: string | null;
  /** 已定价明细（finance-query 产出）。 */
  items: PricedPrescriptionItem[];
  /** 加工费（患者 / 企业）。 */
  processingFeePatient: number;
  processingFeeOrg: number;
  /** 快递费（患者 / 企业）。 */
  expressFeePatient: number;
  expressFeeOrg: number;
  /** 事务固定时间（= frozen_at / transaction_timestamp）。 */
  frozenAt: Date;
}

/**
 * 在给定事务内组装 + 校验 + 顺序写入一份财务快照。
 * 返回写入后的 BuiltSnapshot（供调用方汇总 / 审计返回）。
 */
export async function createFinanceSnapshot(db: Db, input: SnapshotWriteInput): Promise<BuiltSnapshot> {
  const built = buildSnapshot({
    organizationId: input.organizationId,
    prescriptionId: input.prescriptionId,
    policyVersionId: input.policyVersionId,
    items: input.items,
    processingFeePatient: input.processingFeePatient,
    processingFeeOrg: input.processingFeeOrg,
    expressFeePatient: input.expressFeePatient,
    expressFeeOrg: input.expressFeeOrg,
    frozenAt: input.frozenAt,
  });

  // 落库前一致性校验（基于 ROUND 后明细；不含 patient>=org）。
  assertSnapshotConsistent(built);

  // 顺序写：head → item → fee（M4）。
  const h = built.head;
  await db`
    INSERT INTO prescription_finance_snapshot (
      prescription_id, organization_id, policy_version_id,
      drug_patient_total, drug_org_total, fee_patient_total, fee_org_total,
      patient_total, org_total, margin, margin_flag, status, data_quality_level, frozen_at
    ) VALUES (
      ${h.prescription_id}, ${h.organization_id}, ${h.policy_version_id},
      ${h.drug_patient_total}, ${h.drug_org_total}, ${h.fee_patient_total}, ${h.fee_org_total},
      ${h.patient_total}, ${h.org_total}, ${h.margin}, ${h.margin_flag},
      ${h.status}, ${h.data_quality_level}, ${h.frozen_at}
    )
  `;

  for (const item of built.items) {
    await db`
      INSERT INTO prescription_finance_snapshot_item (
        snapshot_id, seq, drug_id, drug_name, drug_code_snapshot, specification, unit,
        single_dose_g, doses, quantity, patient_unit_price, org_unit_price,
        patient_amount, org_amount, decoction_method, price_source_type, price_source_id, pricing_rule_snapshot
      ) VALUES (
        ${input.prescriptionId}, ${item.seq}, ${item.drug_id}, ${item.drug_name}, ${item.drug_code_snapshot},
        ${item.specification}, ${item.unit}, ${item.single_dose_g}, ${item.doses}, ${item.quantity},
        ${item.patient_unit_price}, ${item.org_unit_price}, ${item.patient_amount}, ${item.org_amount},
        ${item.decoction_method}, ${item.price_source_type}, ${item.price_source_id},
        ${item.pricing_rule_snapshot == null ? null : db.json(item.pricing_rule_snapshot as never)}
      )
    `;
  }

  for (const fee of built.fees) {
    await db`
      INSERT INTO prescription_finance_snapshot_fee (
        snapshot_id, seq, fee_type, patient_amount, org_amount, quantity, unit_patient_price, unit_org_price, note
      ) VALUES (
        ${input.prescriptionId}, ${fee.seq}, ${fee.fee_type}, ${fee.patient_amount}, ${fee.org_amount},
        ${fee.quantity}, ${fee.unit_patient_price}, ${fee.unit_org_price}, ${fee.note}
      )
    `;
  }

  return built;
}
