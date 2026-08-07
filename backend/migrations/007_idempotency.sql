-- 完成接诊幂等保护：同一客户端 idempotencyKey 重复提交返回首次结果，
-- 避免双击/网络重试造成重复开方。新增独立表，不影响任何既有表（非破坏性）。
CREATE TABLE IF NOT EXISTS visit_completion_idempotency (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS visit_completion_idempotency_created_at_idx
  ON visit_completion_idempotency(created_at);
