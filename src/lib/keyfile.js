/**
 * 独立密钥配置文件（扩展根目录 keys.json）读取与合并
 *
 * 允许用户在扩展根目录的 keys.json 里集中管理各运营商 API Key 与模型方案：
 *   - keys.json 里填了非空 Key 时优先生效；
 *   - 留空时保留用户在设置页（chrome.storage.local）里填写的 Key；
 *   - 不暴露在 web_accessible_resources 中，网页脚本无法读取。
 */

import {
  getProvider,
  inferProtocol,
  normalizeProtocol,
  normalizeProviderId,
} from './providers.js';

/** 从扩展根目录读取 keys.json（失败或不存在返回 null） */
export async function loadExternalKeyConfig() {
  try {
    const getUrl = globalThis.chrome?.runtime?.getURL;
    if (typeof getUrl !== 'function' || typeof fetch !== 'function') return null;
    const url = getUrl('keys.json');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function normalizeKeyEntry(rawKey, providerId) {
  if (typeof rawKey === 'string') {
    const apiKey = rawKey.trim();
    return apiKey ? { apiKey } : null;
  }
  if (rawKey && typeof rawKey === 'object') {
    const apiKey = String(rawKey.apiKey ?? rawKey.key ?? '').trim();
    if (!apiKey) return null;
    const prov = getProvider(providerId);
    const out = { apiKey };
    if (rawKey.endpoint) out.endpoint = String(rawKey.endpoint).trim();
    if (rawKey.model) out.model = String(rawKey.model).trim();
    if (rawKey.protocol) out.protocol = normalizeProtocol(rawKey.protocol, prov.id);
    if (rawKey.effort) out.effort = String(rawKey.effort).trim();
    return out;
  }
  return null;
}

function makeFileProfileId(name, provider, model) {
  const base = `${provider}:${model || ''}:${name || ''}`;
  let hash = 0;
  for (let i = 0; i < base.length; i++) {
    hash = ((hash << 5) - hash + base.charCodeAt(i)) | 0;
  }
  return `file_${provider}_${Math.abs(hash).toString(36)}`;
}

/**
 * 把 keys.json 内容合并到当前设置对象（纯函数，不修改原对象）
 */
export function mergeExternalKeyConfig(settings, fileConfig, { sanitizeProfile, sanitizeProviderProfile } = {}) {
  const s = { ...(settings || {}) };
  const keySources = {};
  if (!fileConfig || typeof fileConfig !== 'object') {
    return { settings: s, keySources, loadedCount: 0 };
  }

  const rawKeys = fileConfig.keys && typeof fileConfig.keys === 'object' ? fileConfig.keys : {};
  const fileKeys = {};
  for (const [rawPid, rawVal] of Object.entries(rawKeys)) {
    const pid = normalizeProviderId(rawPid);
    if (String(rawPid || '').trim().toLowerCase() !== pid) continue;
    const entry = normalizeKeyEntry(rawVal, pid);
    if (entry) {
      fileKeys[pid] = entry;
      keySources[pid] = 'keys.json';
    }
  }

  const providerConfigs = { ...(s.providerConfigs && typeof s.providerConfigs === 'object' ? s.providerConfigs : {}) };
  for (const [pid, entry] of Object.entries(fileKeys)) {
    const prev = providerConfigs[pid] || {};
    const merged = sanitizeProviderProfile
      ? sanitizeProviderProfile(pid, { ...prev, ...entry })
      : { ...prev, ...entry };
    providerConfigs[pid] = merged;
  }
  s.providerConfigs = providerConfigs;

  let profiles = Array.isArray(s.profiles) ? s.profiles.map((p) => ({ ...p })) : [];
  for (const p of profiles) {
    if (!p.fromFile && fileKeys[p.provider]?.apiKey) {
      p.apiKey = fileKeys[p.provider].apiKey;
    }
  }

  // 解析 keys.json 里的 profiles（只导入自身或所属运营商有非空 apiKey 的方案）
  const rawProfiles = Array.isArray(fileConfig.profiles) ? fileConfig.profiles : [];
  for (const rp of rawProfiles) {
    if (!rp || typeof rp !== 'object') continue;
    const pid = normalizeProviderId(rp.provider || 'minimax');
    const prov = getProvider(pid);
    const explicitKey = String(rp.apiKey ?? rp.key ?? '').trim();
    const inheritedKey = fileKeys[pid]?.apiKey || '';
    const apiKey = explicitKey || inheritedKey;
    if (!apiKey) continue;

    const endpoint = String(rp.endpoint ?? fileKeys[pid]?.endpoint ?? prov.defaultEndpoint ?? '').trim();
    const protocol = rp.protocol
      ? normalizeProtocol(rp.protocol, pid)
      : inferProtocol(endpoint, pid);
    const model = String(rp.model ?? fileKeys[pid]?.model ?? prov.defaultModel ?? '').trim();
    const effort = String(rp.effort || 'medium');
    const name = String(rp.name || '').trim();
    const id = String(rp.id || '').trim() || makeFileProfileId(name, pid, model);

    const profObj = sanitizeProfile
      ? sanitizeProfile({ id, name, provider: pid, protocol, endpoint, apiKey, model, effort })
      : { id, name, provider: pid, protocol, endpoint, apiKey, model, effort };
    profObj.fromFile = true;

    const idx = profiles.findIndex(
      (x) => x.id === profObj.id || (x.name === profObj.name && x.provider === profObj.provider)
    );
    if (idx !== -1) {
      profiles[idx] = { ...profiles[idx], ...profObj, id: profiles[idx].id };
    } else {
      profiles.push(profObj);
    }
  }
  s.profiles = profiles;

  // 若本地尚未选定或尚未有 Key，按 keys.json 的 activeProfile / defaultProvider / 第一个有 Key 的项自动启用
  const currentHasKey = Boolean(String(s.apiKey || '').trim());
  const wantActiveName = String(fileConfig.activeProfile || '').trim();
  const wantDefaultProvider = String(fileConfig.defaultProvider || '').trim().toLowerCase();

  if (!currentHasKey) {
    if (wantActiveName) {
      const target = profiles.find((p) => p.name === wantActiveName && p.apiKey);
      if (target) {
        s.activeProfileId = target.id;
        s.provider = target.provider;
        s.protocol = target.protocol;
        s.endpoint = target.endpoint;
        s.apiKey = target.apiKey;
        s.model = target.model;
        s.effort = target.effort;
      }
    }
    if (!String(s.apiKey || '').trim() && wantDefaultProvider && fileKeys[wantDefaultProvider]) {
      const pid = normalizeProviderId(wantDefaultProvider);
      const cfg = providerConfigs[pid];
      s.provider = pid;
      s.protocol = cfg.protocol;
      s.endpoint = cfg.endpoint;
      s.apiKey = cfg.apiKey;
      s.model = cfg.model;
      s.effort = cfg.effort;
      const match = profiles.find((p) => p.provider === pid && p.apiKey);
      if (match) s.activeProfileId = match.id;
    }
    if (!String(s.apiKey || '').trim()) {
      const firstProf = profiles.find((p) => p.apiKey);
      if (firstProf) {
        s.activeProfileId = firstProf.id;
        s.provider = firstProf.provider;
        s.protocol = firstProf.protocol;
        s.endpoint = firstProf.endpoint;
        s.apiKey = firstProf.apiKey;
        s.model = firstProf.model;
        s.effort = firstProf.effort;
      } else {
        const firstPid = Object.keys(fileKeys)[0];
        if (firstPid) {
          const cfg = providerConfigs[firstPid];
          s.provider = firstPid;
          s.protocol = cfg.protocol;
          s.endpoint = cfg.endpoint;
          s.apiKey = cfg.apiKey;
          s.model = cfg.model;
          s.effort = cfg.effort;
        }
      }
    }
  } else {
    // 已有激活运营商或方案：同步 keys.json 里更新后的密钥
    const activeProf = s.activeProfileId
      ? profiles.find((p) => p.id === s.activeProfileId)
      : null;
    if (activeProf && activeProf.apiKey) {
      s.apiKey = activeProf.apiKey;
      if (activeProf.fromFile) {
        s.provider = activeProf.provider;
        s.protocol = activeProf.protocol;
        s.endpoint = activeProf.endpoint;
        s.model = activeProf.model;
        s.effort = activeProf.effort;
      }
    } else if (fileKeys[s.provider]?.apiKey) {
      s.apiKey = fileKeys[s.provider].apiKey;
    }
  }

  return {
    settings: s,
    keySources,
    loadedCount: Object.keys(fileKeys).length,
  };
}

/** 生成可直接写入 keys.json 的配置对象 */
export function exportToKeyFileJson(settings) {
  const s = settings || {};
  const pc = s.providerConfigs && typeof s.providerConfigs === 'object' ? s.providerConfigs : {};
  const providerIds = [
    'minimax', 'gemini', 'anthropic', 'openai', 'qwen',
    'zhipu', 'moonshot', 'siliconflow', 'openrouter', 'deepseek', 'custom',
  ];
  const keys = {};
  for (const pid of providerIds) {
    keys[pid] = String(pc[pid]?.apiKey || (s.provider === pid ? s.apiKey : '') || '').trim();
  }
  const profiles = (Array.isArray(s.profiles) ? s.profiles : []).map((p) => ({
    name: p.name,
    provider: p.provider,
    model: p.model,
    endpoint: p.endpoint,
    protocol: p.protocol,
    effort: p.effort,
    apiKey: p.apiKey,
  }));
  const activeProf = (Array.isArray(s.profiles) ? s.profiles : []).find((p) => p.id === s.activeProfileId);
  return {
    _说明: '在此文件集中配置各运营商 API Key 或自定义模型方案。填写非空 apiKey 后重新加载扩展（或在设置页点「重新读取 keys.json」）即可生效；留空则沿用设置页里保存的本地 Key。',
    defaultProvider: s.provider || 'minimax',
    activeProfile: activeProf?.name || '',
    keys,
    profiles,
  };
}
