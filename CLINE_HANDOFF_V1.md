# Cline 交接文档 · 中药电子处方系统

> 交给 Cline / 后续 AI 助手继续工作的权威交接文档。
> **以实际代码为准**，不要轻信项目内旧文档（见「五、哪些旧内容过时/勿信」）。
> 目标：用最少改动，完成一个**安全、稳定、可让 1–2 家诊所试运行**的 V1。

---

## 〇、给 Cline 的读取顺序

1. **本文档**（当前 V1 目标、已完成、待办、陷阱）。
2. `PROJECT_SUMMARY.md`（一页式概览 + 文档索引）。
3. `ARCHITECTURE_OVERVIEW.md`（架构总览 + 「哪些 docs 过时」对照）。
4. 需要动手时，直接读 `backend/src/` 相关源文件为准。
5. `docs/_archive/` 下的是历史/设计，**仅作上下文参考，别据此改代码**。

> ⚠️ 文档与代码冲突时，**以 `backend/src/` 与 `backend/migrations/` 实际代码为准**。

---

## 一、项目是什么

一套**中医诊所开方 + 企业（药企/代煎中台）管理**系统：
- **诊所端**（web）：接诊开方（饮片）、理疗、患者档案、历史/常用处方、草稿、待生产队列、统计、打印、操作日志。
- **企业端**（web）：诊所/账号管理、药品目录与结算价、诊所患者售价、生产订单、处方上传监控、财务对账、操作日志。
- 技术栈：**TypeScript + Fastify 5 + PostgreSQL（RLS 多租户）+ zod**；前端为单文件 `download-package/index.html`（内联 JS/CSS）+ DOMPurify；Node ≥22；nginx 反代 + HTTPS 部署。

---

## 二、V1 范围（已获用户确认）

**范围内**
- 云端部署，PostgreSQL 多租户，**诊所间数据完全隔离**。
- 简单接诊（一次接诊多张处方）、患者管理、草稿、多处方、常用方、历史处方。
- 代加工：**冷静期 → 待提交列表 → 诊所人工确认**。
- **非代加工处方**：存云端，但**企业端不可见、不上传中台、不进生产订单、不参与对账**。
- 收费只记录应收/实收/未付/已付；不做退款/余额/优惠券/完整支付。
- 药品目录、单位、小数精度由**企业维护**（医生不能改单位）；企业改结算价、诊所设患者售价；完成处方生成**不可修改财务快照**。
- 诊所管理员全权限；医生/助理权限由诊所管理员配置且**后端强制校验**。
- 企业只能看代加工履约信息 + 企业结算金额；**不能看**非代加工处方、病历、诊所售价、利润。

**范围外（暂不开发）**
- 妙应自动提交/自动重试（**V1 关闭**，只保留接口代码与字段，提交走人工交接）。
- 患者端、会员余额、优惠券、完整退款审批、售后工单、物流追踪、企业库存、多企业/多生产中心。

---

## 三、第一批已完成的安全整改（commit `faf33e8`）

| 项 | 改动 |
|---|---|
| DOMPurify 生产 404 | `purify.min.js` 复制到 `download-package/assets/`，引用改为 `./assets/purify.min.js` |
| 清除默认密码 | 前端 `value="ChangeMe123!"` 移除；后端 seed 用 `SEED_DEMO_PASSWORD` 注入 |
| 订单写权限 | `processing-orders` 的 `action` / `contact-enterprise` 加 `requireRole('clinic_admin','doctor')` |
| 商品同步权限 | `miaoying catalog/sync` 加 `requireRole('enterprise_admin')` |
| 上传加固 | 魔数真实类型校验 + 大小限制 + 按机构隔离存储 + 鉴权读取（跨机构 403、路径穿越防护）；移除公开静态托管 |
| 关妙应自动提交 | submit 改为"先测试"占位（不再外呼），置 `submitted`、保留 `external_order_no` 等字段 |
| 独立测试库 | 生成 `backend/.env.test`（gitignored，指向 `herbal_clinic_test`）；vitest 强制加载 `.env.test` |

---

## 四、第二批已完成的安全与业务整改（本次 commit）

### 新增迁移：`028_handover_and_finance_void.sql`

1. `processing_orders.status` CHECK 扩展：新增 `pending_handover` / `handover_completed`
2. `processing_orders` 新增 `handover_at timestamptz` / `handover_note text` 字段
3. `v_prescription_effective_finance` 视图增加 `WHERE s.status != 'VOIDED'`（排除已作废快照）

### 状态普查结果

```
SELECT status, COUNT(*) FROM processing_orders GROUP BY status;
→ 0 条记录（空库，无历史数据处理需求）
```

### 状态转换表（V1）

