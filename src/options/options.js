/**
 * 设置页：读写 chrome.storage.local
 *
 * 1.4.0：
 *   - 支持多运营商切换（MiniMax / Anthropic / OpenAI / Gemini / Qwen / GLM / Moonshot / SiliconFlow / OpenRouter / DeepSeek / 自定义）
 *   - 按运营商独立记忆各自填写的 protocol / endpoint / apiKey / model / effort
 *   - 复用 lib/llm.js 的 testProviderConnection 进行连通性测试
 */

import {
  getSettings,
  saveSettings,
  activateProfile,
  exportToKeyFileJson,
  DEFAULTS,
  DEFAULT_BRIDGE_URL,
  DEFAULT_PROVIDER_ID,
  PROTOCOLS,
  listProviders,
  getProvider,
  shortProviderLabel,
  defaultProfileName,
  makeProfileId,
  sanitizeProfile,
  normalizeProviderId,
  normalizeProtocol,
  normalizeExecutor,
  normalizeTaskMode,
  describeKey,
  recommendEndpoint,
} from '../lib/config.js';
import { testProviderConnection } from '../lib/llm.js';

const $ = (id) => document.getElementById(id);

// 内存中暂存各运营商草稿，切换运营商时不会丢失未点击「保存」的输入
let providerDrafts = {};
let activeProvider = DEFAULT_PROVIDER_ID;
// 已保存的模型方案列表与当前启用 id
let profiles = [];
let activeProfileId = '';
let keySources = {};

/** 初始化运营商与协议下拉选项 */
function initStaticOptions() {
  const providerSel = $('provider');
  providerSel.innerHTML = '';
  for (const p of listProviders()) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    providerSel.appendChild(opt);
  }

  const protocolSel = $('protocol');
  protocolSel.innerHTML = '';
  for (const proto of Object.values(PROTOCOLS)) {
    const opt = document.createElement('option');
    opt.value = proto.id;
    opt.textContent = proto.label;
    protocolSel.appendChild(opt);
  }
}

/** 题型取值：'auto'（按提示词自动匹配）原样保留 */
function taskModeValue(v) {
  const s = String(v || '');
  return s === 'auto' ? 'auto' : normalizeTaskMode(s);
}

function status(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.style.color = kind === 'err' ? '#ff6b60' : kind === 'ok' ? '#34c759' : '#9aa0ad';
}

function readCurrentProviderForm() {
  const prov = getProvider(activeProvider);
  return {
    protocol: normalizeProtocol($('protocol').value, prov.id),
    endpoint: $('endpoint').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    effort: $('effort').value || 'medium',
  };
}

function renderEndpointPresets(prov) {
  const wrap = $('endpointPresets');
  wrap.innerHTML = '';
  const list = Array.isArray(prov.endpoints) ? prov.endpoints : [];
  for (const item of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost chip';
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      $('endpoint').value = item.url;
      status(`已填入${item.label}地址`, 'ok');
    });
    wrap.appendChild(btn);
  }
}

function renderModelOptions(prov, currentModel) {
  const sel = $('modelPreset');
  const list = $('modelList');
  sel.innerHTML = '';
  list.innerHTML = '';

  const models = Array.isArray(prov.models) ? prov.models : [];
  for (const name of models) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);

    const dopt = document.createElement('option');
    dopt.value = name;
    list.appendChild(dopt);
  }

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = models.length ? '自定义模型…' : '请在右侧输入模型 ID';
  sel.appendChild(customOpt);

  if (currentModel && models.includes(currentModel)) {
    sel.value = currentModel;
  } else {
    sel.value = '__custom__';
  }
}

function syncEffortVisibility() {
  const proto = normalizeProtocol($('protocol').value, activeProvider);
  const row = $('effortRow');
  if (row) row.classList.toggle('hidden', proto !== 'anthropic');
}

function renderKeyHint() {
  const hint = $('keyHint');
  const input = $('apiKey');
  if (!hint || !input) return;
  const d = describeKey(input.value.trim(), activeProvider);
  if (d.kind === 'none') {
    hint.textContent = '';
    return;
  }
  const rec = recommendEndpoint(input.value.trim(), activeProvider);
  const fromFile = keySources[activeProvider] === 'keys.json';
  const prefix = fromFile ? '[来自 keys.json] ' : '';
  hint.textContent = `${prefix}识别到：${d.label}。${d.note || ''}${rec ? `推荐地址：${rec}` : ''}`;
}

