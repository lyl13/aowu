import type { Sql, TransactionSql } from 'postgres';

interface AuditInput {
  organizationId: string | null;
  operatorId: string | null;
  action: string;
  targetType: string;
  targetId?: string;
  detail?: Record<string, unknown>;
  ip?: string;
}

export async function writeAudit(database: Sql | TransactionSql, input: AuditInput): Promise<void> {
  await database`
    INSERT INTO audit_logs (organization_id, operator_id, action, target_type, target_id, detail, ip)
    VALUES (${input.organizationId}, ${input.operatorId}, ${input.action}, ${input.targetType},
      ${input.targetId ?? null}, ${JSON.stringify(input.detail ?? {})}::jsonb, ${input.ip ?? null})
  `;
}
