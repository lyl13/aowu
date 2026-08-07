# 财务快照模块 PostgreSQL Migration 实施方案

> 基线：《处方财务快照系统设计 V3.1.1》（本方案**仅面向实施，不修改设计**）
> 目标：300 家诊所生产环境
> 语言：PostgreSQL 17（Docker），库 `herbal_clinic`，用户 `herbal`
> 迁移机制沿用本项目 `migrate.ts`：读取 `backend/migrations/*.sql` 按文件名排序、逐文件在其**独立事务**内执行（每个文件原子）。
> 本文只输出实施要点与 SQL 设计说明，**不含业务代码**。

---

## 1. migration 文件拆分方案

沿用本项目 `001_~.sql ... 013_~.sql` 命名，新增本次财务快照相关迁移。为便于回滚与依赖清晰，按「顺序递增 + 单文件单一职责」拆分为 **7 个文件**：

| 文件 | 内容 | 依赖 |
|---|---|---|
| `014_finance_snapshot_tables.sql` | 建 9 张财务基表 + 派生视图（pricing_policy_version / snapshot / item / fee / event / adjustment / batch / batch_items / operation_log） | 无（新增） |
| `015_finance_rls_policies.sql` | 为财务表施加 RLS 策略（对齐既有 `rls_is_root()/rls_effective_org()`） | 依赖 014 |
| `016_finance_triggers.sql` | 不可变保护 Trigger（逐表 allowlist）+ `adjustment_no` 生成（Sequence）+ `price_revision→policy` 处理（若需） | 依赖 014 |
| `017_finance_indexes.sql` | 全部查询路径 / 聚合 / 分区前索引入手 | 依赖 014 |
| `018_finance_backfill_reference.sql` | 历史回填所需的辅助表/Sequence/占位版本（仅 DDL，回填逻辑在后台脚本） | 依赖 014-017 |
| `019_finance_snapshot_view.sql` | `v_prescription_effective_finance` 视图 | 依赖 014-017 |
| `020_finance_misc.sql` | `data_quality_level` 更名兜底 / CHECK / 其它杂项（若 V3.1 已单独建过则跳过，见注） | 依赖 014 |

> 注：若 V3 阶段已建部分表（如 `pricing_policy_version`、`settlement_batch`），则 `014` 内对应建表需改为 `IF NOT EXISTS` / 仅作列对齐；`020` 内的 `data_quality_level` 更名仅当旧列 `accuracy_level` 存在时执行（幂等）。

---

## 2. 建表 SQL 设计说明（表结构 = V3.1.1 基表，不改字段）

要点（每张表对齐 V3.1.1 字段、类型、主键）：

- **精确数值类型**：所有金额 `numeric(12,2)`，单价 `numeric(12,4)`，倍率 `numeric(5,4)`，剂量 `numeric(12,3)`。
- **主键**：快照头以 `prescription_id` 为 PK（1:1）；明细类以 `(snapshot_id, seq)` 复合 PK；批次行以 `(batch_id, snapshot_id)` 复合 PK。
- **时间戳**：全部 `timestamptz`。
- **审计冗余**：`organization_id` 冗余到各业务表（利于 RLS 与机构级查询）。
- **状态字段**：用 `text` + `CHECK (status IN (...))` 约束取值范围（对齐既有风格），配合状态机。

---

## 3. 字段类型（汇总表）

