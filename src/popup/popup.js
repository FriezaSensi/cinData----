/**
 * 弹窗：全自动识别并执行（滑块自动拖动 / 点击自动依次点）。
 *
 * 界面只保留「识别并操作」与「清除」两个按钮，并展示当前视口与匹配到的操作方式。
 */

import {
  getTaskMode,
  getActiveProviderConfig,
  saveSettings,
  normalizeExecutor,
  resolveExecutorForChallenge,
  getSettings,
} from '../lib/config.js';

const $ = (id) => document.getElementById(id);

const on = (id, event, fn) => { const node = $(id); if (node) node.addEventListener(event, fn); };

function sendDiag(tag, message, data = null, level = 'info') {
  try {
    chrome.runtime.sendMessage({ type: 'DIAG', level, tag, message, data }).catch(() => {});
  } catch { /* 弹窗已关或后台没醒：诊断写不出去就算了 */ }
}

function showFatal(text) {
  const node = $('status');
  if (node) {
    node.textContent = text;
    node.className = 'status err';
  }
  sendDiag('popup', text, null, 'error');
}

window.addEventListener('error', (e) => showFatal('弹窗脚本出错：' + (e?.message || '未知错误')));
window.addEventListener('unhandledrejection', (e) => showFatal('弹窗脚本出错：' + (e?.reason?.message || e?.reason || '未知错误')));

// 识别阶段 → 进度条左侧显示的阶段名
const PROGRESS_STAGES = {
  scan: '扫描页面',
  wait: '等待弹窗',
  target: '解析目标',
  shot: '截取画面',
  dom: '读取文字位置',
  vision: '模型识别',
  guard: '安全判定',
  mark: '标注落点',
  click: '页面内点击',
  slider: '滑块验证',
  done: '完成',
  error: '出错',
};

let lastTargets = [];
let lastMeta = null;
let clickWay = 'auto';
let detectedPageKind = null;
let currentViewport = null;

function setStatus(text, kind = '') {
  const el = $('status');
  if (!el) return;
  el.textContent = text;
  el.className = 'status ' + kind;
}

function setStatusLines(lines, kind = '') {
  const el = $('status');
  if (!el) return;
  el.textContent = '';
  el.className = 'status ' + kind;
  for (const line of lines) {
    if (!line) continue;
    const d = document.createElement('div');
    d.textContent = line;
    el.appendChild(d);
  }
}

function setLoading(text) {
  const el = $('status');
  if (!el) return;
  el.className = 'status loading';
  el.textContent = '';
  const sp = document.createElement('span');
  sp.className = 'spinner';
  const tx = document.createElement('span');
  tx.textContent = text || '识别中…';
  el.append(sp, tx);
}

function setCoords(list) {
  const el = $('status');
  if (!el) return;
  el.textContent = '';
  el.className = 'status coords';
  if (!list || !list.length) {
    el.textContent = '识别完成';
    return;
  }
  for (const t of list) {
    const line = document.createElement('div');
    const cx = Math.round(t.center?.x ?? 0);
    const cy = Math.round(t.center?.y ?? 0);
    let tag = '';
    if (t.clicked === true) tag = '  ·  已点';
    else if (t.clicked === false) tag = '  ·  需手点';
    line.textContent = `${t.index}. ${t.label || '目标'}  (${cx}, ${cy})${tag}`;
    el.appendChild(line);
  }
}

function fireExecute(plan) {
  chrome.runtime.sendMessage({
    type: 'EXECUTE_CLICK',
    points: plan?.points || [],
    confirm: plan?.confirm || null,
    executor: plan?.executor || resolveExecutorForChallenge(clickWay, false),
    planId: plan?.planId || '',
    url: plan?.url || '',
    title: plan?.title || '',
    viewport: plan?.viewport || {},
    tabId: plan?.tabId,
  }).catch(() => {});
}

function fireExecuteDrag(plan) {
  chrome.runtime.sendMessage({
    type: 'EXECUTE_DRAG',
    from: plan?.from || {},
    to: plan?.to || {},
    distance: plan?.distance || 0,
    executor: plan?.executor || resolveExecutorForChallenge(clickWay, true),
    planId: plan?.planId || '',
    url: plan?.url || '',
    title: plan?.title || '',
    viewport: plan?.viewport || {},
    tabId: plan?.tabId,
  }).catch(() => {});
}

function formatExecutorLabel(used) {
  if (clickWay === 'auto') {
    if (!used) return '自动匹配（滑块拖动 / 点击依次点）';
    return used === 'python-drag' ? '自动匹配 → 拖动滑块' : '自动匹配 → 真实鼠标依次点击';
  }
  if (used === 'python-win32') return '真实鼠标 · 移动指针依次点击';
  if (used === 'python-cdp') return 'CDP 精确点击（不动鼠标）';
  if (used === 'python-drag') return '拖动 · 按住滑块拖到位';
  return '页面内 JS 合成事件（不移动鼠标）';
}

