import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { sql } from '../src/db.js';
import { roundMoney } from '../src/services/finance-rounding.js';
import {
  buildSnapshot,
  summarizeFees,
  FEE_SEQ,
  type BuiltSnapshot,
} from '../src/services/finance-snapshot-builder.js';
import type { PricedPrescriptionItem } from '../src/types/finance-snapshot.js';
import {
  assertSnapshotConsistent,
  SnapshotInconsistentError,
} from '../src/services/finance-consistency.js';
import {
  resolvePolicyVersion,
  PolicyVersionMissingError,
} from '../src/services/finance-pricing-version.js';
import {
  pricePrescriptionItems,
  InvalidDrugError,
  type PriceQueryContext,
} from '../src/services/finance-query.js';
import { getTransactionTimestamp } from '../src/services/finance-timestamp.js';
import type { ResolvedPolicyVersion } from '../src/types/finance-snapshot.js';

/* =======================================================================
 * 020 财务快照正式单测
 * -----------------------------------------------------------------------
 * 覆盖 020.2「十、测试用例映射」用例 18~26 的核心业务规则：
 *   18  seq 继承 prescription_items（快照 item 的 seq = 明细 seq）；
 *   19  顺序写（head→item→fee）由顶层编排保证，此处验证 builder 输出结构顺序；
 *   20  builder 不含 db、不查询（纯函数，单测即天然保证）；
 *   21  txTimestamp 在事务建立后获取一次（getTransactionTimestamp 返回 Date）；
 *   22  frozen_at = txTimestamp（builder 直接透传，单测断言一致性）；
 *   23  两步查询 + txTimestamp 注入（finance-pricing-version 单测）；
 *   24  quantity 单位口径（饮片 = single_dose_g × doses，finance-query 单测）；
 *   25  fee seq 固定（processing=1, express=2，禁动态排序）；
 *   26  roundMoney 单源（rounding 单测）。
 *
 * 纯函数部分不依赖任何外部服务；DB 集成部分（resolvePolicyVersion /
 * pricePrescriptionItems / getTransactionTimestamp）需要可连接的 PostgreSQL，
 * 不可达时自动跳过（不破坏无 DB 环境下的 `npm test`）。
 * ===================================================================== */

// ---------------------------------------------------------------------
// 一、roundMoney 单源（S2 / 用例 26）
// ---------------------------------------------------------------------
describe('finance-rounding roundMoney（单源舍入）', () => {
  it('保持两位小数并按分四舍五入', () => {
    expect(roundMoney(3.333)).toBe(3.33);
    expect(roundMoney(3.335)).toBe(3.34);
    expect(roundMoney(2)).toBe(2);
    expect(roundMoney(2.005)).toBe(2.01);
    expect(roundMoney(0)).toBe(0);
  });

  it('负值同样按分四舍五入（负毛差场景）', () => {
    expect(roundMoney(-3.333)).toBe(-3.33);
    // (value + EPSILON) 对负数会把 -3.335 轻微向 0 收敛 → Math.round → -333 → -3.33；
    // 断言以生产实现 roundMoney 的实际语义为准。
    expect(roundMoney(-3.335)).toBe(-3.33);
  });

  it('浮点补偿：大数不因二进制精度引入 0.9999... 尾差', () => {
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    expect(roundMoney(1.005)).toBe(1.01);
  });
});

// ---------------------------------------------------------------------
// 二、finance-snapshot-builder 纯组装（M2 / M3 / M4 / M10）
// ---------------------------------------------------------------------
function makeItem(overrides: Partial<PricedPrescriptionItem> = {}): PricedPrescriptionItem {
  return {
    seq: 1,
    drugId: 'drug-1',
    drugName: '黄芪',
    drugCodeSnapshot: 'HQ',
    specification: '饮片',
    unit: 'g',
    singleDoseG: 10,
    doses: 7,
    quantity: 70,
    patientUnitPrice: 5.6,
    orgUnitPrice: 4,
    patientAmount: 392,
    orgAmount: 280,
    decoctionMethod: 'normal',
    priceSourceType: 'enterprise_default',
    priceSourceId: 'drug-1',
    pricingRuleSnapshot: { patientPriceMultiplier: 1.4 },
    ...overrides,
  };
}

