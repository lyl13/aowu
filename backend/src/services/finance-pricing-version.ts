/**
 * 计价策略版本解析（020.2 / 019.1 3.0）
 *
 * M7：pricing_policy_version 是最终计价来源，禁止直读 app_settings。
 * 优先级写死【机构覆盖企业】且「先查机构、无则查企业」两步查询（各 LIMIT 1），
 * 严禁写成一次 WHERE ( org=$1 OR org IS NULL ) ORDER BY effective_from DESC LIMIT 1，
 * 否则会被「时间更新」的企业版本抢占机构版本。
 *
 * 时间一律用调用方传入的 txTimestamp（数据库事务时间轴，M5），函数内部不自行取时间。
 */
import type { Db, ResolvedPolicyVersion } from '../types/finance-snapshot.js';

/** 无有效政策版本的错误码（019.1 六）。 */
export class PolicyVersionMissingError extends Error {
  readonly code = 'FRM_POLICY_MISSING';
  constructor(message = '未找到生效的计价策略版本') {
    super(message);
    this.name = 'PolicyVersionMissingError';
  }
}

interface PolicyVersionRow {
  id: string;
  versionNo: number;
  patientPriceMultiplier: string | null;
  defaultProcessingFeePatient: string;
  defaultProcessingFeeOrg: string;
  defaultExpressFeePatient: string;
  defaultExpressFeeOrg: string;
}

function toResolved(row: PolicyVersionRow): ResolvedPolicyVersion {
  const mult = row.patientPriceMultiplier;
  return {
    id: row.id,
    organizationId: null,
    versionNo: row.versionNo,
    patientPriceMultiplier: mult != null ? Number(mult) : null,
    defaultProcessingFeePatient: Number(row.defaultProcessingFeePatient),
    defaultProcessingFeeOrg: Number(row.defaultProcessingFeeOrg),
    defaultExpressFeePatient: Number(row.defaultExpressFeePatient),
    defaultExpressFeeOrg: Number(row.defaultExpressFeeOrg),
  };
}

/** 解析当前生效的计价策略版本（机构优先 → 企业兜底，两步各 LIMIT 1，禁 OR）。 */
export async function resolvePolicyVersion(
  db: Db,
  organizationId: string,
  txTimestamp: Date
): Promise<ResolvedPolicyVersion> {
  // 第一步：机构级（第一优先）。
  const orgRow = await db<PolicyVersionRow[]>`
    SELECT id, version_no, patient_price_multiplier,
           default_processing_fee_patient, default_processing_fee_org,
           default_express_fee_patient, default_express_fee_org
    FROM pricing_policy_version
    WHERE organization_id = ${organizationId}
      AND effective_from <= ${txTimestamp}
    ORDER BY effective_from DESC
    LIMIT 1
  `;
  if (orgRow.length) return toResolved(orgRow[0]!);

  // 第二步：企业默认（第二优先）。
  const entRow = await db<PolicyVersionRow[]>`
    SELECT id, version_no, patient_price_multiplier,
           default_processing_fee_patient, default_processing_fee_org,
           default_express_fee_patient, default_express_fee_org
    FROM pricing_policy_version
    WHERE organization_id IS NULL
      AND effective_from <= ${txTimestamp}
    ORDER BY effective_from DESC
    LIMIT 1
  `;
  if (entRow.length) return toResolved(entRow[0]!);

  throw new PolicyVersionMissingError();
}
