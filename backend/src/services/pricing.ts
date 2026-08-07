/**
 * 计价服务：统一诊所处方/理疗的金额计算规则。
 *
 * 020.2 单源收敛：roundMoney 唯一实现迁至 finance-rounding.ts，本模块 re-export，
 * 保持外部 `import { roundMoney } from './pricing.js'` 兼容，且全库只有一个舍入实现。
 *
 * 背景：前端以「结算价 × multiplier 倍率」展示患者费用，但后端原始实现
 * 只用 patient_unit_price ?? settlement_price，二者不一致导致「展示金额」
 * 与「入账金额」脱节。本服务把患者单价规则统一到一处：
 *
 *   优先取诊所自定义患者单价 patient_unit_price
 *   （若诊所启用了倍率定价）取 settlement_unit_price × patientPriceMultiplier
 *   兜底取 settlement_unit_price
 *
 * 若未配置 patientPriceMultiplier（保持 null），行为与旧实现完全一致，
 * 因此本改动是非破坏性的。
 */

/** 按分四舍五入（唯一实现收敛于 finance-rounding.ts）；本模块 import 供内部使用并 re-export 保持外部兼容。 */
import { roundMoney } from './finance-rounding.js';
export { roundMoney };

/** 诊所级患者计价规则。 */
export interface PricingRule {
  /** 诊所级患者计价倍率（null 表示不启用倍率定价，保持旧行为）。 */
  patientPriceMultiplier: number | null;
}

/** 一味药的价格来源。 */
export interface PriceSourceInput {
  /** 该药企/诊所结算单价（settlement_unit_price 或 d.settlement_price）。 */
  settlementUnitPrice: number;
  /** 诊所自定义患者单价（organization_drug_prices.patient_unit_price）。 */
  patientUnitPrice?: number | null | undefined;
}

/** 计算一味药的「患者单价」。
 *
 * 只负责「展示/单价」口径：按操作员自定义 → 倍率 → 结算价 依次取值。
 * 刻意不在单项上做「不低于结算价」的钳制 —— 单个药品倍率 <1 可以是低于结算价的，
 * 只需保证「整张处方的患者总价 ≥ 结算总价」即可，后者在 itemAmounts() 汇总时兜底。
 */
export function patientUnitPrice(price: PriceSourceInput, rule: PricingRule): number {
  if (price.patientUnitPrice != null && price.patientUnitPrice > 0) {
    // 操作员自定义患者单价优先。
    return price.patientUnitPrice;
  }
  if (rule.patientPriceMultiplier != null && rule.patientPriceMultiplier > 0) {
    return roundMoney(price.settlementUnitPrice * rule.patientPriceMultiplier);
  }
  return price.settlementUnitPrice;
}

/** 一张处方里的一味药计价行。 */
export interface ItemLine {
  singleDoseG: number;
  doses: number;
  settlementUnitPrice: number;
  /** 诊所自定义患者单价（可空）。 */
  patientUnitPriceOverride?: number | null | undefined;
}

export interface ItemAmountResult {
  /** 患者口径金额（用于 total_amount 与向患者展示/收费）。 */
  patientAmount: number;
  /** 企业结算口径金额（用于企业与诊所结算对账）。 */
  settlementAmount: number;
}

/** 计算一张处方下每味药品的金额。
 *
 * 逐项按 patientUnitPrice() 计算出患者价；随后做「整体保底」：若整张处方的
 * 患者药品总价低于结算总价，则把差额按结算占比摊销到各味药上，确保
 * 「患者药品总价 ≥ 结算总价」（诊所不亏损）。单个药品允许低于其自身结算价。
 */
export function itemAmounts(lines: ItemLine[], rule: PricingRule): ItemAmountResult[] {
  const items = lines.map((line) => {
    const patientPrice = patientUnitPrice(
      { settlementUnitPrice: line.settlementUnitPrice, patientUnitPrice: line.patientUnitPriceOverride },
      rule
    );
    return {
      // 单价可能含小数倍率，但患者总金额统一按分舍入
      patientAmount: roundMoney(line.singleDoseG * line.doses * patientPrice),
      settlementAmount: roundMoney(line.singleDoseG * line.doses * line.settlementUnitPrice)
    };
  });
  const settlementTotal = roundMoney(items.reduce((sum, p) => sum + p.settlementAmount, 0));
  const patientTotal = roundMoney(items.reduce((sum, p) => sum + p.patientAmount, 0));
  if (patientTotal < settlementTotal) {
    // 整体保底：把差额按各味药结算额占比摊到患者金额上，保证总额不亏损。
    let shortfall = roundMoney(settlementTotal - patientTotal);
    for (let i = 0; i < items.length && shortfall > 0; i++) {
      const item = items[i];
      if (!item) continue;
      const share = settlementTotal > 0 ? item.settlementAmount / settlementTotal : 1 / lines.length;
      const bump = roundMoney(shortfall * share);
      if (bump <= 0) continue;
      item.patientAmount = roundMoney(item.patientAmount + bump);
      shortfall = roundMoney(shortfall - bump);
    }
    if (shortfall > 0 && items.length) {
      // 分摊后的尾差兜到最后一味药，确保总额恰好不低于结算总价。
      const last = items[items.length - 1];
      if (last) last.patientAmount = roundMoney(last.patientAmount + shortfall);
    }
  }
  return items;
}

/** 计算整个处方总金额：药品(患者口径) + 代加工/快递费。 */
export function prescriptionTotalAmount(
  drugPatientAmount: number,
  processingType: string,
  clinicProcessingFee: number,
  expressFee: number
): number {
  const extra = processingType === 'none' ? 0 : (clinicProcessingFee || 0) + (expressFee || 0);
  return roundMoney(drugPatientAmount + extra);
}

