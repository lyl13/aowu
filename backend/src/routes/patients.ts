import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic } from '../auth.js';
import { requestDb } from '../services/db-scope.js';
import { writeAudit } from '../services/audit.js';

const patientSchema = z.object({
  name: z.string().trim().min(1).max(80),
  sex: z.number().int().min(1).max(3).default(3),
  ageText: z.string().trim().max(30).default(''),
  birthDate: z.iso.date().nullable().optional(),
    phone: z.string().trim().regex(/^1\d{10}$/, '请输入正确的11位手机号'),
  allergyHistory: z.string().trim().max(2000).default(''),
  currentAddress: z.string().trim().max(500).default(''),
  note: z.string().trim().max(2000).default('')
});

export const patientRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const query = z.object({ q: z.string().trim().max(100).default(''), limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).default(0) }).parse(request.query);
    const pattern = `%${query.q}%`;
    const db = await requestDb(request);
    return db`
            SELECT id, name, sex, age_text, birth_date, phone, allergy_history, current_address, note, created_at, updated_at
      FROM patients
      WHERE organization_id = ${organizationId} AND archived_at IS NULL
        AND (${query.q} = '' OR name ILIKE ${pattern} OR phone LIKE ${pattern})
      ORDER BY updated_at DESC LIMIT ${query.limit} OFFSET ${query.offset}
    `;
  });

  app.get('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id: patientId } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const [patient] = await db`SELECT id,organization_id,name,sex,age_text,birth_date,phone,allergy_history,current_address,note,archived_at,created_at,updated_at FROM patients WHERE id = ${patientId} AND organization_id = ${organizationId} AND archived_at IS NULL`;
    if (!patient) return reply.notFound('患者不存在');
    const prescriptions = await db`
      SELECT p.id, p.prescription_no, p.status, p.usage, p.doses, p.processing_type, p.total_amount, p.completed_at, p.created_at,
             v.diagnosis, v.medical_history, u.name AS doctor_name,
             (SELECT COUNT(*) FROM prescription_items pi WHERE pi.prescription_id=p.id) AS item_count,
             (SELECT COUNT(*) FROM visit_treatments vt WHERE vt.visit_id=p.visit_id) AS treatment_count
      FROM prescriptions p JOIN visits v ON v.id = p.visit_id JOIN users u ON u.id = v.doctor_id
      WHERE p.organization_id = ${organizationId} AND v.patient_id = ${patientId}
      ORDER BY p.created_at DESC
    `;
    return { patient, prescriptions };
  });

  app.post('/', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const input = patientSchema.parse(request.body);
    const db = await requestDb(request);
    const conflicts = await db`SELECT id, name, age_text, phone FROM patients WHERE organization_id = ${organizationId} AND archived_at IS NULL AND (phone = ${input.phone} OR (name = ${input.name} AND age_text = ${input.ageText}))`;
    if (conflicts.length) {
      return reply.code(409).send({ error: 'PATIENT_DUPLICATE', code: 'PATIENT_DUPLICATE', message: '检测到可能重复的患者，请复用已有患者档案', statusCode: 409, patients: conflicts });
    }
    const operator = { id: request.authUser.id, ip: request.ip };
    const [patient] = await db`
            INSERT INTO patients (organization_id, name, sex, age_text, birth_date, phone, allergy_history, current_address, note, created_by, updated_by)
      VALUES (${organizationId}, ${input.name}, ${input.sex}, ${input.ageText}, ${input.birthDate ?? null}, ${input.phone}, ${input.allergyHistory}, ${input.currentAddress}, ${input.note}, ${operator.id}, ${operator.id})
      RETURNING *
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'create', targetType: 'patient', targetId: String(patient?.id), detail: { name: input.name }, ip: operator.ip });
    return reply.code(201).send({ patient, possibleDuplicates: conflicts });
  });

  app.patch('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = patientSchema.partial().parse(request.body);
    const db = await requestDb(request);
    const [current] = await db`SELECT * FROM patients WHERE id = ${id} AND organization_id = ${organizationId} AND archived_at IS NULL`;
    if (!current) return reply.notFound('患者不存在');
    const currentPatient = current as Record<string, unknown>;
        const next = {
      name: input.name ?? currentPatient.name,
      sex: input.sex ?? currentPatient.sex,
      ageText: input.ageText ?? currentPatient.age_text,
      birthDate: input.birthDate ?? currentPatient.birth_date,
      phone: input.phone ?? currentPatient.phone,
      allergyHistory: input.allergyHistory ?? currentPatient.allergy_history ?? '',
      currentAddress: input.currentAddress ?? currentPatient.current_address,
      note: input.note ?? currentPatient.note ?? ''
    };
    const operator = { id: request.authUser.id, ip: request.ip };
    const [patient] = await db`
      UPDATE patients SET name=${next.name as string}, sex=${next.sex as number}, age_text=${next.ageText as string},
        birth_date=${next.birthDate as string | null}, phone=${next.phone as string},
        allergy_history=${next.allergyHistory as string}, current_address=${next.currentAddress as string},
        note=${next.note as string}, updated_by=${operator.id}
      WHERE id=${id} AND organization_id=${organizationId} RETURNING *
    `;
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'update', targetType: 'patient', targetId: id, detail: input, ip: operator.ip });
    return patient;
  });

  app.delete('/:id', async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const db = await requestDb(request);
    const operator = { id: request.authUser.id, ip: request.ip };
    const [patient] = await db`UPDATE patients SET archived_at=now(), updated_by=${operator.id} WHERE id=${id} AND organization_id=${organizationId} AND archived_at IS NULL RETURNING id`;
    if (!patient) return reply.notFound('患者不存在');
    await writeAudit(db, { organizationId, operatorId: operator.id, action: 'archive', targetType: 'patient', targetId: id, ip: operator.ip });
    return reply.code(204).send();
  });
};
