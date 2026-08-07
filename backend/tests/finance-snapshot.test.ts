import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  createFinanceSnapshot,
  type SnapshotWriteInput,
} from '../src/services/finance-snapshot.js';
// 用命名空间导入，以便对 assertSnapshotConsistent 做 spy 验证「校验先于写入」。
import * as consistency from '../src/services/finance-consistency.js';
import type { Db, PricedPrescriptionItem } from '../src/types/finance-snapshot.js';

/* =======================================================================
 * 020 顶层编排 createFinanceSnapshot —— Mock 单测
 * -----------------------------------------------------------------------
 * 不依赖真实 PostgreSQL，用「可调用的 tagged-template 假事务」验证：
 *   - 写入顺序（M4）：head → item → fee，严格串行；
 *   - assertSnapshotConsistent 在任一写入之前执行；
 *   - 任一步（head / item / fee）失败都会向上抛错（触发整体回滚路径）。
 * 本文件不改动生产代码，也不触碰其它 finance-*.test.ts。
 * ===================================================================== */

/** 构造一份语法合法、金额可被 assemble 自洽的 PricedPrescriptionItem。 */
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

/** 构造一份合法的 createFinanceSnapshot 输入。 */
function validInput(overrides: Partial<SnapshotWriteInput> = {}): SnapshotWriteInput {
  return {
    organizationId: 'org-1',
    prescriptionId: 'presc-1',
    policyVersionId: 'pv-1',
    items: [makeItem(), makeItem({ seq: 2, drugId: 'drug-2', drugName: '当归' })],
    processingFeePatient: 10,
    processingFeeOrg: 8,
    expressFeePatient: 5,
    expressFeeOrg: 4,
    frozenAt: new Date('2026-08-06T12:00:00Z'),
    ...overrides,
  };
}

/** 极短延迟，用于在写入期间制造可观测的「并发窗口」以侦测并发写入。 */
const WRITE_DELAY_MS = 5;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 假事务：
 *  - 返回类型用真实的 `Db`（见 src/types/finance-snapshot.ts），以符合 createFinanceSnapshot
 *    的签名；其内部是一个带 `.json()` 的 tagged-template 可调用函数（即 postgres.js 的最小必要形态），
 *    以 `as unknown as Db` 做一次性收窄（避免 `never`）。
 *  - 每次写入期间维护 `active`/`maxActive` 计数并加入短暂 await 延迟，从而可侦测并发写入；
 *  - 记录每次 INSERT 落到的表序，供断言「head → item → fee」顺序；
 *  - 返回值贴近 postgres.js：单行结果 `[{ id: 'mock-id' }]`，避免未来 RETURNING 误通过；
 *  - 可选 failOn：指定第 N 次写失败，用于验证失败抛错与中断后续写入。
 */
interface MockResult {
  db: Db;
  /** 已执行的写序，元素为 'head' | 'item' | 'fee'。 */
  writes: string[];
  /** 写入期间观测到的最大并发数（串行时恒为 1）。通过闭包读取执行后的最终值。 */
  maxActive: () => number;
  /** 总写入次数。 */
  count: () => number;
}

type MockDbOpts = {
  failOn?: number;
  onFiredWrite?: (table: string) => void;
};

function createMockDb(opts: MockDbOpts = {}): MockResult {
  const writes: string[] = [];
  let callCount = 0;
  let active = 0;
  let maxActive = 0;

  const dbFn = async (strings: TemplateStringsArray): Promise<unknown[]> => {
    active++;
    if (active > maxActive) maxActive = active;
    callCount++;
    const sqlText = strings.join('');
    let table: 'head' | 'item' | 'fee' = 'head';
    if (sqlText.includes('INSERT INTO prescription_finance_snapshot_item')) table = 'item';
    else if (sqlText.includes('INSERT INTO prescription_finance_snapshot_fee')) table = 'fee';
    writes.push(table);
    opts.onFiredWrite?.(table);

    // 保持「本次写入尚未完成」的窗口，让并发的第二次写入有机会重叠进来。
    await delay(WRITE_DELAY_MS);
    active--;

    if (opts.failOn === callCount) {
      throw new Error(`injected fail on #${callCount} (${table})`);
    }
    // 更接近 postgres.js 的单行返回。
    return [{ id: 'mock-id' }];
  };
  // pricing_rule_snapshot 用到的 db.json(...)
  (dbFn as unknown as { json: (v: unknown) => unknown }).json = (v: unknown): unknown => v;

  // 收窄为 `Db`（postgres.js 的 Sql/TransactionSql 接口成员众多，此处仅注入调用所需的最小面）。
  return { db: dbFn as unknown as Db, writes, maxActive: () => maxActive, count: () => callCount };
}

