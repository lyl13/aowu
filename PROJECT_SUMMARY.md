# 中药电子开方系统 · 项目速览

> 给接手者/上手者的一页式速览。完整细节见 `HANDOFF.md` / `DEPLOY.md` / `MTP_对接_提问清单.md` 与 `docs/`。
> 历史会话交接文档已归档至 `docs/_archive/`。

---

## 这是什么

一套**中医诊所开方 + 企业(药企/中台)管理**系统：

- 诊所医生日常：接诊开方（饮片）、理疗项目、历史/常用处方、患者档案、待生产代加工队列、统计
- 企业管理员后台：诊所管理、账号、药品目录、诊所结算价、加工配送配置、生产订单、**处方上传监控**、财务对账、操作日志
- 前端分「企业端」与「诊所端」两套界面，登录后按账号角色（`enterprise_admin` / `clinic_admin` / `doctor` / `assistant`）分流

## 技术栈

| 层 | 技术 |
|---|---|
| 后端 | TypeScript + Fastify 5 + PostgreSQL（`postgres` 库），Node ≥ 22 |
| 前端 | 单文件 `download-package/index.html`（内联 JS/CSS，已对接后端 `/api/*`） |
| 部署 | nginx 反代 + HTTPS，域名 `qindiyuan.com`（方案已定稿，见 `DEPLOY.md`） |
| 数据库 | PostgreSQL 17（Docker），库 `herbal_clinic`，用户 `herbal` |

## 目录与文档索引

```
backend/                后端（src/ 源码、migrations/ 迁移、tests/ 单测）
download-package/       前端单文件（index.html + assets）
docs/                   当前有效文档（见下）
docs/_archive/          历史归档（会话交接 / 财务早期设计，仅作上下文参考）
```

| 文档 | 用途 |
|---|---|
| `HANDOFF.md` | 开发交接主文档：总体进展、已完成修复、下一步优先事项 |
| `DEPLOY.md` | 云部署手册（nginx + HTTPS + 备份 + 数据清理 checklist） |
| `MTP_对接_提问清单.md` | 中台对接待确认问题清单 |
| `已确认需求实施说明_V1.0.md` | 上线前需求改造与妙应对接说明 |
| `backend/README.md` | 后端运行、迁移、接口、独立测试库说明 |
| `docs/TRANSACTION_L1.md` | 请求级事务提交/回滚行为规范 |
| `docs/ERROR_CODES.md` | 统一错误码手册 |
| `docs/ARCHITECTURE_REVIEW_V2.md` | 架构二次核验报告（当前有效） |
| `docs/上线前审计_第二轮.md` | 上线前审计（S/H 级待办清单） |
| `docs/014-016_财务快照安全模块完成记录.md` / `docs/018_财务快照回填实施完成记录.md` | 财务快照模块实施记录 |
| `docs/处方财务快照系统设计_V3.1.1.md` | 财务快照最终设计基线 |
| `docs/财务快照模块_Migration实施方案.md` | 财务表迁移实施参考 |

## 后端命令（在 backend/）

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发热重载（tsx watch） |
| `npm run typecheck` / `build` / `test` | 类型检查 / 构建 / vitest 单测 |
| `npm run db:migrate` / `db:seed` | 运行迁移（001~020+）/ 灌演示数据 |
| `npm start` | 启动生产构建（`node dist/src/server.js`） |
| `npm run retention:run` | 三年数据匿名化命令 |

> 演示账号：`demo/clinic`、`enterprise`，密码 `ChangeMe123!`（**上线前必须清理**）。

## 后端开发说明

- 前端 `download-package/index.html` 已对接后端 API（登录/患者/历史处方/常用处方/理疗/药品价格/统计/诊所设置/成员管理/企业后台均走 `/api/*`）；仅少量 localStorage 作缓存/离线兜底（非功能缺口）。
- 后端运行、迁移、接口列表与独立测试库 `herbal_clinic_test` 的使用见 `backend/README.md`。

## 已完成的核心能力