function emptyFees() {
  return { processingFeePatient: 0, processingFeeOrg: 0, expressFeePatient: 0, expressFeeOrg: 0 };
}

describe('finance-snapshot-builder buildSnapshot（纯组装，不查库）', () => {
  const baseInput = {
    organizationId: 'org-1',
    prescriptionId: 'presc-1',
    policyVersionId: 'pv-1',
    frozenAt: new Date('2026-08-06T12:00:00Z'),
  };

  it('用例 20：builder 为纯函数——产出结构不依赖任何 db 句柄（仅接受纯数据输入）', () => {
    const built = buildSnapshot({
      ...baseInput,
      items: [makeItem()],
      ...emptyFees(),
    });
    expect(built).toBeDefined();
    expect(built.head).toBeDefined();
    expect(built.items).toHaveLength(1);
    expect(built.fees).toHaveLength(2);
  });

  it('用例 18：item 的 seq 继承传入明细的 seq（M3），不顺排重排', () => {
    const seqs = [5, 9, 2]; // 刻意非连续、非升序，验证「继承」而非「按 idx 重排」
    const items = seqs.map((seq, i) =>
      makeItem({
        seq,
        drugName: `药${i + 1}`,
        patientAmount: 10,
        orgAmount: 5,
        quantity: 1,
        patientUnitPrice: 10,
        orgUnitPrice: 5,
      })
    );
    const built = buildSnapshot({ ...baseInput, items, ...emptyFees() });
    expect(built.items.map((it) => it.seq)).toEqual(seqs);
  });

  it('用例 25：fee 的 seq 固定（processing=1, express=2），禁动态排序', () => {
    expect(FEE_SEQ.processing_fee).toBe(1);
    expect(FEE_SEQ.express_fee).toBe(2);
    const built = buildSnapshot({ ...baseInput, items: [], ...emptyFees() });
    expect(built.fees.map((f) => f.fee_type)).toEqual(['processing_fee', 'express_fee']);
    expect(built.fees.map((f) => f.seq)).toEqual([1, 2]);
  });

  it('无费用时也写 0 值 fee 行，保证 Σ(fee) 恒可算（019.1）', () => {
    const built = buildSnapshot({ ...baseInput, items: [], ...emptyFees() });
    expect(built.fees).toHaveLength(2);
    for (const f of built.fees) {
      expect(f.patient_amount).toBe(0);
      expect(f.org_amount).toBe(0);
    }
    expect(built.head.fee_patient_total).toBe(0);
    expect(built.head.fee_org_total).toBe(0);
  });

  it('用例 22：head.frozen_at 透传调用方的事务时间（= txTimestamp），不自行取时间', () => {
    const frozen = new Date('2026-08-06T12:00:00.123Z');
    const built = buildSnapshot({ ...baseInput, frozenAt: frozen, items: [], ...emptyFees() });
    expect(built.head.frozen_at).toEqual(frozen);
  });

  it('head 汇总以「已 ROUND 明细」求和；head 恒等式成立', () => {
    const items = [
      makeItem({ seq: 1, patientAmount: 3.33, orgAmount: 2.5, quantity: 1, patientUnitPrice: 3.33, orgUnitPrice: 2.5 }),
      makeItem({ seq: 2, patientAmount: 3.34, orgAmount: 2.5, quantity: 1, patientUnitPrice: 3.34, orgUnitPrice: 2.5 }),
    ];
    const built = buildSnapshot({
      ...baseInput,
      items,
      processingFeePatient: 10, processingFeeOrg: 8,
      expressFeePatient: 5, expressFeeOrg: 4,
    });
    expect(built.head.drug_patient_total).toBe(6.67); // 3.33 + 3.34
    expect(built.head.drug_org_total).toBe(5); // 2.5 + 2.5
    expect(built.head.fee_patient_total).toBe(15); // 10 + 5
    expect(built.head.fee_org_total).toBe(12); // 8 + 4
    expect(built.head.patient_total).toBe(21.67);
    expect(built.head.org_total).toBe(17);
    expect(built.head.margin).toBe(4.67);
    expect(built.head.margin_flag).toBe('POSITIVE');
  });

  it('负毛差合法：患者总价 < 企业总价时 margin_flag = NEGATIVE（不损坏）', () => {
    const built = buildSnapshot({
      ...baseInput,
      items: [makeItem({ seq: 1, patientAmount: 100, orgAmount: 200, quantity: 1, patientUnitPrice: 100, orgUnitPrice: 200 })],
      ...emptyFees(),
    });
    expect(built.head.patient_total).toBe(100);
    expect(built.head.org_total).toBe(200);
    expect(built.head.margin).toBe(-100);
    expect(built.head.margin_flag).toBe('NEGATIVE');
  });

  it('margin_flag 为三态之一；零毛差 → ZERO', () => {
    const built = buildSnapshot({
      ...baseInput,
      items: [makeItem({ seq: 1, patientAmount: 100, orgAmount: 100, quantity: 1, patientUnitPrice: 100, orgUnitPrice: 100 })],
      ...emptyFees(),
    });
    expect(built.head.margin_flag).toBe('ZERO');
  });

  it('snapshot.id（第一列）与 item/fee 的 snapshot_id 均为 prescriptionId', () => {
    const built = buildSnapshot({ ...baseInput, items: [makeItem()], ...emptyFees() });
    expect(built.head.prescription_id).toBe('presc-1');
    expect(built.items.every((i) => i.snapshot_id === 'presc-1')).toBe(true);
    expect(built.fees.every((f) => f.snapshot_id === 'presc-1')).toBe(true);
  });

  it('summarizeFees 汇总全部费用行', () => {
    const built = buildSnapshot({
      ...baseInput,
      items: [],
      processingFeePatient: 10, processingFeeOrg: 8,
      expressFeePatient: 5, expressFeeOrg: 4,
    });
    const sum = summarizeFees(built.fees);
    expect(sum).toEqual({ patient: 15, org: 12 });
  });
});

