-- 刷新令牌 / 会话延长（多设备会话管理，阶段 C 增强）
-- ============================================================
-- 在既有 sessions 表上扩展：
--   - refresh_token_hash：refresh token 的 SHA-256 哈希（不存明文，防泄露）。
--     每次刷新（rotation）复用同一 session 行，覆盖 refresh_token_hash + refresh_expires_at，
--     使旧 refresh token 立即失效（防重放）。
--   - refresh_expires_at：refresh token 的绝对过期时间。
-- access token 仍走 sessions.expires_at；refresh 仅用于换取新 access token。

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS refresh_token_hash text,
  ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz;

-- 按 refresh 哈希查会话（登出/刷新时按 refresh token 定位 session）。
CREATE INDEX IF NOT EXISTS sessions_refresh_hash_idx
  ON sessions (refresh_token_hash)
  WHERE refresh_token_hash IS NOT NULL;
