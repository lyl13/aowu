import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import sensible from '@fastify/sensible';
import { randomUUID } from 'node:crypto';
import { sql } from '../src/db.js';
import { config } from '../src/config.js';
import { registerAuthSupport } from '../src/auth.js';
import { closeRequestDb } from '../src/services/db-scope.js';
import { normalizeError } from '../src/errors.js';
import { draftRoutes } from '../src/routes/drafts.js';
import type { AccessTokenPayload } from '../src/types/auth.js';

/**
 * 草稿 patientId 同机构归属校验 —— 真实 PostgreSQL + Fastify + JWT + RLS 集成测试。
 *
 * 覆盖（草稿跨机构挂靠 H2）：
 *   - 同机构患者：POST/PUT 允许；
 *   - 他机构患者：POST/PUT 返回 400 且不留脏数据；
 *   - patientId 为 null：POST 成功、PUT 清空绑定；
 *   - patientId 省略（POST 成功；PUT 表示"保持原绑定不变"，不改动 patient_id）；
 *   - 随机不存在 patientId：POST/PUT 400，原始数据不变；
 *   - 本机构用户不能更新/挂靠其他机构的草稿（404），且 B 机构数据不被改动；
 *   - 非法 UUID：400（VALIDATION_ERROR），不 500；
 *   - 跨机构失败后，连接 / RLS 上下文不被污染。
 *
 * 安全守卫（防误连生产库）：
 *   - 强制 NODE_ENV=test（vitest.config 已统一注入）+ 测试库名含 "test" 或显式 ALLOW_INTEGRATION_TEST_DB=true；
 *     不满足 → 直接抛错使套件 FAIL，绝不 skip。
 *   - 只有明确网络不可达错误（ECONNREFUSED / ENOTFOUND / ETIMEDOUT / EAI_AGAIN）→ describe.skipIf 显式跳过；
 *     认证失败 / 密码错 / 权限错 / 库名错 → 抛出使测试失败。
 */
const NETWORK_UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/** 测试库安全守卫：不满足返回 true（通过），否则抛出（FAIL）。返回实际连接库名。 */
function assertTestDbSafety(): string {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(`集成测试禁止在非 test 环境运行（当前 NODE_ENV=${process.env.NODE_ENV}）。请以 NODE_ENV=test 运行。`);
  }
  let dbname = '';
  try {
    dbname = new URL(config.DATABASE_URL).pathname.replace(/^\//, '') || '';
  } catch {
    /* DATABASE_URL 无法解析则 dbname 留空，交给下方判断兜底 */
  }
  if (!dbname.includes('test') && process.env.ALLOW_INTEGRATION_TEST_DB !== 'true') {
    throw new Error(
      `禁止对疑似生产/开发数据库运行集成测试。检测到数据库 "${dbname}"。` +
      `请改用独立测试库（库名应包含 "test"，当前 ${config.DATABASE_URL.replace(/:\/\/[^@]+@/, '://***:***@')}），` +
      `或在确认安全后显式设置 ALLOW_INTEGRATION_TEST_DB=true。`
    );
  }
  return dbname;
}

// 实际连接的数据库名（安全输出用，密码隐藏见上方 replace）。
const connectedDbName = assertTestDbSafety();

// ── 工具：机构上下文执行 DB 操作（FORCE RLS 表需要） ──────────────────────────

/**
 * ROOT 上下文：用于豁免表（organizations/users/sessions）与「含 rls_is_root() 分支」的表
 * （prescription_drafts、visits、prescriptions、processing_orders、app_settings 等）。
 * 注意：patients 的 INSERT/DELETE 策略（migration 009）不含 rls_is_root()，ROOT 下不可写，
 *       因此 patients 的读写必须改用 withOrg(<机构uuid>)。
 */
