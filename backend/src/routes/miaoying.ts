import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { buildOrderPayload, downloadGoods, MiaoyingError } from '../services/miaoying.js';
import { writeAudit } from '../services/audit.js';

export const miaoyingRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  // 商品库同步：仅企业管理员可触发（药品目录由企业维护，V1 范围）。
  app.post('/catalog/sync', { preHandler: requireRole('enterprise_admin') }, async (request, reply) => {
    const input = z.object({ organizationId: z.uuid().optional() }).parse(request.body ?? {});
    const organizationId = input.organizationId;
    if (!organizationId) return reply.badRequest('请选择需要同步商品库的诊所');
    const db = await requestDb(request);
    const [organization] = await db<{ id: string; code: string; name: string }[]>`SELECT id,code,name FROM organizations WHERE id=${organizationId} AND enabled=true`;
    if (!organization) return reply.notFound('诊所不存在');

    try {
      const goods = await downloadGoods({ subCompanyName: organization.name, subCompanyCode: organization.code });
      let created = 0, updated = 0, skipped = 0;
      await db`UPDATE organization_drug_availability SET available=false,synced_at=now() WHERE organization_id=${organizationId}`;
      for (const item of goods) {
        const code = String(item.goodCode || '').trim();
        const name = String(item.title || '').trim();
        const method = ['1', '2', '3'].includes(String(item.outDecMethod || '')) ? String(item.outDecMethod) : '3';
        const special = ['4', '5', '8', '11'].includes(String(item.outSpecRequ || '')) ? String(item.outSpecRequ) : '';
        if (!code || !name) { skipped++; continue; }
        const [existing] = await db<{ id: string }[]>`SELECT id FROM drugs WHERE external_code=${code} OR internal_code=${code} LIMIT 1`;
        if (existing) {
          await db`UPDATE drugs SET external_code=${code},name=${name},specification=${String(item.specs || '饮片')},unit=${String(item.unit || 'g')},miaoying_decoction_method=${method},miaoying_special_requirement=${special},miaoying_category_code=${String(item.cateId || '')},miaoying_category_name=${String(item.cateTitle || '')},catalog_source=CASE WHEN catalog_source='manual' THEN 'manual' ELSE 'miaoying' END,enabled=true WHERE id=${existing.id}`;
          await db`INSERT INTO organization_drug_availability(organization_id,drug_id,available) VALUES (${organizationId},${existing.id},true) ON CONFLICT(organization_id,drug_id) DO UPDATE SET available=true,synced_at=now()`;
          updated++;
        } else {
          const [createdDrug] = await db<{ id: string }[]>`INSERT INTO drugs(internal_code,external_code,name,specification,unit,settlement_price,miaoying_decoction_method,miaoying_special_requirement,miaoying_category_code,miaoying_category_name,catalog_source)
            VALUES (${code},${code},${name},${String(item.specs || '饮片')},${String(item.unit || 'g')},0,${method},${special},${String(item.cateId || '')},${String(item.cateTitle || '')},'miaoying') RETURNING id`;
          if (createdDrug) await db`INSERT INTO organization_drug_availability(organization_id,drug_id,available) VALUES (${organizationId},${createdDrug.id},true)`;
          created++;
        }
      }
      await writeAudit(db, { organizationId, operatorId: request.authUser.id, action: 'miaoying_catalog_sync', targetType: 'organization', targetId: organizationId, detail: { total: goods.length, created, updated, skipped, salePriceIgnored: true }, ip: request.ip });
      return { total: goods.length, created, updated, skipped, salePriceIgnored: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : '妙应商品库同步失败';
      await writeAudit(db, { organizationId, operatorId: request.authUser.id, action: 'miaoying_catalog_sync_failed', targetType: 'organization', targetId: organizationId, detail: { message }, ip: request.ip });
      if (error instanceof MiaoyingError) return reply.code(502).send({ error: error.code, code: error.code, message, statusCode: 502 });
      throw error;
    }
  });

  app.get('/orders/:prescriptionId/payload', async (request, reply) => {
    const organizationId = request.authUser.organizationId;
    if (!organizationId) return reply.forbidden('企业账号不能直接查看患者处方提交数据');
    const { prescriptionId } = z.object({ prescriptionId: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    try {
      const payload = await buildOrderPayload(db, prescriptionId, organizationId);
      return { ...payload, clientId: '[后端已配置]', clientCert: '[后端密钥已隐藏]' };
    } catch (error) {
      if (error instanceof MiaoyingError) return reply.code(error.code === 'NOT_FOUND' ? 404 : 400).send({ error: error.code, code: error.code, message: error.message });
      throw error;
    }
  });
};