| 表 | 关键字段 | 类型 |
|---|---|---|
| `pricing_policy_version` | id | uuid PK |
| | organization_id | uuid NULL（FK organizations） |
| | version_no | integer |
| | effective_from | timestamptz |
| | patient_price_multiplier | numeric(5,4) |
| | default_processing_fee_patient / _org | numeric(12,2) |
| | default_express_fee_patient / _org | numeric(12,2) |
| | policy_json | jsonb |
| | created_by / created_at | uuid FK / timestamptz |
| `prescription_finance_snapshot` | prescription_id | uuid PK（FK prescriptions） |
| | organization_id | uuid |
| | policy_version_id | uuid NULL（FK policy_version） |
| | drug_patient_total / drug_org_total / fee_patient_total / fee_org_total / patient_total / org_total / margin | numeric(12,2) |
| | margin_flag | text |
| | status | text |
| | data_quality_level | text |
| | frozen_at / created_at | timestamptz |
| `prescription_finance_snapshot_item` | snapshot_id / seq | uuid / integer 复合 PK |
| | drug_id / drug_name / drug_code_snapshot / specification / unit | uuid / text / text / text / text |
| | single_dose_g / doses | numeric(12,3) / integer |
| | patient_unit_price / org_unit_price | numeric(12,4) |
| | patient_amount / org_amount | numeric(12,2) |
| | decoction_method | text |
| | price_source_type / price_source_id | text / uuid NULL |
| | pricing_rule_snapshot | jsonb NULL |
| `prescription_finance_snapshot_fee` | snapshot_id / seq | uuid / integer 复合 PK |
| | fee_type | text |
| | patient_amount / org_amount | numeric(12,2) |
| | quantity | numeric(12,2) |
| | unit_patient_price / unit_org_price | numeric(12,4) NULL |
| | note | text |
| `finance_snapshot_event` | id | bigserial PK |
| | snapshot_id | uuid |
| | from_status / to_status / action | text |
| | reason | text NULL |
| | operator_id | uuid |
| | created_at | timestamptz |
| `finance_adjustment` | id | uuid PK |
| | adjustment_no | text UNIQUE |
| | organization_id / snapshot_id / prescription_id | uuid（后两者可空） |
| | type | text |
| | patient_delta / org_delta | numeric(12,2) |
| | status | text |
| | approved_by/at、rejected_by/at/reject_reason、cancelled_by/at | uuid / timestamptz / text |
| | reason / operator_id / created_at | text / uuid / timestamptz |
| `settlement_batch` | id | uuid PK |
| | organization_id | uuid |
| | period_month | text（YYYY-MM） |
| | scope / status | text |
| | cutoff_time | timestamptz |
| | snapshot_count | integer |
| | patient_total / org_total | numeric(12,2) |
| | notes | text |
| | created/updated/locked/settled_at | timestamptz |
| `settlement_batch_items` | batch_id / snapshot_id | uuid / uuid 复合 PK |
| | snapshot_amount_patient / snapshot_amount_org | numeric(12,2) |
| | adjustment_amount_patient / adjustment_amount_org | numeric(12,2) |
| | final_amount_patient / final_amount_org | numeric(12,2) |
| `finance_operation_log` | id | bigserial PK |
| | organization_id / operator_id | uuid |
| | operation_type / target_type / target_id | text |
| | detail | jsonb |
| | created_at | timestamptz |

---

## 4. 外键（FK）

- **快照头**：`prescription_id → prescriptions(id)`（RESTRICT），`organization_id → organizations(id)`，`policy_version_id → pricing_policy_version(id)`（SET NULL 或 RESTRICT，推荐 NULL 保留老数据）。
- **快照明细/费用**：`snapshot_id → prescription_finance_snapshot(prescription_id)`（ON DELETE CASCADE，快照删除则明细随之；快照为财务事实源不应被级联删业务处方，此处 CASCADE 仅限快照本体删除场景）。
- **事件**：`snapshot_id → prescription_finance_snapshot(prescription_id)`（CASCADE）。
- **调整单**：`snapshot_id → prescription_finance_snapshot(prescription_id)`（SET NULL），`prescription_id → prescriptions(id)`（SET NULL），`organization_id → organizations(id)`。
- **批次**：`organization_id → organizations(id)`。
- **批次行**：`batch_id → settlement_batch(id)`（CASCADE），`snapshot_id → prescription_finance_snapshot(prescription_id)`（RESTRICT，防止财务快照被批次引用期间删除）。
- **操作日志**：`organization_id/operator_id` 均可为 NULL（企业级操作 / 系统）。
- 全部 FK `ON DELETE` 依据财务事实源原则：**业务主表（prescriptions/organizations）使用 RESTRICT 保护**；快照子表对快照头使用 CASCADE（随快照清理）。

