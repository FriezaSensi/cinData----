/**
 * 多运营商大模型注册表（Provider Registry）
 *
 * 集中维护各运营商的：
 *   - 协议类型（anthropic / openai / gemini）
 *   - 默认接口地址与备选节点（如国内站 / 国际站 / 旧域名）
 *   - 常用视觉模型清单
 *   - 密钥形态提示（仅用于前端文案提示，不拦截自定义 Key）
 */

export const PROTOCOLS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Messages 兼容',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI Chat Completions 兼容',
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini generateContent',
  },
};

export const MINIMAX_ENDPOINTS = {
  domestic: 'https://api.minimax.cn/anthropic/v1/messages',
  legacy: 'https://api.minimaxi.com/anthropic/v1/messages',
  global: 'https://api.minimax.io/anthropic/v1/messages',
};

export const PROVIDERS = [
  {
    id: 'minimax',
    label: 'MiniMax（国内 / 国际）',
    protocol: 'anthropic',
    defaultEndpoint: MINIMAX_ENDPOINTS.domestic,
    endpoints: [
      { label: '国内站（官方推荐）', url: MINIMAX_ENDPOINTS.domestic },
      { label: '旧域名', url: MINIMAX_ENDPOINTS.legacy },
      { label: '国际站', url: MINIMAX_ENDPOINTS.global },
    ],
    models: [
      'MiniMax-M3.1-Flash',
      'DeepSeek-Flash',
    ],
    defaultModel: 'MiniMax-M3.1-Flash',
    supportsEffort: true,
    keyPlaceholder: 'sk-cp-... / sk-api-...',
    docHint: '国内站 api.minimax.cn、国际站 api.minimax.io 不能混用；支持 M Plan 订阅 Key（sk-cp-…）和按量付费 Key（sk-api-…）。',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    protocol: 'anthropic',
    defaultEndpoint: 'https://api.anthropic.com/v1/messages',
    endpoints: [
      { label: '官方节点', url: 'https://api.anthropic.com/v1/messages' },
    ],
    // 仅保留 flash 模型：Anthropic 官方暂无 flash 系列，预设清单留空，需手动填写模型 ID
    models: [],
    defaultModel: '',
    supportsEffort: true,
    keyPlaceholder: 'sk-ant-...',
    docHint: 'Anthropic 官方暂无 flash 系列模型，预设清单为空；如需使用请手动填写支持视觉输入的模型 ID。',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    defaultEndpoint: 'https://api.openai.com/v1/chat/completions',
    endpoints: [
      { label: '官方节点', url: 'https://api.openai.com/v1/chat/completions' },
    ],
    // 仅保留 flash 模型：OpenAI 官方暂无 flash 系列，预设清单留空，需手动填写模型 ID
    models: [],
    defaultModel: '',
    supportsEffort: false,
    keyPlaceholder: 'sk-...',
    docHint: 'OpenAI 官方暂无 flash 系列模型，预设清单为空；如需使用请手动填写模型 ID（也适用于任何兼容 OpenAI 协议的代理）。',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    protocol: 'gemini',
    defaultEndpoint: 'https://generativelanguage.googleapis.com/v1beta',
    endpoints: [
      { label: '官方节点', url: 'https://generativelanguage.googleapis.com/v1beta' },
    ],
    models: [
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-2.0-flash',
    ],
    defaultModel: 'gemini-3.8-flash',
    supportsEffort: false,
    keyPlaceholder: 'AIza...',
    docHint: '填写 base URL 即可（如 https://generativelanguage.googleapis.com/v1beta），请求时会自动拼接 /models/{model}:generateContent。',
  },
  {
    id: 'qwen',
    label: '阿里通义千问（DashScope）',
    protocol: 'openai',
    defaultEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    endpoints: [
      { label: '北京节点（国内）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
      { label: '新加坡节点（国际）', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions' },
    ],
    models: [
      'qwen3-vl-flash',
    ],
    defaultModel: 'qwen3-vl-flash',
    supportsEffort: false,
    keyPlaceholder: 'sk-...',
    docHint: '百炼 DashScope OpenAI 兼容模式，默认使用视觉 flash 模型 qwen3-vl-flash。',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM（BigModel）',
    protocol: 'openai',
    defaultEndpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    endpoints: [
      { label: '国内节点', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions' },
    ],
    models: [
      'glm-4.6v-flash',
      'glm-4v-flash',
    ],
    defaultModel: 'glm-4.6v-flash',
    supportsEffort: false,
    keyPlaceholder: 'id.secret',
    docHint: '智谱开放平台 OpenAI 兼容接口，仅保留视觉 flash 模型（glm-4.6v-flash / glm-4v-flash）。',
  },
  {
    id: 'moonshot',
    label: 'Moonshot Kimi',
    protocol: 'openai',
    defaultEndpoint: 'https://api.moonshot.cn/v1/chat/completions',
    endpoints: [
      { label: '国内节点', url: 'https://api.moonshot.cn/v1/chat/completions' },
      { label: '国际节点', url: 'https://api.moonshot.ai/v1/chat/completions' },
    ],
    // 仅保留 flash 模型：Kimi K3.2 Flash 的 API 尚未正式开放、模型 ID 未公布，预设清单暂留空
    models: [],
    defaultModel: '',
    supportsEffort: false,
    keyPlaceholder: 'sk-...',
    docHint: 'Moonshot 开放平台 OpenAI 兼容接口。Kimi Flash 模型 API 尚未正式开放，预设清单为空；开放后请手动填写其模型 ID。',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    protocol: 'openai',
    defaultEndpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    endpoints: [
      { label: '国内节点', url: 'https://api.siliconflow.cn/v1/chat/completions' },
    ],
    models: [
      'zai-org/GLM-4.6V-Flash',
    ],
    defaultModel: 'zai-org/GLM-4.6V-Flash',
    supportsEffort: false,
    keyPlaceholder: 'sk-...',
    docHint: 'SiliconFlow OpenAI 兼容接口，默认使用视觉 flash 模型 zai-org/GLM-4.6V-Flash。',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    defaultEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
    endpoints: [
      { label: '官方节点', url: 'https://openrouter.ai/api/v1/chat/completions' },
    ],
    models: [
      'google/gemini-2.5-flash',
    ],
    defaultModel: 'google/gemini-2.5-flash',
    supportsEffort: false,
    keyPlaceholder: 'sk-or-v1-...',
    docHint: 'OpenRouter 聚合网关，使用 OpenAI 兼容协议，支持任意视觉模型 slug。',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    defaultEndpoint: 'https://api.deepseek.com/v1/chat/completions',
    endpoints: [
      { label: '官方节点', url: 'https://api.deepseek.com/v1/chat/completions' },
    ],
    models: [
      'deepseek-flash',
    ],
    defaultModel: 'deepseek-flash',
    supportsEffort: false,
    keyPlaceholder: 'sk-...',
    docHint: '注意：部分 DeepSeek 文本模型不支持图片输入，如需视觉定位请确认所选模型或网关支持 image_url。',
  },
  {
    id: 'custom',
    label: '自定义运营商（兼容协议）',
    protocol: 'openai',
    defaultEndpoint: '',
    endpoints: [],
    models: [],
    defaultModel: '',
    supportsEffort: false,
    keyPlaceholder: '填写对应运营商 API Key',
    docHint: '可接入自建网关、Ollama、vLLM、OneAPI / NewAPI 等，按需选择协议与填写完整接口地址。',
  },
];

export const DEFAULT_PROVIDER_ID = 'minimax';

const PROVIDER_MAP = new Map(PROVIDERS.map((p) => [p.id, p]));

export function listProviders() {
  return PROVIDERS.slice();
}

export function normalizeProviderId(id) {
  const key = String(id || '').trim().toLowerCase();
  return PROVIDER_MAP.has(key) ? key : DEFAULT_PROVIDER_ID;
}

export function getProvider(id) {
  return PROVIDER_MAP.get(normalizeProviderId(id)) || PROVIDER_MAP.get(DEFAULT_PROVIDER_ID);
}

export function normalizeProtocol(protocol, providerId) {
  const p = String(protocol || '').trim().toLowerCase();
  if (p && PROTOCOLS[p]) return p;
  return getProvider(providerId).protocol || 'anthropic';
}

/**
 * 按接口地址与运营商推断协议（兼容旧版只有 endpoint 的配置）
 */
export function inferProtocol(endpoint, providerId) {
  const url = String(endpoint || '').toLowerCase();
  if (url.includes('/anthropic/') || url.endsWith('/v1/messages')) return 'anthropic';
  if (url.includes('generativelanguage.googleapis.com') || url.includes(':generatecontent')) return 'gemini';
  if (url.includes('/chat/completions')) return 'openai';
  return normalizeProtocol('', providerId);
}

/**
 * 拼出完整的 Gemini generateContent URL
 */
export function buildGeminiEndpoint(baseEndpoint, model) {
  const raw = String(baseEndpoint || '').trim().replace(/\/+$/, '');
  const m = encodeURIComponent(String(model || 'gemini-3.8-flash').trim());
  if (!raw) return `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;
  if (raw.includes(':generateContent')) return raw;
  if (/\/models\/[^/]+$/.test(raw)) return `${raw}:generateContent`;
  if (/\/models$/.test(raw)) return `${raw}/${m}:generateContent`;
  return `${raw}/models/${m}:generateContent`;
}