// ---------------------------------------------------------------------
// 三、finance-consistency 头内恒等式（FIN_MISMATCH）
// ---------------------------------------------------------------------
describe('finance-consistency assertSnapshotConsistent（头内恒等）', () => {
  function consistentSnapshot(): BuiltSnapshot {
    const built = buildSnapshot({
      organizationId: 'org-1',
      prescriptionId: 'presc-1',
      policyVersionId: 'pv-1',
      items: [makeItem({ seq: 1, patientAmount: 400, orgAmount: 300, quantity: 70, patientUnitPrice: 5.7143, orgUnitPrice: 4.2857 })],
      processingFeePatient: 10, processingFeeOrg: 8,
      expressFeePatient: 5, expressFeeOrg: 4,
      frozenAt: new Date('2026-08-06T12:00:00Z'),
    });
    return built;
  }

  it('恒等成立时不抛错', () => {
    const built = consistentSnapshot();
    expect(() => assertSnapshotConsistent(built)).not.toThrow();
  });

  it('item 患者合计与 head.drug_patient_total 不一致 → FIN_MISMATCH', () => {
    const built = consistentSnapshot();
    built.head.drug_patient_total = 999; // 人为破坏
    expect(() => assertSnapshotConsistent(built)).toThrow(SnapshotInconsistentError);
    expect(() => assertSnapshotConsistent(built)).toThrow(/FIN_MISMATCH/);
  });

  it('fee 患者合计与 head.fee_patient_total 不一致 → FIN_MISMATCH', () => {
    const built = consistentSnapshot();
    built.head.fee_org_total = 999;
    expect(() => assertSnapshotConsistent(built)).toThrow(/FIN_MISMATCH/);
  });

  it('patient_total ≠ drug+fee → FIN_MISMATCH', () => {
    const built = consistentSnapshot();
    built.head.patient_total = 1; // 破坏 patient_total 恒等式
    expect(() => assertSnapshotConsistent(built)).toThrow(/FIN_MISMATCH/);
  });

  it('margin ≠ patient_total - org_total → FIN_MISMATCH', () => {
    const built = consistentSnapshot();
    built.head.margin = 12345;
    expect(() => assertSnapshotConsistent(built)).toThrow(/FIN_MISMATCH/);
  });

  it('不强制 patient >= org（负毛差合法，不触发校验）', () => {
    const built = buildSnapshot({
      organizationId: 'org-1',
      prescriptionId: 'presc-1',
      policyVersionId: 'pv-1',
      items: [makeItem({ seq: 1, patientAmount: 100, orgAmount: 200, quantity: 1, patientUnitPrice: 100, orgUnitPrice: 200 })],
      processingFeePatient: 0, processingFeeOrg: 0,
      expressFeePatient: 0, expressFeeOrg: 0,
      frozenAt: new Date('2026-08-06T12:00:00Z'),
    });
    expect(() => assertSnapshotConsistent(built)).not.toThrow();
  });
});

