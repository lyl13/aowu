# 错误代码系统（Error Code System）—— 接续文档

> 用途：跨 session 接续工作。新 session 先读本文件 + `backend/src/errors.ts` + 相关前端现状，再继续动工。
> ✅ 本系统已由后续 session 全部完成并验证通过（A 后端错误码标准化、B 前端友好化、C 最近错误可查看 + 文档）。完成详情见文末。

---

## 一、本次任务目标（已与用户确认，勿再重议）

用户要求做「错误代码系统」，要 **ABC 全做 + 代码规范化**：

- **A 后端错误码标准化**：错误响应结构统一 + 集中登记所有业务错误码（语义化短码）。
- **B 前端友好化展示**：`apiFetch` 透出 `code`，按错误码做友好提示。
- **C 反馈可查看**：出错能留存/回看（浏览器端「最近错误」记录面板 + 后端文档）。
- **代码规范化**：错误码集中管理、有手册。

### 已与用户确认的「错误响应结构」方案（写在后端统一输出）
```json
{ "error": "错误码", "code": "错误码", "message": "人话", "statusCode": 400, "details": "可选" }
```
`error`（旧字段，做兼容）+ `code`（规范化字段，推荐前端读）同时存在。

---

## 二、已完成的部分

### ✅ 已创建 `backend/src/errors.ts`（核心文件，已完成、逻辑自洽）
包含：
- `ErrorCodeEntry` 接口：`{ code, status, message, description }`
- `ERROR_CODES` 集中登记表（`as const satisfies Record<string, ErrorCodeEntry>`）：
  - 通用：`VALIDATION_ERROR / BAD_REQUEST / UNAUTHORIZED / LOGIN_FAILED / FIRST_LOGIN_CHANGE_REQUIRED / FORBIDDEN / NOT_FOUND / CONFLICT / DUPLICATE`
  - 业务：`RESOURCE_NOT_FOUND / ORDER_SUBMISSION_FAILED`
  - 5xx：`INTERNAL_ERROR`
- `ErrorResponse` 标准响应体接口
- `AppError` 业务异常基类：`throw new AppError('CODE', '自定义提示', details)`，status 由登记表决定
- `normalizeError(error)` 归一化入口（供 server.ts 错误处理器调用），按优先级：
  1. `AppError`（带语义化码）
  2. **Zod 校验错误**（结构化判断：带 `issues` 数组即视为校验失败，不用 `instanceof` 依赖 zod 类型）
  3. postgres 唯一键冲突 `23505` → `DUPLICATE`
  4. `@fastify/sensible` httpErrors（有 `statusCode`）→ 按 HTTP 状态映射通用错误码，保留路由给的 message
  5. 未知异常 → `INTERNAL_ERROR`（console.error）

### ✅ typecheck / build 状态
`backend/src/errors.ts` 与 `server.ts` 均已通过 `npm run typecheck`、`npm run build`（后续 session 验证）。

---

## 三、下一步待办（按序）

### 1. 把 `normalizeError` 接入 `server.ts` 的错误处理器（必做，否则新系统不生效）
当前 `backend/src/server.ts` 的 `setErrorHandler` 里 sign 有 Zod / 23505 / statusCode 的判断逻辑。要改成统一走 `normalizeError`：

```ts
import { normalizeError } from './errors.js';
// ...
app.setErrorHandler((error, _request, reply) => {
  const normalized = normalizeError(error);
  return reply.code(normalized.statusCode).send(normalized);
});
```
同时可顺手把 `server.ts` 顶部不再需要的 `import { ZodError }` 移除（若不再单独引用）。

### 2. （可选，增强规范化）在关键业务点改用 `AppError` 抛语义化码
设计上**不强求改全部 route**（避免改动面过大、规避工具 mangle 风险）。核心归一化已在 chokepoint 完成：所有经 `reply.notFound()` / `app.httpErrors.*` / Zod / DB 约束的错误都会自动归一化为统一结构 + 通用语义化码。
如需更精确的业务码，可在少量高价值处（如 auth 登录、forbidden、订单提交失败）用 `AppError` 或 `ERROR_CODES` 精确标记。

### 3. 前端 `download-package/index.html` 改造（B + C）
- ⚠️ **确认：页面用的是 `index.html` 内联脚本**（其中包含整套 `apiFetch` / `toast` / 业务逻辑），`assets/app.js` 是**未被页面加载的重复/陈旧副本**，已随后续「技术债清理」一并删除；本次主要改 `index.html`。
- **B**：改 `index.html` 里的 `apiFetch`，让它读取 `data.code`（回退 `data.error`），抛出的 Error 带 `{ code, httpStatus, message }`，并做「错误码→友好文案」映射。
- **C**：加一个轻量「最近错误」记录器（时间、endpoint、code、message），可从医生菜单/企业后台调出一个查看面板；记录到 `localStorage`（键如 `hp_recent_errors`），刷新不丢。