/** 信息框：视口尺寸 + 操作方式（识别完成后附带目标与识别详情） */
function renderMeta(target, viewport, extra = '', executorUsed = null) {
  const box = $('result');
  if (!box) return;
  box.innerHTML = '';

  const vp = viewport && viewport.w ? viewport : currentViewport;
  const vhead = document.createElement('div');
  vhead.className = 'row head';
  const vl = document.createElement('span');
  vl.textContent = '视口';
  const vr = document.createElement('span');
  vr.textContent = vp && vp.w ? `${Math.round(vp.w)} × ${Math.round(vp.h || 0)}` : '探测中…';
  vhead.append(vl, vr);
  box.appendChild(vhead);

  if (target) {
    const head = document.createElement('div');
    head.className = 'row head';
    const l = document.createElement('span');
    l.textContent = '目标';
    const r = document.createElement('span');
    r.textContent = target;
    head.append(l, r);
    box.appendChild(head);
  }

  if (extra) {
    const row = document.createElement('div');
    row.className = 'row';
    const l = document.createElement('span');
    l.textContent = '方式';
    const r = document.createElement('span');
    r.textContent = extra;
    row.append(l, r);
    box.appendChild(row);
  }

  const crow = document.createElement('div');
  crow.className = 'row';
  const cl = document.createElement('span');
  cl.textContent = '操作方式';
  const cr = document.createElement('span');
  const actualWay = executorUsed || (detectedPageKind ? resolveExecutorForChallenge(clickWay, detectedPageKind === 'slider') : null);
  cr.textContent = formatExecutorLabel(actualWay);
  crow.append(cl, cr);
  box.appendChild(crow);
}

/* ---------------- 识别进度条 ---------------- */

let progressPort = null;
let progressGot = false;
let fallbackTimer = null;
let creepTimer = null;

function ensureProgressPort() {
  if (progressPort) return progressPort;
  try {
    progressPort = chrome.runtime.connect({ name: 'mmvc-progress' });
  } catch {
    progressPort = null;
    return null;
  }
  progressPort.onMessage.addListener((msg) => {
    if (msg?.type === 'PROGRESS') onProgress(msg);
  });
  progressPort.onDisconnect.addListener(() => { progressPort = null; });
  return progressPort;
}

function onProgress(msg) {
  progressGot = true;
  clearTimeout(fallbackTimer);
  setProgress(msg.stage, msg.pct, msg.label);
  startCreep();
}

function setProgress(stage, pct, label) {
  const wrap = $('progress');
  if (!wrap) return;
  wrap.hidden = false;
  wrap.classList.remove('indeterminate');
  wrap.classList.toggle('done', stage === 'done');
  wrap.classList.toggle('err', stage === 'error');
  wrap.dataset.stage = stage || '';
  const bar = wrap.querySelector('.bar');
  if (bar) {
    const want = Math.max(0, Math.min(100, Number(pct) || 0));
    const cur = parseFloat(bar.style.width) || 0;
    bar.style.width = Math.max(want, cur) + '%';
  }
  $('progressStage').textContent = PROGRESS_STAGES[stage] || '识别中';
  $('progressLabel').textContent = label || '';
}

function resetProgress() {
  const wrap = $('progress');
  if (!wrap) return;
  clearTimeout(fallbackTimer);
  stopCreep();
  progressGot = false;
  wrap.hidden = false;
  wrap.classList.remove('done', 'err', 'indeterminate');
  wrap.dataset.stage = '';
  const bar = wrap.querySelector('.bar');
  if (bar) bar.style.width = '0%';
  $('progressStage').textContent = '识别中';
  $('progressLabel').textContent = '正在准备…';
}

function hideProgress() {
  const wrap = $('progress');
  if (!wrap) return;
  clearTimeout(fallbackTimer);
  stopCreep();
  wrap.hidden = true;
  wrap.classList.remove('done', 'err', 'indeterminate');
  wrap.dataset.stage = '';
  const bar = wrap.querySelector('.bar');
  if (bar) bar.style.width = '0%';
}

function startFallback() {
  clearTimeout(fallbackTimer);
  fallbackTimer = setTimeout(() => {
    const wrap = $('progress');
    if (wrap && !wrap.hidden && !progressGot) wrap.classList.add('indeterminate');
  }, 900);
}