function maskKey(key) {
  const k = String(key || '').trim();
  if (!k) return '未填 API Key';
  if (k.length <= 8) return '已填 Key';
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function updateProfileNamePlaceholder() {
  const inp = $('profileName');
  if (!inp) return;
  const prov = getProvider(activeProvider);
  const m = $('model').value.trim() || prov.defaultModel || '';
  inp.placeholder = `留空自动生成：${defaultProfileName({ provider: activeProvider, model: m })}`;
}

function clearStaleProfileName(prevProvider, prevModel) {
  const inp = $('profileName');
  if (!inp) return;
  const cur = inp.value.trim();
  if (!cur) return;
  const activeProf = profiles.find((p) => p.id === activeProfileId);
  const prevAuto = defaultProfileName({ provider: prevProvider, model: prevModel });
  if (cur === prevAuto || (activeProf && cur === activeProf.name)) {
    inp.value = '';
  }
}

function renderProfiles() {
  const wrap = $('profileList');
  const updateBtn = $('updateActiveProfile');
  if (!wrap) return;
  wrap.innerHTML = '';

  const activeProf = profiles.find((p) => p.id === activeProfileId);
  const hasActiveLocal = Boolean(activeProf && !activeProf.fromFile);
  if (updateBtn) updateBtn.disabled = !hasActiveLocal;

  if (!profiles.length) {
    const empty = document.createElement('div');
    empty.className = 'profile-empty';
    empty.textContent = '暂无已保存的模型方案：可在扩展根目录 keys.json 中配置，或在下方填写后点「存为新方案」。';
    wrap.appendChild(empty);
    return;
  }

  for (const p of profiles) {
    const isActive = p.id === activeProfileId;
    const item = document.createElement('div');
    item.className = 'profile-item' + (isActive ? ' active' : '');

    const info = document.createElement('div');
    info.className = 'profile-info';

    const title = document.createElement('div');
    title.className = 'profile-title';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = p.name || defaultProfileName(p);
    title.appendChild(nameSpan);
    if (p.fromFile) {
      const ftag = document.createElement('span');
      ftag.className = 'profile-tag';
      ftag.style.color = 'var(--accent)';
      ftag.style.background = 'rgba(76, 141, 255, 0.14)';
      ftag.style.borderColor = 'rgba(76, 141, 255, 0.35)';
      ftag.textContent = 'keys.json';
      title.appendChild(ftag);
    }
    if (isActive) {
      const tag = document.createElement('span');
      tag.className = 'profile-tag';
      tag.textContent = '当前使用';
      title.appendChild(tag);
    }

    const sub = document.createElement('div');
    sub.className = 'profile-sub';
    sub.textContent = `${shortProviderLabel(p.provider)} · ${p.model || '未填模型'} · ${maskKey(p.apiKey)}`;

    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'profile-actions';

    const useBtn = document.createElement('button');
    useBtn.type = 'button';
    useBtn.className = isActive ? 'ghost' : '';
    useBtn.disabled = isActive;
    useBtn.textContent = isActive ? '使用中' : '切换使用';
    useBtn.addEventListener('click', () => {
      switchProfile(p.id).catch((e) => status('切换失败：' + (e?.message || e), 'err'));
    });

    actions.append(useBtn);
    if (!p.fromFile) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        deleteProfile(p.id).catch((e) => status('删除失败：' + (e?.message || e), 'err'));
      });
      actions.append(delBtn);
    }

    item.append(info, actions);
    wrap.appendChild(item);
  }
}

async function switchProfile(id) {
  const next = await activateProfile(id);
  profiles = Array.isArray(next.profiles) ? next.profiles : [];
  activeProfileId = next.activeProfileId || '';
  providerDrafts = { ...(next.providerConfigs || {}) };
  providerDrafts[next.provider] = {
    protocol: next.protocol,
    endpoint: next.endpoint,
    apiKey: next.apiKey,
    model: next.model,
    effort: next.effort,
  };
  applyProviderToForm(next.provider);
  const activeProf = profiles.find((p) => p.id === activeProfileId);
  if ($('profileName')) $('profileName').value = activeProf ? activeProf.name : '';
  renderProfiles();
  status(`已切换并启用方案：${activeProf?.name || next.model}`, 'ok');
}

async function deleteProfile(id) {
  const target = profiles.find((p) => p.id === id);
  profiles = profiles.filter((p) => p.id !== id);
  if (activeProfileId === id) activeProfileId = '';
  const next = await saveSettings({ profiles, activeProfileId });
  profiles = Array.isArray(next.profiles) ? next.profiles : [];
  activeProfileId = next.activeProfileId || '';
  renderProfiles();
  status(`已删除方案：${target?.name || id}`, 'ok');
}

