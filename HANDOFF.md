# 中药电子开方系统 · 开发交接文档

> 用途：防止对话 context 溢出，重开新会话先读本文件即可接续。
> 一页式概览见 `PROJECT_SUMMARY.md`；历史会话交接已归档至 `docs/_archive/handoff/`。
> 目录：后端 `backend/`，前端 `download-package/`，文档 `docs/`。

---

## 一、项目概览

- **后端**：`backend/` — TypeScript + Fastify 5 + PostgreSQL（`postgres` npm 包），Node ≥ 22。
- **前端**：`download-package/` — 纯静态 HTML 单文件 `index.html`（内联 JS/CSS）。**主体已对接后端 `/api/*`**（登录/患者/历史处方/常用处方/理疗/药品价格/统计/诊所设置/成员管理/企业后台）；仅少量 localStorage 作缓存或离线兜底保留。
- 端口：后端 3000；开发时前端用 5500（Live Server）；数据库 PostgreSQL 17（Docker，库 `herbal_clinic`、用户 `herbal`）。

后端脚本（`backend/package.json`）：

| 命令 | 作用 |
|---|---|
| `npm run dev` | `tsx watch src/server.ts`（开发热重载） |
| `npm run build` | `tsc -p tsconfig.json` + copy migrations |
| `npm start` | `node dist/src/server.js` |
| `npm run db:migrate` / `db:seed` | 迁移 / 灌演示数据 |
| `npm run typecheck` / `npm test` | 类型检查 / vitest |
| `npm run retention:run` | 三年数据匿名化 |

---

## 二、⚠️ 部署形态与待处理事项（按严重度）

部署已定 **方案 B（nginx 反代 + HTTPS）**，手册见 `DEPLOY.md`（已填域名 `qindiyuan.com`）。

- ✅ **`npm start` 路径**：已改为 `node dist/src/server.js`，勿重复改。
- ✅ **`migrate.ts`**：已用 `import.meta.url` 定位迁移目录，`build` 已复制 migrations 到 `dist/`。
- 🟡 **后端默认监听 `127.0.0.1`**（只对 nginx 开放）；`CORS_ORIGIN` 上线设正式域名。`trustProxy: true` 已开。
- 🟡 **前端 API 地址**：`index.html` 内联逻辑默认同源走 nginx 反代（本地用 `window.HP_API_BASE` 或端口探测覆盖）。
- 🟡 **对象存储 `/uploads`**：新增上传保存在 `UPLOAD_DIR`（默认 `backend/uploads`）并由后端 `/uploads` 托管。nginx 部署时需把 `/uploads/` 也反代到后端（或在 nginx 静态根下放置 upload 目录）。
- ✅ **后端具备单进程托管静态文件能力**：`SERVE_STATIC=true` 时由后端托管 `download-package` 并做 SPA 回退（默认走 nginx，故线上 `false`）。
- 🔴 **密钥与演示数据**：`config.ts` zod 强校验 `JWT_SECRET ≥ 32`、`DATABASE_URL` 必填。上线必须换强 `JWT_SECRET`、改库密码、清演示账号（`demo`/`clinic`/`enterprise`/`ChangeMe123!`），详见 `DEPLOY.md` 数据清理章节。
- 🆕 **新增环境变量**（均有默认，可缺省）：`REFRESH_TOKEN_MINUTES`（默认 10080=7天）、`UPLOAD_DIR` / `UPLOAD_MAX_MB`（默认 5）、`ALERT_WEBHOOK_URL`（可选告警 webhook）。

---

## 三、中台对接（现状）

- `MTP_对接_提问清单.md` 罗列了与"中药代煎/配送中台"对接的待确认项（签名/回调/字段映射/联调地址）。
- ✅ **`GET /api/prescriptions/:id/production-payload`** 已存在（生成提交中台的模拟 payload，未真正发送），前端 `viewProductionPayload` 按钮已对接。
- **剩余待办**（硬阻塞在中台侧）：真实提交方向 / 回调 / 签名 / 凭证仍等中台答复。`processing_orders.status` 状态机与回调落库属后续深度开发。
- 更完整的中台链路待办（幂等、回调验签、对账扫描）见 `docs/上线前审计_第二轮.md` 的 **S3**。

---

## 四、重新开始时的操作建议

1. 先读 `PROJECT_SUMMARY.md`（一页概览 + 文档索引）与本文件，再按需读 `DEPLOY.md`、`docs/上线前审计_第二轮.md`、`backend/src/services/pricing.ts`、`backend/src/services/finance-snapshot.ts`、`backend/src/routes/visits.ts` 确认现状。
2. `MTP_对接_提问清单.md`（中台）、`docs/TRANSACTION_L1.md`（事务规范）、`docs/ERROR_CODES.md`（错误码）。
3. 接手改动前，注意旧会话教训：**工具参数直接传最外层（平级）**，避免包进 `arguments` 字段；`github` 直连不通，git 走代理 `127.0.0.1:7897`。

