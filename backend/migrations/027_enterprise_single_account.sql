-- 027 企业端单账号 + 不可删除保护
-- ============================================================
-- 需求：
--   1) 企业端（organization_id IS NULL）只允许存在一个账号；
--   2) 该企业账号无法被删除（也不应被停用）。
--
-- 实现：
--   - 部分唯一索引：保证 organization_id IS NULL 的用户至多一行。
--   - BEFORE DELETE 触发器：禁止删除企业账号；BEFORE UPDATE 触发器：禁止停用（enabled=false）。
--   - 提供逃生开关 app.bypass_enterprise_guard='true'，供一次性演示数据清理时临时放行，
--     避免与「上线前清理 seed 灌入的 demo enterprise 账号」冲突。

-- 1) 单企业账号：organization_id IS NULL 的唯一性
CREATE UNIQUE INDEX IF NOT EXISTS users_single_enterprise_admin
  ON users ((1))
  WHERE organization_id IS NULL;
-- 说明：对 organization_id IS NULL 的行，索引键恒为常量 1，故全表至多一行命中该索引。

-- 2) 保护触发器：禁止删除 / 停用企业账号
CREATE OR REPLACE FUNCTION guard_enterprise_admin() RETURNS trigger AS $$
DECLARE
  bypass text;
BEGIN
  bypass := current_setting('app.bypass_enterprise_guard', true);
  IF bypass = 'true' THEN
    RETURN NEW; -- 逃生：一次性清理/维护放行
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.organization_id IS NULL THEN
      RAISE EXCEPTION '企业账号不可删除';
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.organization_id IS NULL AND NEW.enabled IS DISTINCT FROM OLD.enabled AND NEW.enabled = false THEN
      RAISE EXCEPTION '企业账号不可停用';
    END IF;
    RETURN NEW;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_enterprise_admin_delete ON users;
CREATE TRIGGER trg_guard_enterprise_admin_delete
  BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION guard_enterprise_admin();

DROP TRIGGER IF EXISTS trg_guard_enterprise_admin_update ON users;
CREATE TRIGGER trg_guard_enterprise_admin_update
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION guard_enterprise_admin();
