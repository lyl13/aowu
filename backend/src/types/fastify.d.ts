import '@fastify/jwt';
import type { AccessTokenPayload, AuthUser } from './auth.js';
import type { ReservedSql } from 'postgres';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AccessTokenPayload;
    user: AccessTokenPayload;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser;
    /** 阶段 B：请求级 RLS 作用域 DB（保留连接 + 已开事务 + 已 SET LOCAL app.org_id）。未使用时为 undefined。 */
    rlsDb?: ReservedSql;
    /**
     * L1：请求级事务回滚标记。
     * 仅由 server.ts 的 setErrorHandler（统一错误处理器）置位：凡 handler 抛异常流经错误处理器，
     * 都把本标记置为 true，onResponse 据此决定 ROLLBACK。
     * 不依赖 HTTP 状态码（业务主动 reply 4xx 不置位，仍提交）。
     */
    txRollback?: boolean;
  }
}

