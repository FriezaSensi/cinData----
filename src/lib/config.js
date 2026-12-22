/**
 * 配置读写（chrome.storage.local）
 *
 * 1.4.0 起支持多运营商配置记忆：
 *   - 顶层 `provider` / `protocol` / `endpoint` / `apiKey` / `model` / `effort`
 *     始终代表当前激活的运营商配置，保持对旧版读取方的完全兼容；
 *   - `providerConfigs` 按运营商 id 独立保存各自填写过的 endpoint / apiKey / model / effort，
 *     切换运营商时不会丢失之前填写的密钥和地址。
 *
 * apiKey 只存在浏览器本地存储里，不写进代码、不上传给任何第三方。
 */

import { DOMESTIC_ENDPOINT } from './keys.js';
import {
  loadExternalKeyConfig,
  mergeExternalKeyConfig,
  exportToKeyFileJson,
} from './keyfile.js';
import {
  DEFAULT_PROVIDER_ID,
  PROVIDERS,
  PROTOCOLS,
  getProvider,
  inferProtocol,
  listProviders,
  normalizeProtocol,
  normalizeProviderId,
} from './providers.js';

// 默认 MiniMax 模型清单（保留 MODELS 导出以兼容旧引用）
export const MODELS = getProvider(DEFAULT_PROVIDER_ID).models.slice();

const DEFAULTS = {
  // 当前激活的大模型运营商与协议
  provider: DEFAULT_PROVIDER_ID,
  protocol: getProvider(DEFAULT_PROVIDER_ID).protocol,
  // 当前激活运营商的接口地址 / 密钥 / 模型 / 思考深度
  endpoint: DOMESTIC_ENDPOINT,
  apiKey: '',
  model: getProvider(DEFAULT_PROVIDER_ID).defaultModel,
  // low | medium | high | xhigh | max（仅 Anthropic / MiniMax 协议生效）
  effort: 'medium',
  // 按运营商 id 独立记忆的配置表：{ [providerId]: { protocol, endpoint, apiKey, model, effort } }
  providerConfigs: {},
  // 已保存的模型方案（每个方案独立保存 运营商 / 协议 / 地址 / Key / 模型 / effort，可快速切换）
  profiles: [],
  // 当前启用的方案 id
  activeProfileId: '',
  // 辅助模式提示语
  language: 'zh',
  // 操作题型（auto | shapes-in-order | text-in-order | text-below-in-order | slider）
  taskMode: 'auto',
  // 操作由谁执行：auto | python-win32 | internal | python-cdp | python-drag
  clickExecutor: 'auto',
  // 本机 Python 桥接服务地址
  bridgeUrl: 'http://127.0.0.1:8765/click',
  // 代点模式
  autoClickVerify: true,
  // 诊断日志
  diagEnabled: true,
};

export {
  DEFAULT_BRIDGE_URL,
  EXECUTORS,
  AUTO_EXECUTOR,
  DEFAULT_EXECUTOR,
  DRAG_EXECUTOR,
  isDragExecutor,
  normalizeExecutor,
  resolveExecutorForChallenge,
} from './bridge.js';
export {
  TASK_MODES,
  TASK_MODE_OPTIONS,
  SLIDER_TASK_MODE,
  SLIDER_MODE,
  DEFAULT_TASK_MODE,
  AUTO_TASK_MODE,
  normalizeTaskMode,
  getTaskMode,
  pickTaskModeForChallenge,
  resolveTarget,
} from './tasks.js';
export {
  DEFAULT_PROVIDER_ID,
  PROVIDERS,
  PROTOCOLS,
  getProvider,
  inferProtocol,
  listProviders,
  normalizeProtocol,
  normalizeProviderId,
};
export {
  loadExternalKeyConfig,
  mergeExternalKeyConfig,
  exportToKeyFileJson,
};

// 设置结构版本：1.4.7 升级到 12，支持操作方式按界面自动匹配（auto）
const SCHEMA = 12;

export function shortProviderLabel(providerId) {
  return String(getProvider(providerId).label || providerId).split('（')[0].trim();
}

export function defaultProfileName({ provider, model } = {}) {
  const provName = shortProviderLabel(provider || DEFAULT_PROVIDER_ID);
  const m = String(model || '').trim() || '未命名模型';
  return `${provName} · ${m}`;
}