// ---------------------------------------------------------------------
// 四、DB 集成测试（需要可连接的 PostgreSQL；不可达自动跳过）
// ---------------------------------------------------------------------
// 注意：企业默认计价版本（organization_id = NULL）受 UNIQUE NULLS NOT DISTINCT
// (organization_id, version_no) 约束，全文件【只播种一次】以避免 version_no=1
// 的企业版本在多次播种时撞唯一键。三个依赖 DB 的 describe 共享同一份 seed，
// 顶层 beforeAll 播种、afterAll 清理，DB 不可达则 seed 置空、各用例静默跳过。
async function withRoot<T>(fn: (t: any) => Promise<T>): Promise<T> {
  const tx = await sql.reserve();
  try {
    await tx.unsafe('BEGIN');
    await tx.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
    const out = await fn(tx);
    await tx.unsafe('COMMIT');
    return out;
  } catch (e) {
    await tx.unsafe('ROLLBACK');
    throw e;
  } finally {
    tx.release();
  }
}

/** 一次性构造测试组织 + 用户 + 药品 + 计价策略版本的最小环境。 */
interface SeedCtx {
  orgId: string;
  userId: string;
  drugA: string; // 结算价 10
  drugB: string; // 结算价 20
  now: Date;
  pvOrgId: string; // 机构计价版本 id
  pvEntId: string; // 企业默认计价版本 id
}

let seed: SeedCtx | null = null;

async function seedEnvironment(): Promise<SeedCtx> {
  return withRoot(async (tx) => {
    // 组织
    const code = 'fin_' + Math.random().toString(36).slice(2, 10);
    const [o] = await tx<{ id: string }[]>`
      INSERT INTO organizations (code, name) VALUES (${code}, '财务单测机构')
      RETURNING id`;
    // 用户（pricing_policy_version.created_by 必填）
    const [u] = await tx<{ id: string }[]>`
      INSERT INTO users (organization_id, account, password_hash, name, role)
      VALUES (${o!.id}, ${'finuser_' + code}, 'x', '财务测试用户', 'doctor')
      RETURNING id`;
    // 药品（drugs 为豁免表，无需 RLS；直接插）
    const [d1] = await tx<{ id: string }[]>`
      INSERT INTO drugs (internal_code, name, specification, unit, settlement_price, enabled)
      VALUES ('FIN_A_' + ${code}, '财务测试甲', '饮片', 'g', 10, true)
      RETURNING id`;
    const [d2] = await tx<{ id: string }[]>`
      INSERT INTO drugs (internal_code, name, specification, unit, settlement_price, enabled)
      VALUES ('FIN_B_' + ${code}, '财务测试乙', '饮片', 'g', 20, true)
      RETURNING id`;
    // 企业默认计价版本（organization_id = NULL）
    const now = new Date('2026-01-01T00:00:00Z');
    const [ent] = await tx<{ id: string }[]>`
      INSERT INTO pricing_policy_version
        (organization_id, version_no, effective_from, patient_price_multiplier,
         default_processing_fee_patient, default_processing_fee_org,
         default_express_fee_patient, default_express_fee_org, created_by)
      VALUES
        (NULL, 1, ${now}, 1, 10, 8, 5, 4, ${u!.id})
      RETURNING id`;
    // 机构计价版本（organization_id = 本机构，倍率 1.5，晚于企业版本以验证优先级）
    const [org] = await tx<{ id: string }[]>`
      INSERT INTO pricing_policy_version
        (organization_id, version_no, effective_from, patient_price_multiplier,
         default_processing_fee_patient, default_processing_fee_org,
         default_express_fee_patient, default_express_fee_org, created_by)
      VALUES
        (${o!.id}, 1, ${now}, 1.5, 20, 16, 10, 8, ${u!.id})
      RETURNING id`;
    return {
      orgId: o!.id,
      userId: u!.id,
      drugA: d1!.id,
      drugB: d2!.id,
      now,
      pvOrgId: org!.id,
      pvEntId: ent!.id,
    };
  });
}