describe('createFinanceSnapshot（顶层编排 · mock 事务）', () => {
  let assertSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    // 记录 assertSnapshotConsistent 每次调用，用于验证「校验在写入前」。
    assertSpy = vi.spyOn(consistency, 'assertSnapshotConsistent').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('按 M4 顺序写入：head → item → fee（严格串行，不并行）', async () => {
    const { db, writes } = createMockDb();
    await createFinanceSnapshot(db, validInput());
    // 2 味药：head(1) + item(2) + fee(2) = 5 次写。
    expect(writes).toEqual(['head', 'item', 'item', 'fee', 'fee']);
  });

  it('item / fee 写入必须串行，不允许并发（finance 事实写入顺序不可失控）', async () => {
    // 防止未来有人把 for...of + await 改写为 Promise.all / async forEach，导致并发写入。
    // mock 在每次写入期间保持 active counter 并短暂 await，串行时 maxActive 恒为 1。
    const { db, maxActive, count } = createMockDb();
    await createFinanceSnapshot(db, validInput());
    expect(maxActive()).toBe(1); // 任何时刻同时只有一次写入在进行
    expect(count()).toBeGreaterThan(0);
  });

  it('assertSnapshotConsistent 在任一写入发生之前执行', async () => {
    // 单一「全局事件日志」：assert 与每次写入都往同一数组 push，从而可证明先后。
    const events: string[] = [];
    assertSpy!.mockImplementation(() => {
      events.push('assert');
    });
    const { db } = createMockDb({ onFiredWrite: (t) => events.push(`write:${t}`) });

    await createFinanceSnapshot(db, validInput());
    // 校验恰好执行一次，且严格排在所有写（head/item/fee）之前。
    expect(events[0]).toBe('assert');
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.startsWith('write:')).toBe(true);
    }
    expect(events).toHaveLength(6); // assert + head + 2×item + 2×fee
  });

  it('head 写入失败 → 抛错，且不再发生任何 item / fee 写入', async () => {
    const { db, writes } = createMockDb({ failOn: 1 });
    await expect(createFinanceSnapshot(db, validInput())).rejects.toThrow(/injected fail on #1/);
    expect(writes).toEqual(['head']); // 后续 item / fee 均未执行
  });

  it('item 写入失败 → 抛错，并中断后续 item / fee 写入', async () => {
    const { db, writes } = createMockDb({ failOn: 2 }); // 第 2 次写 = 第 1 味 item
    await expect(createFinanceSnapshot(db, validInput())).rejects.toThrow(/injected fail on #2/);
    // head 成功，第一味 item 失败后停止：不再有第二个 item、不再有 fee。
    expect(writes).toEqual(['head', 'item']);
  });

  it('fee 写入失败 → 抛错，并中断剩余 fee 写入', async () => {
    // 总写次数 = 1(head) + 2(item) + 2(fee) = 5；让第 1 味 fee（第 4 次写）失败，
    // 从而验证「剩余 fee 不再写入」。
    const { db, writes } = createMockDb({ failOn: 4 });
    await expect(createFinanceSnapshot(db, validInput())).rejects.toThrow(/injected fail on #4/);
    // head + 2×item 成功；第 1 味 fee 失败后记录在案，第 2 味 fee 未执行。
    expect(writes).toEqual(['head', 'item', 'item', 'fee']);
  });

  it('空明细也按 head → item(0) → fee 写入（fee 恒存在）', async () => {
    const { db, writes } = createMockDb();
    await createFinanceSnapshot(db, validInput({ items: [] }));
    expect(writes).toEqual(['head', 'fee', 'fee']);
  });
});
