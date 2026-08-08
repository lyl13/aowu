import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { createReadStream, existsSync } from 'node:fs';
import { config } from '../config.js';
import { authenticate } from '../auth.js';
import { writeAudit } from '../services/audit.js';
import { requestDb } from '../services/db-scope.js';

// 允许上传的文件类型（白名单）：图片 / PDF 等证照文件。
const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.pdf']);

// 真实文件类型（魔数）校验：防止伪造成图片/PDF 的可执行文件。
function sniffRealType(buf: Buffer): 'image' | 'pdf' | 'unknown' {
  if (!buf || buf.length < 4) return 'unknown';
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image';
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image';
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image';
  // WEBP: RIFF....WEBP
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image';
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image';
  // PDF
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'pdf';
  return 'unknown';
}

function uploadRoot(): string {
  return config.UPLOAD_DIR || `${process.cwd()}/uploads`;
}

/**
 * 对象存储（上传）：按机构隔离。
 *  - 真实类型（魔数）白名单 + 扩展名白名单 + 大小限制（UPLOAD_MAX_MB）。
 *  - 文件存到 UPLOAD_DIR/<orgId>/，随机名，避免路径穿越 / 覆盖。
 *  - 返回鉴权可读 URL `/uploads/<orgId>/<file>`（由 GET 校验访问者归属后返回）。
 */
export const uploadRoutes: FastifyPluginAsync = async (app) => {
  app.post('/', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = request.authUser.organizationId;
    if (!organizationId) return reply.forbidden('企业账号不能上传诊所文件');
    const file = await request.file();
    if (!file) return reply.badRequest('未收到文件');
    if (file.file.truncated) {
      return reply.code(413).send({ error: 'FILE_TOO_LARGE', code: 'FILE_TOO_LARGE', message: `文件超过大小上限（${config.UPLOAD_MAX_MB}MB）`, statusCode: 413 });
    }
    const buffer = await file.toBuffer();
    if (buffer.length > config.UPLOAD_MAX_MB * 1024 * 1024) {
      return reply.code(413).send({ error: 'FILE_TOO_LARGE', code: 'FILE_TOO_LARGE', message: `文件超过大小上限（${config.UPLOAD_MAX_MB}MB）`, statusCode: 413 });
    }
    const ext = extname(file.filename || '').toLowerCase();
    if (!ALLOWED_EXT.has(ext)) {
      return reply.code(415).send({ error: 'UNSUPPORTED_FILE_TYPE', code: 'UNSUPPORTED_FILE_TYPE', message: '仅支持图片或 PDF 文件', statusCode: 415 });
    }
    // 真实类型校验（魔数）：扩展名可伪造，需校验文件头。
    const realType = sniffRealType(buffer);
    const extIsPdf = ext === '.pdf';
    if ((extIsPdf && realType !== 'pdf') || (!extIsPdf && realType !== 'image')) {
      return reply.code(415).send({ error: 'BAD_FILE_CONTENT', code: 'BAD_FILE_CONTENT', message: '文件内容与扩展名不符，疑似非法文件', statusCode: 415 });
    }
    const dir = join(uploadRoot(), organizationId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const storedName = `${randomUUID()}${ext}`;
    await writeFile(join(dir, storedName), buffer, { mode: 0o600 });
    const url = `/uploads/${organizationId}/${storedName}`;
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'upload', targetType: 'upload', targetId: storedName, detail: { original: String(file.filename || '').slice(0, 255), size: buffer.length }, ip: operator.ip });
    return reply.code(201).send({ url, originalName: file.filename, size: buffer.length, organizationId });
  });

  // 鉴权读取：仅允许本机构用户，或企业 ROOT。
  app.get('/:orgId/*', { preHandler: authenticate }, async (request, reply) => {
    const params = request.params as { orgId?: string; '*': string | undefined };
    const orgId = params.orgId ?? '';
    const sub = params['*'] ?? '';
    // 路径穿越防护：webPath 不得含 /.. 
    if (orgId.includes('..') || sub.includes('..') || orgId.includes('/') || sub.includes('/')) {
      return reply.code(400).send({ error: 'BAD_PATH', code: 'BAD_PATH', message: '非法路径', statusCode: 400 });
    }
    const caller = request.authUser;
    const isRoot = caller.role === 'enterprise_admin';
    if (!isRoot && caller.organizationId !== orgId) {
      return reply.forbidden('无权访问其它机构的文件');
    }
    const dir = join(uploadRoot(), orgId);
    const abs = join(dir, sub);
    // 确保 abs 在 dir 内（二次保险）
    if (!abs.startsWith(dir + sep)) {
      return reply.code(400).send({ error: 'BAD_PATH', code: 'BAD_PATH', message: '非法路径', statusCode: 400 });
    }
    if (!existsSync(abs)) return reply.notFound('文件不存在');
    try {
      const st = await stat(abs);
      if (!st.isFile()) return reply.notFound('文件不存在');
      reply.type(extname(sub) === '.pdf' ? 'application/pdf' : `image/${extname(sub).replace('.', '') || 'jpeg'}`);
      return reply.send(createReadStream(abs));
    } catch (error) {
      return reply.notFound('文件不存在');
    }
  });
};