---

## 5. CHECK 约束

| 表 | 约束 |
|---|---|
| `pricing_policy_version` | `CHECK (patient_price_multiplier >= 0)`（非负约定，不设上限） |
| `prescription_finance_snapshot` | `CHECK (margin = patient_total - org_total)`；`CHECK (patient_total = drug_patient_total + fee_patient_total)`；`CHECK (org_total = drug_org_total + fee_org_total)`；`CHECK (margin_flag IN ('POSITIVE','NEGATIVE','ZERO'))`；`CHECK (status IN ('ACTIVE','VOID_REQUESTED','VOIDED','PARTIALLY_VOIDED'))`；`CHECK (data_quality_level IN ('FULL','PARTIAL','BACKFILL_ESTIMATED'))` |
| `prescription_finance_snapshot_item` | `CHECK (price_source_type IN ('enterprise_default','organization_override','special_contract') OR price_source_type IS NULL)`；`CHECK (patient_amount >= 0 OR ... )`（金额允许符号场景见设计；药品金额一般 >=0，保留设计宽松） |
| `prescription_finance_snapshot_fee` | `CHECK (fee_type IN ('processing_fee','express_fee','discount','coupon','other_service_fee'))` |
| `finance_adjustment` | `CHECK (type IN ('void_full','void_partial','refund','price_correction','settlement_writeoff','margin_writeoff'))`；`CHECK (status IN ('pending','approved','rejected','cancelled'))`；`CHECK (adjustment_no ~ '^ADJ[0-9]{14}$')` |
| `settlement_batch` | `CHECK (scope IN ('enterprise_settlement','patient_billing'))`；`CHECK (status IN ('draft','locked','settled','reconciled'))`；`CHECK (period_month ~ '^[0-9]{4}-[0-9]{2}$')` |
| `finance_operation_log` | （一般不设，靠应用枚举） |

> 金额字段不加「非负」硬约束（V3.1.1 允许多线差异、负毛差、带符号 delta），仅在语义需要处做符号约束。

---

## 6. Trigger 设计（不可变保护，逐表 allowlist —— B4 落地）

原则：**每张表一个 `BEFORE UPDATE` Trigger，只放行白名单列，其余列 `NEW<>OLD` 即 `RAISE EXCEPTION`**。实现用单函数按表传参，函数内比对固定列集合。

| 表 | 放行列（allowlist） | 禁止（RAISE） |
|---|---|---|
| `prescription_finance_snapshot` | `status`、`data_quality_level` | 一切 numeric 金额列 + 其它列 |
| `prescription_finance_snapshot_item` | （无） | `unit_price`、`amount`、`single_dose_g`、`doses`、`price_source_*`、`pricing_rule_snapshot` 及全部金额/数量列 |
| `prescription_finance_snapshot_fee` | （无） | 全部费用金额列（patient_amount/org_amount/unit_*_price/quantity） |
| `finance_adjustment` | `status`、`approved_by/approved_at`、`rejected_by/rejected_at/reject_reason`、`cancelled_by/cancelled_at` | `patient_delta`、`org_delta`、`type`、`adjustment_no` 及全部金额/关键列 |
| `settlement_batch_items` | （none；或 draft 期非金额字段，见实现注） | 全部金额列（snapshot/adjustment/final_amount_*） |

> **实现注（批次行）**：批次行金额**写入即固化**（推荐直接禁改所有金额列）；若确有 draft 期非金额字段（如备注）需可改，则仅将备注类字段加入该表 allowlist，金额列永禁。可由批次的 `locked` 状态在应用层控制「不再增删行」，DDL 层保证「已写入金额不可改」。

