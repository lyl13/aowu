# 中药电子开方后端（第一阶段）

这是现有前端原型的后端基础版本。当前重点是数据模型、诊所隔离、登录权限、患者档案、正式处方和代加工待处理队列。生产系统接口尚未启用。

## 已实现

- 多诊所数据隔离：所有诊所业务表均保存 `organization_id`，API 查询强制带当前诊所ID。
- 企业管理员创建诊所及其首个管理员。
- 诊所管理员新增、编辑、停用成员及重置临时密码。
- Argon2 密码哈希、JWT 登录、首次改密标志、登录限流。
- 患者搜索、详情、备注、疑似重复提醒、归档而非物理删除。
- 一次接诊创建多张处方；服务端依据药品患者单价重新计算金额。
- 已完成处方不可直接覆盖；作废会保留原因和审计记录。
- 常用方新增、编辑、调用数据和归档。
- 药品目录及诊所自定义患者单价。
- 代加工订单独立于医疗处方，支持冷静期、两次提醒、挂起、取消和提交失败。
- 已提交订单只允许记录“联系企业取消”，不直接显示取消成功。
- 操作日志和代加工状态事件日志。
- 生产接口未配置时，提交接口返回 `503` 且订单标记为“提交失败”，不会伪造提交成功。
- 草稿的 `patientId` 会做**同机构归属校验**：创建/更新草稿时，若传了 `patientId`，必须指向本机构的有效患者，否则返回 `400` 且不写入，杜绝把别家患者挂靠进本机构草稿。省略 `patientId` 保持原绑定、显式 `null` 清空绑定。

## 本地运行

需要 Node.js 22+、Docker Desktop（或本机 PostgreSQL 15+）。

```bash
cd backend
cp .env.example .env
docker compose up -d
npm install
npm run db:migrate
npm run db:seed
npm run dev
```

健康检查：`GET http://127.0.0.1:3000/health`

演示诊所登录信息（密码由环境变量 `SEED_DEMO_PASSWORD` 指定，需 ≥12 位）：

- 机构代码：`demo`
- 账号：`clinic`

企业管理员使用机构代码 `enterprise`、账号 `enterprise` 和同一个临时密码。第一次登录必须修改密码。正式部署前必须删除演示数据并移除种子账号。

> 安全：代码中没有任何硬编码的默认密码；演示密码纯由 `SEED_DEMO_PASSWORD` 注入。

## 测试（独立测试数据库）

集成测试使用**独立测试数据库 `herbal_clinic_test`**，不与开发库 `herbal_clinic` 混用，也不依赖 `ALLOW_INTEGRATION_TEST_DB` 绕过开关。

**首次准备测试库**（需要 PostgreSQL 超级用户）：
```sql
CREATE DATABASE herbal_clinic_test OWNER herbal;
```

将全部 migrations 应用到测试库（`DATABASE_URL` 指向测试库）：
```bash
cd backend
$env:DATABASE_URL="postgres://herbal:<密码>@127.0.0.1:5432/herbal_clinic_test"
npm run db:migrate
```

运行完整校验（typecheck + 测试）：
```bash
cd backend
$env:NODE_ENV="test"
$env:DATABASE_URL="postgres://herbal:<密码>@127.0.0.1:5432/herbal_clinic_test"
Remove-Item Env:ALLOW_INTEGRATION_TEST_DB -ErrorAction SilentlyContinue
npm run typecheck
npx vitest run
```

要点：
- 测试环境配置见 `backend/.env.test`（`NODE_ENV=test`、`DATABASE_URL` 指向 `herbal_clinic_test`；已由 `.gitignore` 排除，不入库）。
- 测试库安全守卫会校验 `NODE_ENV=test` **且**库名包含 `test`；若指向开发库会**在任何 INSERT 前直接拒绝**（套件失败），防止误连开发库。
- 测试内自行创建组织/用户/患者（按具体机构 `organization_id` 上下文，不依赖 ROOT 写 `patients`；`patients` 的 RLS insert/delete 不含 ROOT 放行属既有设计，未改动）。
- 测试结束后无 `draftorg_*`/`drfv_*`/`rootchk_*` 等临时数据残留，开发库不受影响。

## 主要接口

| 方法 | 地址 | 用途 |
|---|---|---|
| POST | `/api/auth/login` | 登录 |
| GET | `/api/auth/me` | 当前账号 |
| POST | `/api/auth/change-password` | 修改密码 |
| POST | `/api/organizations` | 企业创建诊所 |
| GET/PATCH | `/api/organizations/current` | 当前诊所资料与冷静期 |
| GET/POST/PATCH | `/api/members` | 诊所成员管理 |
| GET/POST/PATCH/DELETE | `/api/patients` | 患者档案 |
| POST | `/api/visits/complete` | 完成一次接诊及多张处方 |
| GET | `/api/prescriptions` | 按患者或日期查询历史处方 |
| GET | `/api/prescriptions/:id` | 处方详情及打印数据 |
| POST | `/api/prescriptions/:id/void` | 作废未提交生产的处方 |
| GET/PUT | `/api/catalog` | 药品及患者单价 |
| GET/POST/PUT/DELETE | `/api/formulas` | 常用方管理 |
| GET/POST/PUT/DELETE | `/api/treatments` | 治疗理疗项目管理 |
| GET | `/api/processing-orders` | 待处理代加工队列 |
| POST | `/api/processing-orders/:id/action` | 提交、挂起或取消代加工 |
| POST | `/api/processing-orders/:id/contact-enterprise` | 记录联系企业取消 |
| GET/PUT | `/api/settings/:key` | 打印、安全、流程等配置 |
| GET | `/api/audit-logs` | 查询操作日志 |
| GET | `/api/statistics/summary` | 按日期统计总览、医生、每日金额 |
| GET | `/api/statistics/daily/:date/prescriptions` | 查询某日处方详情 |

除登录和健康检查外，请求头需要：

```text
Authorization: Bearer <accessToken>
```

## 当前边界

- ✅ 已实现刷新令牌 + 会话吊销（`POST /api/auth/refresh`、服务端吊销/强制下线）。
- ✅ 已实现对象存储上传（`POST /api/uploads` + `/uploads` 静态托管，按机构隔离）。
- ✅ 已实现后台定时任务（冷静期推进 + 幂等/会话清理，均用 DB advisory lock 多实例互斥）。
- 治疗理疗项目、统计、成员管理等 API 已补齐，HTML 前端 `download-package/index.html` 已调用这些 API。
- 中台真实对接未启用：`SEED` / 提交仍处"先测试"占位，保留 `external_order_no`/`submission_attempts` 等对接字段。

## 上线前必须补齐

- HTTPS、密钥管理、数据库自动备份和恢复演练。
- 刷新令牌、会话撤销、管理员二次验证。
- 对象存储和证照访问权限。
- 数据导出、脱敏、保留期限和隐私授权流程。
- 独立定时任务与可靠消息队列。
- 生产接口签名、幂等键、失败重试和人工补偿后台。
- API 集成测试、权限越权测试、压力测试和安全审计。
