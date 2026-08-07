import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthUser } from './types/auth.js';
import { sql } from './db.js';

/**
 * 首登强制改密状态下仍放行的路径白名单。
 * 其余路径一律 403 FIRST_LOGIN_CHANGE_REQUIRED。
 */
const FIRST_LOGIN_ALLOWED_PATHS = new Set([
  '/api/auth/me',
  '/api/auth/change-password',
  '/api/auth/logout'
]);

export async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  try {
    await request.jwtVerify();

    // A2 服务端吊销 / 强制下线：按 jti 查会话语义，已吊销或过期一律拒绝。
    const [session] = await sql<{ revokedAt: Date | null; expiresAt: Date }[]>`
      SELECT revoked_at, expires_at FROM sessions WHERE jti = ${request.user.jti!}
    `;
    if (!session || session.revokedAt != null || session.expiresAt <= new Date()) {
      return reply.unauthorized('登录已失效');
    }

    const [user] = await sql<AuthUser[]>`
      SELECT id, organization_id, account, name, role, permissions, must_change_password, token_version
      FROM users WHERE id = ${request.user.sub} AND enabled = true
    `;
    if (!user) return reply.unauthorized('账号不存在或已停用');
    if (user.organizationId !== request.user.org) return reply.unauthorized('登录身份已经变化，请重新登录');

    // A1 改密即失效：token_version 不一致 → 旧 JWT 立即作废。
    if (user.tokenVersion !== request.user.ver) return reply.unauthorized('登录已失效，请重新登录');

    request.authUser = user;

    // A1 强制首登改密：首登还未改密，只放行白名单路径。
    const path = request.url.split('?')[0] ?? '';
    if (user.mustChangePassword && !FIRST_LOGIN_ALLOWED_PATHS.has(path)) {
      return reply.code(403).send({ error: 'FIRST_LOGIN_CHANGE_REQUIRED', message: '首次登录需先修改密码' });
    }
  } catch {
    return reply.unauthorized('登录已失效');
  }
}

export function requireClinic(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const organizationId = request.authUser.organizationId;
  if (!organizationId) {
    void reply.forbidden('企业账号不能直接操作诊所业务数据');
    return undefined;
  }
  return organizationId;
}

export function requireRole(...roles: AuthUser['role'][]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticate(request, reply);
    if (reply.sent) return;
    if (!roles.includes(request.authUser.role)) return reply.forbidden('当前账号没有此操作权限');
  };
}

/**
 * 阶段 E：permissions 细粒度鉴权（D3）。
 * 依据就诊用户在自己账号上配置的权限（users.permissions，admin 在「成员管理 / 信息安全」里设置），
 * 服务端强制判断「查看 / 修改」某模块是否被授权，杜绝只靠前端隐藏菜单被绕过。
 *
 * 语义与前端 hasPermission() 保持一致：
 *   - 管理员（enterprise_admin / clinic_admin）默认拥有全部权限，放行。
 *   - doctor / assistant 按 users.permissions[module]：
 *       view 操作：permissions[module]?.view || permissions[module]?.edit
 *       edit 操作：permissions[module]?.edit
 *   - 未配置该模块权限 = 无权限 → 403 FORBIDDEN。
 *
 * module 取值与前端 permissionModules 的中文名一致
 * （'开方','患者档案','患者电话号码','历史处方','常用处方','治疗理疗','费用明细','药品患者单价','统计','倍率','诊所资料','成员管理','打印设置','操作日志'）。
 */
export function requirePermission(module: string, opts: { edit?: boolean } = {}) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticate(request, reply);
    if (reply.sent) return;
    const role = request.authUser.role;
    // 管理员默认全权限。
    if (role === 'enterprise_admin' || role === 'clinic_admin') return;
    const perm = request.authUser.permissions?.[module];
    const allowed = opts.edit ? !!perm?.edit : !!(perm?.view || perm?.edit);
    if (!allowed) return reply.forbidden('当前账号没有该模块的操作权限');
  };
}

export async function registerAuthSupport(app: FastifyInstance): Promise<void> {
  app.decorateRequest('authUser');
}