**调整单审批不被误伤**：`finance_adjustment` 的 Trigger **必须单独**以「status + 审批字段」为 allowlist（不能套用快照的「仅 status/data_quality」白名单），从而放行 `pending→approved` 及审批字段写入，同时拦截 `patient_delta/org_delta/type` 的修改。

**Trigger 幂等**：`CREATE OR REPLACE FUNCTION finance_immutable_guard() RETURNS trigger ...`，各表 `DROP TRIGGER IF EXISTS ... ; CREATE TRIGGER ...`。函数内对「允许改」列比对 NEW/OLD，白名单外有变更则 `RAISE EXCEPTION 'immutable column: %', col`。

**B2 并发状态机不在 DB 层强制**（由应用条件更新 + 单事务实现），但可在快照头 `status` 的 Trigger 中加「同事务须写入事件」的软约束建议（不强校验，避免与业务路径耦合过深）。

---

## 7. Index 设计（300 家 × 百万处方规模）

**快照头**
- `idx_snapshot_org_frozen ON prescription_finance_snapshot(organization_id, frozen_at)` —— 机构级时间范围（批次生成、统计主路径）。
- `idx_snapshot_status ON (status)`（配合列过滤）。

**快照明细 / 费用**
- `PRIMARY KEY(snapshot_id, seq)` 已覆盖「按快照取明细」；「按药品回溯」`idx_item_drug(snapshot_id, drug_id)` 或 `(drug_id, snapshot_id)`（对账/药耗）按需补。

**事件 / 调整**
- `idx_event_snapshot ON finance_snapshot_event(snapshot_id, created_at)`（状态机审计）。
- `idx_adjustment_status ON finance_adjustment(snapshot_id, status)`（净额聚合 / 批次调整过滤）。

**批次**
- `idx_batch_items_batch ON settlement_batch_items(batch_id, snapshot_id)`（复合 PK 已含）。
- `idx_batch_items_snapshot ON settlement_batch_items(snapshot_id)`（反向：某处方出现在哪些批次）—— 审查报告 C4 补。

**操作日志**
- `idx_operation_log_created ON finance_operation_log(created_at)`；`(organization_id, created_at)`。

**pricing_policy_version**
- `idx_policy_org_eff ON pricing_policy_version(organization_id, effective_from)`（取「≤ 接诊时刻」最近版本）。

> **分区建议（迁移后续）**：对高增长表 `_item / _fee / finance_snapshot_event / finance_operation_log` 按 `frozen_at/created_at` **月分区**（而非按 org，避免企业 ROOT 跨机构查询退化为全分区扫描）。分区迁移作为 `021` 之后的独立阶段，非首发必须。

---

## 8. RLS 考虑（多租户隔离）

沿用既有 RLS 机制（`rls_is_root()` / `rls_effective_org()`，`SET LOCAL app.org_id`；`organization_id` 为 NOT NULL 的表策略与 visits/prescriptions 一致）。

- **启用 FORCE RLS 的表**：`prescription_finance_snapshot` / `_item` / `_fee` / `finance_adjustment` / `settlement_batch` / `settlement_batch_items` / `finance_operation_log` / `pricing_policy_version` 中**带 `organization_id` 的表**：
  - SELECT：`rls_is_root() OR organization_id = rls_effective_org()`
  - INSERT/UPDATE/DELETE：`rls_is_root() OR organization_id = rls_effective_org()`
- **豁免 / 不开 FORCE**：`finance_snapshot_event`（其 `organization_id` 继自快照，无独立 org 列；靠父表快照 join，或冗余一个 org 列后纳入，按成本决定）。
- **企业 ROOT 旁路**：企业 admin（app.org_id='ROOT'）跨机构只读报表；财务口径仍以快照+调整为源。RESTRICT 型 FK（如 batches 引用快照）在 ROOT 写接口下调账仍受用户鉴权约束。
- **迁移注意**：建表后 `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`；策略名唯一、幂等（`DROP POLICY IF EXISTS ... CREATE POLICY`）。