- **认证会话**：Argon2、JWT、Cookie（HttpOnly + SameSite=Strict）、首登强制改密、改密即失效（`token_version`）、服务端会话吊销/强制下线、登录限流、CSRF 双提交校验、安全响应头 + CSP + HSTS。
- **登录锁定**：连续失败 5 次锁 15 分钟（`users.failed_attempts`/`locked_until`）。
- **多诊所隔离（RLS）**：所有业务表 `FORCE ROW LEVEL SECURITY`，企业 ROOT 旁路、诊所本机构读写、未设上下文 fail-closed；请求级事务 `SET LOCAL app.org_id`。
- **审计完整性（020）**：`audit_logs` 的 UPDATE/DELETE 收紧为仅 ROOT（`rls_is_root()`），诊所账号不得改/删审计行；保留 ROOT 维护/测试清理逃生口。验证脚本 `backend/scripts/verify-audit-rls.ts`。
- **服务端细粒度鉴权**：`requirePermission()`——按 `users.permissions` 强制校验（开方/患者档案/历史处方/理疗/统计等模块）。
- **业务闭环**：完成接诊（多张处方 + 幂等）、服务端重算金额、处方作废、常用方、药品价格、代加工状态机、财务、统计、审计。
- **财务快照（014–020）**：9 张基表 + RLS + 不可变 Trigger（016）+ 索引（017）+ 历史回填（018）+ 只读视图 `v_prescription_effective_finance`（019）+ 完成接诊实时生成快照 service（020）。
  - 快照在 `POST /visits/complete` 事务内原子生成，金额一律经 `finance-rounding` 单源舍入。
  - 计价唯一来源 `pricing_policy_version`（机构两步查询，不再读 `app_settings`）；`quantity/unit` 冻结、fee seq 固定。
  - 视图/查询基于 ROOT 或机构 RLS context（裸查 FORCE 表返回 0 行）。
- **企业端「处方上传」看板**：`GET /enterprise/upload-stats`——今日上传/成功/失败 + 失败原因 + 按诊所。

## 架构评审 + 修复记录

> 关键修复（D1 笛卡尔积、L4 冷静期后台任务、L1 事务收尾）的完成记录与验证均在 `HANDOFF.md` 中有详情。完整问题单与剩余项见 `docs/上线前审计_第二轮.md`。

### ⏳ 生产前必修
- **P2**：`enterprise_admin` 为全权 ROOT 旁路，需收权/二次确认。
- **P4/P5**：nginx `X-Forwarded-For` 真实 IP 加固；上线前清理 `ChangeMe123!`/`admin` 演示账号。
- **S1/S2/S5**：单进程 10 连接池 + 请求级长事务，50 家规模下为主要扩展瓶颈，需多实例改造。

## 待办 / 边界（需外部或你决策）

| 事项 | 阻点 |
|---|---|
| **云部署执行** | 服务器操作（装环境→配 `.env`→nginx+HTTPS→清演示数据→换强 JWT_SECRET），需在你的服务器上做 |
| **中台真实对接** | 等中台方给签名/接口/凭证（见 `MTP_对接_提问清单.md`），硬阻塞 |
| **运行时完整走查** | 手动 `npm start` 后浏览器过一遍全流程（代码层已全验证通过） |
| **独立测试库集成测试** | `draft-org-validation.test.ts` 等集成用例需本机配置 `.env.test` + 建 `herbal_clinic_test` 库后才跑通（见 `backend/README.md`） |
| 刷新令牌 / 设备会话 | 目前仅 access token，无 refresh / 多设备会话管理 |
| 对象存储 / 证照 | Logo、证照目前只存 URL，未接对象存储 |

## git 状态

- 主分支 `main`，远端 `https://github.com/lyl13/-.git`，git 走代理 `127.0.0.1:7897`（直连 GitHub 不通）。代理/清理细节见 `docs/_archive/handoff/GIT_交接文档_2026-08-05.md`。
- 最近快照提交：`2896ec6 feat(finance): 019 财务快照只读视图 + 020 接诊实时生成财务快照 service`。
- ⚠️ 交付前需确认工作区是否有未提交改动；若有，建议按「audit_logs 加固」与「草稿校验」两组分别 commit，便于追溯/回滚。