---

## 五、关键决策与约定（勿随意回退）

| 项 | 约定 |
|---|---|
| **事务收尾（L1）** | 提交/回滚只看是否为异常，不看 HTTP 状态码。写接口首次写入后校验失败**必须 `throw`**（回滚），不可 `reply.4xx`（会误提交）。详见 `docs/TRANSACTION_L1.md`。 |
| **RLS 多租户** | 业务表 FORCE RLS；企业 `ROOT` 旁路全读写，诊所本机构读写，未设上下文 fail-closed（0 行）。请求级事务 `SET LOCAL app.org_id`。 |
| **审计完整性（020）** | `audit_logs` UPDATE/DELETE 仅 ROOT 可做；诊所不得改/删审计行。保留 ROOT 清理逃生口。 |
| **计价来源** | 最终计价唯一来源 `pricing_policy_version`（机构两步查询，禁 `OR`，禁读 `app_settings`）；金额经 `finance-rounding` 单源舍入；`quantity/unit` 冻结、fee seq 固定。 |
| **财务快照** | `POST /visits/complete` 事务内原子生成；财务表 FORCE RLS，验证/查询脚本须显式设 `app.org_id`，裸查返回 0 行。 |

---

## 六、已完成的核心能力（摘要）

- 认证：Argon2 + JWT + HttpOnly Cookie + CSRF + 首登强制改密 + 改密即失效 + 服务端会话吊销/强制下线 + 登录限流。
- 登录锁定：连败 5 次锁 15 分钟。
- 多诊所 RLS 隔离 + 请求级事务；`requirePermission()` 细粒度鉴权。
- 审计完整性收紧（020）；草稿 `patientId` 同机构校验。
- 业务闭环：完成接诊（多处方 + 幂等）、服务端重算金额、处方作废、常用方、药品价格、代加工状态机、统计、审计。
- 财务快照 014–020：9 张基表 + RLS + 不可变 Trigger + 索引 + 历史回填 + 只读视图 + 实时生成 service。
- 企业端「处方上传」看板（`/enterprise/upload-stats`）。
- **（新增，026）刷新令牌/多设备会话**：`sessions` 扩展 `refresh_token_hash`/`refresh_expires_at`；`POST /api/auth/refresh` 轮换；前端 401 自动刷新重试。
- **（新增）对象存储**：`POST /api/uploads`（图片/PDF 白名单）+ `/uploads` 静态托管，供 Logo/证照。
- **（新增）多实例定时任务**：处理调度 + 清理任务用 DB advisory lock 互斥；每小时清理过期幂等/会话。
- **（新增）时区口径**：统计/月对账/审计日期过滤显式 `AT TIME ZONE 'Asia/Shanghai'`。
- **（新增）监控告警**：可选 `ALERT_WEBHOOK_URL` 推送关键事件。

详细修复记录（D1/L1/L4 等）与项目级总览见 `PROJECT_SUMMARY.md`；S/H 级剩余待办见 `docs/上线前审计_第二轮.md`。

---

## 七、下一步优先事项

| 项 | 阻点/状态 |
|---|---|
| **云部署执行** | 服务器操作（装环境→配 `.env`→nginx+HTTPS→备份→清演示数据→换强 JWT_SECRET），见 `DEPLOY.md` |
| **中台真实对接** | 等中台方给签名/接口/凭证，硬阻塞（`MTP_对接_提问清单.md`） |
| **P2** | enterprise_admin 全权 ROOT 旁路收权/二次确认 |
| **P4/P5** | 真实 IP 加固；清演示账号 |
| **S1/S2/S5** | 连接池/长事务/多实例扩展性改造 |
| **独立测试库集成测试** | 本机需配 `.env.test` + 建 `herbal_clinic_test` 库 |
| **运行时完整走查** | 手动 `npm start` 后浏览器全流程过一遍 |

---

## 八、当前环境/交接状态

- git：`main` 分支，远端 `https://github.com/lyl13/-.git`（origin），走代理。清理/git 细节见 `docs/_archive/handoff/GIT_交接文档_2026-08-05.md`。
- 数据库曾清空演示数据（`organizations=0`/`users=0`/`audit_logs=0`，仅留 `drugs=6` 基础目录），迁移 001~020+ 已应用。seed 可重灌演示。
- `.env` 存在且被 `.gitignore` 排除（未入库）。
- 后端服务未常驻；用 `npm run dev` 或 `npm start` 启动。
- ⚠️ 财务验证可能在库内留有 2 张测试快照，上线前按 `docs/018_财务快照回填实施完成记录.md §6` 请业务确认清理。
