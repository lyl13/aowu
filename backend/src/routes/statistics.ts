import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate, requireClinic } from '../auth.js';
import { requestDb } from '../services/db-scope.js';

const rangeSchema = z.object({
  from: z.iso.date(),
  to: z.iso.date()
}).refine((value) => value.from <= value.to, { message: '开始日期不能晚于结束日期', path: ['from'] });

export const statisticRoutes: FastifyPluginAsync = async (app) => {
  app.get('/summary', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const query = rangeSchema.parse(request.query);
    const db = await requestDb(request);
    const [summary] = await db`
      WITH visit_base AS (
        SELECT v.id,v.doctor_id,(v.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day
        FROM visits v
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
      ), prescription_base AS (
        SELECT p.id,p.visit_id,p.total_amount,(p.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,v.doctor_id
        FROM prescriptions p JOIN visits v ON v.id=p.visit_id
        WHERE p.organization_id=${organizationId} AND p.status='completed'
          AND p.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND p.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
      ), treatment_base AS (
        SELECT v.id AS visit_id,v.doctor_id,(v.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,COALESCE(SUM(vt.amount),0) AS amount
        FROM visits v LEFT JOIN visit_treatments vt ON vt.visit_id=v.id
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY v.id,v.doctor_id,(v.created_at AT TIME ZONE 'Asia/Shanghai')::date
      )
      SELECT
        (SELECT COUNT(*) FROM visit_base) AS visit_count,
        (SELECT COUNT(*) FROM prescription_base) AS prescription_count,
        (SELECT COALESCE(SUM(total_amount),0) FROM prescription_base) AS prescription_amount,
        (SELECT COALESCE(SUM(amount),0) FROM treatment_base) AS treatment_amount,
        (SELECT COALESCE(SUM(total_amount),0) FROM prescription_base) + (SELECT COALESCE(SUM(amount),0) FROM treatment_base) AS total_amount
    `;
    const doctors = await db`
      WITH visit_count AS (
        SELECT v.doctor_id,COUNT(*) AS visit_count
        FROM visits v
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY v.doctor_id
      ), rx AS (
        SELECT v.doctor_id,COUNT(*) AS prescription_count,COALESCE(SUM(p.total_amount),0) AS prescription_amount
        FROM prescriptions p JOIN visits v ON v.id=p.visit_id
        WHERE p.organization_id=${organizationId} AND p.status='completed'
          AND p.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND p.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY v.doctor_id
      ), tx AS (
        SELECT v.doctor_id,COALESCE(SUM(vt.amount),0) AS treatment_amount
        FROM visits v JOIN visit_treatments vt ON vt.visit_id=v.id
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY v.doctor_id
      )
      SELECT u.id AS doctor_id,u.name AS doctor_name,COALESCE(visit_count.visit_count,0) AS visit_count,
        COALESCE(rx.prescription_count,0) AS prescription_count,
        COALESCE(rx.prescription_amount,0) AS prescription_amount,
        COALESCE(tx.treatment_amount,0) AS treatment_amount,
        COALESCE(rx.prescription_amount,0)+COALESCE(tx.treatment_amount,0) AS total_amount
      FROM users u LEFT JOIN visit_count ON visit_count.doctor_id=u.id LEFT JOIN rx ON rx.doctor_id=u.id LEFT JOIN tx ON tx.doctor_id=u.id
      WHERE u.organization_id=${organizationId} AND visit_count.doctor_id IS NOT NULL
      ORDER BY total_amount DESC,u.name
    `;
    const days = await db`
      WITH visit_count AS (
        SELECT (v.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,COUNT(*) AS visit_count
        FROM visits v
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY (v.created_at AT TIME ZONE 'Asia/Shanghai')::date
      ), rx AS (
        SELECT (p.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,COUNT(*) AS prescription_count,COALESCE(SUM(p.total_amount),0) AS prescription_amount
        FROM prescriptions p
        WHERE p.organization_id=${organizationId} AND p.status='completed'
          AND p.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND p.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY (p.created_at AT TIME ZONE 'Asia/Shanghai')::date
      ), tx AS (
        SELECT (v.created_at AT TIME ZONE 'Asia/Shanghai')::date AS day,COALESCE(SUM(vt.amount),0) AS treatment_amount
        FROM visits v JOIN visit_treatments vt ON vt.visit_id=v.id
        WHERE v.organization_id=${organizationId} AND v.status='completed'
          AND v.created_at>=(${query.from}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${query.to}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
        GROUP BY (v.created_at AT TIME ZONE 'Asia/Shanghai')::date
      )
      SELECT visit_count.day,COALESCE(visit_count.visit_count,0) AS visit_count,
        COALESCE(rx.prescription_count,0) AS prescription_count,
        COALESCE(rx.prescription_amount,0) AS prescription_amount,
        COALESCE(tx.treatment_amount,0) AS treatment_amount,
        COALESCE(rx.prescription_amount,0)+COALESCE(tx.treatment_amount,0) AS total_amount
      FROM visit_count LEFT JOIN rx ON rx.day=visit_count.day LEFT JOIN tx ON tx.day=visit_count.day ORDER BY day DESC
    `;
    return { range: query, summary, doctors, days };
  });

  app.get('/daily/:date/details', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { date } = z.object({ date: z.iso.date() }).parse(request.params);
    const db = await requestDb(request);
    const visits = await db`
      SELECT v.id,v.diagnosis,v.medical_history,v.advice,v.patient_snapshot,v.completed_at,v.created_at,u.name AS doctor_name
      FROM visits v JOIN users u ON u.id=v.doctor_id
      WHERE v.organization_id=${organizationId} AND v.status='completed'
        AND v.created_at>=(${date}::date AT TIME ZONE 'Asia/Shanghai') AND v.created_at<((${date}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
      ORDER BY v.created_at DESC
    `;
    const visitIds = visits.map((visit) => String(visit.id));
    const prescriptions = visitIds.length ? await db`
      SELECT p.id,p.visit_id,p.prescription_no,p.status,p.usage,p.doses,p.processing_type,p.total_amount,p.completed_at,p.created_at
      FROM prescriptions p
      WHERE p.organization_id=${organizationId} AND p.visit_id IN ${db(visitIds)}
      ORDER BY p.created_at
    ` : [];
    const treatments = visitIds.length ? await db`
      SELECT visit_id,treatment_name_snapshot,unit_snapshot,quantity,unit_price,amount,sequence_no
      FROM visit_treatments
      WHERE visit_id IN ${db(visitIds)}
      ORDER BY visit_id,sequence_no
    ` : [];
    return visits.map((visit) => ({
      ...visit,
      prescriptions: prescriptions.filter((prescription) => prescription.visitId === visit.id),
      treatments: treatments.filter((treatment) => treatment.visitId === visit.id)
    }));
  });

  app.get('/daily/:date/prescriptions', { preHandler: authenticate }, async (request, reply) => {
    const organizationId = requireClinic(request, reply); if (!organizationId) return;
    const { date } = z.object({ date: z.iso.date() }).parse(request.params);
    const db = await requestDb(request);
    return db`
      SELECT p.id,p.prescription_no,p.status,p.usage,p.doses,p.processing_type,p.total_amount,p.completed_at,p.created_at,
             v.diagnosis,v.patient_snapshot,u.name AS doctor_name
      FROM prescriptions p JOIN visits v ON v.id=p.visit_id JOIN users u ON u.id=v.doctor_id
      WHERE p.organization_id=${organizationId} AND p.status='completed'
        AND p.created_at>=(${date}::date AT TIME ZONE 'Asia/Shanghai') AND p.created_at<((${date}::date AT TIME ZONE 'Asia/Shanghai')+INTERVAL '1 day')
      ORDER BY p.created_at DESC
    `;
  });
};
