// 020 财务快照服务 · 数据库级取证（COMMIT 可靠性回归测试，保留）
// 目标：确认 postgres.js sql.begin 事务是否真实 COMMIT，并确认快照链路落库。
// 方法：
//   - 固定测试 ID，避免随机 ID 引用不一致；
//   - 启动前检查固定 ID 是否已存在 → 存在则 abort 保留现场（绝不 DELETE）；
//   - 事务内用同一 tx 写 patient/visit/prescription/prescription_items/snapshot(head/item/fee)；
//   - callback 内取证（TX INTERNAL COUNT + txid_current）；
//   - callback 返回后、未 sql.end 前，用新 sql 取证（AFTER COMMIT COUNT + txid_current）。
// 本脚本【不删除任何测试数据】。
import 'dotenv/config';
import postgres from 'postgres';
import { config } from './src/config.js';
import { resolvePolicyVersion } from './src/services/finance-pricing-version.js';
import { pricePrescriptionItems } from './src/services/finance-query.js';
import { buildSnapshot } from './src/services/finance-snapshot-builder.js';
import { createFinanceSnapshot } from './src/services/finance-snapshot.js';

const sql = postgres(config.DATABASE_URL, { max: 1, transform: postgres.camel });

// ---------- 固定测试 ID ----------
// 每组跑会落库一份财务快照（016 不可变触发器禁止删除快照），故每组使用唯一 ID 便于追踪与避免冲突。
const RX_ID = '22222222-3333-4333-8444-666666666666';
const PAT_ID = 'bbbbbbbb-cccc-4ccc-8ddd-ffffffffffff';
const RX_NO = 'V-0201';

// ---------- 启动前检查：固定 ID 是否已存在（保留现场，绝不删除） ----------
// 注意：patients / prescriptions / prescription_finance_snapshot 均 FORCE RLS，
//       裸查（无 app.org_id）会 fail-closed 返回 0 而漏检。故在 ROOT context 事务内预检。
const pre = await sql.begin(async (pt) => {
  await pt`SELECT set_config('app.org_id', 'ROOT', true)`;
  return {
    snap: (await pt`SELECT count(*)::int AS n FROM prescription_finance_snapshot WHERE prescription_id=${RX_ID}`)[0].n,
    pat: (await pt`SELECT count(*)::int AS n FROM patients WHERE id=${PAT_ID}`)[0].n,
    rx: (await pt`SELECT count(*)::int AS n FROM prescriptions WHERE id=${RX_ID} OR prescription_no=${RX_NO}`)[0].n,
  };
});
if (pre.snap > 0 || pre.pat > 0 || pre.rx > 0) {
  await sql.end({ timeout: 5 });
  throw new Error(`ABORT: test data already exists (snapshot=${pre.snap} patient=${pre.pat} rx=${pre.rx}). Preserve evidence; do not DELETE.`);
}
console.log('precheck clean: no existing test data for fixed IDs.');

// ---------- 取机构 + 操作员 + 一味药 ----------
const worker = (await sql`SELECT id, organization_id FROM users WHERE account='001' OR account='clinic' ORDER BY account LIMIT 1`)[0];
const orgId = worker.organizationId;
const drug = (await sql`SELECT id, name, unit, settlement_price FROM drugs WHERE name='黄芪' AND settlement_price::numeric < 1 LIMIT 1`)[0];
console.log('org:', orgId, '| worker:', worker.id, '| drug:', drug.name, drug.settlementPrice, '| RX_ID:', RX_ID);

