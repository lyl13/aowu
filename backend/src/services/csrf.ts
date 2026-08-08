import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';

export const CSRF_COOKIE_NAME = 'hp_csrf';
export const REFRESH_COOKIE_NAME = 'hp_refresh';

export function issueCsrf(reply: FastifyReply): string {
  const token = randomBytes(32).toString('base64url');
  reply.setCookie(CSRF_COOKIE_NAME, token, {
    path: '/',
    httpOnly: false,
    secure: config.COOKIE_SECURE,
    sameSite: 'strict',
    maxAge: config.ACCESS_TOKEN_MINUTES * 60
  });
  return token;
}

/** 设置 Refresh Token HttpOnly Cookie。 */
export function setRefreshCookie(reply: FastifyReply, refreshToken: string): void {
  reply.setCookie(REFRESH_COOKIE_NAME, refreshToken, {
    path: '/api/auth/refresh', // 仅随 refresh 请求发送，缩小暴露面
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'strict',
    maxAge: config.REFRESH_TOKEN_MINUTES * 60
  });
}

export function clearAuthCookies(reply: FastifyReply): void {
  const options = { path: '/', secure: config.COOKIE_SECURE, sameSite: 'strict' as const };
  reply.clearCookie(config.COOKIE_NAME, options);
  reply.clearCookie(CSRF_COOKIE_NAME, options);
  reply.clearCookie(REFRESH_COOKIE_NAME, { ...options, path: '/api/auth/refresh' });
}

export async function verifyCsrf(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return;
  // login / refresh 走全新 Cookie，依赖 SameSite=Strict + HttpOnly 防护，跳过 CSRF 双提交。
  const path = request.url.split('?')[0];
  if (path === '/api/auth/login' || path === '/api/auth/refresh') return;
  const cookie = request.cookies[CSRF_COOKIE_NAME] ?? '';
  const headerValue = request.headers['x-csrf-token'];
  const header = Array.isArray(headerValue) ? headerValue[0] ?? '' : headerValue ?? '';
  const a = Buffer.from(cookie);
  const b = Buffer.from(header);
  if (!cookie || !header || a.length !== b.length || !timingSafeEqual(a, b)) {
    return reply.code(403).send({ error: 'CSRF_INVALID', code: 'CSRF_INVALID', message: '请求安全校验失败，请刷新页面后重试', statusCode: 403 });
  }
}
