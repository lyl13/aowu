import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { config } from '../config.js';
import { authenticate } from '../auth.js';
import { writeAudit } from '../services/audit.js';
import { requestDb } from '../services/db-scope.js';

// 允许上传的文件类型（白名单）：图片 / PDF 等证照文件。
const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.pdf']);

/**
 * 对象存储（上传）：
 *  - 仅接受白名单扩展名的文件（防上传可执行脚本）。
 *  - 保存到本地 UPLOAD_DIR，文件名用随机 UUID 前缀，避免路径穿越 / 覆盖。
 *  - 返回相对的公开 URL `/uploads/<file>`，由后端静态托管（见 server.ts）。
 * 用途：诊所 Logo、营业执照等证照文件，替代只存外部 URL 的方式。
 */
export const uploadRoutes: FastifyPluginAsync = async (app) => {
  // 仅放行合法扩展名的上传
  app.post('/', { preHandler: authenticate }, async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.badRequest('未收到文件');
    if (file.file.truncated) {
      return reply.code(413).send({ error: 'FILE_TOO_LARGE', code: 'FILE_TOO_LARGE', message: '文件超过大小限制', statusCode: 413 });
    }
    const ext = extname(file.filename || '').toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return reply.code(415).send({ error: 'UNSUPPORTED_FILE_TYPE', code: 'UNSUPPORTED_FILE_TYPE', message: '仅支持图片或 PDF 文件', statusCode: 415 });
    }
    const dir = config.UPLOAD_DIR || `${process.cwd()}/uploads`;
    await mkdir(dir, { recursive: true });
    // 随机文件名：uuid + 原始扩展名（扩展名白名单保证安全）。
    const storedName = `${randomUUID()}${ext}`;
    const buffer = await file.toBuffer();
    await writeFile(join(dir, storedName), buffer);
    const url = `/uploads/${storedName}`;
    // 审计（可选，仅登录用户上传时记录）。
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await writeAudit(db, { organizationId: request.authUser.organizationId, operatorId: operator.id, action: 'upload', targetType: 'upload', targetId: storedName, detail: { original: String(file.filename || '').slice(0, 255), size: buffer.length }, ip: operator.ip });
    return reply.code(201).send({ url, originalName: file.filename, size: buffer.length });
  });
};

