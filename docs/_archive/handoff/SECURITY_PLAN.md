## 7. 当前进度

- [x] 安全审计与现状梳理（本文档）
- [x] 决策确认：D1（跨机构只读）、D2（药品目录按机构）、D3（permissions 启用）、D4（5次锁15分）、D5（服务端吊销/强制下线）——**全部已定**
- [x] **阶段 A：认证与会话安全**（A1 强制首登改密 + 改密即失效、A2 服务端吊销/强制下线）——**已完成，已实测验证**（完成详情见下方「阶段 A 交付记录」）
- [ ] 阶段 B：RLS 行级隔离（D1 已定：enterprise 只读跨机构）——**接下来做**
- [ ] 阶段 C：settings 结构化校验
- [ ] 阶段 D：登录锁定与限流（D4 已定：5次/15分）
- [ ] 阶段 E：permissions 细粒度鉴权（D3 已启用）
- [ ] 阶段 F：运维加固（部署时）

---

### 阶段 A 交付记录（2025 完成）

**改动文件**
- `backend/migrations/008_token_version_sessions.sql`（新增）：`users.token_version` + `sessions` 表。
- `backend/src/types/auth.ts`：`AuthUser` 加 `mustChangePassword`/`tokenVersion`；`AccessTokenPayload` 加 `ver`/`jti`。
- `backend/src/auth.ts`：`authenticate()` 增加 jti 会话吊销校验、`token_version` 比对（即失效）、首登强制改密白名单（`/auth/me`、`/auth/change-password`、`/auth/logout` 放行，其余 403 `FIRST_LOGIN_CHANGE_REQUIRED`）。
- `backend/src/routes/auth.ts`：`login` 每次签发新 `jti` 并登记 `sessions`；`change-password` 用事务 `token_version+1` + 吊销该用户全部会话；新增 `logout`、`POST /revoke`（强制下线，clinic_admin 限本机构、enterprise_admin 任意）。
- `backend/src/routes/enterprise.ts`：`PATCH /users/:id` 重置密码时事务性 `token_version+1` + 吊销该用户会话。
- `server.ts` / `fastify.d.ts`：无需改动（payload 类型经 `types/auth.ts` 扩展自动生效）。

**实测验收（种子账号 clinic/enterprise）**
- 首登不改密调业务接口 → 403 `FIRST_LOGIN_CHANGE_REQUIRED`；`/auth/me` 白名单 → 200。
- 改密成功后旧 token → 401（`token_version+1` 即失效）；重登新密码 → 200，`mustChangePassword=false`。
- `logout` 后旧 token → 401。
- 后台 `POST /revoke`（enterprise）强制下线 clinic 用户后，该用户活跃 token → 401。

**运行方式**：`cd backend; npm run typecheck; npm run build; npm run db:migrate`（需 postgres 已在跑）。

