-- 阶段 B 修正：rls_effective_org() 对非 uuid 值（如 ROOT）直接 ::uuid 会抛 22P02，
-- 导致 enterprise 触发写策略时 fail-open 变成 500。此处以 CREATE OR REPLACE 安装安全版本：
-- 仅当值是合法 uuid 时返回该 uuid，否则返回 NULL（写策略据此静默拦截，不抛错）。
CREATE OR REPLACE FUNCTION rls_effective_org() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
   WHERE current_setting('app.org_id', true) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' $$;
