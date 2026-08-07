# 错误码手册（Error Code Manual）

> 错误码统一由后端 `backend/src/errors.ts` 集中登记，前端据此做友好提示。
> 本手册即文档化索引，改动错误码时请同步更新本文件。

## 统一响应结构

所有错误响应都输出为统一 JSON（后端 `server.ts` 的 `setErrorHandler` 统一经 `normalizeError` 归一化）：

```json
{
  "error": "错误码",
  "code": "错误码",
  "message": "面向用户的提示（人话）",
  "statusCode": 400,
  "details": "附加诊断字段（可选，如 Zod issues / 冲突约束名）"
}
```

- `error`：旧字段，做兼容，保留。
- `code`：规范化字段，**推荐前端读取**（`error.response` / 业务逻辑用 `code`）。
- 前端 `apiFetch` 读取 `data.code`（回退 `data.error`），映射为友好文案并记录「最近错误」。

---

## 通用错误码

| 错误码 | HTTP | 默认提示 | 说明 |
|--------|------|----------|------|
| `VALIDATION_ERROR` | 400 | 提交的数据不符合要求 | 请求参数校验失败（Zod） |
| `BAD_REQUEST` | 400 | 请求有误 | 通用请求错误 |
| `UNAUTHORIZED` | 401 | 请先登录或在登录后重试 | 未认证 / 登录已失效 |
| `LOGIN_FAILED` | 401 | 机构代码、账号或密码错误 | 登录账号或密码错误 |
| `FIRST_LOGIN_CHANGE_REQUIRED` | 403 | 首次登录需先修改密码 | 首登强制改密 |
| `FORBIDDEN` | 403 | 当前账号没有执行此操作的权限 | 权限不足（RLS / 角色） |
| `NOT_FOUND` | 404 | 资源不存在 | 通用资源不存在 |
| `CONFLICT` | 409 | 操作与当前状态冲突 | 通用状态冲突 |
| `DUPLICATE` | 409 | 数据已经存在 | 唯一键 / 重复数据冲突（postgres `23505`） |

## 业务级错误码

| 错误码 | HTTP | 默认提示 | 说明 |
|--------|------|----------|------|
| `RESOURCE_NOT_FOUND` | 404 | 目标数据不存在或已停用 | 查询依赖的父对象缺失（患者/处方/订单等） |
| `ORDER_SUBMISSION_FAILED` | 503 | 生产接口暂未启用，订单没有发送 | 代加工生产接口未配置或不可用 |

## 5xx 错误码

| 错误码 | HTTP | 默认提示 | 说明 |
|--------|------|----------|------|
| `INTERNAL_ERROR` | 500 | 服务器内部错误 | 未预期的服务端异常 |

---

## 使用方式

### 后端

- 便于精确业务定位的路由内抛语义化码：

```ts
import { AppError } from '../errors.js';
throw new AppError('RESOURCE_NOT_FOUND', '患者档案不存在');
```

- 或直接发 `reply.notFound('xxx')` / `app.httpErrors.*`，也会经 `normalizeError` 映射为统一结构 + 通用码。

### 前端

`apiFetch` 已内置：
1. 读取 `data.code`（回退 `data.error`）→ 查 `RECENT_ERROR_MESSAGES` 映射得到友好文案。
2. 把「最近错误」写入 `localStorage`（键 `hp_recent_errors`，最多保留 50 条）。
3. 错误可经医生下拉菜单「查看最近错误」面板回看。
