import { sql, closeDatabase } from './db.js';

export async function runDataRetention(retentionDays = 1095): Promise<{ patients: number; visits: number }> {
  if (!Number.isInteger(retentionDays) || retentionDays < 365) throw new Error('数据保留天数不能少于365天');
  return sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL app.org_id = 'ROOT'");
    const visits = await tx`
      UPDATE visits SET diagnosis='[已按保留策略匿名化]',chief_complaint='',present_history='',medical_history='',advice='',
        patient_snapshot=jsonb_build_object('name','已匿名患者','sex',3,'ageText','','phone','','currentAddress','')
      WHERE COALESCE(completed_at,created_at) < now() - make_interval(days => ${retentionDays})
        AND patient_snapshot->>'name' <> '已匿名患者'
      RETURNING id
    `;
    const patients = await tx`
      UPDATE patients SET name='已匿名患者',sex=3,age_text='',birth_date=NULL,phone='',id_card='',allergy_history='',current_address='',note='',archived_at=COALESCE(archived_at,now())
      WHERE updated_at < now() - make_interval(days => ${retentionDays})
        AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.patient_id=patients.id AND COALESCE(v.completed_at,v.created_at) >= now() - make_interval(days => ${retentionDays}))
        AND name <> '已匿名患者'
      RETURNING id
    `;
    await tx`INSERT INTO privacy_cleanup_logs(cleanup_type,affected_rows,detail) VALUES ('retention_anonymization',${patients.length + visits.length},${JSON.stringify({ retentionDays, patients: patients.length, visits: visits.length })}::jsonb)`;
    return { patients: patients.length, visits: visits.length };
  });
}

if (process.argv[1]?.endsWith('retention.ts') || process.argv[1]?.endsWith('retention.js')) {
  runDataRetention(Number(process.env.DATA_RETENTION_DAYS || 1095))
    .then((result) => console.log(JSON.stringify(result)))
    .finally(() => closeDatabase());
}
