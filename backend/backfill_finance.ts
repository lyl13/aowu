/**
 * 018 财务快照 · 历史回填脚本（一次性后台重建流程）
 *
 * 依据《018 财务快照回填 实施设计 最终冻结版 v3》。
 *
 * 职责：为存量「已完成（status='completed'）」处方生成财务快照。
 *   - 生成：snapshot 头 / snapshot_item / snapshot_fee / snapshot_event /
 *           finance_operation_log（审计）—— 全部 INSERT。
 *   - 禁止：UPDATE / DELETE 任何财务表（016 会拦；本脚本也不产生任何 UPDATE/DELETE）。
 *   - 语义：历史重建。frozen_at = prescription.completed_at（非运行时刻）。
 *   - policy_version：可解析→引用真实版本；否则 NULL + {unknown} + BACKFILL_ESTIMATED。
 *   - quantity/unit：可稳定恢复（非浓缩、有 single_dose_g×doses）才写；否则 NULL，不猜测。
 *   - 金额不可恢复（无可用单价 / 计算非有限值）→ 跳过该处方，日志记 skip_reason。
 *   - 幂等：候选 NOT EXISTS + 单处方事务内二次检查快照是否存在；已存在则整处方跳过，
 *          不进 item/fee/event（避免重复明细/事件）。
 *   - event 幂等：按 snapshot_id + action='BACKFILL' 用 INSERT...WHERE NOT EXISTS 防重复。
 *   - RLS：保留连接 + SET LOCAL app.org_id='ROOT'（rls_is_root()），不绕过、不关闭、不用 superuser。
 *   - 每处方独立事务：失败整块回滚，不留孤儿头/event。
 *   - 运行保护：启动校验 migration>=018 建成对象 + 专用 system backfill user 身份。
 *
 * 运行：
 *   BACKFILL_SYSTEM_ACCOUNT=<专用账号> \
 *   npx tsx backfill_finance.ts --operator=<backfill_user_id> [--batch=500] [--limit=0] [--org=<uuid>]
 *   --operator 与 BACKFILL_SYSTEM_ACCOUNT 均必填；二者必须对应同一个「专用 system backfill
 *   user」（role=enterprise_admin 且 organization_id IS NULL），禁止普通管理员/诊所账号执行。
 */
import 'dotenv/config';
import { sql, closeDatabase } from './src/db.js';
import { roundMoney } from './src/services/pricing.js';

interface Args { operator: string | null; batch: number; limit: number; org: string | null; }

function parseArgs(argv: string[]): Args {
  const args: Args = { operator: process.env.BACKFILL_OPERATOR_ID ?? null, batch: 500, limit: 0, org: null };
  for (const a of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(a) ?? /^--([^=]+)$/.exec(a);
    if (!m) continue;
    const [, k, v] = m;
    switch (k) {
      case 'operator': args.operator = v ?? null; break;
      case 'batch': { const n = Number(v); if (Number.isFinite(n) && n > 0) args.batch = Math.floor(n); break; }
      case 'limit': { const n = Number(v); if (Number.isFinite(n) && n >= 0) args.limit = Math.floor(n); break; }
      case 'org': args.org = v ?? null; break;
    }
  }
  return args;
}

/** 流程内跳过标记（金额不可恢复等），不算失败回滚。 */
class SkipReason extends Error {
  constructor(public reason: string) { super(reason); }
}