async function withRoot<T>(fn: (db: typeof sql) => Promise<T>): Promise<T> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    await db.unsafe(`SET LOCAL app.org_id = 'ROOT'`);
    const out = await fn(db);
    await db.unsafe('COMMIT');
    return out;
  } catch (e) {
    await db.unsafe('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

/**
 * 指定机构 uuid 上下文（诊所账号语义）：用于 patients 等「不含 rls_is_root()」的表
 * （patients_rls_insert/update/delete 只接受 organization_id = rls_effective_org()）。
 */
async function withOrg<T>(orgId: string, fn: (db: typeof sql) => Promise<T>): Promise<T> {
  const db = await sql.reserve();
  try {
    await db.unsafe('BEGIN');
    await db.unsafe(`SET LOCAL app.org_id = '${orgId}'`);
    const out = await fn(db);
    await db.unsafe('COMMIT');
    return out;
  } catch (e) {
    await db.unsafe('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}

// 本次运行的唯一标识 + 统一测试账号（users.account 与 JWT payload.account 必须一致）。
const runId = 'drfv_' + randomUUID().slice(0, 8);
const orgCodeA = `draftorg_a_${runId}`;
const orgCodeB = `draftorg_b_${runId}`;
const accountA = `drfdoc_a_${runId}`;
const accountB = `drfdoc_b_${runId}`;

let dbAvailable: boolean;
let skipReason = '';
let app: FastifyInstance | undefined;
let userIdA = '';
let patientInA = '';
let patientInB = '';
let orgA = '';
let orgB = '';

// 顶层连通性探测：仅网络不可达才跳过；认证/密码/权限/库名等错误必须抛出使 FAIL。
try {
  await sql`SELECT 1`;
  dbAvailable = true;
} catch (e) {
  const code = (e as { code?: string })?.code;
  if (code && NETWORK_UNREACHABLE_CODES.has(code)) {
    dbAvailable = false;
    skipReason = `数据库网络不可达（${code}）`;
  } else {
    throw new Error(`集成测试连接探测失败（${code ?? (e as Error)?.message}）。这不是网络不可达，不得跳过。`, { cause: e });
  }
}

/** 提供与正式 server.ts 一致的插件与请求级事务收尾（L1）+ 统一错误归一化。 */
async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false, trustProxy: true });
  await instance.register(sensible);
  await instance.register(jwt, { secret: '0123456789012345678901234567890123456789' });
  await registerAuthSupport(instance);
  instance.setErrorHandler((error, request, reply) => {
    (request as never as { txRollback?: boolean }).txRollback = true;
    const normalized = normalizeError(error);
    return reply.code(normalized.statusCode).send(normalized);
  });
  instance.addHook('onResponse', async (request) => {
    const rollback = !!(request as never as { txRollback?: boolean }).txRollback;
    await closeRequestDb(request as never, rollback);
  });
  await instance.register(draftRoutes, { prefix: '/api/drafts' });
  return instance;
}

describe.skipIf(!dbAvailable)('草稿 patientId 同机构归属校验（集成）', () => {
  beforeAll(async () => {
    if (!dbAvailable) {
      // 仅网络不可达会进到这里（skip 分支）；此处作为双保险，不抛错只返回。
      return;
    }
    // 初始化失败一律抛出 → 套件 FAIL，绝不静默 catch。
    // 第一步：ROOT 上下文创建豁免表数据（organizations / users，二者均无 RLS 约束）。
    let ubId = '';
    await withRoot(async (db) => {
      const [oa] = await db<{ id: string }[]>`
        INSERT INTO organizations (code, name) VALUES (${orgCodeA}, '草稿归属校验诊所A') RETURNING id`;
      const [ob] = await db<{ id: string }[]>`
        INSERT INTO organizations (code, name) VALUES (${orgCodeB}, '草稿归属校验诊所B') RETURNING id`;
      orgA = oa!.id;
      orgB = ob!.id;

      // 诊所 A 医生：account 用统一 accountA；token_version=0，must_change_password=false，enabled=true。
      const [ua] = await db<{ id: string }[]>`
        INSERT INTO users (organization_id, account, password_hash, name, role, token_version, must_change_password, enabled)
        VALUES (${orgA}, ${accountA}, 'x', '诊所A医生', 'doctor', 0, false, true) RETURNING id`;
      userIdA = ua!.id;

      // 诊所 B 专属用户（B 机构数据创建人应属于 B 机构）。
      const [ub] = await db<{ id: string }[]>`
        INSERT INTO users (organization_id, account, password_hash, name, role, token_version, must_change_password, enabled)
        VALUES (${orgB}, ${accountB}, 'x', '诊所B医生', 'doctor', 0, false, true) RETURNING id`;
      ubId = ub!.id;
    });

    // 第二步：patients 的 INSERT 策略（migration 009）不含 rls_is_root()，ROOT 下触发 42501，
    // 因此患者必须在「机构 uuid 上下文」（诊所账号语义）中创建——分别在 A/B 机构上下文各插一名。
    await withOrg(orgA, async (db) => {
      const [pa] = await db<{ id: string }[]>`
        INSERT INTO patients (organization_id, name, phone, created_by, updated_by)
        VALUES (${orgA}, '甲患者', '13800000001', ${userIdA}, ${userIdA}) RETURNING id`;
      patientInA = pa!.id;
    });
    await withOrg(orgB, async (db) => {
      const [pb] = await db<{ id: string }[]>`
        INSERT INTO patients (organization_id, name, phone, created_by, updated_by)
        VALUES (${orgB}, '乙患者', '13800000002', ${ubId}, ${ubId}) RETURNING id`;
      patientInB = pb!.id;
    });

    app = await buildApp();
    await app.ready();

    const jti = randomUUID();
    const payload: AccessTokenPayload = {
      sub: userIdA, org: orgA, account: accountA, name: '诊所A医生', role: 'doctor', ver: 0, jti
    };
    const tokenA = app.jwt.sign(payload);
    beforeEachApp = app;
    beforeEachToken = tokenA;
    await withRoot(async (db) => {
      await db`
        INSERT INTO sessions (jti, user_id, issued_at, expires_at, device)
        VALUES (${jti}, ${userIdA}, now(), now() + interval '1 hour', 'test')`;
    });
  });

  // afterAll 清理：按外键依赖顺序；orgA/orgB 可能尚未赋值（beforeAll 部分失败），需以非空 ID 过滤。
  // 用 orgCode 兜底：优先按已成功创建的非空 org id 清理，避免 IN ('','') 等报错。
  afterAll(async () => {
    if (app) await app.close();
    if (!dbAvailable) return;
    // 清理按外键依赖 + RLS 策略约束分步进行：
    // - prescription_drafts / users / sessions / organizations 均可用 ROOT（豁免表或含 rls_is_root() 策略）。
    // - patients 的 DELETE 策略（migration 009）不含 rls_is_root()，必须用「机构 uuid 上下文」删除。
    try {
      const oids: string[] = [orgA, orgB].filter((v): v is string => !!v);
      if (oids.length) {
        // 患者：分别在 A/B 机构上下文删除（42501 规避）。
        for (const oid of oids) {
          await withOrg(oid, async (db) => {
            await db`DELETE FROM patients WHERE organization_id = ${oid}`;
          });
        }
        // 其余表：ROOT 上下文按外键依赖顺序清理。
        await withRoot(async (db) => {
          await db`DELETE FROM prescription_drafts WHERE organization_id = ANY(${oids}::uuid[])`;
          // audit_logs.operator_id REFERENCES users(id) ON DELETE RESTRICT，须先删 audit_logs。
          await db`DELETE FROM audit_logs WHERE operator_id IN (
            SELECT id FROM users WHERE organization_id = ANY(${oids}::uuid[]))`;
          await db`DELETE FROM sessions WHERE user_id IN (
            SELECT id FROM users WHERE organization_id = ANY(${oids}::uuid[]))`;
          await db`DELETE FROM users WHERE organization_id = ANY(${oids}::uuid[])`;
          await db`DELETE FROM organizations WHERE id = ANY(${oids}::uuid[])`;
        });
      } else {
        // org 未成功创建：按唯一代号精确清理，避免误删。
        await withRoot(async (db) => {
          await db`DELETE FROM organizations WHERE code IN (${orgCodeA}, ${orgCodeB})`;
      });
      }
    } catch (e) {
      // 清理失败只记录（不掩盖原测试错误）。
      console.warn('[cleanup warn] draft-org-validation cleanup failed:', (e as Error)?.message);
    }
    // 不调用全局 closeDatabase()：Vitest 按文件隔离 worker，进程退出时连接池随之释放。
  });

  // 用模块变量在 beforeAll 与用例之间传递 app/token。
  let beforeEachApp: FastifyInstance | undefined;
  let beforeEachToken = '';

  function headers() {
    return { authorization: `Bearer ${beforeEachToken}` };
  }
  function postDraft(payloadBody: Record<string, unknown> & { patientId?: string | null }) {
    return beforeEachApp!.inject({
      method: 'POST', url: '/api/drafts', headers: headers(),
      payload: { title: 't', payload: {}, ...payloadBody }
    });
  }
  function putDraft(draftId: string, payloadBody: Record<string, unknown> & { patientId?: string | null }) {
    return beforeEachApp!.inject({
      method: 'PUT', url: `/api/drafts/${draftId}`, headers: headers(),
      payload: { title: 't2', payload: {}, ...payloadBody }
    });
  }
  function putDraftTitle(draftId: string, payloadBody: Record<string, unknown>) {
    return beforeEachApp!.inject({
      method: 'PUT', url: `/api/drafts/${draftId}`, headers: headers(),
      payload: payloadBody
    });
  }
  async function getDraftRow(draftId: string) {
    return withRoot(async (db) => {
      const r = await db<{ patientId: string | null; title: string; updatedById: string | null }[]>`
        SELECT patient_id AS "patientId", title, updated_by AS "updatedById"
        FROM prescription_drafts WHERE id = ${draftId}`;
      return r[0];
    });
  }

  it('前置日志：实际连接库名', () => {
    expect(dbAvailable).toBe(true);
    // 仅打印库名（密码已在 assertTestDbSafety 的报错文案/此处不打印 URL）。
    process.stdout.write(`[draft-org-validation] connected DB: ${connectedDbName}\n`);
  });

  it('同机构患者 → POST 创建草稿成功（201）', async () => {
    const res = await postDraft({ patientId: patientInA });
    expect(res.statusCode).toBe(201);
    expect(res.json().patientId).toBe(patientInA);
  });

  it('他机构患者 → POST 返回 400，且数据库不产生脏数据', async () => {
    const res = await postDraft({ patientId: patientInB });
    expect(res.statusCode).toBe(400);
    const count = await withRoot(async (db) => {
      const [r] = await db<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM prescription_drafts WHERE patient_id = ${patientInB}`;
      return r!.n;
    });
    expect(count).toBe(0);
  });

  it('patientId 为 null → POST 成功（201）', async () => {
    const res = await postDraft({ patientId: null });
    expect(res.statusCode).toBe(201);
    expect(res.json().patientId).toBeNull();
  });

  it('patientId 省略 → POST 成功且绑定为空', async () => {
    const res = await postDraft({});
    expect(res.statusCode).toBe(201);
    expect(res.json().patientId).toBeNull();
  });

  it('同机构患者 → PUT 更新成功（从 null 绑定改为 patientInA）', async () => {
    const created = await postDraft({ patientId: null });
    expect(created.statusCode).toBe(201);
    const draftId = created.json().id;
    const res = await putDraft(draftId, { patientId: patientInA });
    expect(res.statusCode).toBe(200);
    expect(res.json().patientId).toBe(patientInA);
    const row = await getDraftRow(draftId);
    expect(row?.patientId).toBe(patientInA);
  });

  it('他机构患者 → PUT 返回 400，且原 patient_id 不变', async () => {
    const created = await postDraft({ patientId: patientInA });
    expect(created.statusCode).toBe(201);
    const draftId = created.json().id;
    const res = await putDraft(draftId, { patientId: patientInB });
    expect(res.statusCode).toBe(400);
    const row = await getDraftRow(draftId);
    expect(row?.patientId).toBe(patientInA);
  });

  it('patientId 显式 null → PUT 成功并清空绑定', async () => {
    const created = await postDraft({ patientId: patientInA });
    const draftId = created.json().id;
    const res = await putDraft(draftId, { patientId: null });
    expect(res.statusCode).toBe(200);
    const row = await getDraftRow(draftId);
    expect(row?.patientId).toBeNull();
  });

  it('PUT 省略 patientId → 保持原绑定不变（不意外清空患者）', async () => {
    // 绑定为 A 患者后，省略 patientId 更新标题 → patient_id 应保持 patientInA。
    const created = await postDraft({ patientId: patientInA });
    const draftId = created.json().id;
    const res = await putDraftTitle(draftId, { title: '改了标题', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().patientId).toBe(patientInA); // 响应不丢绑定
    const row = await getDraftRow(draftId);
    expect(row?.patientId).toBe(patientInA);
    expect(row?.title).toBe('改了标题');
  });

  it('随机不存在的 patientId → POST 返回 400', async () => {
    const res = await postDraft({ patientId: randomUUID() });
    expect(res.statusCode).toBe(400);
  });

  it('随机不存在的 patientId → PUT 返回 400，原数据不变', async () => {
    const created = await postDraft({ patientId: patientInA });
    const draftId = created.json().id;
    const res = await putDraft(draftId, { patientId: randomUUID() });
    expect(res.statusCode).toBe(400);
    const row = await getDraftRow(draftId);
    expect(row?.patientId).toBe(patientInA);
  });

  it('本机构用户不能更新其他机构的草稿（404），且 B 机构数据完全不变', async () => {
    // 在诊所 B 造一个草稿。
    const otherDraftId = await withRoot(async (db) => {
      const [d] = await db<{ id: string }[]>`
        INSERT INTO prescription_drafts (organization_id, patient_id, title, patient_name, payload, created_by, updated_by)
        VALUES (${orgB}, ${patientInB}, 'B家原始标题', '乙患者', '{}'::jsonb,
          (SELECT id FROM users WHERE organization_id=${orgB} LIMIT 1),
          (SELECT id FROM users WHERE organization_id=${orgB} LIMIT 1)) RETURNING id`;
      return d!.id;
    });
    const before = await getDraftRow(otherDraftId);
    // A 用户更新 B 草稿 → A 机构作用域内不可见 → 404。
    const res = await putDraftTitle(otherDraftId, { title: '恶意改标题', patientId: patientInA, payload: {} });
    expect(res.statusCode).toBe(404);
    // ROOT 复查：B 草稿 patient_id / title / updated_by 均未改变。
    const after = await getDraftRow(otherDraftId);
    expect(after?.patientId).toBe(before?.patientId);
    expect(after?.title).toBe(before?.title);
    expect(after?.updatedById).toBe(before?.updatedById);
  });

  it('非法 UUID 的 patientId → 400（VALIDATION_ERROR），而非 500', async () => {
    const res = await postDraft({ patientId: 'not-a-uuid' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_ERROR');
  });

  it('跨机构失败后，下一次正常请求仍成功（连接/RLS 上下文未被污染）', async () => {
    const failRes = await postDraft({ patientId: patientInB });
    expect(failRes.statusCode).toBe(400);
    const okRes = await postDraft({ patientId: patientInA });
    expect(okRes.statusCode).toBe(201);
    expect(okRes.json().patientId).toBe(patientInA);
  });
});

// skip 分支：DB 不可达时才显示 skipped 及其原因（绝不显示为 passed）。
if (!dbAvailable) {
  describe.skipIf(true)(`草稿集成测试因数据库不可达已整体跳过（原因：${skipReason}）`, () => {
    it('skipped：数据库网络不可达', () => {
      expect(dbAvailable).toBe(true);
    });
  });
}