function validateProviderForm(form) {
  if (!form.endpoint) {
    status('接口地址不能为空', 'err');
    return false;
  }
  if (!form.model) {
    status('请填写模型 ID', 'err');
    return false;
  }
  if (!form.apiKey) {
    status('请填写 API Key', 'err');
    return false;
  }
  return true;
}

function applyProviderToForm(providerId) {
  const id = normalizeProviderId(providerId);
  const prov = getProvider(id);
  const draft = providerDrafts[id] || {};

  activeProvider = id;
  $('provider').value = id;

  const protocol = draft.protocol ? normalizeProtocol(draft.protocol, id) : prov.protocol;
  const endpoint = draft.endpoint ?? prov.defaultEndpoint ?? '';
  const apiKey = draft.apiKey ?? '';
  const model = draft.model ?? prov.defaultModel ?? '';
  const effort = draft.effort || DEFAULTS.effort;

  $('protocol').value = protocol;
  $('endpoint').value = endpoint;
  $('apiKey').value = apiKey;
  $('apiKey').placeholder = prov.keyPlaceholder || 'sk-...';
  $('model').value = model;
  $('effort').value = effort;
  $('providerHint').textContent = prov.docHint || '';

  renderEndpointPresets(prov);
  renderModelOptions(prov, model);
  syncEffortVisibility();
  renderKeyHint();
  updateProfileNamePlaceholder();
}

async function fill() {
  const s = await getSettings();
  providerDrafts = { ...(s.providerConfigs || {}) };
  profiles = Array.isArray(s.profiles) ? s.profiles : [];
  activeProfileId = String(s.activeProfileId || '');
  keySources = s.keySources && typeof s.keySources === 'object' ? s.keySources : {};

  const noteEl = $('keyFileNote');
  if (noteEl) {
    if (s.keyFileLoaded && s.keyFileCount > 0) {
      noteEl.textContent = `已从扩展根目录 keys.json 读取 ${s.keyFileCount} 个运营商密钥（非空项优先于设置页输入）。`;
    } else if (s.keyFileLoaded) {
      noteEl.textContent = '已检测到扩展根目录 keys.json（当前密钥均留空，可直接在 keys.json 填写后点「重新读取 keys.json」）。';
    } else {
      noteEl.textContent = '支持在扩展根目录 keys.json 集中配置各运营商密钥与模型方案。';
    }
  }

  const currentId = normalizeProviderId(s.provider || DEFAULT_PROVIDER_ID);
  providerDrafts[currentId] = {
    protocol: normalizeProtocol(s.protocol, currentId),
    endpoint: s.endpoint || getProvider(currentId).defaultEndpoint || '',
    apiKey: s.apiKey || '',
    model: s.model || getProvider(currentId).defaultModel || '',
    effort: s.effort || DEFAULTS.effort,
  };

  applyProviderToForm(currentId);
  const activeProf = profiles.find((p) => p.id === activeProfileId);
  if ($('profileName')) $('profileName').value = activeProf ? activeProf.name : '';
  renderProfiles();

  $('lastInstruction').value = s.lastInstruction || '';
  $('taskMode').value = taskModeValue(s.taskMode);
  $('clickExecutor').value = normalizeExecutor(s.clickExecutor);
  $('bridgeUrl').value = s.bridgeUrl || DEFAULT_BRIDGE_URL;
  $('diagEnabled').value = s.diagEnabled ? '1' : '0';
}

$('provider').addEventListener('change', () => {
  // 先保存当前运营商的草稿，再切换到新运营商
  const prevProv = activeProvider;
  const prevModel = $('model').value.trim();
  providerDrafts[activeProvider] = readCurrentProviderForm();
  applyProviderToForm($('provider').value);
  clearStaleProfileName(prevProv, prevModel);
  status(`已切换到 ${getProvider(activeProvider).label}（记得点「存为新方案」或「保存设置」生效）`, '');
});

$('protocol').addEventListener('change', () => {
  syncEffortVisibility();
});

$('endpoint').addEventListener('input', () => {
  const url = $('endpoint').value.trim().toLowerCase();
  if (url.includes('generativelanguage.googleapis.com') && !url.includes('/openai')) {
    $('protocol').value = 'gemini';
    syncEffortVisibility();
  }
});

$('modelPreset').addEventListener('change', () => {
  const prevModel = $('model').value.trim();
  const v = $('modelPreset').value;
  if (v && v !== '__custom__') {
    $('model').value = v;
  } else {
    $('model').focus();
  }
  clearStaleProfileName(activeProvider, prevModel);
  updateProfileNamePlaceholder();
});

