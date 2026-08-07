import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import readXlsxFile from 'read-excel-file/node';
import { z } from 'zod';
import { requireRole } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

type ImportError = { row: number; message: string };
type SheetRow = { row: number; values: string[] };

async function readWorkbook(request: FastifyRequest): Promise<{ filename: string; rows: SheetRow[] }> {
  const file = await request.file();
  if (!file) throw new Error('请选择Excel文件');
  if (!file.filename.toLowerCase().endsWith('.xlsx')) throw new Error('仅支持.xlsx格式的Excel文件');
  const sheet = await readXlsxFile(await file.toBuffer());
  const rows: SheetRow[] = sheet.map((row, index) => ({
    row: index + 1,
    values: row.map((value) => String(value ?? '').trim())
  })).filter((row) => row.values.some(Boolean));
  return { filename: file.filename.slice(0, 255), rows };
}

const numberValue = (value: string) => value === '' ? null : Number(value);
const isHeader = (values: string[]) => /药名|药品名称|药品编码|企业编码/.test(values.join('|'));

export const importRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', requireRole('enterprise_admin'));

  app.post('/drugs', async (request, reply) => {
    const mode = z.object({ mode: z.enum(['preview', 'commit']).default('preview') }).parse(request.query).mode;
    let upload;
    try { upload = await readWorkbook(request); }
    catch (error) { return reply.badRequest(error instanceof Error ? error.message : 'Excel读取失败'); }
    const sourceRows = upload.rows.filter((row, index) => !(index === 0 && isHeader(row.values)));
    const parsed: Array<{ row: number; name: string; internalCode: string; externalCode: string; unit: string; specification: string; settlementPrice: number }> = [];
    const errors: ImportError[] = [];
    const seen = new Set<string>();
    for (const source of sourceRows) {
      const [name, internalCode, externalCode = '', unit = 'g', specification = '饮片', priceText = '0'] = source.values;
      const settlementPrice = numberValue(priceText);
      if (!name || !internalCode) errors.push({ row: source.row, message: '药名和企业编码为必填项' });
      else if (seen.has(internalCode.toLowerCase())) errors.push({ row: source.row, message: '文件内药品编码重复' });
      else if (settlementPrice == null || !Number.isFinite(settlementPrice) || settlementPrice < 0 || settlementPrice > 10000) errors.push({ row: source.row, message: '默认结算价格式错误' });
      else {
        seen.add(internalCode.toLowerCase());
        parsed.push({ row: source.row, name, internalCode, externalCode: externalCode || internalCode, unit: unit || 'g', specification: specification || '饮片', settlementPrice });
      }
    }
    const preview = { filename: upload.filename, total: sourceRows.length, valid: parsed.length, invalid: errors.length, rows: parsed.slice(0, 200), errors: errors.slice(0, 200) };
    if (mode === 'preview') return preview;
    if (errors.length) return reply.code(400).send({ error: 'IMPORT_VALIDATION_ERROR', code: 'IMPORT_VALIDATION_ERROR', message: 'Excel存在错误，未导入任何数据', ...preview });
    const db = await requestDb(request);
    for (const row of parsed) {
      await db`INSERT INTO drugs(internal_code,external_code,name,specification,unit,settlement_price,enabled)
        VALUES (${row.internalCode},${row.externalCode},${row.name},${row.specification},${row.unit},${row.settlementPrice},true)
        ON CONFLICT(internal_code) DO UPDATE SET external_code=EXCLUDED.external_code,name=EXCLUDED.name,specification=EXCLUDED.specification,unit=EXCLUDED.unit,enabled=true,updated_at=now()`;
    }
    const [job] = await db<{ id: string }[]>`INSERT INTO import_jobs(organization_id,import_type,original_filename,total_rows,success_rows,failed_rows,errors,imported_by) VALUES (NULL,'drugs',${upload.filename},${sourceRows.length},${parsed.length},0,'[]'::jsonb,${request.authUser.id}) RETURNING id`;
    await writeAudit(db, { organizationId: null, operatorId: request.authUser.id, action: 'excel_import_drugs', targetType: 'import_job', targetId: String(job?.id || ''), detail: { filename: upload.filename, total: parsed.length }, ip: request.ip });
    return { committed: true, importJobId: job?.id, ...preview };
  });

  app.post('/prices', async (request, reply) => {
    const query = z.object({ mode: z.enum(['preview', 'commit']).default('preview'), organizationId: z.uuid() }).parse(request.query);
    let upload;
    try { upload = await readWorkbook(request); }
    catch (error) { return reply.badRequest(error instanceof Error ? error.message : 'Excel读取失败'); }
    const db = await requestDb(request);
    const [organization] = await db<{ id: string }[]>`SELECT id FROM organizations WHERE id=${query.organizationId} AND enabled=true`;
    if (!organization) return reply.notFound('诊所不存在');
    const sourceRows = upload.rows.filter((row, index) => !(index === 0 && isHeader(row.values)));
    const parsed: Array<{ row: number; drugId: string; drugCode: string; settlementPrice: number; patientUnitPrice: number | null }> = [];
    const errors: ImportError[] = [];
    const seen = new Set<string>();
    for (const source of sourceRows) {
      const [drugCode = '', settlementText = '', patientText = ''] = source.values;
      const settlementPrice = numberValue(settlementText), patientUnitPrice = numberValue(patientText);
      if (!drugCode) { errors.push({ row: source.row, message: '药品编码不能为空' }); continue; }
      if (seen.has(drugCode.toLowerCase())) { errors.push({ row: source.row, message: '文件内药品编码重复' }); continue; }
      if (settlementPrice == null || !Number.isFinite(settlementPrice) || settlementPrice < 0 || settlementPrice > 10000 || (patientUnitPrice != null && (!Number.isFinite(patientUnitPrice) || patientUnitPrice < 0 || patientUnitPrice > 10000))) {
        errors.push({ row: source.row, message: '价格格式错误' }); continue;
      }
      const [drug] = await db<{ id: string }[]>`SELECT id FROM drugs WHERE LOWER(internal_code)=${drugCode.toLowerCase()} AND enabled=true`;
      if (!drug) { errors.push({ row: source.row, message: `找不到药品编码：${drugCode}` }); continue; }
      seen.add(drugCode.toLowerCase());
      parsed.push({ row: source.row, drugId: drug.id, drugCode, settlementPrice, patientUnitPrice });
    }
    const preview = { filename: upload.filename, total: sourceRows.length, valid: parsed.length, invalid: errors.length, rows: parsed.map(({ drugId: _id, ...row }) => row).slice(0, 200), errors: errors.slice(0, 200) };
    if (query.mode === 'preview') return preview;
    if (errors.length) return reply.code(400).send({ error: 'IMPORT_VALIDATION_ERROR', code: 'IMPORT_VALIDATION_ERROR', message: 'Excel存在错误，未导入任何数据', ...preview });
    for (const row of parsed) {
      await db`INSERT INTO organization_drug_prices(organization_id,drug_id,settlement_price,patient_unit_price,updated_by)
        VALUES (${query.organizationId},${row.drugId},${row.settlementPrice},${row.patientUnitPrice},${request.authUser.id})
        ON CONFLICT(organization_id,drug_id) DO UPDATE SET settlement_price=EXCLUDED.settlement_price,patient_unit_price=EXCLUDED.patient_unit_price,updated_by=EXCLUDED.updated_by,updated_at=now()`;
    }
    const [job] = await db<{ id: string }[]>`INSERT INTO import_jobs(organization_id,import_type,original_filename,total_rows,success_rows,failed_rows,errors,imported_by) VALUES (${query.organizationId},'prices',${upload.filename},${sourceRows.length},${parsed.length},0,'[]'::jsonb,${request.authUser.id}) RETURNING id`;
    await writeAudit(db, { organizationId: query.organizationId, operatorId: request.authUser.id, action: 'excel_import_prices', targetType: 'import_job', targetId: String(job?.id || ''), detail: { filename: upload.filename, total: parsed.length }, ip: request.ip });
    return { committed: true, importJobId: job?.id, ...preview };
  });
};