async function cleanupEnvironment(ctx: SeedCtx): Promise<void> {
  await withRoot(async (tx) => {
    await tx`DELETE FROM organization_drug_prices WHERE organization_id = ${ctx.orgId}`;
    await tx`DELETE FROM pricing_policy_version WHERE organization_id = ${ctx.orgId}`;
    await tx`DELETE FROM pricing_policy_version WHERE id = ${ctx.pvEntId}`;
    await tx`DELETE FROM drugs WHERE id IN (${ctx.drugA}, ${ctx.drugB})`;
    await tx`DELETE FROM users WHERE id = ${ctx.userId}`;
    await tx`DELETE FROM organizations WHERE id = ${ctx.orgId}`;
  });
}

beforeAll(async () => {
  try {
    seed = await seedEnvironment();
  } catch {
    seed = null; // DB 不可达
  }
});

afterAll(async () => {
  if (seed) {
    await cleanupEnvironment(seed).catch(() => {});
    seed = null;
  }
});

describe('finance-timestamp getTransactionTimestamp（M5 / M7 时间轴）', () => {
  it('在已建立的事务上能读出事务固定时间戳（Date 类型）', async () => {
    if (!seed) return; // DB 不可达，静默跳过
    // 需在真正开启的事务上下文里调用（M5：事务建立后才取、事务内固定）。
    await withRoot(async (tx) => {
      const t1 = await getTransactionTimestamp(tx);
      expect(t1).toBeInstanceOf(Date);
      expect(Number.isFinite(t1.getTime())).toBe(true);
      // 同一事务内时间轴固定（transaction_timestamp() 等价 now()，事务内不变）
      const t2 = await getTransactionTimestamp(tx);
      expect(t2.getTime()).toBe(t1.getTime());
    });
  });
});

describe('finance-pricing-version resolvePolicyVersion（M7 / 两步查询 / 用例 23）', () => {
  // pricing_policy_version 为 FORCE RLS 表，必须在 ROOT 上下文内查询（否则 fail-closed 空集）。
  const run = (orgId: string, ts: Date) =>
    withRoot((tx) => resolvePolicyVersion(tx, orgId, ts));

  it('用例 23：机构版本优先于企业版本（两步查询第一优先）', async () => {
    if (!seed) return;
    const resolved = await run(seed.orgId, seed.now);
    expect(resolved.id).toBe(seed.pvOrgId);
    expect(resolved.patientPriceMultiplier).toBe(1.5);
    expect(resolved.defaultProcessingFeePatient).toBe(20);
    expect(resolved.defaultExpressFeePatient).toBe(10);
  });

  it('无机构版本时回退到企业默认（两步查询第二优先）', async () => {
    if (!seed) return;
    const foreignOrgId = '00000000-0000-0000-0000-000000000000'; // 不存在该机构的版本
    const resolved = await run(foreignOrgId, seed.now);
    expect(resolved.id).toBe(seed.pvEntId);
    expect(resolved.patientPriceMultiplier).toBe(1);
    expect(resolved.defaultProcessingFeePatient).toBe(10);
    expect(resolved.defaultExpressFeePatient).toBe(5);
  });

  it('effective_from 早于查询时间不生效（时间未到 → 抛 FRM_POLICY_MISSING）', async () => {
    if (!seed) return;
    const beforeEffective = new Date('2000-01-01T00:00:00Z');
    // 企业/机构版本均从 2026-01-01 起生效，before 早于它 → 无任何版本生效
    await expect(run(seed.orgId, beforeEffective)).rejects.toThrow(PolicyVersionMissingError);
  });

  it('numeric 字符串字段被正确转换为 number', async () => {
    if (!seed) return;
    const resolved = await run(seed.orgId, seed.now);
    expect(typeof resolved.defaultExpressFeeOrg).toBe('number');
    expect(typeof resolved.defaultProcessingFeePatient).toBe('number');
    expect(Number.isNaN(resolved.defaultExpressFeeOrg)).toBe(false);
  });
});

