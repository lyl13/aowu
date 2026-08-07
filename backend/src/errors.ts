
/**
 * 统一错误码系统（Error Code System）
 * ==================================
 * 所有业务错误的「错误码 → HTTP 状态 → 默认中文提示」都在这里集中登记，
 * 前端可按 code 做精确反馈，错误响应也统一为固定结构。
 *
 *  错误响应结构（后端错误处理器统一输出）：
 *  {
 *    error:      "错误码"（旧字段，兼容既有前端）
 *    code:       "错误码"（规范化字段，推荐前端读取）
 *    message:    "面向用户的提示（人话）"
 *    statusCode: HTTP 状态码
 *    details?    "附加诊断字段（可选，如 Zod issues）"
 *  }
 *
 * 设计原则：
 *  1. 语义化短码（UPPER_SNAKE），便于前端 switch / 排查日志。
 *  2. 通用错误码（NOT_FOUND / UNAUTHORIZED / 等）覆盖绝大多数 HTTP 语义错误；
 *     业务专属错误码（PATIENT_NOT_FOUND / LOGIN_FAILED 等）用于精确定位业务问题。
 *  3. 集中登记，本文件 + docs/ERROR_CODES.md 即错误码手册。
 */

/** 一条错误码登记。 */
export interface ErrorCodeEntry {
  /** 语义化错误码（即响应里的 error / code）。 */
  code: string;
  /** 对应 HTTP 状态码。 */
  status: number;
  /** 默认中文提示；具体请求可用自定义 message 覆盖。 */
  message: string;
  /** 一句话说明（写入手册用）。 */
  description?: string;
}

/**
 * 错误码登记表。
 * 新增业务错误码时往这里加一行即可，前端/文档据此统一消费。
 */
export const ERROR_CODES = {
  // ===== 通用 4xx =====
  VALIDATION_ERROR: { code: 'VALIDATION_ERROR', status: 400, message: '提交的数据不符合要求', description: '请求参数校验失败（Zod）' },
  BAD_REQUEST: { code: 'BAD_REQUEST', status: 400, message: '请求有误', description: '通用请求错误' },
  UNAUTHORIZED: { code: 'UNAUTHORIZED', status: 401, message: '请先登录或在登录后重试', description: '未认证 / 登录已失效' },
  LOGIN_FAILED: { code: 'LOGIN_FAILED', status: 401, message: '机构代码、账号或密码错误', description: '登录账号或密码错误' },
  FIRST_LOGIN_CHANGE_REQUIRED: { code: 'FIRST_LOGIN_CHANGE_REQUIRED', status: 403, message: '首次登录需先修改密码', description: '首登强制改密' },
  FORBIDDEN: { code: 'FORBIDDEN', status: 403, message: '当前账号没有执行此操作的权限', description: '权限不足' },
  NOT_FOUND: { code: 'NOT_FOUND', status: 404, message: '资源不存在', description: '通用资源不存在' },
  CONFLICT: { code: 'CONFLICT', status: 409, message: '操作与当前状态冲突', description: '通用状态冲突' },
  DUPLICATE: { code: 'DUPLICATE', status: 409, message: '数据已经存在', description: '唯一键 / 重复数据冲突' },

  // ===== 业务级错误码（按需补充） =====
  RESOURCE_NOT_FOUND: { code: 'RESOURCE_NOT_FOUND', status: 404, message: '目标数据不存在或已停用', description: '查询依赖的父对象缺失（患者/处方/订单等）' },
  ORDER_SUBMISSION_FAILED: { code: 'ORDER_SUBMISSION_FAILED', status: 503, message: '生产接口暂未启用，订单没有发送', description: '代加工生产接口未配置或不可用' },

  // ===== 5xx =====
  INTERNAL_ERROR: { code: 'INTERNAL_ERROR', status: 500, message: '服务器内部错误', description: '未预期的服务端异常' },
} as const satisfies Record<string, ErrorCodeEntry>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** 标准错误响应体。 */
export interface ErrorResponse {
  error: string;
  code: string;
  message: string;
  statusCode: number;
  details?: unknown;
}

