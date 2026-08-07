-- ===============================================================
-- 020 审计加固：audit_logs 写保护仅限 ROOT（维护/清理逃生口）
--
-- 背景（见 docs/上线前审计_第二轮.md H4 & ARCHITECTURE_REVIEW_V2.md 11.2）：
--   011 为 audit_logs 建立了 select/insert/update/delete 四策略，写口径为
--   "ROOT 或本机构"，使【诊所账号】理论上可对本机构审计行 UPDATE/DELETE，
--   削弱审计完整性。审计日志的业务语义应"只追加、不可改、不可删"。
--
--   但 audit_logs 是 FORCE ROW LEVEL SECURITY，且应用连接角色（owner herbal）
--   无 BYPASSRLS——若【彻底删除】update/delete 策略，则连 ROOT 也无权清理
--   审计行，导致：
--     1) 集成测试清理（tests/draft-org-validation.test.ts 的
--        `DELETE FROM audit_logs`，ROOT 上下文）永久残留；
--     2) 数据库维护 / 演示数据清理（audit_logs → users → organizations）
--        无法进行。
--
--   因此参照既有「仅维护可写」模式（migration 015 的 pricing_policy_version：
--      UPDATE/DELETE 仅 rls_is_root()，诊所不可写）：
--   - SELECT  ：ROOT 或本机构（不变，011 保留）
--   - INSERT  ：ROOT 或本机构（不变，011 保留）
--   - UPDATE/DELETE：仅 ROOT（本次收紧），诊所账号不得改/删审计行，
--                    但 ROOT/维护可清理（测试清理、数据库维护逃生口）。
-- ===============================================================

DROP POLICY IF EXISTS audit_logs_rls_update ON audit_logs;
DROP POLICY IF EXISTS audit_logs_rls_delete ON audit_logs;

CREATE POLICY audit_logs_rls_update ON audit_logs FOR UPDATE
  USING ( rls_is_root() )
  WITH CHECK ( rls_is_root() );

CREATE POLICY audit_logs_rls_delete ON audit_logs FOR DELETE
  USING ( rls_is_root() );