/** postgres.js 将 numeric 列返回为 string；统一转 number（null 保留）。 */
function num(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 单张「完成处方」工作视图。 */
interface Rx {
  id: string;
  organizationId: string;
  completedAt: Date;
  doses: number | null;
  concentrated: boolean | null;
  processingType: string | null;
  clinicProcessingFee: number | null;
  expressFee: number | null;
}

/** 每批次按机构汇总的审计。 */
interface OrgSum { processed: number; skipped: number; skipReasons: Record<string, number>; }

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.operator) {
    console.error('Missing --operator=<backfill_user_id> (special system backfill user). Aborting.');
    process.exitCode = 1;
    return;
  }
  const expectedAccount = process.env.BACKFILL_SYSTEM_ACCOUNT;
  if (!expectedAccount) {
    console.error('Missing env BACKFILL_SYSTEM_ACCOUNT (dedicated backfill system account). Aborting.');
    process.exitCode = 1;
    return;
  }

  // ---- 8) 运行模式保护：校验 migration >= 018 的必要对象已建成 ----
  const fnExists = await sql.unsafe<{ n: string | null }[]>(`SELECT to_regprocedure('public.finance_adjustment_no()')::text AS n`);
  const seqExists = await sql.unsafe<{ n: string | null }[]>(`SELECT to_regclass('public.seq_finance_adjustment_no')::text AS n`);
  const tblExists = await sql.unsafe<{ n: string | null }[]>(`SELECT to_regclass('public.prescription_finance_snapshot')::text AS n`);
  if (!fnExists[0]?.n || !seqExists[0]?.n || !tblExists[0]?.n) {
    console.error('Migration >= 018 prerequisites missing (finance_adjustment_no / seq / snapshot table). Aborting.');
    process.exitCode = 1;
    await closeDatabase();
    return;
  }

  // ---- 018b 前置检查：quantity / unit 必须允许 NULL（否则无法回填不可恢复的数量） ----
  // 注意：全局 sql 采用 postgres.camel，结果列名会变为 columnName / isNullable。
  const itemCols = await sql<{ columnName: string; isNullable: string }[]>`
    SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'prescription_finance_snapshot_item'
       AND column_name IN ('quantity', 'unit')`;
  const qCol = itemCols.find((c) => c.columnName === 'quantity');
  const uCol = itemCols.find((c) => c.columnName === 'unit');
  if (!qCol || !uCol || qCol.isNullable !== 'YES' || uCol.isNullable !== 'YES') {
    console.error(
      '018b_finance_snapshot_item_nullable.sql not yet applied: ' +
      `quantity.is_nullable=${qCol?.isNullable ?? 'MISSING'}, unit.is_nullable=${uCol?.isNullable ?? 'MISSING'}. ` +
      'Run migration 018b first so quantity/unit are nullable. Aborting.'
    );
    process.exitCode = 1;
    await closeDatabase();
    return;
  }

  // ---- 5) system backfill user 身份校验（专用账号，禁止普通管理员/诊所账号） ----
  const [op] = await sql<{
    id: string; account: string | null; role: string | null; organizationId: string | null;
  }[]>`SELECT id, account, role, organization_id FROM users
       WHERE id = ${args.operator} AND enabled = true`;
  if (!op) {
    console.error(`Operator ${args.operator} not found / disabled in users. Aborting.`);
    process.exitCode = 1;
    await closeDatabase();
    return;
  }
  if (op.role !== 'enterprise_admin' || op.organizationId !== null || op.account !== expectedAccount) {
    console.error(
      `Operator is not the dedicated system backfill user ` +
      `(need role=enterprise_admin, org NULL, account=${expectedAccount}; got role=${op.role}, org=${op.organizationId}, account=${op.account}). Aborting.`
    );
    process.exitCode = 1;
    await closeDatabase();
    return;
  }

  // 保留单条连接，全程在该连接上 BEGIN + SET LOCAL app.org_id='ROOT'。
  const db = await sql.reserve();

  /** 在 ROOT 上下文中执行一个事务，提交成功后返回 fn 结果；失败则回滚并上抛。 */
  async function withRoot<T>(fn: () => Promise<T>): Promise<T> {
    await db.unsafe('BEGIN');
    await db.unsafe("SET LOCAL app.org_id = 'ROOT'");
    try {
      const r = await fn();
      await db.unsafe('COMMIT');
      return r;
    } catch (e) {
      try { await db.unsafe('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  /** 解析某处方在完成时刻应引用的计价版本（两步查询，禁 OR）。在已开启事务内调用。 */
  async function resolvePolicyVersion(orgId: string, completedAt: Date): Promise<string | null> {
    const s1 = await db<{ id: string }[]>`
      SELECT id FROM pricing_policy_version
       WHERE organization_id = ${orgId}
         AND effective_from IS NOT NULL AND effective_from <= ${completedAt}
       ORDER BY effective_from DESC LIMIT 1`;
    if (s1[0]) return s1[0].id;
    const s2 = await db<{ id: string }[]>`
      SELECT id FROM pricing_policy_version
       WHERE organization_id IS NULL
         AND effective_from IS NOT NULL AND effective_from <= ${completedAt}
       ORDER BY effective_from DESC LIMIT 1`;
    return s2[0]?.id ?? null;
  }

  /**
   * 处理单张处方（在其自身事务内，由调用方 withRoot 包裹）。
   * · fix1 幂等：事务内先查 snapshot 是否存在——已存在则整处方跳过（SkipReason 'already_exists'），
   *     不进 item/fee/event，杜绝重复/不一致。
   * · fix3 金额：任何非有限患者金额直接 SkipReason('amount_unrecoverable')，禁止 null/NaN/猜测。
   */
  async function backfillOnePrescription(p: Rx): Promise<void> {
    // fix1 事务内二次确认快照是否存在；已存在 → 整处方跳过。
    const existing = await db<{ n: string }[]>`
      SELECT 1::text AS n FROM prescription_finance_snapshot WHERE prescription_id = ${p.id} LIMIT 1`;
    if (existing[0]) throw new SkipReason('already_exists');

    const items = await db<{
      sequenceNo: number; drugId: string; drugNameSnapshot: string | null;
      drugCodeSnapshot: string | null; singleDoseG: number | null;
      decoctionMethod: string | null; patientUnitPrice: number | null;
      amount: number | null; settlementUnitPrice: number | null;
    }[]>`
      SELECT sequence_no, drug_id, drug_name_snapshot, drug_code_snapshot, single_dose_g,
             decoction_method, patient_unit_price, amount, settlement_unit_price
        FROM prescription_items WHERE prescription_id = ${p.id}
       ORDER BY sequence_no`;

    if (!items.length) throw new SkipReason('no_items');

    const policyVersionId = await resolvePolicyVersion(p.organizationId, p.completedAt);

    const itemRows: Array<{
      seq: number; drugId: string; drugName: string | null; drugCodeSnapshot: string | null;
      specification: null; unit: string | null; singleDoseG: number | null; doses: number | null;
      quantity: number | null; patientUnitPrice: number; orgUnitPrice: number;
      patientAmount: number; orgAmount: number; decoctionMethod: string | null;
      priceSourceType: null; priceSourceId: null; pricingRuleSnapshot: { unknown: boolean } | null;
    }> = [];

    const dosesNum = num(p.doses);
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const singleDoseG = num(it.singleDoseG);
      const patientUnit = num(it.patientUnitPrice) ?? num(it.settlementUnitPrice);
      const orgUnit = num(it.settlementUnitPrice) ?? num(it.patientUnitPrice);
      // fix3 金额安全：单价必须先可确定且有限，否则跳过整处方（禁止 null/NaN/猜测金额）。
      //（此处先行 guard 也让 TS 把 patientUnit/orgUnit 收窄为 number。）
      if (patientUnit == null || orgUnit == null || !Number.isFinite(patientUnit) || !Number.isFinite(orgUnit)) {
        throw new SkipReason('amount_unrecoverable: no finite unit price');
      }
      const amount = it.amount != null ? num(it.amount) : patientUnit;
      const gBased = !p.concentrated && singleDoseG != null && dosesNum != null && dosesNum > 0;
      const quantity = gBased ? roundMoney(singleDoseG! * dosesNum!) : null;
      const unit = gBased ? 'g' : null;
      const patientAmount = roundMoney(amount ?? patientUnit);
      if (!Number.isFinite(patientAmount)) {
        throw new SkipReason('amount_unrecoverable: no finite amount');
      }
      itemRows.push({
        seq: it.sequenceNo ?? (i + 1),
        drugId: it.drugId,
        drugName: it.drugNameSnapshot,
        drugCodeSnapshot: it.drugCodeSnapshot,
        specification: null,
        unit,
        singleDoseG,
        doses: gBased ? dosesNum : null,
        quantity,
        patientUnitPrice: patientUnit,
        orgUnitPrice: orgUnit,
        patientAmount,
        // fix4 BACKFILL_ESTIMATED:
        //   历史数据无法恢复企业结算价，按冻结设计暂采用 patient=org。
        //   不代表真实利润，仅表示「患者=企业」的估算口径。
        orgAmount: patientAmount,
        decoctionMethod: it.decoctionMethod,
        priceSourceType: null,
        priceSourceId: null,
        pricingRuleSnapshot: policyVersionId ? null : { unknown: true }
      });
    }

    // fee 两行：processing_fee seq=1 / express_fee seq=2；未产生为 0；两线同值（patient=org）
    const processingPatient = (p.processingType && p.processingType !== 'none')
      ? roundMoney(num(p.clinicProcessingFee) ?? 0) : 0;
    const expressPatient = roundMoney(num(p.expressFee) ?? 0);
    const feeRows = [
      { seq: 1, feeType: 'processing_fee', patientAmount: processingPatient, orgAmount: processingPatient, note: 'backfill: patient=org' },
      { seq: 2, feeType: 'express_fee', patientAmount: expressPatient, orgAmount: expressPatient, note: 'backfill: patient=org' }
    ];

    const drugPatientTotal = roundMoney(itemRows.reduce((s, r) => s + r.patientAmount, 0));
    const drugOrgTotal = roundMoney(itemRows.reduce((s, r) => s + r.orgAmount, 0));
    const feePatientTotal = roundMoney(feeRows.reduce((s, r) => s + r.patientAmount, 0));
    const feeOrgTotal = roundMoney(feeRows.reduce((s, r) => s + r.orgAmount, 0));
    const patientTotal = roundMoney(drugPatientTotal + feePatientTotal);
    const orgTotal = roundMoney(drugOrgTotal + feeOrgTotal);
    const margin = roundMoney(patientTotal - orgTotal); // patient=org → 0
    const marginFlag = margin > 0 ? 'POSITIVE' : margin < 0 ? 'NEGATIVE' : 'ZERO';

    // head 先行（RLS 子表 INSERT 经父快照 EXISTS；item/fee/event 依赖 head）。
    // fix1 已去掉 ON CONFLICT DO NOTHING 静默跳过：此处为普通 INSERT，事务内已确认快照不存在；
    //      若并发导致 PK 冲突会抛唯一键错误（响亮暴露，不静默继续），杜绝「head 跳过后仍写明细」。
    await db`INSERT INTO prescription_finance_snapshot
      (prescription_id, organization_id, policy_version_id,
       drug_patient_total, drug_org_total, fee_patient_total, fee_org_total,
       patient_total, org_total, margin, margin_flag, status, data_quality_level, frozen_at)
      VALUES (${p.id}, ${p.organizationId}, ${policyVersionId},
              ${drugPatientTotal}, ${drugOrgTotal}, ${feePatientTotal}, ${feeOrgTotal},
              ${patientTotal}, ${orgTotal}, ${margin}, ${marginFlag}, 'ACTIVE', 'BACKFILL_ESTIMATED', ${p.completedAt})`;

    for (const r of itemRows) {
      await db`INSERT INTO prescription_finance_snapshot_item
        (snapshot_id, seq, drug_id, drug_name, drug_code_snapshot, specification, unit,
         single_dose_g, doses, quantity, patient_unit_price, org_unit_price,
         patient_amount, org_amount, decoction_method, price_source_type, price_source_id, pricing_rule_snapshot)
        VALUES (${p.id}, ${r.seq}, ${r.drugId}, ${r.drugName}, ${r.drugCodeSnapshot}, ${r.specification}, ${r.unit},
                ${r.singleDoseG}, ${r.doses}, ${r.quantity}, ${r.patientUnitPrice}, ${r.orgUnitPrice},
                ${r.patientAmount}, ${r.orgAmount}, ${r.decoctionMethod}, ${r.priceSourceType}, ${r.priceSourceId},
                ${r.pricingRuleSnapshot == null ? null : JSON.stringify(r.pricingRuleSnapshot)}::jsonb)`;
    }

    for (const f of feeRows) {
      await db`INSERT INTO prescription_finance_snapshot_fee
        (snapshot_id, seq, fee_type, patient_amount, org_amount, quantity, unit_patient_price, unit_org_price, note)
        VALUES (${p.id}, ${f.seq}, ${f.feeType}, ${f.patientAmount}, ${f.orgAmount}, 1, ${f.patientAmount}, ${f.orgAmount}, ${f.note})`;
    }

    // fix2 finance_snapshot_event（C 冻结：必须写）
    //   snapshot_id = 实际快照 PK = prescription_id。
    //   用 INSERT...WHERE NOT EXISTS 防「同一 snapshot+action='BACKFILL' 重复」。
    //   该表无唯一约束，故不加 ON CONFLICT（避免为回填改动 014）；保持只 INSERT。
    await db`INSERT INTO finance_snapshot_event
        (snapshot_id, from_status, to_status, action, reason, operator_id)
      SELECT ${p.id}, NULL, 'ACTIVE', 'BACKFILL', '018 historical backfill', ${args.operator}
      WHERE NOT EXISTS (
        SELECT 1 FROM finance_snapshot_event e
         WHERE e.snapshot_id = ${p.id} AND e.action = 'BACKFILL'
      )`;
  }

  let processed = 0;
  let skipped = 0;
  const limit = args.limit;

  try {
    for (;;) {
      if (limit > 0 && processed + skipped >= limit) break;

      // 候选：完成处方且尚无可比快照（幂等断点）。
      // fix7 分页稳定性：ORDER BY completed_at, id 双键，保证排序稳定、避免重复/遗漏扫描。
      const candidates = await withRoot<Rx[]>(async () => {
        const orgCond = args.org ? db`AND p.organization_id = ${args.org}` : db``;
        const rows = await db<Rx[]>`SELECT p.id, p.organization_id, p.completed_at, p.doses, p.concentrated,
                    p.processing_type, p.clinic_processing_fee, p.express_fee
              FROM prescriptions p
             WHERE p.status = 'completed'
               AND NOT EXISTS (SELECT 1 FROM prescription_finance_snapshot s WHERE s.prescription_id = p.id)
               ${orgCond}
             ORDER BY p.completed_at, p.id
             LIMIT ${args.batch}`;
        return rows.map((r) => ({
          id: r.id as string,
          organizationId: r.organizationId as string,
          completedAt: r.completedAt as Date,
          doses: r.doses as number | null,
          concentrated: r.concentrated as boolean | null,
          processingType: r.processingType as string | null,
          clinicProcessingFee: r.clinicProcessingFee as number | null,
          expressFee: r.expressFee as number | null
        }));
      });

      if (!candidates.length) break;

      // fix6 operation_log 每批次按 org 汇总（对齐 v3 §7.3「每批/org」），
      //     避免百万级处方刷百万日志；detail 压缩为批次计数与 skip_reasons。
      const orgSum = new Map<string, OrgSum>();

      for (const p of candidates) {
        if (limit > 0 && processed + skipped >= limit) break;
        const sum = orgSum.get(p.organizationId) ?? { processed: 0, skipped: 0, skipReasons: {} };
        orgSum.set(p.organizationId, sum);
        try {
          await withRoot(() => backfillOnePrescription(p));
          sum.processed += 1;
          processed += 1;
        } catch (e) {
          if (e instanceof SkipReason) {
            sum.skipped += 1;
            sum.skipReasons[e.reason] = (sum.skipReasons[e.reason] ?? 0) + 1;
            skipped += 1;
            console.log(`skip ${p.id}: ${e.reason}`);
          } else {
            // 非跳过类错误（如并发唯一键/约束异常）：整张处方已回滚，上抛终止以暴露问题
            throw e;
          }
        }
      }

      // 每批/org 汇总审计日志（历史审计，非普通业务日志）。
      for (const [orgId, sum] of orgSum) {
        if (sum.processed === 0 && sum.skipped === 0) continue;
        await withRoot(async () => {
          await db`INSERT INTO finance_operation_log
            (organization_id, operator_id, operation_type, target_type, target_id, detail)
            VALUES (${orgId}, ${args.operator}, 'BACKFILL', 'prescription_finance_snapshot', NULL,
                    ${JSON.stringify({ processedN: sum.processed, skippedN: sum.skipped, skipReasons: sum.skipReasons, mode: 'backfill' })}::jsonb)`;
        });
      }

      console.log(`batch done: processed=${processed} skipped=${skipped}`);
    }
  } finally {
    await db.release();
    if (limit > 0 && processed + skipped >= limit) {
      console.log(`Stopped early by --limit=${limit}`);
    }
    console.log(`DONE processed=${processed} skipped=${skipped}`);
  }

  await closeDatabase();
}

main().catch(async (error) => {
  console.error('FATAL:', error);
  await closeDatabase();
  process.exitCode = 1;
});