### 4. 写错误码手册 `docs/ERROR_CODES.md`
在 `backend/src/errors.ts` 里逐条 code 的描述基础上生成一份可读手册（UPPER_SNAKE 码 + HTTP 状态 + 中文提示 + 说明）。

### 5. 验证
- `cd backend && npm run typecheck && npm run build`
- 启动 server，实测：非法参数 → 400 `VALIDATION_ERROR`；不存在资源 → 404 `NOT_FOUND`（不再是无语义名字）；重复数据 → 409 `DUPLICATE`；未登录 → 401 `UNAUTHORIZED`；未知异常 → 500 `INTERNAL_ERROR`。

---

## 四、关键背景与坑

- 后端错误都流经 `server.ts` 唯一的 `setErrorHandler` → **chokepoint 归一化即可覆盖全部 route**，不需逐文件改。这是本设计的核心，务必别改崩 `server.ts` 的 `onResponse` RLS 收尾钩子（见 RLS_CONTINUATION_NOTE，别再动那段）。
- `@fastify/sensible` 的 `reply.notFound(msg)` / `app.httpErrors.x(msg)` 产生的错误**带 `statusCode` 但 name 是无语义的 HTTP 文本**，`normalizeError` 用 `statusCode` 映射通用码并保留 `message`。
- Zod error 判断用**结构化（带 issues 数组）**而非 `instanceof`，避免 errors.ts 强耦合 zod。
- ⚠️ **历史教训**：本 session 多次因工具参数被 mangle/截断导致失败。新 session 用编辑/搜索工具时，**参数要一次给全、别断行**；改用 tool 时若报「parameters invalid / string required」，说明是自身参数没给全，重发完整参数即可。
- 前端 `index.html` 是巨型单文件（CSS + 内联 JS），改 `apiFetch` / `toast` / 登录处时**用精确小段 `single_find_and_replace`**，别整文件重写（易破坏）。

---

## 五、待续的确切改动清单（速查）

| # | 文件 | 动作 | 状态 |
|---|------|------|------|
| 1 | `backend/src/errors.ts` | 新建：登记表 + AppError + normalizeError | ✅ 已建（待 typecheck） |
| 2 | `backend/src/server.ts` | `setErrorHandler` 改走 `normalizeError`；删多余 `ZodError` import；另加全局 `setNotFoundHandler` 统一 /api 未匹配路由为 `NOT_FOUND` | ✅ 已完成 |
| 3 | `download-package/index.html` | 改 `apiFetch`（读取 code + 友好映射）；加最近错误记录/查看面板（C） | ✅ 已完成（B+C） |
| 4 | `docs/ERROR_CODES.md` | 写错误码手册 | ✅ 已完成 |
| 5 | — | typecheck / build / 运行时验证 | ✅ 已验证 |

---

## 六、最终验证记录（本系统后续 session 完成）

- `cd backend && npm run typecheck`、`npm run build` 均通过。
- 新增单测 `backend/tests/errors.test.ts`（6 条）：AppError / Zod / 23505→`DUPLICATE` / httpErrors 按状态映射 / 401→`UNAUTHORIZED` / 未知异常→`INTERNAL_ERROR`。vitest 23/23 全绿。
- 运行时实测（本地 postgres + `npm run db:seed` 重建演示账号 demo/clinic/ChangeMe123!）：
  - 未登录 `/api/patients` → 401 `UNAUTHORIZED`
  - 登录凭据错误 → 401 `UNAUTHORIZED`
  - 去参 `{}`（Zod）→ 400 `VALIDATION_ERROR`（含 details）
  - 非法 JSON → 400 `BAD_REQUEST`
  - 合法 UUID 但不存在患者（`reply.notFound('患者不存在')`）→ 404 `NOT_FOUND`，message 保留「患者不存在」
  - 未注册路由 `/api/does-not-exist` → 404 `NOT_FOUND`（全局 setNotFoundHandler）
  - 速率限制 → 429（亦经归一化结构）
- 验证完已停止本地 server、清理 `server_out.log`/`server_err.log`。

## 七、遗留 / 下次可选

- ✅ ~~`download-package/index.html` 文件尾部在 ~676 行截断~~：**该问题已解决**。后续 session 已把文件补全为完整可运行的独立单元（含收尾 `</script>` + `</body></html>`，JS 语法校验通过）。并在此基础上完成了 index.html 技术债清理：移除尾部 `runtime-repair` / `ve-mgmt-restore` / `final-runtime-repair` 三个补丁脚本、`data-ve-mgmt` 兜底 HTML 残块，以及主脚本内仅供它们引用的孤儿备份行 `window.__nativeOpenManager=openManager;`；`openManager` 主体为自足的原生实现，管理页全部走各 `renderXxx` 函数动态生成。
- ✅ ~~`assets/app.js` 陈旧副本~~：**已删除**（未被页面加载，逻辑已全部内联在 `index.html`）。前端尚未全量对接后端 API（README 亦有此遗留）。
- 可选增强：auth 登录错误当前映射为通用 `UNAUTHORIZED`；如需更精确业务码，可在 auth 路由改用 `AppError('LOGIN_FAILED', …)`。
