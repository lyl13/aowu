# 请求级事务行为规范（L1：事务收尾不依赖 HTTP 状态码）

> 本文件约定：**后端请求级事务的提交 / 回滚语义**，以及各业务场景下「应该 `throw` 触发回滚」还是「可以用 `reply.4xx` 直接返回」的判定标准。
> 关联实现：`backend/src/server.ts`（setErrorHandler 打 `request.txRollback` 标记 + onResponse 收尾）、`backend/src/services/db-scope.ts`（`requestDb`/`closeRequestDb`）。

---

## 一、核心语义

事务结果**只能**由以下两种方式决定，**绝不**依赖 HTTP 响应状态码：

| 情况 | 处理 | 事务结果 |
|---|---|---|
| handler / 业务执行**成功**走完并正常返回 | `onResponse` 未置位回滚标记 | **COMMIT（提交）** |
| 业务执行**抛出异常**并流经 `setErrorHandler` | 错误处理器首行 `request.txRollback = true` | **ROLLBACK（回滚）** |

判定机制（`server.ts`）：

```ts
app.setErrorHandler((error, request, reply) => {
  request.txRollback = true;          // 只有真正抛异常才置位
  const normalized = normalizeError(error);
  return reply.code(normalized.statusCode).send(normalized);
});

app.addHook('onResponse', async (request) => {
  const rollback = !!request.txRollback;   // 不再读 reply.statusCode
  await closeRequestDb(request, rollback);
});
```

> ⚠️ 代码层面禁止再通过 `reply.statusCode >= 400` 之类的判断来决定提交/回滚。事务收尾唯一依据是 `request.txRollback`（由错误处理器置位）。

---

## 二、必须 `throw`（触发回滚）的情况

凡**已经发生（或可能发生）部分写入**，后续又需要整体放弃这次请求的，**必须抛出异常**让整件事务回滚，绝不能用 `reply.4xx` 让前面的写入被提交。典型场景：

1. **多表写入中途校验失败，需整体回滚**
   - 例：`POST /visits/complete` 已插入 `visit`，随后发现某张处方含无效/停用药品 → `throw app.httpErrors.badRequest('处方中存在无效或已停用药品')`。
   - 此时若改用 `reply.badRequest(...)` 会导致 visit/部分处方被提交，产生脏数据。**必须 throw**。

2. **资源前置依赖缺失，但当前请求已携带写意图**
   - 例：`POST /visits/complete` 中 `if (!organization || !patient) throw app.httpErrors.badRequest('诊所或患者不存在')`。
   - 依赖的组织/患者不存在 → 直接 throw，保证请求整体失败、无任何残留。

3. **服务端内部异常（不应静默吞掉）**
   - 任何使当前事务处于不确定状态的错误（DB 约束冲突、唯一键冲突、其它未处理异常），都应让异常自然上抛流经 `setErrorHandler`。

4. **需要 HTTP 非 2xx 且语义上是"操作失败"的业务错误**
   - 凡业务语义是「本次请求没做成」的，都用抛异常（`throw app.httpErrors.*` / `throw new AppError(...)`），让事务回滚且返回对应状态码。

**推荐写法**：

```ts
throw app.httpErrors.badRequest('处方中存在无效或已停用药品'); // 或
throw new AppError('RESOURCE_NOT_FOUND', '接诊记录不存在');
```

---

## 三、允许 `reply.4xx`（会提交）的情况

凡 handler **主动、有目的地**返回一个非 2xx 响应以表达业务结论，且**不希望回滚**（通常因为此刻没有需要回滚的写入），可以用 `reply.4xx(...)` 直接 send。这种情况下事务会被**提交**（通常是无副作用的纯读）。典型场景：

1. **纯读查询找不到目标资源**
   - 例：`GET /visits/:id` 中 `if (!visit) return reply.notFound('接诊记录不存在')`。
   - 这是只读请求，没有要回滚的写入，提交（空事务）无害且正确。

2. **handler 在**任何写入发生之前**就判定拒绝**
   - 例：`GET/PATCH` 的资源不存在、或请求参数在写入前就被否决。
   - 校验在写入前完成，返回 4xx 时事务内无脏写，提交安全。

3. **POST 校验失败发生在**第一处写入之前**（事务仍为空时）**
   - 若 handler 的所有校验都在首次 `INSERT`/`UPDATE` 之前完成，则 `reply.4xx` 提交与回滚等价（空事务无副作用），可用 `reply.4xx`。

**关键分界（务必记住）**：

> **`reply.4xx(...)` 是"send 响应"，不抛异常 → 提交。**
> **`throw app.httpErrors.xxx(...)` 是"抛异常"，会走错误处理器 → 回滚。**
>
> 同一句错误的两种写法结果不同！写操作事务内判定失败时**必须 throw**，切不可用 `reply.4xx` 让已写入的数据被误提交。

---

## 四、速查表

| 场景 | 正确做法 | 事务结果 |
|---|---|---|
| 读接口（GET）找不到资源 | `reply.notFound(...)` | 提交（无害） |
| 写接口，业务校验在**首次写入前**失败 | `reply.4xx(...)` | 提交（空事务无害） |
| 写接口，业务校验失败但**已发生写入** | `throw app.httpErrors.xxx(...)` / `throw new AppError(...)` | 回滚 ✓ |
| 写接口，多表写入中途异常 | 让异常上抛 | 回滚 ✓ |
| 内部 / DB 异常 | 自然上抛 | 回滚 ✓ |

---

## 五、实现说明 / 改动范围（L1 落地）

- `backend/src/types/fastify.d.ts`：`FastifyRequest` 新增 `txRollback?: boolean`。
- `backend/src/server.ts`：
  - `setErrorHandler` 首行 `request.txRollback = true`；
  - `onResponse` 收尾改为 `const rollback = !!request.txRollback`，移除 `reply.statusCode >= 400`。
- `backend/src/services/db-scope.ts`：`closeRequestDb(request, rollback)` 语义不变（仍由 `txRollback` 传入），仅注释更新。
- 各业务 route **结构不变**：仍各自调用 `requestDb(request)` 复用同一请求级事务，提交/回滚统一在收尾钩子处完成，不重复 `BEGIN/COMMIT`。
- `backend/src/services/processing-scheduler.ts`（后台任务，非请求生命周期）维持自身显式 `BEGIN`/`COMMIT` + `catch ⇒ ROLLBACK`，不在此规范覆盖范围。