---

## 9. 历史数据回填顺序

原则：**先 DDL（014–017），再回填，再启约束/触发**（避免 BACKFILL 估算老数据批量触雷）；回填在后台脚本分批（LIMIT 500 + 断点续跑），与现有 `migrate.ts` 退出后执行。

顺序：
1. **014 建表** -> **015 RLS** -> **017 索引**（先有结构快查）。
2. **016 Trigger**：可先以「宽松/仅日志模式」创建（或不建），待回填后切「严格 RAISE」；或按 016 先建但与回填隔离（推荐：回填期间 Trigger 以 `IF config` 放行存量、DB 约束后期校验）。
3. **018 Sequence**（已按冻结设计修订）：`018` 仅补 `adjustment_no` 序列/函数 + `018b` 使 `_item.quantity/unit` 可空。
   > ⚠️ **修订**：原方案「插入一条全局初始 `pricing_policy_version`（effective_from=很早起）」**已否决**——为历史处方伪造早期计价版本属语义造假且污染计价解析，改为**不可解析则 `policy_version_id=NULL + pricing_rule_snapshot={unknown} + BACKFILL_ESTIMATED`**。详见 `docs/018_财务快照回填实施完成记录.md`。
4. **回填存量 `prescriptions(status='completed')`**：
   a. 生成 `prescription_finance_snapshot`（头）→ `_item`（药品）→ `_fee`（费用，老数据 `note='backfill: patient=org'`）；
   b. `Σ(item)+Σ(fee)=头` 应用层校验；`data_quality_level=BACKFILL_ESTIMATED`；
   c. 价格来源反推 `price_source_type/id`，无法反推置 NULL + `pricing_rule_snapshot={unknown}`；
   d. 断点续跑，每批 `BEGIN…COMMIT`。
5. **审计**：回填写 `finance_operation_log`（operation_type=REBUILD/BACKFILL）。
6. **收尾**：启用严格 Trigger（`016` 生效）、启用 `Σ=头` DB 约束（补验）、抽样核对 `v_prescription_effective_finance`。
7. **视图 019** 最后启用（依赖数据齐备）。

---

## 10. Rollback 方案

由于财务快照是**新增表/列**、非破坏（除 `data_quality_level` 更名），回滚以「**可回退非破坏**」为原则：

| 步骤 | 回滚动作 |
|---|---|
| 已应用 014–017、019 | `DROP TABLE` 仅财务新表 + `DROP VIEW` + `DROP INDEX`（不影响既有 `prescriptions/prescription_items` 等原业务表） |
| 已应用 018（占位版本/Sequence） | `DROP SEQUENCE` + `DELETE` 占位 `pricing_policy_version`（或保留，不破坏业务） |
| 已应用 020（`data_quality_level` 更名） | `ALTER TABLE ... RENAME COLUMN data_quality_level TO accuracy_level`（回原名）—— **需与应用发布同步，避免双名并存查询挂** |
| 回填脚本已跑部分 | 业务侧只需删除财务新表；原 `prescriptions/items` 未被改动，**无数据污染**；审计 `finance_operation_log` 随之删 |
| Trigger | `DROP TRIGGER IF EXISTS` 各表，恢复「无财务保护」（现状即无） |

**关键保障**：本模块**全程不改写既有业务表结构/金额**，回滚 = 删除新增对象即可恢复原状；财务数据丢失不波及原始处方数据（快照可再生自 prescriptions/prescription_items）。上线回滚窗口：若已启用 `data_quality_level` 更名且应用已切换，回滚需与发布回滚同窗执行。

---

## 附：与既有迁移的衔接
- 迁移脚本幂等（`IF NOT EXISTS` / `DROP ... IF EXISTS`），迁移用户具 `CREATE/FUNCTION/TRIGGER` 权限。
- 财务表统一加入 `RESTRICT/CASCADE` 语义见第 4 节；分区与索引优化作为 `021+` 后续阶段，首发以功能正确为先。
