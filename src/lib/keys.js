/**
 * 密钥形态识别 + 官方接口地址
 *
 * 按运营商识别常见密钥前缀，并给出推荐接口地址。
 * 用错 key、用错域名，服务端多半只回一句含糊的 login fail（401），
 * 不看 key 形态根本猜不出错在哪，所以这里先把形态认出来。
 */

import { MINIMAX_ENDPOINTS, getProvider } from './providers.js';

/** 官方 Anthropic 兼容地址（platform.minimax.cn/docs/api-reference/text-anthropic-api） */
export const DOMESTIC_ENDPOINT = MINIMAX_ENDPOINTS.domestic;
/** 旧域名，活着的同一个接口 */
export const LEGACY_ENDPOINT = MINIMAX_ENDPOINTS.legacy;
/** 国际站 */
export const GLOBAL_ENDPOINT = MINIMAX_ENDPOINTS.global;

export const KEY_KINDS = {
  none: {
    label: '未填写 API Key',
    endpoint: DOMESTIC_ENDPOINT,
    note: '没有 Key 也能用：扩展会退回本地识别，只框出人机验证弹窗所在区域，不做目标定位。',
  },
  mplan: {
    label: 'MiniMax M Plan 订阅 Key（sk-cp-…）',
    endpoint: DOMESTIC_ENDPOINT,
    note: '订阅 Key 走 M Plan 额度，不能当按量付费 Key 用；官方文档里的 Anthropic 兼容地址就是 api.minimax.cn。',
  },
  payg: {
    label: 'MiniMax 按量付费 API Key（sk-api-…）',
    endpoint: DOMESTIC_ENDPOINT,
    note: '按量付费 Key 扣账户余额 / 积分，余额为 0 会返回 402 insufficient balance；也可以改用 M Plan 订阅 Key（sk-cp-…）。',
  },
  anthropic: {
    label: 'Anthropic API Key（sk-ant-…）',
    endpoint: 'https://api.anthropic.com/v1/messages',
    note: 'Anthropic 官方 Claude 接口密钥。',
  },
  openrouter: {
    label: 'OpenRouter API Key（sk-or-…）',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    note: 'OpenRouter 聚合网关密钥。',
  },
  gemini: {
    label: 'Google Gemini API Key（AIza…）',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    note: 'Google AI Studio / Gemini API 密钥。',
  },
  jwt: {
    label: 'JWT 形态密钥（eyJ…）',
    endpoint: DOMESTIC_ENDPOINT,
    note: '老版本的开放平台密钥。国内站官方文档现在用的是 sk-cp- / sk-api- 两类。',
  },
  other: {
    label: '自定义 / 通用密钥',
    endpoint: '',
    note: '',
  },
};

/** 判断 key 属于哪一类 */
export function describeKey(key, providerId = 'minimax') {
  const k = String(key || '').trim();
  const provider = getProvider(providerId);
  if (!k) {
    return {
      kind: 'none',
      ...KEY_KINDS.none,
      endpoint: provider.defaultEndpoint || DOMESTIC_ENDPOINT,
    };
  }
  if (k.startsWith('sk-cp-')) return { kind: 'mplan', ...KEY_KINDS.mplan };
  if (k.startsWith('sk-api-')) return { kind: 'payg', ...KEY_KINDS.payg };
  if (k.startsWith('sk-ant-')) return { kind: 'anthropic', ...KEY_KINDS.anthropic };
  if (k.startsWith('sk-or-')) return { kind: 'openrouter', ...KEY_KINDS.openrouter };
  if (k.startsWith('AIza')) return { kind: 'gemini', ...KEY_KINDS.gemini };
  if (k.startsWith('eyJ')) return { kind: 'jwt', ...KEY_KINDS.jwt };
  return {
    kind: 'other',
    ...KEY_KINDS.other,
    endpoint: provider.defaultEndpoint || '',
  };
}

/** 这个 key 该配哪个地址 */
export function recommendEndpoint(key, providerId = 'minimax') {
  const d = describeKey(key, providerId);
  if (d.endpoint) return d.endpoint;
  return getProvider(providerId).defaultEndpoint || DOMESTIC_ENDPOINT;
}
