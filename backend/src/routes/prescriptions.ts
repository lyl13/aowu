import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic, requirePermission } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

export const prescriptionRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  // 处方列表：支持按患者/诊断关键词、日期范围搜索，带分页。
  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const query = z.object({
      q: z.string().trim().max(100).default(''),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).default(0)
    }).parse(request.query);
    const pattern = `%${query.q}%`;
    const db = await requestDb(request);
    return db`
      SELECT p.id, p.prescription_no, p.status, p.usage, p.doses, p.processing_type,
             p.total_amount, p.completed_at, p.created_at,
             v.diagnosis, v.patient_snapshot, u.name AS doctor_name,
             (SELECT COUNT(*) FROM prescription_items pi WHERE pi.prescription_id=p.id) AS item_count,
             (SELECT COUNT(*) FROM visit_treatments vt WHERE vt.visit_id=p.visit_id) AS treatment_count
      FROM prescriptions p
      JOIN visits v ON v.id=p.visit_id
      JOIN users u ON u.id=v.doctor_id
      WHERE p.organization_id=${organizationId}
        AND (${query.q}='' OR v.patient_snapshot->>'name' ILIKE ${pattern}
             OR v.patient_snapshot->>'phone' LIKE ${pattern} OR v.diagnosis ILIKE ${pattern})
        AND (${query.from ?? null}::date IS NULL OR p.created_at>=(${query.from ?? null}::date AT TIME ZONE 'Asia/Shanghai'))
        AND (${query.to ?? null}::date IS NULL OR p.created_at<((${query.to ?? null}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day'))
      ORDER BY p.created_at DESC
      LIMIT ${query.limit} OFFSET ${query.offset}
    `;
  });

  // 生成提交中台生产的模拟 payload（用于对接联调，未真正发送）。
  app.get('/:id/production-payload', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [prescription] = await db<Record<string, unknown>[]>`
      SELECT p.*, v.diagnosis, v.medical_history, v.advice, v.patient_snapshot,
             u.name AS doctor_name, o.name AS organization_name, o.code AS organization_code,
             o.address AS organization_address, o.phone AS organization_phone
      FROM prescriptions p
      JOIN visits v ON v.id=p.visit_id
      JOIN users u ON u.id=v.doctor_id
      JOIN organizations o ON o.id=p.organization_id
      WHERE p.id=${id} AND p.organization_id=${organizationId}
    `;
    if (!prescription) return reply.notFound('处方不存在');
    const items = await db<Record<string, unknown>[]>`
      SELECT * FROM prescription_items WHERE prescription_id=${id} ORDER BY sequence_no
    `;

    const field = (row: Record<string, unknown>, camel: string, snake: string = camel) => row[camel] ?? row[snake];
    const patientRaw = field(prescription, 'patientSnapshot', 'patient_snapshot');
    const patient = (typeof patientRaw === 'string' ? JSON.parse(String(patientRaw || '{}')) : (patientRaw || {})) as Record<string, unknown>;
    const processingType = String(field(prescription, 'processingType', 'processing_type') || 'none');
    const processed = processingType !== 'none';
    const usage = prescription.usage === 'external' ? '2' : '1';
    const doses = Number(prescription.doses || 1);

    if (!processed) {
      return {
        mode: 'not_required',
        ready: true,
        message: '不代煎/不代加工处方无需提交中台生产，也不进入企业加工对账',
        payload: null,
        warnings: []
      };
    }

    const decoctionMap: Record<string, string> = { first: '1', later: '2', normal: '3' };
    const completedAt = field(prescription, 'completedAt', 'completed_at') || field(prescription, 'createdAt', 'created_at') || new Date();
    const prescriptionNo = String(field(prescription, 'prescriptionNo', 'prescription_no') || id);
    const packetsPerDose = Number(field(prescription, 'packetsPerDose', 'packets_per_dose') || 1);

    const payload = {
      clientId: '待配置',
      clientCert: '后端保存，不返回真实密钥',
      orgCode: String(field(prescription, 'organizationCode', 'organization_code') || ''),
      guideCode: prescriptionNo,
      outPreId: String(prescription.id),
      outPreCode: prescriptionNo,
      outHospitalName: String(field(prescription, 'organizationName', 'organization_name') || ''),
      outBranchHospitalName: '',
      ward: '',
      department: '中医科',
      clinicCode: String(patient?.id || ''),
      clinicFlag: '0',
      doctorName: String(field(prescription, 'doctorName', 'doctor_name') || ''),
      clinicalDigs: String(prescription.diagnosis || ''),
      doctorAdvice: String(prescription.advice || ''),
      hospitalPreSN: prescriptionNo,
      hospitalPreId: String(prescription.id),
      bedNo: '',
      preDateTime: new Date(completedAt as string | number | Date).toISOString().slice(0, 19).replace('T', ' '),
      getDrugTime: '',
      preFrom: '1',
      preType: '1',
      agreeName: '',
      specification: Number(field(prescription, 'specificationMl', 'specification_ml') || 200),
      otherRequirements: String(prescription.requirements || ''),
      usage,
      oriUsage: usage === '2' ? '外用' : '内服',
      dosage: `每贴${packetsPerDose}包`,
      isTisane: processingType === 'decoction' ? '1' : '0',
      doses,
      dosesOfPackets: packetsPerDose,
      herbalMedicineNum: items.length,
      isSecondFry: field(prescription, 'secondFry', 'second_fry') ? '1' : '0',
      isThick: prescription.concentrated ? '1' : '0',
      oriPreRemark: String(field(prescription, 'medicalHistory', 'medical_history') || ''),
      patientName: String(patient?.name || ''),
      printOtherName: '',
      sex: String(patient?.sex || '3'),
      age: String(patient?.ageText || patient?.age_text || ''),
      patientTel: String(patient?.phone || ''),
      deliverType: processed ? '2' : '1',
      expressLtd: processed ? '9' : '1',
      receiver: processed ? String(prescription.receiver || '') : '',
      receiverTel: processed ? String(field(prescription, 'receiverPhone', 'receiver_phone') || '') : '',
      receiverProvince: '',
      receiverCity: '',
      receiverCounty: '',
      receiverAddress: processed
        ? [field(prescription, 'receiverRegion', 'receiver_region'), field(prescription, 'receiverAddress', 'receiver_address')].filter(Boolean).join(' ')
        : '',
      imageUrl: '',
      crowdType: '0',
      controlledType: '0',
      processingType,
      pillSubtype: field(prescription, 'pillSubtype', 'pill_subtype') || '',
      drugDetail: items.map((item, index) => {
        const method = String(field(item, 'decoctionMethod', 'decoction_method') || 'normal');
        const dose = Number(field(item, 'singleDoseG', 'single_dose_g') || 0);
        return {
          recordSeq: Number(field(item, 'sequenceNo', 'sequence_no') || index + 1),
          outDrugName: String(field(item, 'drugNameSnapshot', 'drug_name_snapshot') || ''),
          specs: '',
          unit: 'g',
          outSingleDose: dose,
          singleDrugSum: dose * doses,
          outDecMethod: decoctionMap[method] || '3',
          outSpecRequ: '0',
          isOtherPack: '0',
          outDes: '',
          drugInternalCode: String(field(item, 'drugCodeSnapshot', 'drug_code_snapshot') || ''),
          outDrugCode: String(field(item, 'drugCodeSnapshot', 'drug_code_snapshot') || '')
        };
      })
    };

    const warnings: string[] = [];
    if (processed && (!payload.receiver || !payload.receiverTel || !payload.receiverAddress)) {
      warnings.push('代加工处方缺少完整收件信息');
    }
    if (!payload.patientTel) warnings.push('患者电话为空，提交中台前需要确认是否允许');
    if (!items.length) warnings.push('没有饮片明细；如纯理疗处方，通常不应提交代加工中台');
    return { mode: 'simulation', ready: warnings.length === 0, payload, warnings };
  });

  // 处方详情：含饮片明细、理疗项目与代加工订单状态。
  app.get('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [prescription] = await db`
      SELECT p.*, v.diagnosis, v.medical_history, v.advice, v.patient_snapshot,
             u.name AS doctor_name, po.status AS processing_order_status, po.id AS processing_order_id
      FROM prescriptions p
      JOIN visits v ON v.id=p.visit_id
      JOIN users u ON u.id=v.doctor_id
      LEFT JOIN processing_orders po ON po.prescription_id=p.id
      WHERE p.id=${id} AND p.organization_id=${organizationId}
    `;
    if (!prescription) return reply.notFound('处方不存在');
    const items = await db`SELECT * FROM prescription_items WHERE prescription_id=${id} ORDER BY sequence_no`;
    const treatments = await db`
      SELECT vt.* FROM visit_treatments vt
      JOIN prescriptions p ON p.visit_id=vt.visit_id
      WHERE p.id=${id} AND p.organization_id=${organizationId}
      ORDER BY vt.sequence_no
    `;
    return { ...prescription, items, treatments };
  });

  app.put('/:id/payment', { preHandler: requirePermission('费用明细', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { status } = z.object({ status: z.enum(['unpaid', 'paid']) }).parse(request.body);
    const db = await requestDb(request);
    const [prescription] = await db`UPDATE prescriptions SET payment_status=${status},paid_at=${status === 'paid' ? new Date() : null},paid_by=${status === 'paid' ? request.authUser.id : null} WHERE id=${id} AND organization_id=${organizationId} AND status='completed' RETURNING id,payment_status,paid_at`;
    if (!prescription) return reply.notFound('处方不存在或已作废');
    await writeAudit(db, { organizationId, operatorId: request.authUser.id, action: 'payment_status_change', targetType: 'prescription', targetId: id, detail: { status }, ip: request.ip });
    return prescription;
  });

  // 作废处方：事务内联动取消其代加工订单，并写审计。
  // 阶段 E：作废属「历史处方」模块的修改操作，需 edit 权限（与前端 hasPermission('历史处方', true) 一致）。
  app.post('/:id/void', { preHandler: requirePermission('历史处方', { edit: true }) }, async (request, reply) => {
    const organizationId = requireClinic(request, reply);
    if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(1000) }).parse(request.body);
    const operator = { id: request.authUser.id, ip: request.ip };
    const db = await requestDb(request);
    const [row] = await db<{ status: string; processingOrderId: string | null; processingStatus: string | null }[]>`
      SELECT p.status, po.id AS processing_order_id, po.status AS processing_status
      FROM prescriptions p
      LEFT JOIN processing_orders po ON po.prescription_id=p.id
      WHERE p.id=${id} AND p.organization_id=${organizationId}
      FOR UPDATE OF p
    `;
    if (!row) throw app.httpErrors.notFound('处方不存在');
    if (row.processingStatus === 'submitted') {
      throw app.httpErrors.conflict('处方已提交生产，只能联系企业申请取消');
    }
    if (row.status === 'voided') throw app.httpErrors.conflict('处方已经作废');

    await db`
      UPDATE prescriptions SET status='voided', voided_at=now(), void_reason=${reason}
      WHERE id=${id}
    `;
    if (row.processingOrderId) {
      await db`
        UPDATE processing_orders SET status='cancelled', cancelled_at=now(), cancel_reason=${`医疗处方作废：${reason}`}
        WHERE id=${row.processingOrderId}
      `;
    }
    // 联动财务快照：作废时更新快照 status 为 VOIDED（016 触发器 allowlist 允许），并写入事件。
    // data_quality_level 保持不变；金额列不可变。
    const [snapshot] = await db<{ prescriptionId: string; status: string }[]>`
      SELECT prescription_id, status FROM prescription_finance_snapshot WHERE prescription_id = ${id}
    `;
    if (snapshot) {
      if (snapshot.status !== 'VOIDED') {
        await db`UPDATE prescription_finance_snapshot SET status = 'VOIDED' WHERE prescription_id = ${id}`;
        await db`INSERT INTO finance_snapshot_event (snapshot_id, from_status, to_status, action, reason, operator_id)
          VALUES (${snapshot.prescriptionId}, ${snapshot.status}, 'VOIDED', 'VOIDED', ${reason}, ${operator.id})`;
      }
    }
    await writeAudit(db, {
      organizationId,
      operatorId: operator.id,
      action: 'void',
      targetType: 'prescription',
      targetId: id,
      detail: { reason, snapshotVoided: !!snapshot, snapshotPreviousStatus: snapshot?.status ?? null },
      ip: operator.ip
    });
    return { voided: true, processingOrderCancelled: !!row.processingOrderId };
  });
};