$('model').addEventListener('input', () => {
  const prov = getProvider(activeProvider);
  const val = $('model').value.trim();
  const models = Array.isArray(prov.models) ? prov.models : [];
  $('modelPreset').value = models.includes(val) ? val : '__custom__';
  updateProfileNamePlaceholder();
});

$('toggleKey').addEventListener('click', () => {
  const input = $('apiKey');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('toggleKey').textContent = show ? '隐藏' : '显示';
});

$('apiKey').addEventListener('input', () => {
  renderKeyHint();
});

$('useRecommended').addEventListener('click', () => {
  const url = recommendEndpoint($('apiKey').value.trim(), activeProvider);
  if (!url) {
    status('当前运营商没有默认推荐地址，请手动填写', '');
    return;
  }
  $('endpoint').value = url;
  renderKeyHint();
  status('接口地址已填成 ' + url, 'ok');
});

$('reloadKeyFile')?.addEventListener('click', async () => {
  await fill();
  const count = Object.keys(keySources || {}).length;
  status(
    count > 0
      ? `已重新读取 keys.json（识别到 ${count} 个非空运营商密钥）`
      : '已重新读取 keys.json（目前文件里密钥均为空，使用本地设置）',
    'ok'
  );
});

$('exportKeyFile')?.addEventListener('click', async () => {
  const s = await getSettings();
  const jsonText = JSON.stringify(exportToKeyFileJson(s), null, 2);
  let ok = false;
  try {
    await navigator.clipboard.writeText(jsonText);
    ok = true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = jsonText;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  status(
    ok ? '已复制 keys.json 内容，直接粘贴到扩展根目录 keys.json 保存即可' : '复制失败，请手动检查剪贴板权限',
    ok ? 'ok' : 'err'
  );
});

$('saveAsNewProfile').addEventListener('click', async () => {
  const currentForm = readCurrentProviderForm();
  if (!validateProviderForm(currentForm)) return;

  providerDrafts[activeProvider] = currentForm;
  const newProf = sanitizeProfile({
    id: makeProfileId(),
    name: $('profileName').value.trim(),
    provider: activeProvider,
    ...currentForm,
  });
  profiles = [...profiles, newProf];
  activeProfileId = newProf.id;

  const saved = await saveSettings({
    provider: activeProvider,
    protocol: currentForm.protocol,
    endpoint: currentForm.endpoint,
    apiKey: currentForm.apiKey,
    model: currentForm.model,
    effort: currentForm.effort,
    providerConfigs: providerDrafts,
    profiles,
    activeProfileId,
  });
  profiles = Array.isArray(saved.profiles) ? saved.profiles : profiles;
  activeProfileId = saved.activeProfileId || newProf.id;
  $('profileName').value = newProf.name;
  renderProfiles();
  status(`已存为新方案并启用：${newProf.name}`, 'ok');
});

$('updateActiveProfile').addEventListener('click', async () => {
  const idx = profiles.findIndex((p) => p.id === activeProfileId);
  if (idx === -1) {
    status('当前没有选中的方案，请点「存为新方案」', 'err');
    return;
  }
  const currentForm = readCurrentProviderForm();
  if (!validateProviderForm(currentForm)) return;

  providerDrafts[activeProvider] = currentForm;
  const updated = sanitizeProfile({
    ...profiles[idx],
    name: $('profileName').value.trim() || defaultProfileName({ provider: activeProvider, model: currentForm.model }),
    provider: activeProvider,
    ...currentForm,
  });
  profiles = profiles.map((p, i) => (i === idx ? updated : p));

  const saved = await saveSettings({
    provider: activeProvider,
    protocol: currentForm.protocol,
    endpoint: currentForm.endpoint,
    apiKey: currentForm.apiKey,
    model: currentForm.model,
    effort: currentForm.effort,
    providerConfigs: providerDrafts,
    profiles,
    activeProfileId,
  });
  profiles = Array.isArray(saved.profiles) ? saved.profiles : profiles;
  $('profileName').value = updated.name;
  renderProfiles();
  status(`已更新方案并启用：${updated.name}`, 'ok');
});

$('save').addEventListener('click', async () => {
  const currentForm = readCurrentProviderForm();
  if (!validateProviderForm(currentForm)) return;

  providerDrafts[activeProvider] = currentForm;

  // 同步模型方案：换了模型或运营商时自动保留原方案并新建/匹配对应方案，避免覆盖旧方案密钥
  const wantName = $('profileName').value.trim();
  const activeIdx = profiles.findIndex((p) => p.id === activeProfileId);
  if (
    activeIdx !== -1 &&
    !profiles[activeIdx].fromFile &&
    profiles[activeIdx].provider === activeProvider &&
    profiles[activeIdx].model === currentForm.model
  ) {
    profiles[activeIdx] = sanitizeProfile({
      ...profiles[activeIdx],
      name: wantName || profiles[activeIdx].name,
      provider: activeProvider,
      ...currentForm,
    });
  } else {
    const matchIdx = profiles.findIndex(
      (p) =>
        p.provider === activeProvider &&
        p.model === currentForm.model &&
        p.endpoint === currentForm.endpoint
    );
    if (matchIdx !== -1 && !profiles[matchIdx].fromFile) {
      profiles[matchIdx] = sanitizeProfile({
        ...profiles[matchIdx],
        name: wantName || profiles[matchIdx].name,
        provider: activeProvider,
        ...currentForm,
      });
      activeProfileId = profiles[matchIdx].id;
    } else if (
      matchIdx !== -1 &&
      profiles[matchIdx].fromFile &&
      profiles[matchIdx].apiKey === currentForm.apiKey
    ) {
      activeProfileId = profiles[matchIdx].id;
    } else {
      const created = sanitizeProfile({
        id: makeProfileId(),
        name: wantName,
        provider: activeProvider,
        ...currentForm,
      });
      profiles = [...profiles, created];
      activeProfileId = created.id;
    }
  }

  const patch = {
    provider: activeProvider,
    protocol: currentForm.protocol,
    endpoint: currentForm.endpoint,
    apiKey: currentForm.apiKey,
    model: currentForm.model,
    effort: currentForm.effort,
    providerConfigs: providerDrafts,
    profiles,
    activeProfileId,
    lastInstruction: $('lastInstruction').value.trim(),
    taskMode: taskModeValue($('taskMode').value),
    clickExecutor: normalizeExecutor($('clickExecutor').value),
    bridgeUrl: $('bridgeUrl').value.trim() || DEFAULT_BRIDGE_URL,
    autoClickVerify: true,
    diagEnabled: $('diagEnabled').value === '1',
  };

  const saved = await saveSettings(patch);
  profiles = Array.isArray(saved.profiles) ? saved.profiles : profiles;
  activeProfileId = saved.activeProfileId || activeProfileId;
  const activeProf = profiles.find((p) => p.id === activeProfileId);
  if ($('profileName')) $('profileName').value = activeProf ? activeProf.name : '';
  renderProfiles();
  status(`已保存并启用方案：${activeProf?.name || getProvider(activeProvider).label}`, 'ok');
});

/**
 * 测试连接：直接测当前表单里的运营商配置（无需先保存）；
 * 对 MiniMax 额外顺带测国内站 / 旧域名 / 国际站三个节点，方便排查区域不匹配。
 */
async function testConnection() {
  const btn = $('testConn');
  const out = $('testResult');
  const form = readCurrentProviderForm();
  const prov = getProvider(activeProvider);

  if (!form.apiKey) {
    out.textContent = '还没填 API Key，先填了再测。';
    return;
  }
  if (!form.endpoint) {
    out.textContent = '还没填接口地址，先填了再测。';
    return;
  }

  btn.disabled = true;
  out.textContent = `正在测试 ${prov.label}（${form.protocol}）…`;

  const targets = [{ label: '当前填写的', url: form.endpoint }];
  if (Array.isArray(prov.endpoints)) {
    for (const ep of prov.endpoints) {
      targets.push(ep);
    }
  }

  const seen = new Set();
  const lines = [];
  for (const t of targets) {
    const url = String(t.url || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    try {
      const r = await testProviderConnection({
        provider: activeProvider,
        protocol: form.protocol,
        endpoint: url,
        apiKey: form.apiKey,
        model: form.model || prov.defaultModel,
      });
      const verdict = r.ok
        ? `HTTP ${r.status} 可用（${r.latencyMs}ms）｜${r.message}`
        : `HTTP ${r.status} 失败（${r.latencyMs}ms）｜${r.message}`;
      lines.push(`${t.label} ${r.url}\n    → ${verdict}`);
    } catch (e) {
      lines.push(`${t.label} ${url}\n    → 请求失败：${e?.message || e}`);
    }
  }

  out.textContent = lines.join('\n\n');
  btn.disabled = false;
}

$('testConn').addEventListener('click', () => {
  testConnection().catch((e) => {
    const out = $('testResult');
    if (out) out.textContent = '测试出错：' + (e?.message || e);
    $('testConn').disabled = false;
  });
});

$('reset').addEventListener('click', async () => {
  await chrome.storage.local.remove('settings');
  await fill();
  $('testResult').textContent = '';
  status('已恢复默认', 'ok');
});

initStaticOptions();
fill();
