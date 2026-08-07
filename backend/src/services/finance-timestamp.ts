/**
 * 财务时间戳 · 统一事务时间轴（M5 / 020.2）
 *
 * 规则：所有财务冻结 / 版本判定 / 冷却 / 幂等时间都必须用「数据库事务时间轴」，
 *      即 PostgreSQL `transaction_timestamp()`（= now()，事务内固定），而非：
 *        - 请求进入时刻的应用钟 new Date()；
 *        - 事务外的墙钟 clock_timestamp()（事务内每条语句都会变）。
 *
 * 使用约定：txTimestamp 必须在「事务建立（requestDb → BEGIN）之后」获取一次，
 *       然后作为参数全局传递（resolvePolicyVersion / 快照头 frozen_at / 冷却等）。
 *       本函数不得在任何未建立事务的全局池连接上调用（RLS/语义需要事务作用域）。
 */
import type { Db } from '../types/finance-snapshot.js';

/** 在已建立事务的连接上读取事务固定时间并转为 JS Date。 */
export async function getTransactionTimestamp(db: Db): Promise<Date> {
  const [row] = await db<{ ts: Date }[]>`SELECT transaction_timestamp() AS ts`;
  return row!.ts;
}
