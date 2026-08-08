/**
 * 敏感字段脱敏工具。
 * 用于审计日志等返回给普通诊所成员的字段，避免暴露完整手机号 / 地址 / IP 等隐私信息。
 */

/** 手机号脱敏：保留前 3 位 + 后 4 位。 */
export function maskPhone(phone: unknown): unknown {
  if (typeof phone !== 'string' || phone.length < 7) return phone;
  return phone.slice(0, 3) + '****' + phone.slice(-4);
}

/** IP 脱敏：保留前两个网段，其余打码。 */
export function maskIp(ip: unknown): unknown {
  if (typeof ip !== 'string') return ip;
  const v4 = ip.match(/^(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}/);
  if (v4) return `${v4[1]}.***.***`;
  // IPv6 或其它：只留首段
  const v6 = ip.match(/^([0-9a-fA-F:]{1,6}|::)/);
  if (v6) return `${v6[1]}:***`;
  return ip;
}

/** 对包含敏感键的扁平对象做脱敏（用于审计 detail 等 jsonb 对象）。 */
const SENSITIVE_PHONE_KEYS = ['phone', 'receiverPhone', 'receiver_phone', 'mobile', 'tel', 'contactPhone'];
const SENSITIVE_ADDRESS_KEYS = ['address', 'currentAddress', 'current_address', 'receiverAddress', 'receiver_address', 'region', 'ip'];
const SENSITIVE_NAME_KEYS = ['name', 'receiver', 'patientName', 'idcard', 'idCard'];

/** 递归脱敏一个 JSON 值（对已知敏感 key 值打码）。 */
export function desensitizeValue(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => desensitizeValue(v));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = desensitizeValue(v, k);
    }
    return out;
  }
  if (typeof value === 'string') {
    if (SENSITIVE_PHONE_KEYS.includes(key) || /phone|mobile|tel/i.test(key)) {
      if (/^1\d{10}$/.test(value)) return maskPhone(value);
    }
    if (SENSITIVE_ADDRESS_KEYS.includes(key) || /address|region|ip/i.test(key)) {
      return value.length > 12 ? value.slice(0, 12) + '…' : value;
    }
    if (SENSITIVE_NAME_KEYS.includes(key) && /^(name|receiver|patientName|idcard|idCard)$/i.test(key) && value.length > 1) {
      return value[0] + '**';
    }
  }
  return value;
}

/** 对审计日志行做脱敏：脱敏 ip，并脱敏 detail 对象。 */
export function desensitizeAuditRow<T extends { ip?: unknown; detail?: unknown }>(row: T): T {
  const out = { ...row };
  if (out.ip !== undefined) out.ip = maskIp(out.ip);
  if (out.detail !== undefined) out.detail = desensitizeValue(out.detail);
  return out;
}
