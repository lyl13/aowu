import { describe, expect, it } from 'vitest';
import { itemAmounts, patientUnitPrice, prescriptionTotalAmount, roundMoney } from '../src/services/pricing.js';

/**
 * 计价服务测试 —— 重点覆盖「整体保底」（原「逐项保底」放宽为「整体保底」）：
 *   需求：总计算价（扣除治疗理疗）> 结算价就行，单个倍率低于 1 不用管。
 *   即：整张处方的患者药品总价 ≥ 结算总价即可，允许单味药患者价 < 其自己结算价。
 */

describe('roundMoney', () => {
  it('保持着两位小数并按四舍五入', () => {
    expect(roundMoney(3.333)).toBe(3.33);
    expect(roundMoney(3.335)).toBe(3.34);
    expect(roundMoney(2)).toBe(2);
    expect(roundMoney(2.005)).toBe(2.01);
  });
});

describe('patientUnitPrice 单味计价规则（优先级）', () => {
  const noRule = { patientPriceMultiplier: null };
  const halfRule = { patientPriceMultiplier: 0.5 };

  it('无配置时兜底取结算价', () => {
    expect(patientUnitPrice({ settlementUnitPrice: 10 }, noRule)).toBe(10);
  });

  it('倍率 <1 时允许患者单价低于结算价（不再逐项钳制）', () => {
    expect(patientUnitPrice({ settlementUnitPrice: 10 }, halfRule)).toBe(5);
  });

  it('诊所自定义患者单价优先于倍率', () => {
    expect(patientUnitPrice({ settlementUnitPrice: 10, patientUnitPrice: 15 }, halfRule)).toBe(15);
  });

  it('自定义患者单价为 0 或空时回退到倍率/结算价', () => {
    expect(patientUnitPrice({ settlementUnitPrice: 10, patientUnitPrice: 0 }, halfRule)).toBe(5);
    expect(patientUnitPrice({ settlementUnitPrice: 10, patientUnitPrice: null }, halfRule)).toBe(5);
  });
});

describe('itemAmounts 整体保底', () => {
  const none = { patientPriceMultiplier: null };

  it('用例1：无配置时患者总价 = 结算总价，不触发保底、不做多余改动', () => {
    const lines = [
      { singleDoseG: 10, doses: 1, settlementUnitPrice: 1 },
      { singleDoseG: 5, doses: 2, settlementUnitPrice: 2 }
    ];
    const result = itemAmounts(lines, none);
    expect(result.map((r) => r.patientAmount)).toEqual([10, 20]);
    expect(result.map((r) => r.settlementAmount)).toEqual([10, 20]);
    const patientTotal = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    expect(patientTotal).toBe(settlementTotal);
  });

  it('用例2：倍率 >1 患者总价高于结算总价，不触发保底', () => {
    const lines = [
      { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 },
      { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 }
    ];
    // 每味患者单价 20
    const result = itemAmounts(lines, { patientPriceMultiplier: 2 });
    const patientTotal = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    expect(patientTotal).toBe(400);
    expect(settlementTotal).toBe(200);
    expect(patientTotal).toBeGreaterThan(settlementTotal);
  });

  it('用例3（核心）：倍率 <1 逐项低于结算，整体保底后患者总价恰好 = 结算总价', () => {
    const lines = [
      { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 },
      { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 }
    ];
    // 每味 patientUnitPrice = 10 × 0.6 = 6 → patientAmount = 60
    const result = itemAmounts(lines, { patientPriceMultiplier: 0.6 });
    const patientTotal = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    // 差额 80 摊到两味各 40 → 各 100
    expect(result.map((r) => r.patientAmount)).toEqual([100, 100]);
    expect(patientTotal).toBe(200);
    expect(settlementTotal).toBe(200);
    expect(patientTotal).toBeGreaterThanOrEqual(settlementTotal);
  });

  it('用例4：混合占比摊销（顺带验证短差结清、无尾差）', () => {
    const lines = [
      { singleDoseG: 1, doses: 1, settlementUnitPrice: 11.11 },
      { singleDoseG: 1, doses: 1, settlementUnitPrice: 11.11 }
    ];
    // 每味 patientUnitPrice = round(11.11 × 0.3) = round(3.333) = 3.33
    const result = itemAmounts(lines, { patientPriceMultiplier: 0.3 });
    const patientTotal = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    expect(settlementTotal).toBe(22.22);
    expect(patientTotal).toBe(22.22);
    expect(patientTotal).toBeGreaterThanOrEqual(settlementTotal);
  });

  it('用例5：三味药触发尾差，兜到最后一味，保证总额 ≥ 结算总价', () => {
    const lines = [
      { singleDoseG: 1, doses: 1, settlementUnitPrice: 10 }, // patient = 4
      { singleDoseG: 1, doses: 1, settlementUnitPrice: 5 },  // patient = 2
      { singleDoseG: 1, doses: 1, settlementUnitPrice: 5 }   // patient = 2
    ];
    // multiplier 0.4：patient 总 = 8，settlement 总 = 20，差额 12
    const result = itemAmounts(lines, { patientPriceMultiplier: 0.4 });
    expect(result[0]!.patientAmount).toBe(10);
    const patientTotal = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    // 尾差兜底后总额恰好 = 20
    expect(patientTotal).toBe(20);
    expect(patientTotal).toBeGreaterThanOrEqual(settlementTotal);
  });

  it('用例6：单味药倍率 <1 也能保底（只有一味时患者总价=结算总价）', () => {
    const result = itemAmounts(
      [{ singleDoseG: 10, doses: 1, settlementUnitPrice: 10 }],
      { patientPriceMultiplier: 0.6 }
    );
    // patientPrice = 6，单味总额 60；整体保底差额 40 兜到唯一一味 → 100 = 结算价
    expect(result[0]!.patientAmount).toBe(100);
    expect(result[0]!.settlementAmount).toBe(100);
  });
});

describe('prescriptionTotalAmount（叠加代加工/快递费）', () => {
  it('无代加工时不叠加费用', () => {
    expect(prescriptionTotalAmount(100, 'none', 20, 10)).toBe(100);
  });

  it('有代加工时叠加加工费与快递费', () => {
    expect(prescriptionTotalAmount(100, 'decoct', 20, 10)).toBe(130);
    expect(prescriptionTotalAmount(100, 'powder', 0, 5)).toBe(105);
  });

  it('整体保底后患者药品总价 + 附加费 ≥ 结算价（不亏损语义成立）', () => {
    const result = itemAmounts(
      [
        { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 },
        { singleDoseG: 10, doses: 1, settlementUnitPrice: 10 }
      ],
      { patientPriceMultiplier: 0.6 }
    );
    const drugAmount = roundMoney(result.reduce((s, r) => s + r.patientAmount, 0));
    const settlementTotal = roundMoney(result.reduce((s, r) => s + r.settlementAmount, 0));
    const total = prescriptionTotalAmount(drugAmount, 'decoct', 30, 5);
    expect(drugAmount).toBe(settlementTotal); // 药品部分保底后等于结算
    expect(total).toBeGreaterThan(settlementTotal); // 加附加费后严格大于
  });
});
