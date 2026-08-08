import { config } from '../config.js';

/**
 * 轻量监控告警：把关键事件（后台任务失败、订单提交失败等）POST 到配置的 webhook，
 * 便于接入钉钉/企业微信/Slack 等接收推送。未配置 ALERT_WEBHOOK_URL 时静默跳过（不阻塞业务）。
 * 该通知为「尽力而为」：任何失败只记日志，不上抛，不影响主流程。
 */
export async function alert(level: 'warn' | 'error', event: string, detail: unknown, ctx?: { log?: { warn: (msg: string) => void; error: (msg: string) => void } }): Promise<void> {
  try {
    const webhook = config.ALERT_WEBHOOK_URL;
    if (!webhook) return; // 未配置告警 webhook，静默跳过
    const service = 'herbal-clinic-backend';
    const payload = JSON.stringify({ level, service, event, detail, time: new Date().toISOString() });
    // 短超时，避免告警请求阻塞/拖慢主流程。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    ctx?.log?.warn(`[alert:${level}] ${event}`);
  } catch (error) {
    // 告警本身失败不向上抛，避免影响业务链路。
    ctx?.log?.warn(`[alert:${level}] ${event} 推送失败：${(error as Error)?.message ?? error}`);
  }
}
