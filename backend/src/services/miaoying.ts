import type { Sql } from 'postgres';
import { config } from '../config.js';

type ApiEnvelope<T> = { code?: number | string; msg?: string; message?: string; data?: T };

export class MiaoyingError extends Error {
  constructor(message: string, public readonly code = 'MIAOYING_ERROR', public readonly response?: unknown) {
    super(message);
  }
}

let cachedToken = '';
let tokenObtainedAt = 0;
let loginPromise: Promise<string> | null = null;

function endpoint(path: string): string {
  return `${config.MIAOYING_BASE_URL.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
}

async function jsonRequest<T>(path: string, init: RequestInit, token = ''): Promise<ApiEnvelope<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.MIAOYING_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint(path), {
      ...init,
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.headers ?? {})
      }
    });
    const raw = await response.text();
    let body: ApiEnvelope<T>;
    try { body = raw ? JSON.parse(raw) as ApiEnvelope<T> : {}; }
    catch { throw new MiaoyingError('妙应返回了无法解析的数据', 'MIAOYING_BAD_RESPONSE'); }
    if (!response.ok || (body.code != null && String(body.code) !== '200')) {
      throw new MiaoyingError(body.msg || body.message || `妙应接口请求失败（${response.status}）`, String(body.code || response.status), body);
    }
    return body;
  } catch (error) {
    if (error instanceof MiaoyingError) throw error;
    if (error instanceof Error && error.name === 'AbortError') throw new MiaoyingError('妙应接口请求超时', 'MIAOYING_TIMEOUT');
    throw new MiaoyingError('无法连接妙应接口', 'MIAOYING_NETWORK_ERROR');
  } finally {
    clearTimeout(timeout);
  }
}

async function login(): Promise<string> {
  if (!config.MIAOYING_ENABLED) throw new MiaoyingError('妙应接口尚未启用', 'MIAOYING_DISABLED');
  if (!config.MIAOYING_USERNAME || !config.MIAOYING_PASSWORD) throw new MiaoyingError('妙应账号或密码未配置', 'MIAOYING_CONFIG_MISSING');
  const result = await jsonRequest<string>('apiAuth/login', {
    method: 'POST',
    body: JSON.stringify({ username: config.MIAOYING_USERNAME, password: config.MIAOYING_PASSWORD })
  });
  const token = String(result.data || '');
  if (!token) throw new MiaoyingError('妙应认证成功但未返回Token', 'MIAOYING_TOKEN_MISSING', result);
  cachedToken = token;
  tokenObtainedAt = Date.now();
  return token;
}

async function getToken(force = false): Promise<string> {
  if (!force && cachedToken && Date.now() - tokenObtainedAt < 10 * 60 * 1000) return cachedToken;
  if (!force && cachedToken) {
    try {
      const refreshed = await jsonRequest<string>('system/apiAuth/refreshToken', { method: 'GET' }, cachedToken);
      cachedToken = String(refreshed.data || cachedToken);
      tokenObtainedAt = Date.now();
      return cachedToken;
    } catch {
      cachedToken = '';
    }
  }
  if (!loginPromise) loginPromise = login().finally(() => { loginPromise = null; });
  return loginPromise;
}

async function authorized<T>(path: string, init: RequestInit): Promise<ApiEnvelope<T>> {
  try { return await jsonRequest<T>(path, init, await getToken()); }
  catch (error) {
    if (error instanceof MiaoyingError && ['401', '403'].includes(error.code)) {
      cachedToken = '';
      return jsonRequest<T>(path, init, await getToken(true));
    }
    throw error;
  }
}

export type MiaoyingGoods = {
  goodCode?: string; title?: string; specs?: string; unit?: string; salePrice?: number;
  outDecMethod?: string; outSpecRequ?: string; cateId?: number | string; cateTitle?: string;
};

export async function downloadGoods(input: { companyCode?: string; subCompanyName?: string; subCompanyCode?: string }): Promise<MiaoyingGoods[]> {
  const response = await authorized<MiaoyingGoods[]>('system/syncData/prescinfo/downloadGoods', { method: 'POST', body: JSON.stringify(input) });
  return Array.isArray(response.data) ? response.data : [];
}

export async function pushOrder(payload: Record<string, unknown>): Promise<ApiEnvelope<unknown>> {
  return authorized('system/syncData/prescinfo/pushOrder', { method: 'POST', body: JSON.stringify(payload) });
}

const field = (row: Record<string, unknown>, camel: string, snake = camel) => row[camel] ?? row[snake];
const asString = (value: unknown) => value == null ? '' : String(value);
function bounded(label: string, value: unknown, max = 30, required = false): string {
  const text = asString(value).trim();
  if (required && !text) throw new MiaoyingError(`${label}不能为空`, 'MIAOYING_VALIDATION_ERROR');
  if ([...text].length > max) throw new MiaoyingError(`${label}不能超过${max}个汉字`, 'MIAOYING_VALIDATION_ERROR');
  return text;
}

export async function buildOrderPayload(db: Sql, prescriptionId: string, organizationId: string): Promise<Record<string, unknown>> {
  const [prescription] = await db<Record<string, unknown>[]>`
    SELECT p.*,v.diagnosis,v.medical_history,v.advice,v.patient_snapshot,u.name AS doctor_name,
      o.name AS organization_name,o.code AS organization_code
    FROM prescriptions p JOIN visits v ON v.id=p.visit_id JOIN users u ON u.id=v.doctor_id
    JOIN organizations o ON o.id=p.organization_id
    WHERE p.id=${prescriptionId} AND p.organization_id=${organizationId}
  `;
  if (!prescription) throw new MiaoyingError('处方不存在', 'NOT_FOUND');
  const items = await db<Record<string, unknown>[]>`SELECT pi.*,COALESCE(NULLIF(pi.external_code_snapshot,''),d.external_code,'') AS resolved_external_code FROM prescription_items pi JOIN drugs d ON d.id=pi.drug_id WHERE pi.prescription_id=${prescriptionId} ORDER BY pi.sequence_no`;
  if (!items.length) throw new MiaoyingError('没有药品明细，不能提交妙应', 'MIAOYING_VALIDATION_ERROR');
  const patientRaw = field(prescription, 'patientSnapshot', 'patient_snapshot');
  const patient = (typeof patientRaw === 'string' ? JSON.parse(patientRaw || '{}') : patientRaw || {}) as Record<string, unknown>;
  const processingType = asString(field(prescription, 'processingType', 'processing_type'));
  const prescriptionNo = asString(field(prescription, 'prescriptionNo', 'prescription_no')) || prescriptionId;
  const completedAt = new Date(field(prescription, 'completedAt', 'completed_at') as string || Date.now()).toISOString().slice(0, 19).replace('T', ' ');
  const doses = asString(prescription.doses || 1);
  const packets = asString(field(prescription, 'packetsPerDose', 'packets_per_dose') || 1);
  const receiverRegion = asString(field(prescription, 'receiverRegion', 'receiver_region'));
  const [receiverProvince = '', receiverCity = '', receiverCounty = ''] = receiverRegion.split(/\s*[/／]\s*/).filter(Boolean);
  const receiverAddress = [receiverRegion, field(prescription, 'receiverAddress', 'receiver_address')].filter(Boolean).join(' ');
  const diagnosis = bounded('临床诊断', prescription.diagnosis, 30, true).split(/[、,，;；#]+/).filter(Boolean).join('#');
  const payload = {
    clientId: bounded('clientId', config.MIAOYING_CLIENT_ID, 100, true),
    clientCert: bounded('clientCert', config.MIAOYING_CLIENT_CERT, 200, true),
    orgCode: bounded('机构编码', field(prescription, 'organizationCode', 'organization_code'), 30, true),
    guideCode: prescriptionNo, outPreId: asString(prescription.id), outPreCode: prescriptionNo,
    outHospitalName: bounded('医疗机构名称', field(prescription, 'organizationName', 'organization_name'), 30, true),
    outBranchHospitalName: '', ward: '', department: '0', clinicCode: asString(patient.id || ''), clinicFlag: '0',
    doctorName: bounded('医生姓名', field(prescription, 'doctorName', 'doctor_name'), 30, true), clinicalDigs: diagnosis,
    doctorAdvice: bounded('医嘱', prescription.advice, 30), hospitalPreSN: prescriptionNo, hospitalPreId: asString(prescription.id),
    bedNo: '', preDateTime: completedAt, getDrugTime: '', preFrom: '1', preType: processingType === 'paste' ? '10' : '1',
    agreeName: '', specification: asString(field(prescription, 'specificationMl', 'specification_ml') || 200),
    otherRequirements: bounded('其他要求', prescription.requirements, 30),
    usage: prescription.usage === 'external' ? '2' : '1', oriUsage: prescription.usage === 'external' ? '外用' : '内服',
    dosage: `每剂${packets}包`, isTisane: processingType === 'decoction' ? '1' : '0', doses,
    dosesOfPackets: packets, herbalMedicineNum: asString(items.length), isSecondFry: field(prescription, 'secondFry', 'second_fry') ? '1' : '0',
    isThick: prescription.concentrated ? '1' : '0', oriPreRemark: bounded('病历备注', field(prescription, 'medicalHistory', 'medical_history'), 30),
    patientName: bounded('患者姓名', patient.name, 30, true), printOtherName: '', sex: asString(patient.sex || '3'),
    age: bounded('年龄', patient.ageText ?? patient.age_text, 30, true), patientTel: bounded('患者电话', patient.phone, 30, true),
    deliverType: '2', expressLtd: '9', receiver: bounded('收件人', prescription.receiver, 30, true),
    receiverTel: bounded('收件电话', field(prescription, 'receiverPhone', 'receiver_phone'), 30, true), receiverProvince, receiverCity, receiverCounty,
    receiverAddress: bounded('收件地址', receiverAddress, 200, true), imageUrl: '', crowdType: '0', controlledType: '0',
    drugDetail: items.map((item, index) => {
      const code = bounded('妙应药品编码', field(item, 'resolvedExternalCode', 'resolved_external_code'), 80, true);
      const method = asString(field(item, 'decoctionMethod', 'decoction_method') || 'normal');
      const methodCode = ({ first: '1', later: '2', normal: '3' } as Record<string, string>)[method];
      if (!methodCode) throw new MiaoyingError('存在妙应不支持的煎煮方式', 'MIAOYING_VALIDATION_ERROR');
      const special = asString(field(item, 'specialRequirement', 'special_requirement'));
      if (special && !['4', '5', '8', '11'].includes(special)) throw new MiaoyingError('存在妙应不支持的特殊工艺', 'MIAOYING_VALIDATION_ERROR');
      const dose = Number(field(item, 'singleDoseG', 'single_dose_g') || 0);
      return {
        recordSeq: asString(field(item, 'sequenceNo', 'sequence_no') || index + 1),
        outDrugName: bounded('药品名称', field(item, 'drugNameSnapshot', 'drug_name_snapshot'), 30, true), specs: '饮片', unit: 'g',
        outSingleDose: asString(dose), singleDrugSum: asString(dose * Number(doses)), outDecMethod: methodCode,
        outSpecRequ: special, isOtherPack: special === '11' ? '1' : '0', outDes: '', drugInternalCode: code, outDrugCode: code
      };
    })
  };
  return payload;
}