/**
 * 业务错误异常基类。
 * 在路由/服务里 `throw new AppError('PATIENT_NOT_FOUND', '自定义提示')`，
 * 会带上语义化错误码，无需关心 HTTP 状态（由登记表决定）。
 */
export class AppError extends Error {
  readonly code: ErrorCode | string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode | string, message?: string, details?: unknown) {
    const entry = lookupCode(code);
    super(message ?? entry?.message ?? '服务器内部错误');
    this.name = 'AppError';
    this.code = code;
    this.status = entry?.status ?? 500;
    this.details = details;
  }
}

/** 查登记表；未登记时回退成一个保守的 BAD_REQUEST / INTERNAL_ERROR 判断。 */
function lookupCode(code: ErrorCode | string): ErrorCodeEntry | undefined {
  return (ERROR_CODES as Record<string, ErrorCodeEntry>)[code];
}

/**
 * 归一化任意错误为统一响应体。
 * 这是错误处理器（server.ts setErrorHandler）的归一化入口：
 *   - AppError（带语义化码）
 *   - httpErrors（@fastify/sensible：有 statusCode + name/error 字段）
 *   - ZodError（校验失败）
 *   - postgres 唯一键冲突（23505）
 *   - 其它 Fastify 错误（FST_ERR_*）
 *   - 未知异常
 * 全部映射成 { error, code, message, statusCode, details }。
 */
export function normalizeError(error: unknown): ErrorResponse {
  // 1) 业务错误码
  if (error instanceof AppError) {
    return {
      error: error.code,
      code: error.code,
      message: error.message,
      statusCode: error.status,
      details: error.details,
    };
  }

  const anyErr = error as {
    code?: string;
    statusCode?: number;
    status?: number;
    name?: string;
    message?: string;
    issues?: Array<{ message?: string }>;
    constraintName?: string;
  };

  // 2) 参数校验错误（zod）—— 结构化判断（带 issues 数组即视为校验失败），避免 `instanceof` 依赖
  const isZod = anyErr != null && Array.isArray(anyErr.issues);
  if (isZod) {
    const first = anyErr.issues?.[0];
    const entry = ERROR_CODES.VALIDATION_ERROR;
    return {
      error: entry.code,
      code: entry.code,
      message: first?.message ? `参数有误：${first.message}` : entry.message,
      statusCode: entry.status,
      details: anyErr.issues,
    };
  }

  // 3) 数据库唯一键 / 外键约束冲突
  if (anyErr.code === '23505') {
    const entry = ERROR_CODES.DUPLICATE;
    return { error: entry.code, code: entry.code, message: entry.message, statusCode: entry.status, details: { constraint: anyErr.constraintName } };
  }

  // 4) 来自 @fastify/sensible 的 httpErrors（reply.notFound() / app.httpErrors.* 等）
  //    它们带 statusCode，但没有语义化码 → 按 HTTP 状态映射到通用错误码，message 用路由给的。
  const hasHttpStatus = typeof anyErr.statusCode === 'number' || typeof anyErr.status === 'number';
  if (hasHttpStatus) {
    const status = Number(anyErr.statusCode ?? anyErr.status ?? 500);
    const generic = genericForStatus(status);
    const message = anyErr.message || generic.message;
    return {
      error: generic.code,
      code: generic.code,
      message,
      statusCode: status,
      details: undefined,
    };
  }

  // 5) 未知异常 —— 记录并回退成 INTERNAL_ERROR
  console.error('[errors] unhandled error:', error);
  const entry = ERROR_CODES.INTERNAL_ERROR;
  return { error: entry.code, code: entry.code, message: entry.message, statusCode: entry.status };
}

/** 按 HTTP 状态码选一个通用错误码。 */
function genericForStatus(status: number): ErrorCodeEntry {
  if (status === 400) return ERROR_CODES.BAD_REQUEST;
  if (status === 401) return ERROR_CODES.UNAUTHORIZED;
  if (status === 403) return ERROR_CODES.FORBIDDEN;
  if (status === 404) return ERROR_CODES.NOT_FOUND;
  if (status === 409) return ERROR_CODES.CONFLICT;
  if (status === 503) return ERROR_CODES.ORDER_SUBMISSION_FAILED;
  return ERROR_CODES.INTERNAL_ERROR;
}
