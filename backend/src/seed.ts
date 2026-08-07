import argon2 from 'argon2';
import { sql, closeDatabase } from './db.js';

async function seed(): Promise<void> {
  const demoPassword = process.env.SEED_DEMO_PASSWORD;
  if (!demoPassword || demoPassword.length < 12) throw new Error('运行种子前必须设置至少12位的 SEED_DEMO_PASSWORD');
  const passwordHash = await argon2.hash(demoPassword);
  const [organization] = await sql<{ id: string }[]>`
    INSERT INTO organizations (code,name,address,phone) VALUES ('demo','示例中医诊所','陕西省西安市','029-00000000')
    ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name RETURNING id
  `;
  if (!organization) throw new Error('Failed to create demo organization');
  await sql`INSERT INTO users (organization_id,account,password_hash,name,role,must_change_password)
    VALUES (NULL,'enterprise',${passwordHash},'企业管理员','enterprise_admin',true)
    ON CONFLICT (organization_id,account) DO UPDATE SET password_hash=EXCLUDED.password_hash,enabled=true`;
  await sql`INSERT INTO users (organization_id,account,password_hash,name,role,must_change_password)
    VALUES (${organization.id},'clinic',${passwordHash},'诊所管理员','clinic_admin',true)
    ON CONFLICT (organization_id,account) DO UPDATE SET password_hash=EXCLUDED.password_hash,enabled=true`;
  const drugs = [
    ['YP0001','EXT0001','黄芪',0.08],['YP0002','EXT0002','当归',0.15],['YP0003','EXT0003','白术',0.11],
    ['YP0004','EXT0004','茯苓',0.09],['YP0005','EXT0005','砂仁',0.20],['YP0006','EXT0006','炙甘草',0.07]
  ] as const;
  for (const [internalCode,externalCode,name,price] of drugs) {
    await sql`INSERT INTO drugs (internal_code,external_code,name,settlement_price) VALUES (${internalCode},${externalCode},${name},${price})
      ON CONFLICT (internal_code) DO UPDATE SET external_code=EXCLUDED.external_code,name=EXCLUDED.name,settlement_price=EXCLUDED.settlement_price`;
  }
  console.log('Seed complete. Demo clinic code: demo; account: clinic; temporary password comes from SEED_DEMO_PASSWORD.');
}

seed().finally(closeDatabase).catch((error) => { console.error(error); process.exitCode = 1; });