function startCreep() {
  stopCreep();
  creepTimer = setInterval(() => {
    const wrap = $('progress');
    if (!wrap || wrap.hidden || wrap.dataset.stage === 'done' || wrap.dataset.stage === 'error') {
      stopCreep();
      return;
    }
    const bar = wrap.querySelector('.bar');
    if (!bar) return;
    const cur = parseFloat(bar.style.width) || 0;
    if (cur >= 90) return;
    bar.style.width = (cur + 0.8).toFixed(1) + '%';
  }, 300);
}

function stopCreep() {
  if (creepTimer) { clearInterval(creepTimer); creepTimer = null; }
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

/** 识别并操作：自动识别当前页面题型并按界面匹配拖动或点击 */
async function locate() {
  const btn = $('locate');
  btn.disabled = true;
  resetProgress();
  ensureProgressPort();
  startFallback();
  setLoading('识别中…');
  try {
    sendDiag('popup', '按下识别并操作', {
      clickWay,
      detectedPageKind,
      autoVerify: true,
      taskMode: 'auto',
    });
    const res = await chrome.runtime.sendMessage({
      type: 'RUN',
      mode: 'locate',
      autoClick: true,
      taskMode: 'auto',
      executor: clickWay,
      deferClick: clickWay === 'auto' || clickWay === 'python-win32' || clickWay === 'python-drag',
    });
    sendDiag('popup', '识别返回', {
      ok: res?.ok !== false,
      error: res?.error || '',
      targets: res?.targets?.length || 0,
      clicked: res?.clicked?.length || 0,
      pending: Boolean(res?.pendingClick),
      refused: Boolean(res?.refused),
      reason: res?.reason || '',
      clickError: res?.clickError || '',
    });

    if (!res || res.ok === false) {
      const err = res?.error || '定位失败';
      setProgress('error', 100, err);
      setStatus(err, 'err');
      return;
    }

    if (res.viewport?.w) currentViewport = res.viewport;

    if (res.pendingDrag) {
      detectedPageKind = 'slider';
      renderMeta('滑块验证', res.viewport, '准备拖动滑块', res.executorUsed || 'python-drag');
      setStatus('准备拖动滑块，弹窗即将关闭…');
      fireExecuteDrag(res.pendingDrag);
      setTimeout(() => window.close(), 200);
      return;
    }

    if (res.mode === 'slider' || (res.mode === 'assist' && res.slider)) {
      detectedPageKind = 'slider';
      const s = res.slider || {};
      lastTargets = [];
      lastMeta = {
        target: '滑块验证',
        viewport: res.viewport,
        url: res.url || '',
        title: res.title || '',
      };
      const lines = [];
      if (s.ok) {
        lines.push(`缺口在 x=${s.gapLeft}，要拖动 ${Math.round(s.distance)} 像素`);
        lines.push(`滑块从 x=${s.from?.x} 拖到 x=${s.to?.x}`);
        lines.push(`缺口定位：${s.gapSource === 'image' ? '图像匹配' : '页面元素'}${s.score ? `（匹配度 ${Math.round(s.score * 100)}%）` : ''}`);
      } else {
        lines.push(`滑块缺口没定位准：${s.reason || ''}`);
      }
      if (res.reason) lines.push(res.reason);
      setStatusLines(lines, s.ok ? '' : 'warn');
      renderMeta('滑块验证', res.viewport, s.ok ? '已定位滑块缺口' : '滑块缺口没定位准', res.executorUsed || 'python-drag');
      setProgress(s.ok ? 'done' : 'error', 100, s.ok ? '已定位滑块缺口' : '滑块缺口没定位准');
      return;
    }

    if (res.local) {
      const l = res.local;
      const lines = [];
      lines.push(
        `本地识别：人机验证区域 ${Math.round(l.rect.x)}, ${Math.round(l.rect.y)} · ${Math.round(l.rect.width)}×${Math.round(l.rect.height)}`
      );
      if (l.challengeText) lines.push(`题干：${l.challengeText}`);
      lines.push(
        `画面：${l.shotKind === 'crop' ? '已聚焦验证弹窗' : '整个视口'}（${l.width}×${l.height}）`
      );
      if (res.warning) lines.push(res.warning);
      const warnText = String(res.warning || '');
      if (!warnText || /未配置 API Key/.test(warnText)) {
        lines.push(
          warnText
            ? '页面上已经框出了这块区域；要自动定位具体目标，请在设置里填好 API Key。'
            : '页面上已经框出了这块区域；本次模型未识别到匹配目标，可在设置里切换其它模型方案后重试。'
        );
      } else {
        lines.push('页面上已经框出了这块区域；模型请求未成功，可在「设置」切换其它模型方案后重试。');
      }
      setStatusLines(lines, 'warn');
      renderMeta(res.target, res.viewport, '本地识别（模型未参与）', res.executorUsed);
      setProgress('done', 100, '本地识别完成');
      return;
    }

    detectedPageKind = 'click';
    const n = res.targets?.length || 0;
    const clickedIdx = new Set((res.clicked || []).map((c) => c.index));
    const items = (res.targets || []).map((t) => ({ ...t, clicked: clickedIdx.has(t.index) }));
    const how = res.shotKind === 'crop' ? '已聚焦验证弹窗' : res.source === 'dom' ? 'DOM 直取' : '视觉定位';
    const modeNote =
      res.taskModeRequested === 'auto' && res.taskModeUsed
        ? ` · 自动匹配「${getTaskMode(res.taskModeUsed).label}」`
        : res.taskModeUsed && res.taskModeUsed !== res.taskMode
          ? ` · 题型已换成「${getTaskMode(res.taskModeUsed).label}」`
          : '';
    let tail;
    if (res.clickError) tail = ` · 页面内点击没成功（${res.clickError}）`;
    else if (res.refused) tail = ` · 未代点（${res.reason}）`;
    else tail = ` · 已点 ${(res.clicked || []).length} 个`;
    if (res.confirm?.ok) tail += ' · 已点「确定」';
    const manualNote = (res.skipped || []).length ? ` · ${res.skipped.length} 个已在页面上标出，请手点` : '';

    lastTargets = Array.isArray(res.targets) ? res.targets : [];
    lastMeta = {
      target: res.target,
      viewport: res.viewport,
      url: res.url || '',
      title: res.title || '',
    };

    renderMeta(res.target, res.viewport, how + modeNote + tail + manualNote, res.executorUsed);
    setProgress('done', 100, n ? `识别到 ${n} 个落点` : '识别完成');
    setCoords(items);

    if (res.pendingClick) {
      setStatus('准备用真实鼠标依次点击，弹窗即将关闭…');
      fireExecute(res.pendingClick);
      setTimeout(() => window.close(), 200);
      return;
    }
  } catch (e) {
    const err = '出错：' + (e?.message || e);
    setProgress('error', 100, err);
    setStatus(err, 'err');
    sendDiag('popup', '识别并操作抛错', { error: String(e?.message || e), stack: String(e?.stack || '').split('\n').slice(0, 6).join(' | ') }, 'error');
  } finally {
    btn.disabled = false;
    clearTimeout(fallbackTimer);
    setTimeout(() => {
      const wrap = $('progress');
      if (wrap && wrap.dataset.stage === 'done') hideProgress();
    }, 1800);
  }
}

on('locate', 'click', locate);

on('clear', 'click', async () => {
  const tabId = await activeTabId();
  if (typeof tabId === 'number') {
    await chrome.tabs.sendMessage(tabId, { type: 'CLEAR_OVERLAY' }).catch(() => {});
  }
  $('status').textContent = '';
  $('status').className = 'status';
  lastTargets = [];
  lastMeta = null;
  renderMeta('', currentViewport);
  hideProgress();
  saveSettings({ lastResult: null }).catch(() => {});
});

on('openOptions', 'click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

function updateProviderBadge(s) {
  const badge = $('providerBadge');
  if (!badge || !s) return;
  const llm = getActiveProviderConfig(s);
  badge.textContent = llm.model ? `${llm.provider} · ${llm.model}` : llm.provider;
}

getSettings().then((s) => {
  clickWay = s?.clickExecutor ? normalizeExecutor(s.clickExecutor) : 'auto';
  updateProviderBadge(s);
  renderMeta('', currentViewport);
  sendDiag('popup', '弹窗初始化', {
    hasApiKey: Boolean(s?.apiKey),
    clickWay,
    autoVerify: true,
    taskMode: 'auto',
  });

  chrome.runtime.sendMessage({ type: 'DETECT_PAGE_KIND' }).then((r) => {
    if (r?.viewport?.w) currentViewport = r.viewport;
    if (r?.ok && r?.kind) detectedPageKind = r.kind;
    renderMeta(lastMeta?.target || '', lastMeta?.viewport || currentViewport);
  }).catch(() => {});

  if (!s?.apiKey) {
    setStatus('尚未配置 API Key：仍可做本地识别（框出验证区域），目标定位需要先填 Key', 'warn');
    sendDiag('popup', '弹窗提示：尚未配置 API Key', null, 'warn');
    return;
  }

  const last = s?.lastResult;
  if (last && Array.isArray(last.targets) && last.targets.length) {
    if (last.viewport?.w) currentViewport = last.viewport;
    const done = new Set(last.clickedIndexes || []);
    const restored = last.targets.map((t) => ({ ...t, clicked: done.has(t.index) }));
    lastTargets = restored;
    lastMeta = {
      target: last.target,
      viewport: last.viewport,
      url: last.url || '',
      title: last.title || '',
    };
    renderMeta(last.target, last.viewport);
    setCoords(restored);
  }
});