export function makeProfileId() {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function sanitizeProfile(raw = {}) {
  const provider = normalizeProviderId(raw.provider || DEFAULT_PROVIDER_ID);
  const base = sanitizeProviderProfile(provider, raw);
  const id = String(raw.id || '').trim() || makeProfileId();
  const name = String(raw.name || '').trim() || defaultProfileName({ provider, model: base.model });
  const out = {
    id,
    name,
    provider,
    ...base,
  };
  if (raw.fromFile) out.fromFile = true;
  return out;
}

function sanitizeProviderProfile(providerId, profile = {}) {
  const prov = getProvider(providerId);
  const endpoint = String(profile.endpoint ?? prov.defaultEndpoint ?? '').trim();
  const protocol = profile.protocol
    ? normalizeProtocol(profile.protocol, prov.id)
    : inferProtocol(endpoint, prov.id);
  return {
    protocol,
    endpoint,
    apiKey: String(profile.apiKey ?? '').trim(),
    model: String(profile.model ?? prov.defaultModel ?? '').trim(),
    effort: String(profile.effort || 'medium'),
  };
}

/**
 * 读取当前激活运营商的完整配置
 */
export function getActiveProviderConfig(settings) {
  const s = settings || DEFAULTS;
  const provider = normalizeProviderId(s.provider || DEFAULT_PROVIDER_ID);
  const prov = getProvider(provider);
  const stored = (s.providerConfigs && s.providerConfigs[provider]) || {};
  const endpoint = String(s.endpoint ?? stored.endpoint ?? prov.defaultEndpoint ?? '').trim();
  const protocol = s.protocol
    ? normalizeProtocol(s.protocol, provider)
    : inferProtocol(endpoint, provider);
  return {
    provider,
    providerLabel: prov.label,
    protocol,
    endpoint,
    apiKey: String(s.apiKey ?? stored.apiKey ?? '').trim(),
    model: String(s.model ?? stored.model ?? prov.defaultModel ?? '').trim(),
    effort: String(s.effort ?? stored.effort ?? 'medium'),
  };
}

export async function getSettings({ externalConfig } = {}) {
  const stored = await chrome.storage.local.get('settings');
  const raw = stored.settings || {};
  let s = raw;

  if (raw.schema !== SCHEMA) {
    // 1.4.0 无损迁移：丢弃已废弃字段 autoLoopMax，保留用户已有的 key / endpoint / model / 开关
    const { autoLoopMax: _droppedLoop, ...rest } = raw;
    const provider = normalizeProviderId(rest.provider || DEFAULT_PROVIDER_ID);
    const prov = getProvider(provider);
    const endpoint = String(rest.endpoint || prov.defaultEndpoint || DOMESTIC_ENDPOINT).trim();
    const protocol = rest.protocol
      ? normalizeProtocol(rest.protocol, provider)
      : inferProtocol(endpoint, provider);
    const model = String(rest.model || prov.defaultModel || DEFAULTS.model).trim();
    const effort = String(rest.effort || DEFAULTS.effort);
    const apiKey = String(rest.apiKey || '').trim();

    const providerConfigs = {
      ...(rest.providerConfigs && typeof rest.providerConfigs === 'object' ? rest.providerConfigs : {}),
      [provider]: sanitizeProviderProfile(provider, { protocol, endpoint, apiKey, model, effort }),
    };

    // 迁移已有配置为模型方案：当前激活配置 + 其它填过 Key 的运营商，都保留为可切换方案
    let profiles = Array.isArray(rest.profiles)
      ? rest.profiles.filter((p) => p && !p.fromFile).map((p) => sanitizeProfile(p))
      : [];
    let activeProfileId = String(rest.activeProfileId || '');

    if (!profiles.length) {
      if (apiKey) {
        const currentProf = sanitizeProfile({
          provider,
          protocol,
          endpoint,
          apiKey,
          model,
          effort,
        });
        profiles.push(currentProf);
        activeProfileId = currentProf.id;
      }
      for (const [pid, cfg] of Object.entries(providerConfigs)) {
        if (pid === provider || !cfg || !String(cfg.apiKey || '').trim()) continue;
        profiles.push(sanitizeProfile({ provider: pid, ...cfg }));
      }
    }

    const rawExecutor = rest.clickExecutor || DEFAULTS.clickExecutor;
    const clickExecutor =
      rawExecutor === 'python-win32' || rawExecutor === 'python-drag'
        ? 'auto'
        : rawExecutor;

    s = {
      ...rest,
      schema: SCHEMA,
      provider,
      protocol,
      endpoint,
      apiKey,
      model,
      effort,
      providerConfigs,
      profiles,
      activeProfileId,
      taskMode: rest.taskMode || DEFAULTS.taskMode,
      clickExecutor,
      autoClickVerify: true,
      diagEnabled: typeof rest.diagEnabled === 'boolean' ? rest.diagEnabled : DEFAULTS.diagEnabled,
    };
    try {
      await chrome.storage.local.set({ settings: s });
    } catch { /* 迁移失败不影响本次读取 */ }
  }

  const base = { ...DEFAULTS, ...s, autoClickVerify: true };
  if (externalConfig === null) {
    return base;
  }

  const fileCfg = externalConfig !== undefined ? externalConfig : await loadExternalKeyConfig();
  const merged = mergeExternalKeyConfig(base, fileCfg, {
    sanitizeProfile,
    sanitizeProviderProfile,
  });
  return {
    ...merged.settings,
    autoClickVerify: true,
    keySources: merged.keySources,
    keyFileLoaded: Boolean(fileCfg),
    keyFileCount: merged.loadedCount,
  };
}

export async function saveSettings(patch) {
  const current = await getSettings({ externalConfig: null });
  const {
    keySources: _ks,
    keyFileLoaded: _kfl,
    keyFileCount: _kfc,
    ...cleanPatch
  } = patch || {};
  const next = { ...current, ...cleanPatch };

  // 当激活运营商或模型参数变更时，同步写入 providerConfigs[provider]，方便下次切换回来
  const hasProviderUpdate =
    'provider' in cleanPatch ||
    'protocol' in cleanPatch ||
    'endpoint' in cleanPatch ||
    'apiKey' in cleanPatch ||
    'model' in cleanPatch ||
    'effort' in cleanPatch;

  if (hasProviderUpdate) {
    const provider = normalizeProviderId(next.provider);
    const profile = sanitizeProviderProfile(provider, {
      protocol: next.protocol,
      endpoint: next.endpoint,
      apiKey: next.apiKey,
      model: next.model,
      effort: next.effort,
    });
    next.provider = provider;
    next.protocol = profile.protocol;
    next.endpoint = profile.endpoint;
    next.apiKey = profile.apiKey;
    next.model = profile.model;
    next.effort = profile.effort;
    next.providerConfigs = {
      ...(current.providerConfigs || {}),
      ...(cleanPatch.providerConfigs || {}),
      [provider]: profile,
    };
  }

  // 只把用户在扩展界面保存的方案落到 storage；来自 keys.json 的方案每次动态合并，不写死到 storage
  const rawList = 'profiles' in cleanPatch ? cleanPatch.profiles : current.profiles;
  next.profiles = Array.isArray(rawList)
    ? rawList.filter((p) => p && !p.fromFile).map((p) => sanitizeProfile(p))
    : [];

  if ('activeProfileId' in cleanPatch) {
    next.activeProfileId = String(cleanPatch.activeProfileId || '');
  }

  next.autoClickVerify = true;
  next.schema = SCHEMA;
  await chrome.storage.local.set({ settings: next });
  return getSettings();
}

/**
 * 切换到指定模型方案并持久化为当前生效配置
 */
export async function activateProfile(profileId) {
  const current = await getSettings();
  const list = Array.isArray(current.profiles) ? current.profiles : [];
  const target = list.find((p) => p.id === profileId);
  if (!target) {
    throw new Error('找不到对应的模型方案');
  }
  return saveSettings({
    activeProfileId: target.id,
    provider: target.provider,
    protocol: target.protocol,
    endpoint: target.endpoint,
    apiKey: target.apiKey,
    model: target.model,
    effort: target.effort,
  });
}

export { DEFAULTS };
export { DOMESTIC_ENDPOINT, LEGACY_ENDPOINT, GLOBAL_ENDPOINT, KEY_KINDS, describeKey, recommendEndpoint } from './keys.js';
