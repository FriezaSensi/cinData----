/**
 * 诊断日志：把扩展每个阶段的结果与每一次报错写到本机。
 *
 * 写到两处：
 *   1) 本机桥接服务的 POST /log —— 落成 python/diag.log，排查时直接读文件
 *   2) chrome.storage.local 的 diagLog —— 桥接没起来时的兜底，弹窗里也能看
 * 任何一步失败都不影响主流程：诊断是旁路，不能把点击搞挂。
 */

import { describeKey } from './keys.js';

export const DIAG_KEEP = 200;
export const DEFAULT_BRIDGE_URL_FOR_LOG = 'http://127.0.0.1:8765/click';
/** 点击地址 → 诊断地址（同一个服务，换个路径） */
export function toLogUrl(bridgeUrl) {
  const base = String(bridgeUrl || DEFAULT_BRIDGE_URL_FOR_LOG);
  try {
    const u = new URL(base);
    u.pathname = '/log';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return 'http://127.0.0.1:8765/log';
  }
}

/** 只留能安全写进日志的设置项——apiKey 绝不落盘 */
export function summarizeSettings(settings) {
  const s = settings || {};
  let endpointHost = '';
  try {
    endpointHost = new URL(String(s.endpoint || '')).host;
  } catch { endpointHost = ''; }
  const key = String(s.apiKey || '');
  return {
    schema: s.schema ?? null,
    hasApiKey: Boolean(s.apiKey),
    // 只记 key 的形态，不记内容：长度、是否像 MiniMax 开放平台的 JWT 密钥、是否带空白字符
    apiKeyLen: key.length,
    apiKeyLooksJwt: key.startsWith('eyJ'),
    apiKeyHasWhitespace: /\s/.test(key),
    // key 属于哪一类：mplan=订阅 Key / payg=按量付费 / anthropic / openrouter / gemini / jwt / other / none
    apiKeyKind: describeKey(key, s.provider).kind,
    provider: s.provider || 'minimax',
    protocol: s.protocol || '',
    endpointHost,
    model: s.model || '',
    effort: s.effort || '',
    taskMode: s.taskMode || '',
    clickExecutor: s.clickExecutor || '',
    autoClickVerify: Boolean(s.autoClickVerify),
    diagEnabled: Boolean(s.diagEnabled),
  };
}

/** 一行日志：时间 + 级别 + 标签 + 消息 + 数据 */
export function formatEntry(entry) {
  const e = entry || {};
  const at = new Date(Number(e.at) || Date.now());
  const pad = (v) => String(v).padStart(2, '0');
  const ts = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  let extra = '';
  if (e.data !== undefined && e.data !== null) {
    try {
      extra = ' ' + JSON.stringify(e.data);
    } catch {
      extra = ' ' + String(e.data);
    }
  }
  return `[${ts}] ${String(e.level || 'info').toUpperCase()} ${e.tag || ''}: ${e.message || ''}${extra}`;
}

/** 记一条诊断日志（永远不抛） */
/**
 * 把一条日志 POST 给桥接。
 *
 * Chrome 的私有网络访问会拦掉扩展页面发往 127.0.0.1 的普通请求，
 * 所以普通请求失败后再用 no-cors + text/plain 发一次——这条路没有预检，
 * 读不到响应体，但请求能到，桥接照样能落盘。
 */
export async function postLog(url, body) {
  const attempts = [];
  const text = JSON.stringify(body);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      keepalive: true,
    });
    attempts.push({ mode: 'cors', ok: Boolean(res?.ok), status: res?.status ?? null });
    if (res?.ok) return { sent: true, attempts };
  } catch (e) {
    attempts.push({ mode: 'cors', error: String(e?.message || e) });
  }
  try {
    await fetch(url, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: text,
      keepalive: true,
    });
    attempts.push({ mode: 'no-cors', ok: true });
    return { sent: true, attempts };
  } catch (e) {
    attempts.push({ mode: 'no-cors', error: String(e?.message || e) });
  }
  return { sent: false, attempts };
}

export async function logDiag({ level = 'info', tag = '', message = '', data = null, bridgeUrl } = {}) {
  const line = formatEntry({ at: Date.now(), level, tag, message, data });
  let attempts = null;
  try {
    const r = await postLog(toLogUrl(bridgeUrl), { level, tag, message, data });
    attempts = r.attempts;
  } catch { /* 诊断写不出去也不能影响点击 */ }
  try {
    const store = globalThis.chrome?.storage?.local;
    if (store) {
      const got = await store.get('diagLog');
      const list = Array.isArray(got?.diagLog) ? got.diagLog : [];
      list.push(line);
      await store.set({ diagLog: list.slice(-DIAG_KEEP) });
    }
  } catch { /* 存不下就算了 */ }
  return line;
}