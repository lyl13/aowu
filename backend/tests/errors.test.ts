import { describe, expect, it } from 'vitest';
import { AppError, normalizeError } from '../src/errors.js';

describe('normalizeError 错误码归一化', () => {
  it('AppError 保留语义化错误码与默认状态', () => {
    const err = new AppError('RESOURCE_NOT_FOUND');
    const out = normalizeError(err);
    expect(out.code).toBe('RESOURCE_NOT_FOUND');
    expect(out.error).toBe('RESOURCE_NOT_FOUND');
    expect(out.statusCode).toBe(404);
    expect(out.message).toBe('目标数据不存在或已停用');
  });

  it('Zod 校验错误归一化为 VALIDATION_ERROR(400)', () => {
    const out = normalizeError({ issues: [{ message: '账号不能为空' }] });
    expect(out.code).toBe('VALIDATION_ERROR');
    expect(out.statusCode).toBe(400);
    expect(out.message).toContain('账号不能为空');
  });

  it('postgres 唯一键冲突(23505)归一化为 DUPLICATE(409)', () => {
    const out = normalizeError({ code: '23505', constraintName: 'users_pkey' });
    expect(out.code).toBe('DUPLICATE');
    expect(out.statusCode).toBe(409);
    expect(out.details).toEqual({ constraint: 'users_pkey' });
  });

  it('@fastify/sensible httpErrors 按状态映射通用码并保留 message', () => {
    const out = normalizeError({ statusCode: 404, name: 'FastifyError', message: '找不到该患者' });
    expect(out.code).toBe('NOT_FOUND');
    expect(out.statusCode).toBe(404);
    expect(out.message).toBe('找不到该患者');
  });

  it('未登录(401)映射为 UNAUTHORIZED', () => {
    const out = normalizeError({ statusCode: 401, message: 'Unauthorized' });
    expect(out.code).toBe('UNAUTHORIZED');
    expect(out.statusCode).toBe(401);
  });

  it('未知异常归一化为 INTERNAL_ERROR(500)', () => {
    const out = normalizeError(new Error('boom'));
    expect(out.code).toBe('INTERNAL_ERROR');
    expect(out.statusCode).toBe(500);
  });
});
