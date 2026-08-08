import type { FastifyPluginAsync } from 'fastify';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sql } from '../db.js';
import { config } from '../config.js';
import { authenticate, requireRole } from '../auth.js';
import type { AuthUser } from '../types/auth.js';
import { writeAudit } from '../services/audit.js';
import { requestDb } from '../services/db-scope.js';
import { clearAuthCookies, issueCsrf, setRefreshCookie } from '../services/csrf.js';
import { createHash, randomBytes } from 'node:crypto';


const loginSchema = z.object({
  organizationCode: z.string().min(1),
  account: z.string().min(1),
  password: z.string().min(1)
});

type UserAuthRow = AuthUser & { passwordHash: string; tokenVersion: number; failedAttempts: number; lockedUntil: Date | null; };

// 决策 D4：登录失败上限与锁定时长
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.post('/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = loginSchema.parse(request.body);
        const rows = input.organizationCode === 'enterprise'
      ? await sql<UserAuthRow[]>`
          SELECT id, organization_id, account, name, role, permissions, password_hash, must_change_password, token_version, failed_attempts, locked_until
          FROM users WHERE organization_id IS NULL AND account = ${input.account} AND enabled = true`
      : await sql<UserAuthRow[]>`
          SELECT u.id, u.organization_id, u.account, u.name, u.role, u.permissions, u.password_hash, u.must_change_password, u.token_version, u.failed_attempts, u.locked_until
          FROM users u JOIN organizations o ON o.id = u.organization_id
          WHERE o.code = ${input.organizationCode} AND o.enabled = true AND u.account = ${input.account} AND u.enabled = true`;
    const user = rows[0];
    if (!user) return reply.unauthorized('机构代码、账号或密码错误');
    // D4：账号锁定检查 —— 锁定期内直接 429，不做密码校验（省算力 + 阻断爆破）。
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      return reply.code(429).send({ error: 'ACCOUNT_LOCKED', code: 'ACCOUNT_LOCKED', message: '登录失败次数过多，账号已被锁定，请稍后再试', statusCode: 429 });
    }
    const ok = await argon2.verify(user.passwordHash, input.password);
    if (!ok) {
      const next = Math.min((user.failedAttempts || 0) + 1, MAX_FAILED_ATTEMPTS);
      if (next >= MAX_FAILED_ATTEMPTS) {
        await sql`UPDATE users SET failed_attempts=0, locked_until=now() + make_interval(mins => ${LOCK_MINUTES}) WHERE id = ${user.id}`;
      } else {
        await sql`UPDATE users SET failed_attempts=${next} WHERE id = ${user.id}`;
      }
      return reply.unauthorized('机构代码、账号或密码错误');
    }
    // 登录成功：清零失败计数与锁定态。
    await sql`UPDATE users SET last_login_at = now(), failed_attempts = 0, locked_until = NULL WHERE id = ${user.id}`;

        // A2 服务端吊销：每次登录签发新的 jti 并登记会话，用于后台强制下线。
    const jti = randomUUID();
    const device = String(request.headers['user-agent'] ?? '').slice(0, 200);
    // 刷新令牌：本项目只签一个 refresh token，绑定到本 session 行；过期时长见 REFRESH_TOKEN_MINUTES。
    const refreshToken = randomBytes(48).toString('base64url');
    const refreshTokenHash = createHash('sha256').update(refreshToken).digest('hex');
    await sql`
      INSERT INTO sessions (jti, user_id, expires_at, refresh_token_hash, refresh_expires_at, device, ip)
      VALUES (${jti}, ${user.id}, now() + make_interval(mins => ${config.ACCESS_TOKEN_MINUTES}), ${refreshTokenHash}, now() + make_interval(mins => ${config.REFRESH_TOKEN_MINUTES}), ${device}, ${request.ip})
    `;

    const token = await reply.jwtSign(
      { sub: user.id, org: user.organizationId, account: user.account, name: user.name, role: user.role, ver: user.tokenVersion, jti },
      { expiresIn: `${config.ACCESS_TOKEN_MINUTES}m` }
    );
    // 登录时 authUser 尚未就绪，需显式传入待登录用户的机构号，使 audit_logs(已 FORCE) 写入落在正确 RLS 作用域。
    const db = await requestDb(request, user.organizationId);
    await writeAudit(db, { organizationId: user.organizationId, operatorId: user.id, action: 'login', targetType: 'user', targetId: user.id, ip: request.ip });
    reply.setCookie(config.COOKIE_NAME, token, {
      path: '/',
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'strict',
      maxAge: config.ACCESS_TOKEN_MINUTES * 60
    });
    setRefreshCookie(reply, refreshToken);
    issueCsrf(reply);
    return { expiresInMinutes: config.ACCESS_TOKEN_MINUTES, mustChangePassword: user.mustChangePassword, user: { id: user.id, organizationId: user.organizationId, account: user.account, name: user.name, role: user.role, permissions: user.permissions } };
  });

  app.get('/me', { preHandler: authenticate }, async (request) => request.authUser);

  // 刷新令牌（rotation）：用 HttpOnly refresh cookie 换取新 access token + 新 refresh token。
  // 未走 authenticate（access 过期也能刷）。成功则旋转 refresh token（旧 token 立即失效，防重放）。
  app.post('/refresh', async (request, reply) => {
    const refreshToken = request.cookies[config.REFRESH_COOKIE_NAME] ?? '';
    if (!refreshToken) return reply.unauthorized('刷新令牌缺失，请重新登录');
    const refreshTokenHash = createHash('sha256').update(refreshToken).digest('hex');
    const [session] = await sql<{ jti: string; userId: string; expiresAt: Date; refreshExpiresAt: Date | null; revokedAt: Date | null }[]>`
      SELECT jti, user_id, expires_at, refresh_expires_at, revoked_at FROM sessions
      WHERE refresh_token_hash = ${refreshTokenHash}
    `;
    if (!session || session.revokedAt != null || !session.refreshExpiresAt || session.refreshExpiresAt <= new Date()) {
      clearAuthCookies(reply);
      return reply.unauthorized('刷新令牌已失效，请重新登录');
    }
    // 校验用户仍有效且凭证未变（token_version 未 bump）。
    const [user] = await sql<AuthUser[]>`SELECT id, organization_id, account, name, role, permissions, must_change_password, token_version FROM users WHERE id = ${session.userId} AND enabled = true`;
    if (!user) { clearAuthCookies(reply); return reply.unauthorized('账号不存在或已停用'); }

    // rotation：生成新的 refresh token 并覆盖本 session 行的哈希/过期，旧 refresh 立即失效。
    const newRefresh = randomBytes(48).toString('base64url');
    const newRefreshHash = createHash('sha256').update(newRefresh).digest('hex');
    await sql`
      UPDATE sessions
      SET refresh_token_hash=${newRefreshHash},
          refresh_expires_at=now() + make_interval(mins => ${config.REFRESH_TOKEN_MINUTES})
      WHERE jti=${session.jti}
    `;

    const token = await reply.jwtSign(
      { sub: user.id, org: user.organizationId, account: user.account, name: user.name, role: user.role, ver: user.tokenVersion, jti: session.jti },
      { expiresIn: `${config.ACCESS_TOKEN_MINUTES}m` }
    );
    reply.setCookie(config.COOKIE_NAME, token, {
      path: '/', httpOnly: true, secure: config.COOKIE_SECURE, sameSite: 'strict', maxAge: config.ACCESS_TOKEN_MINUTES * 60
    });
    setRefreshCookie(reply, newRefresh);
    issueCsrf(reply);
    return { expiresInMinutes: config.ACCESS_TOKEN_MINUTES, mustChangePassword: user.mustChangePassword, user: { id: user.id, organizationId: user.organizationId, account: user.account, name: user.name, role: user.role, permissions: user.permissions } };
  });


  app.post('/change-password', { preHandler: authenticate }, async (request, reply) => {
    const input = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(128) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const [row] = await sql<{ passwordHash: string }[]>`SELECT password_hash FROM users WHERE id = ${operator.id}`;
    if (!row || !(await argon2.verify(row.passwordHash, input.currentPassword))) return reply.badRequest('当前密码不正确');
    const passwordHash = await argon2.hash(input.newPassword);
    // A1 改密即失效：token_version + 1，让该用户所有旧 JWT 立即失效；
    // A2 同时吊销其已登记的全部会话，彻底清掉旧 token。
    await sql.begin(async (t) => {
      await t`UPDATE users SET password_hash = ${passwordHash}, must_change_password = false, token_version = token_version + 1 WHERE id = ${operator.id}`;
      await t`UPDATE sessions SET revoked_at = now() WHERE user_id = ${operator.id} AND revoked_at IS NULL`;
    });
    const db = await requestDb(request);
    await writeAudit(db, { organizationId: request.authUser.organizationId, operatorId: operator.id, action: 'change_password', targetType: 'user', targetId: operator.id, ip: operator.ip });
    return { success: true };
  });

  app.post('/logout', { preHandler: authenticate }, async (request, reply) => {
    // A2 服务端吊销当前会话：登出后该 token 立即失效。
    await sql`UPDATE sessions SET revoked_at = now() WHERE jti = ${request.user.jti!} AND revoked_at IS NULL`;
    clearAuthCookies(reply);
    return { success: true };
  });

  // A2 强制下线：按 userId 或 jti 吊销目标会话；clinic_admin 仅限本机构，enterprise_admin 任意。
  app.post('/revoke', { preHandler: requireRole('enterprise_admin', 'clinic_admin') }, async (request, reply) => {
    const input = z.object({ userId: z.uuid().optional(), jti: z.uuid().optional() }).parse(request.body);
    if (!input.userId && !input.jti) return reply.badRequest('需提供 userId 或 jti');
    const currentOrg = request.authUser.organizationId;

    const canManage = async (targetUserId: string): Promise<boolean> => {
      if (request.authUser.role === 'enterprise_admin') return true;
      const [target] = await sql<{ organizationId: string | null }[]>`SELECT organization_id FROM users WHERE id = ${targetUserId}`;
      return !!target && target.organizationId === currentOrg;
    };

    const { jti } = input;
    const userId = input.userId ?? (jti ? (await sql<{ userId: string }[]>`SELECT user_id FROM sessions WHERE jti = ${jti}`)[0]?.userId : undefined);
    if (!userId) return reply.notFound('目标会话不存在');
    if (!(await canManage(userId))) return reply.forbidden('无权吊销该用户的会话');

    await sql`
      UPDATE sessions SET revoked_at = now()
      WHERE revoked_at IS NULL
        AND (${jti ? sql`jti = ${jti}` : sql`true`})
        AND (${input.userId ? sql`user_id = ${userId}` : sql`true`})
    `;
    const db = await requestDb(request);
    await writeAudit(db, { organizationId: currentOrg, operatorId: request.authUser.id, action: 'session_revoke', targetType: 'user', targetId: userId, detail: input, ip: request.ip });
    return { success: true };
  });
};
