/**
 * 财务舍入 · 唯一来源（single source of truth）
 *
 * 020.2 编码冻结规则：所有财务金额舍入只允许出自本模块；任何模块（pricing /
 * finance-snapshot-builder / finance-consistency / 快照编排）都须 `import { roundMoney }`，
 * 禁止各自用 Math.round / 其它精度库直接算钱，以防舍入分叉导致“Σ(item) ≠ head”。
 *
 * 口径：按分四舍五入（ROUND(amount, 2)，银行家舍入不做，取 PostgreSQL numeric 常规四舍五入）。
 *   实现沿用既有 pricing.ts 的 roundMoney 语义（(v + EPSILON) 补偿浮点）。
 */
export const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