// ---------- 事务1：写入 + 事务内取证 ----------
const txInside = await sql.begin(async (tx) => {
  // RLS 上下文：参数化 set_config（true = local，事务结束即逝），避免字符串拼接 UUID。
  await tx`SELECT set_config('app.org_id', ${orgId}, true)`;

  const tsRow = (await tx`SELECT transaction_timestamp() AS ts`)[0].ts;
  // 辅助日志：txid 仅用于证明「事务内」与「事务外 AFTER COMMIT」是不同事务；
  // 事务内与事务外的 txid 不同是正常现象（README：txn1 有自身事务 id，新查询是新事务），不作为 COMMIT 判定依据。
  const txidIn = (await tx`SELECT txid_current() AS txid`)[0].txid;
  console.log('1. txid_current (inside txn) =', txidIn);

  // 计价策略版本
  const policy = await resolvePolicyVersion(tx, orgId, tsRow);
  console.log('2. policy mult =', policy.patientPriceMultiplier);

  // INSERT patient
  await tx`INSERT INTO patients (id, organization_id, name, sex, phone, created_by, updated_by)
    VALUES (${PAT_ID}, ${orgId}, '验证患者', 3, '13900001111', ${worker.id}, ${worker.id})`;

  // INSERT visit
  const visit = (await tx`INSERT INTO visits (organization_id, patient_id, doctor_id, status, diagnosis, patient_snapshot, completed_at)
    VALUES (${orgId}, ${PAT_ID}, ${worker.id}, 'completed', '验证诊断', '{}'::jsonb, ${tsRow}) RETURNING id`)[0];
  const visitId = String(visit.id);
  console.log('3. visit inserted id=', visitId, '| txid still =', (await tx`SELECT txid_current() AS txid`)[0].txid);

  // 定价
  const items = await pricePrescriptionItems(
    tx,
    [{ drugId: drug.id, singleDoseG: 10, decoctionMethod: 'normal' }],
    { organizationId: orgId, doses: 7, policy }
  );
  const patientProcessing = 5, patientExpress = 0, orgProcessing = policy.defaultProcessingFeeOrg, orgExpress = policy.defaultExpressFeeOrg;

  // 预算 head → total_amount
  const prev = buildSnapshot({ organizationId: orgId, prescriptionId: RX_ID, policyVersionId: policy.id, items,
    processingFeePatient: patientProcessing, processingFeeOrg: orgProcessing,
    expressFeePatient: patientExpress, expressFeeOrg: orgExpress, frozenAt: tsRow });
  const totalAmount = prev.head.patient_total;
  console.log('4. totalAmount(patient_total) =', totalAmount);

  // INSERT prescription
  await tx`INSERT INTO prescriptions (id, organization_id, visit_id, prescription_no, status, processing_type, doses, total_amount, completed_at)
    VALUES (${RX_ID}, ${orgId}, ${visitId}, ${RX_NO}, 'completed', 'none', 7, ${totalAmount}, ${tsRow})`;

  // INSERT prescription_items
  for (const pi of items) {
    await tx`INSERT INTO prescription_items (prescription_id, sequence_no, drug_id, drug_name_snapshot, drug_code_snapshot, single_dose_g, decoction_method, patient_unit_price, settlement_unit_price, amount)
      VALUES (${RX_ID}, ${pi.seq}, ${pi.drugId}, ${pi.drugName}, ${pi.drugCodeSnapshot}, ${pi.singleDoseG}, ${pi.decoctionMethod}, ${pi.patientUnitPrice}, ${pi.orgUnitPrice}, ${pi.patientAmount})`;
  }

  // 生成财务快照（head → item → fee）
  const snap = await createFinanceSnapshot(tx, { organizationId: orgId, prescriptionId: RX_ID, policyVersionId: policy.id, items,
    processingFeePatient: patientProcessing, processingFeeOrg: orgProcessing,
    expressFeePatient: patientExpress, expressFeeOrg: orgExpress, frozenAt: tsRow });
  console.log('5. createFinanceSnapshot head.patient =', snap.head.patient_total, '| status =', snap.head.status);

  // ------ 取证 A：callback 内，用同一 tx 查询 ------
  const inSnap = (await tx`SELECT count(*)::int AS n FROM prescription_finance_snapshot WHERE prescription_id=${RX_ID}`)[0].n;
  const inItem = (await tx`SELECT count(*)::int AS n FROM prescription_finance_snapshot_item WHERE snapshot_id=${RX_ID}`)[0].n;
  const inFee = (await tx`SELECT count(*)::int AS n FROM prescription_finance_snapshot_fee WHERE snapshot_id=${RX_ID}`)[0].n;
  const inRx = (await tx`SELECT count(*)::int AS n FROM prescriptions WHERE id=${RX_ID}`)[0].n;
  const inVisit = (await tx`SELECT count(*)::int AS n FROM visits WHERE id=${visitId}`)[0].n;
  const inPat = (await tx`SELECT count(*)::int AS n FROM patients WHERE id=${PAT_ID}`)[0].n;
  console.log('\nTX INTERNAL COUNT (inside sql.begin, same tx):');
  console.log('  snapshot:', inSnap, '| item:', inItem, '| fee:', inFee, '| prescription:', inRx, '| visit:', inVisit, '| patient:', inPat);

  // 一致性 / seq 固定 / status
  const head = (await tx`SELECT * FROM prescription_finance_snapshot WHERE prescription_id=${RX_ID}`)[0];
  const feeRows = await tx`SELECT * FROM prescription_finance_snapshot_fee WHERE snapshot_id=${RX_ID} ORDER BY seq`;
  const seqOk = feeRows.map(r => r.seq).sort().join(',') === '1,2';
  console.log('  head.check:', { p: head.patientTotal, o: head.orgTotal, m: head.margin, flag: head.marginFlag },
    '| status:', head.status, '| dql:', head.dataQualityLevel, '| fee seq fixed(1,2):', seqOk);

  return { visitId, txidIn };
});