| 当前状态 | 可执行操作 | 目标状态 |
|---|---|---|
| `cooling` | submit | `pending_handover` |
| `cooling` | suspend | `suspended_final` |
| `cooling` | cancel | `cancelled` |
| `awaiting_confirmation` | submit | `pending_handover` |
| `awaiting_confirmation` | suspend | `suspended` / `suspended_final` |
| `awaiting_confirmation` | cancel | `cancelled` |
| `suspended` | submit | `pending_handover` |
| `suspended` | cancel | `cancelled` |
| `suspended_final` | submit | `pending_handover` |
| `suspended_final` | cancel | `cancelled` |
| `submission_failed` | submit | `pending_handover` |
| `submission_failed` | cancel | `cancelled` |
| `pending_handover` | mark_handover_done | `handover_completed` |
| `pending_handover` | cancel | `cancelled` |
| `handover_completed` | — | 终态 |
| `submitted` | — | V1 不可达，保留兼容历史数据 |
| `cancelled` | — | 终态 |

**V1 关键约定**：
- `submit` 动作**所有来源状态**统一进入 `pending_handover`（人工交接），不进入 `submitted`
- 进入 `pending_handover` 时记录事件 `handover_requested`
- 进入 `handover_completed` 时记录事件 `handover_completed`
- 不生成虚假 `external_order_no` / `miaoying_response_code` / `miaoying_response_message`

### 权限矩阵（生产订单模块）

| 角色 | GET 列表 | POST action | POST contact-enterprise |
|---|---|---|---|
| `clinic_admin` | ✅ 默认放行 | ✅ 默认放行 | ✅ 默认放行 |
| `doctor`（permissions.生产订单.view=true） | ✅ | — | — |
| `doctor`（permissions.生产订单.edit=true） | ✅ | ✅ | ✅ |
| `doctor`（无生产订单权限） | ❌ 403 | ❌ 403 | ❌ 403 |
| `assistant`（permissions.生产订单.view=true） | ✅ | — | — |
| `assistant`（permissions.生产订单.edit=true） | ✅ | ✅ | ✅ |
| `assistant`（无生产订单权限） | ❌ 403 | ❌ 403 | ❌ 403 |

### 财务口径对齐

| 问题 | 修复 |
|---|---|
| `finance/monthly` 使用 `processing_type <> 'none'` | 改为履约白名单（7种代加工类型），排除 `none`/`dispense_only`/`prescription_only` |
| `v_prescription_effective_finance` 含 VOIDED 快照 | 视图内增加 `WHERE s.status != 'VOIDED'` |
| 作废处方不联动快照状态 | void handler 内更新 `prescription_finance_snapshot.status = 'VOIDED'` + 写入 `finance_snapshot_event` |
| `data_quality_level` 被误改为 VOIDED | **不修改** `data_quality_level`，仅改 `status` 列 |
| 快照金额被修改 | 016 触发器禁止修改金额列，void 只改 status |
| 作废事件 from_status 写死 | 动态读取当前快照 status 作为 from_status |
| 已 VOIDED 重复作废 | 先检查 `snapshot.status !== 'VOIDED'`，幂等跳过 |

### 涉及文件

| 文件 | 改动 |
|---|---|
| `backend/migrations/028_handover_and_finance_void.sql` | **新增**：CHECK 扩展 + 字段 + 视图更新 |
| `backend/src/services/processing-state.ts` | 类型扩展 + `mark_handover_done` 转换逻辑 |
| `backend/src/routes/processing-orders.ts` | 权限改为 `requirePermission` + submit→pending_handover + mark_handover_done |
| `backend/src/routes/prescriptions.ts` | void 联动快照 status + 事件（事务内原子） |
| `backend/src/routes/enterprise.ts` | `finance/monthly` 履约白名单替换 `<> 'none'` |
| `backend/tests/processing-state.test.ts` | 从 3 项扩展至 13 项（含全部新转换路径） |
| `backend/tests/integration-security.test.ts` | **新增**：20 项安全集成测试 |

### 验证结果

```
npm run typecheck  ✅
npm run build      ✅
npx vitest run     ✅  9 files / 110 tests all passed
```

### 20 项集成测试明细

| 编号 | 类别 | 测试内容 |
|---|---|---|
| IT-01~04 | 订单权限 | 源码级验证 `requirePermission('生产订单')` 在路由正确使用 |
| IT-05~06 | 妙应状态 | 纯函数验证 submit→pending_handover / mark_handover_done→handover_completed |
| IT-07~13 | 上传安全 | 路由级验证 401/403/404/413/415/路径穿越 |
| IT-14~17 | 作废财务 | 数据库级验证 CHECK约束/VOIDED/016触发器/视图过滤 |
| IT-18~20 | 非履约过滤 | 白名单验证 none/dispense_only/prescription_only 不入对账 |

### ⚠️ 前端待确认

