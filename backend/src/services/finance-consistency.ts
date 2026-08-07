import { roundMoney } from './finance-rounding.js';
import type { BuiltSnapshot } from './finance-snapshot-builder.js';

/** 一致性不匹配错误（落库前校验，触发回滚）。 */
export class SnapshotInconsistentError extends Error {
  readonly code = 'FIN_MISMATCH';
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotInconsistentError';
  }
}

/** 断言快照头内恒等式成立；不满足则 throw FIN_MISMATCH。 */
export function assertSnapshotConsistent(built: BuiltSnapshot): void {
  const head = built.head;
  const itemPatient = roundMoney(built.items.reduce((s, i) => s + i.patient_amount, 0));
  const itemOrg = roundMoney(built.items.reduce((s, i) => s + i.org_amount, 0));
  const feePatient = roundMoney(built.fees.reduce((s, f) => s + f.patient_amount, 0));
  const feeOrg = roundMoney(built.fees.reduce((s, f) => s + f.org_amount, 0));

  if (head.drug_patient_total !== itemPatient) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: drug_patient_total ${head.drug_patient_total} != Σitem ${itemPatient}`);
  }
  if (head.drug_org_total !== itemOrg) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: drug_org_total ${head.drug_org_total} != Σitem ${itemOrg}`);
  }
  if (head.fee_patient_total !== feePatient) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: fee_patient_total ${head.fee_patient_total} != Σfee ${feePatient}`);
  }
  if (head.fee_org_total !== feeOrg) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: fee_org_total ${head.fee_org_total} != Σfee ${feeOrg}`);
  }
  if (roundMoney(head.patient_total) !== roundMoney(head.drug_patient_total + head.fee_patient_total)) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: patient_total != drug+fee`);
  }
  if (roundMoney(head.org_total) !== roundMoney(head.drug_org_total + head.fee_org_total)) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: org_total != drug+fee`);
  }
  if (roundMoney(head.margin) !== roundMoney(head.patient_total - head.org_total)) {
    throw new SnapshotInconsistentError(`FIN_MISMATCH: margin != patient_total - org_total`);
  }
}