// ---------- 取证 B：callback 返回后（COMMIT 已发生）查询 ----------
// 重要：财务表 FORCE RLS，AFTER 查询必须处在一个已设置 RLS 上下文的连接/事务内，
// 否则 fail-closed 会返回 0 行（即使 txn1 已 COMMIT）。
// 根因：set_config('app.org_id', x, true) 等价于 SET LOCAL，生命周期 = 当前事务；
//       BEGIN → set_config(local) → INSERT → COMMIT 后 app.org_id 自动清除为空。
//       故 COMMIT 后必须重新建立 RLS context（此处用 ROOT 做企业审计视角）才能看到已提交数据。
console.log('\nAFTER COMMIT COUNT (new txn with ROOT rls-context; sql.end NOT yet called):');
const afterCounts = await sql.begin(async (rt) => {
  await rt`SELECT set_config('app.org_id', 'ROOT', true)`;
  const snap = (await rt`SELECT count(*)::int AS n FROM prescription_finance_snapshot WHERE prescription_id=${RX_ID}`)[0].n;
  const item = (await rt`SELECT count(*)::int AS n FROM prescription_finance_snapshot_item WHERE snapshot_id=${RX_ID}`)[0].n;
  const fee = (await rt`SELECT count(*)::int AS n FROM prescription_finance_snapshot_fee WHERE snapshot_id=${RX_ID}`)[0].n;
  const rx = (await rt`SELECT count(*)::int AS n FROM prescriptions WHERE id=${RX_ID}`)[0].n;
  const visit = (await rt`SELECT count(*)::int AS n FROM visits WHERE id=${txInside.visitId}`)[0].n;
  const pat = (await rt`SELECT count(*)::int AS n FROM patients WHERE id=${PAT_ID}`)[0].n;
  const txid = (await rt`SELECT txid_current() AS txid`)[0].txid;
  // 关键字段：行存在不代表字段正确
  let row = null;
  if (snap === 1) {
    row = (await rt`SELECT prescription_id, patient_total, org_total, frozen_at, status, data_quality_level
      FROM prescription_finance_snapshot WHERE prescription_id=${RX_ID}`)[0];
  }
  return { snap, item, fee, rx, visit, pat, txid, row };
});
console.log('  snapshot:', afterCounts.snap, '| item:', afterCounts.item, '| fee:', afterCounts.fee,
  '| prescription:', afterCounts.rx, '| visit:', afterCounts.visit, '| patient:', afterCounts.pat);
console.log('  txid_current (after-commit, ROOT ctx) =', afterCounts.txid, ' (txn1 txid was', txInside.txidIn + '; 不同为正常)。txn1 return:', JSON.stringify(txInside));
console.log('\nSNAPSHOT ROW (after commit, ROOT ctx):', afterCounts.row ?? '[not found]');

// 全局计数（ROOT context，否则 FORCE RLS 会屏蔽）
const g = await sql.begin(async (rt) => {
  await rt`SELECT set_config('app.org_id', 'ROOT', true)`;
  return {
    snap: (await rt`SELECT count(*)::int AS n FROM prescription_finance_snapshot`)[0].n,
    rx: (await rt`SELECT count(*)::int AS n FROM prescriptions`)[0].n,
    visit: (await rt`SELECT count(*)::int AS n FROM visits`)[0].n,
  };
});
console.log('\nGLOBAL COUNTS (ROOT ctx): snapshots:', g.snap, '| prescriptions:', g.rx, '| visits:', g.visit);

await sql.end({ timeout: 5 });
console.log('\nDONE');