前端 `download-package/index.html` 的「成员管理 - 权限配置」表单中需要包含 **「生产订单」** 权限项。后端 `requirePermission` 已使用中文 key `'生产订单'`，前端 `permissions` JSONB 写入与权限网格渲染需保持一致。如当前前端权限列表不含此项，请在 `applyNavigationPermissions()` / 权限 grid 渲染代码中补充。

---

## 五、哪些旧内容过时/勿信 ⚠️

| 文件 | 结论 |
|---|---|
| `docs/ARCHITECTURE_REVIEW_V2.md`、`docs/上线前审计_第二轮.md` | **部分过时**。S1（财务实时重算）、中台"占位/503" 是旧代码状态，现已修复/已真实实现。**S3（中台回调/对账扫描缺失）仍未做**（V1 不启用妙应，可搁置）。 |
| `docs/TRANSACTION_L1.md`、`docs/ERROR_CODES.md` | 仍适用。 |
| `docs/处方财务快照系统设计_V3.1.1.md` | 设计基线，仍适用。 |
| `docs/_archive/**` | 历史归档，仅参考。 |
| `backend/README.md` | 已基本同步，仍有少量历史措辞；以代码为准。 |


---

## 六、第三批已完成 — 前端收口（本次 commit）

### 前端改动

1. **权限网格**：`hasProcessingPermission()` / `applyNavigationPermissions()` — 控制菜单与顶栏入口显隐。`clinic_admin` 默认全权；`doctor`/`assistant` 按 `permissions['生产订单']` JSONB 的 view/edit 字段。

2. **状态映射**：`processingStatusLabel` 含 `pending_handover: '待人工交接'`、`handover_completed: '已人工交接'`，不显示「妙应提交成功」。

3. **UI 文案**：弹窗按钮「确认提交生产」→「转入人工交接」，新增「标记已人工交接」按钮。

4. **人工交接流程**：`markHandoverDoneButton` 调用 `POST /api/processing-orders/:id/action` 传 `{action:'mark_handover_done'}`，不生成妙应字段。

5. **企业端兼容**：`pending_handover` / `handover_completed` 在企业端生产订单列表正常显示，不计入妙应上传统计。

### 新增文件

| 文件 | 用途 |
|---|---|
| `download-package/js/handover.js` | 前端权限、状态映射、标记人工交接按钮逻辑 |

### 人工冒烟清单（8项）

1. 管理员给医生授予生产订单查看/编辑权限
2. 未授权账号看不到「待生产处方」菜单
3. 只读账号没有操作按钮（后端 enforce 403）
4. 订单转入人工交接（submit → `pending_handover`）
5. 标记为已人工交接（`mark_handover_done` → `handover_completed`）
6. 页面刷新后状态保持
7. 页面不出现「妙应提交成功」
8. 新状态筛选和排序正常

### 验证结果

```
npm run typecheck  ✅
npm run build      ✅
npx vitest run     ✅  9 files / 110 tests all passed
```

---

## 七、剩余风险和待办

| 项 | 风险 | 状态 |
|---|---|---|
| 前端 `permissionModules` 缺少「生产订单」 | 诊所管理员无法为医生/助理配置此权限 | ⚠️ 需前端补充 |
| 028 迁移需在目标数据库运行 `npm run db:migrate` | 新 CHECK 与视图不生效 | 部署时必须执行 |
| 上传魔数测试（IT-12）在 vitest inject 中受限 | 需真实 HTTP multipart 测试 | 生产部署前手动验证 |
| 测试库 `herbal_clinic_test` 需单独应用 028 迁移 | IT-14 测试在当前测试库可能读不到迁移后的视图 | 运行 `DATABASE_URL=... npm run db:migrate` |
| V1 不启用妙应真实外呼 | 如未来启用，需新增 `submit_miaoying` 动作 | 设计已预留，代码无改动 |

---

## 七、验证命令（backend/ 下）

```bash
npm install
npm run db:migrate            # 应用 001~028
npm run typecheck
npm run build
npx vitest run                # 9 files / 110 tests
```

---

## 八、关键代码位置速查

| 关注点 | 文件 |
|---|---|
| 路由入口/中间件/安全头/后台任务 | `backend/src/server.ts` |
| 鉴权/权限 | `backend/src/auth.ts`（authenticate / requireRole / requirePermission） |
| 状态机（含人工交接） | `backend/src/services/processing-state.ts` |
| 财务快照生成/舍入/对账 | `backend/src/services/finance-*.ts`、`backend/src/routes/visits.ts`、`backend/src/routes/enterprise.ts` |
| 订单/人工交接 | `backend/src/routes/processing-orders.ts` |
| 作废联动快照 | `backend/src/routes/prescriptions.ts` POST `/:id/void` |
| 上传（按机构隔离） | `backend/src/routes/uploads.ts` |
| 脱敏 | `backend/src/services/desensitize.ts` |
| 配置 | `backend/src/config.ts` |
| 前端 | `download-package/index.html`（单文件） |
| 迁移 | `backend/migrations/001~028` |