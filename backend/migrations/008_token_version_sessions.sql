-- 阶段 A（P0 认证）：
-- A1. 改密即失效（token_version）：users 增加 token_version，登录 JWT 携带此值。
--      每次修改密码（含企业重置他人密码）都 +1，使所有旧 JWT 立刻失效。

-- A2. 服务端 token 吊销 / 强制下线：sessions 记录每次签发的 JWT（jti），
--      可精确吊销某个设备 / 某个人，实现后台强制下线。

ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sessions (
  jti uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  device text NOT NULL DEFAULT '',
  ip inet
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id, issued_at DESC);