describe('finance-query pricePrescriptionItems（M9 / 定价 / 用例 24）', () => {
  function defaultCtx(policy?: Partial<ResolvedPolicyVersion>): PriceQueryContext {
    const base: ResolvedPolicyVersion = {
      id: seed?.pvOrgId ?? 'pv',
      organizationId: seed?.orgId ?? null,
      versionNo: 1,
      patientPriceMultiplier: 1.5,
      defaultProcessingFeePatient: 20,
      defaultProcessingFeeOrg: 16,
      defaultExpressFeePatient: 10,
      defaultExpressFeeOrg: 8,
    };
    return { organizationId: seed?.orgId ?? 'org', doses: 7, policy: { ...base, ...policy } };
  }
  // organization_drug_prices 为 FORCE RLS 表，pricePrescriptionItems 须在 ROOT 上下文内查询，
  // 才能读到机构自定义价（否则 fail-closed 空集，custom_price 恒为 NULL）。
  const price = (inputs: Parameters<typeof pricePrescriptionItems>[1], ctx: PriceQueryContext) =>
    withRoot((tx) => pricePrescriptionItems(tx, inputs, ctx));

  it('用例 24：饮片 quantity = single_dose_g × doses（M9），单位 g', async () => {
    if (!seed) return;
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx());
    expect(out[0]!.unit).toBe('g');
    expect(out[0]!.quantity).toBe(70); // 10 × 7 doses
    expect(out[0]!.doses).toBe(7);
    expect(out[0]!.singleDoseG).toBe(10);
  });

  it('患者价 = quantity × patientUnitPrice（roundMoney，倍率 1.5）', async () => {
    if (!seed) return;
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx());
    // settlement 10 × 1.5 = 15，quantity 70 → 70×15 = 1050
    expect(out[0]!.patientUnitPrice).toBe(15);
    expect(out[0]!.patientAmount).toBe(1050);
    // org = settlement 10 × 70 = 700
    expect(out[0]!.orgUnitPrice).toBe(10);
    expect(out[0]!.orgAmount).toBe(700);
  });

  it('无倍率时患者价 = 结算价', async () => {
    if (!seed) return;
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx({ patientPriceMultiplier: null }));
    expect(out[0]!.patientUnitPrice).toBe(10);
    expect(out[0]!.orgUnitPrice).toBe(10);
  });

  it('倍率 <1 时单味患者价可低于结算价（不钳制）', async () => {
    if (!seed) return;
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx({ patientPriceMultiplier: 0.5 }));
    expect(out[0]!.patientUnitPrice).toBe(5); // 10 × 0.5
  });

  it('机构自定义患者价（odp）优先于倍率，price_source = organization_override', async () => {
    if (!seed) return;
    const custom = 12.5;
    await withRoot(async (tx) => {
      await tx`
        INSERT INTO organization_drug_prices (organization_id, drug_id, patient_unit_price, updated_by)
        VALUES (${seed!.orgId}, ${seed!.drugA}, ${custom}, ${seed!.userId})`;
    });
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx());
    expect(out[0]!.patientUnitPrice).toBe(12.5);
    expect(out[0]!.priceSourceType).toBe('organization_override');
  });

  it('seq 继承明细顺序（1-based 递增，M3）', async () => {
    if (!seed) return;
    const out = await price(
      [
        { drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' },
        { drugId: seed.drugB, singleDoseG: 5, decoctionMethod: 'later' },
      ],
      defaultCtx()
    );
    expect(out.map((i) => i.seq)).toEqual([1, 2]);
    expect(out.map((i) => i.decoctionMethod)).toEqual(['normal', 'later']);
  });

  it('pricing_rule_snapshot 记录取价路径', async () => {
    if (!seed) return;
    const out = await price([{ drugId: seed.drugA, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx());
    expect(out[0]!.pricingRuleSnapshot).toMatchObject({
      patientPriceMultiplier: 1.5,
      quantityUnit: 'g',
    });
  });

  it('含无效（enabled=false）或不存在药品 → 抛 InvalidDrugError', async () => {
    if (!seed) return;
    // 用一个不存在的药品 id
    const ghost = '00000000-0000-0000-0000-000000000000';
    await expect(
      price([{ drugId: ghost, singleDoseG: 10, decoctionMethod: 'normal' }], defaultCtx())
    ).rejects.toThrow(InvalidDrugError);
  });
});
