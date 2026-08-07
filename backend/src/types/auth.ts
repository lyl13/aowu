export type UserRole = 'enterprise_admin' | 'clinic_admin' | 'doctor' | 'assistant';

export interface AuthUser {
  id: string;
  organizationId: string | null;
  account: string;
  name: string;
  role: UserRole;
  permissions: Record<string, { view?: boolean; edit?: boolean }>;
  mustChangePassword: boolean;
  tokenVersion: number;
}

export interface AccessTokenPayload {
  sub: string;
  org: string | null;
  account: string;
  name: string;
  role: UserRole;
  /** token_version，用于"改密即失效"：与库中 users.token_version 比对，不一致即 401。 */
  ver: number;
  /** 会话唯一 id，用于服务端吊销 / 强制下线。 */
  jti: string;
}

