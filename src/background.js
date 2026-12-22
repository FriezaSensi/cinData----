/**
 * 后台服务：把「截图 → 聚焦验证弹窗 → 视觉定位 → 护栏判定 → 标注/顺序点击」串起来。
 * （cinData 人机验证 · 视觉定位默认用 MiniMax M3.1 Flash）
 *
 * 两个正交维度：
 *   题型档（src/lib/tasks.js）  —— 找目标的方式：图形 / 图片内文字 / 下方文字(DOM 优先) / 滑块
 *   通道档（src/lib/bridge.js） —— 谁来按下鼠标：页面内合成 / Python·Win32 / Python·CDP / 拖动
 *
 * 弹窗的「识别并点」「直接点」固定走页面内合成点击（JS 事件），不依赖 Python 桥接；
 * 设置页的「操作方式」作用于快捷键 Alt+Shift+V 那条路径。
 *
 * 弹窗是纯标注器：只送「要操作什么」这几档题型过来，后台负责解析目标并标注坐标。
 * 滑块那一档例外：它不找目标，后台自己算缺口并拖动。
 *
 * 截图范围：默认截当前标签页的可见视口；页面上如果有人机验证组件
 * （Geetest 面板这类弹窗），就只截那块区域喂给模型——模型看到的画面更聚焦，
 * 坐标换算回页面视口后照旧标在网页上。
 *
 * 安全边界（重要）：
 * 本扩展只对普通 UI 元素做自动化点击。
 * 一旦页面上出现人机验证组件（Geetest / 防水墙 / reCAPTCHA）或风控拦截页，
 * 自动点击会被拒绝，改为给用户生成带编号、按顺序排列的落点标注，由用户本人手动完成。
 * 题型档不改变这条边界——换题型、换通道都不会代替真人过验证。
 */

import { getSettings, saveSettings, getActiveProviderConfig } from './lib/config.js';
import {
  buildClickPayload,
  buildDragPayload,
  sendToBridge,
  sendDragToBridge,
  dragUrlFrom,
  DEFAULT_BRIDGE_URL,
  normalizeExecutor,
  resolveExecutorForChallenge,
  executorToBackend,
} from './lib/bridge.js';
import {
  normalizeTaskMode,
  getTaskMode,
  matchTextSequence,
  buildTaskInstruction,
  buildTaskGuidance,
  buildReferenceGuidance,
  pickTaskModeForChallenge,
  resolveTarget,
  siblingTaskMode,
  AUTO_TASK_MODE,
  SLIDER_TASK_MODE,
  DEFAULT_TASK_MODE,
} from './lib/tasks.js';
import { locateTargets } from './lib/llm.js';
import { pickFocusRegion, regionToImageRect, cropBoxToViewportRect, compositeBoxToPictureBox } from './lib/crop.js';
import {
  findGapOffset,
  cropToAlphaBox,
  dragDistanceFor,
  displayScale,
  shouldOpenGeetestChallenge,
  SLIDER_MIN_SCORE,
} from './lib/slider.js';
import {
  classifyCandidates,
  partitionClickable,
  isSamePage,
  isVerificationUrl,
  findVerifyText,
  boxToCssRect,
  rectCenter,
  VERIFY_SELECTORS,
} from './lib/guard.js';
import { logDiag, summarizeSettings } from './lib/diag.js';

const MMVC_VERSION = '1.4.12';

/**
 * 易盾点选文字的合成图参数（实测调出来的，别随手改）
 *   GEETEST_STRIP_SCALE —— 参照字放大几倍。3 倍时模型会把「喜」认到别的字上，6 倍三个字全对。
 *   GEETEST_PIC_WIDTH   —— 画面放大到多少像素宽。贴图上的字只有几十像素，画面不够大认不出笔画。
 */
const GEETEST_STRIP_SCALE = 6;
const GEETEST_PIC_WIDTH = 1800;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 诊断日志：开关在设置里（diagEnabled），关着就什么都不做；任何失败都不影响点击 */
async function diag(tag, message, data = null, level = 'info') {
  try {
    const s = await getSettings();
    if (!s.diagEnabled) return;
    await logDiag({ level, tag, message, data, bridgeUrl: s.bridgeUrl });
  } catch { /* 诊断是旁路，不能把主流程搞挂 */ }
}

// 顺序点击时每一步之间的间隔：留够时间让页面重绘 / 组件反应
const CLICK_GAP = 420;

/**
 * 真鼠标点击的后台兜底
 *
 * 真实鼠标这条路是「弹窗 → 后台」两段式：弹窗拿到点击计划后自己关掉，
 * 后台再把指针落到页面上。问题在于模型可能想好几分钟，
 * 等识别结果回来时弹窗早被换掉或关掉了，EXECUTE_CLICK 没人发，
 * 点击就永远停在「待执行」（pending:true、clicked:0）。
 *
 * 所以后台在给出计划的同时自己排一个定时器：
 *   · 弹窗按时把点击下发（EXECUTE_CLICK）→ 取消定时器，走弹窗那条路；
 *   · 没下发 → 后台按同一份计划自己点。
 * 用递增的 seq 保证只有最新一份计划会兜底，不会点两遍。
 */
const FALLBACK_CLICK_DELAY_MS = 9000;
let fallbackClickTimer = null;
let fallbackClickSeq = 0;

// 已经执行过的点击计划 id：同一份计划只点一次
let lastExecutedPlanId = null;

// 识别进度通道：弹窗开一条长连接，后台把识别各阶段推回去，弹窗里画进度条
const progressPorts = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'mmvc-progress') return;
  progressPorts.add(port);
  port.onDisconnect.addListener(() => progressPorts.delete(port));
});

/**
 * 推送识别进度
 *
 * @param {string} stage  阶段名：scan/wait/target/shot/dom/vision/guard/mark/done/error
 * @param {number} pct    进度百分比 0-100
 * @param {string} label  给用户看的一句中文
 */
function emitProgress(stage, pct, label) {
  const payload = { type: 'PROGRESS', stage, pct, label, at: Date.now() };
  for (const p of progressPorts) {
    try { p.postMessage(payload); } catch { progressPorts.delete(p); }
  }
}

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    return null;
  }
}

/** 确保内容脚本可用（页面在扩展加载前打开过的情况需要补注入） */
async function ensureContent(tabId) {
  const pong = await sendToTab(tabId, { type: 'PING' });
  if (pong && pong.ok) return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/content.js'] });
    await sleep(120);
    const again = await sendToTab(tabId, { type: 'PING' });
    return Boolean(again && again.ok);
  } catch {
    return false;
  }
}

/** 取截图的像素尺寸（截图是设备像素，页面是 CSS 像素，需要 dpr 换算） */
async function imageSize(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const size = { width: bmp.width, height: bmp.height };
  bmp.close();
  return size;
}

/** Blob → dataURL（Service Worker 里没有 FileReader 之外的便利法） */
async function blobToDataUrl(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

/** 把截图裁出指定的那块区域 */
async function cropImage(dataUrl, rect) {
  const blob = await (await fetch(dataUrl)).blob();
  const bmp = await createImageBitmap(blob);
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, rect.x, rect.y, width, height, 0, 0, width, height);
  bmp.close();
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return { dataUrl: await blobToDataUrl(out), width, height };
}

/**
 * 极盾（Geetest）点选文字：把「目标词小图」排成一条横排
 *
 * 这些小图在 static.geetest.com 上，CDN 允许跨域取，后台直接 fetch 就行。
 * DOM 顺序就是点击顺序：第 1 张 = 第 1 个要点的字。
 */
async function loadReferenceStrip(items) {
  const list = (items || []).slice(0, 8);
  if (!list.length) return null;
  const bitmaps = [];
  try {
    for (const it of list) {
      const url = String(it.src || '');
      if (!/^https?:/i.test(url)) continue;
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) continue;
      bitmaps.push(await createImageBitmap(await res.blob()));
    }
    if (bitmaps.length < 2) {
      bitmaps.forEach((b) => b.close());
      return null;
    }
    const cellW = Math.max(...bitmaps.map((b) => b.width));
    const cellH = Math.max(...bitmaps.map((b) => b.height));
    const W = cellW * bitmaps.length;
    const canvas = new OffscreenCanvas(W, cellH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, cellH);
    bitmaps.forEach((b, i) => ctx.drawImage(b, i * cellW, 0, b.width, b.height));
    bitmaps.forEach((b) => b.close());
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return { dataUrl: await blobToDataUrl(blob), width: W, height: cellH };
  } catch {
    bitmaps.forEach((b) => b.close());
    return null;
  }
}

/**
 * 参照字条 + 挑战画面 合成一张图
 *
 * 实测（2026-12）：
 *   · MiniMax 的 Anthropic 兼容接口对「一次传多张图」支持不好，参照图基本会被无视；
 *     合成一张发过去，模型才照着参照字去找画面里的字。
 *   · 贴图上的字只有几十像素，参照字放大到 6 倍、画面放到约 1800px 宽，模型才认得出笔画。
 *     （实测：参照字 3 倍时会把「喜」认到别的字上，6 倍三个字全对。）
 */
async function buildComposite(picDataUrl, strip, { stripScale = 6, picTargetWidth = 1800 } = {}) {
  try {
    const picBmp = await createImageBitmap(await (await fetch(picDataUrl)).blob());
    const stripBmp = await createImageBitmap(await (await fetch(strip.dataUrl)).blob());
    const k = Math.max(1, Number(picTargetWidth) || 1800) / Math.max(1, picBmp.width);
    const picW = Math.round(picBmp.width * k);
    const picH = Math.round(picBmp.height * k);
    const s = Math.max(1, Number(stripScale) || 6);
    const stripW = Math.round(stripBmp.width * s);
    const stripH = Math.round(stripBmp.height * s);
    const W = Math.max(picW, stripW);
    const H = stripH + picH;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(stripBmp, 0, 0, stripW, stripH);
    ctx.drawImage(picBmp, 0, stripH, picW, picH);
    picBmp.close();
    stripBmp.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    return {
      dataUrl: await blobToDataUrl(blob),
      width: W,
      height: H,
      stripH,
      picW,
      picH,
      stripW,
    };
  } catch {
    return null;
  }
}

// 操作结束后等「确认」按钮出现 / 解锁的最长时间
const CONFIRM_WAIT_MS = 2500;
// 点选题：确认按钮通常一直在，这里只是等它解锁；滑块题多半没有确认按钮，少等一会儿
const CONFIRM_WAIT_AFTER_DRAG_MS = 1200;

function isUsableRect(rect) {
  return Boolean(rect)
    && Number.isFinite(Number(rect.x))
    && Number.isFinite(Number(rect.y))
    && Number(rect.width) > 0
    && Number(rect.height) > 0;
}

/**
 * 操作结束后重新在页面上找「确认 / 确定 / 提交」按钮
 *
 * 点完 / 拖完之后按钮可能才出现、才解锁，或者位置变了，
 * 所以每次都现场重扫，扫不到才退回识别阶段缓存的位置。
 */
async function findConfirmButton(tabId, cachedRect, waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs);
  let disabledHit = null;
  for (;;) {
    const r = await sendToTab(tabId, { type: 'SCAN_CONFIRM', selectors: VERIFY_SELECTORS });
    const c = r?.confirm || null;
    if (c && isUsableRect(c.rect)) {
      if (!c.disabled) return { rect: c.rect, text: c.text || '', source: c.source || 'scan', disabled: false };
      disabledHit = c;
    }
    if (Date.now() >= deadline) break;
    await sleep(300);
  }
  // 一直是禁用态也照点：有的组件的「禁用」样式只是视觉提示，点下去照样提交
  if (disabledHit) {
    return { rect: disabledHit.rect, text: disabledHit.text || '', source: disabledHit.source || 'scan', disabled: true };
  }
  if (isUsableRect(cachedRect)) return { rect: cachedRect, text: '', source: 'cached', disabled: false };
  return null;
}

/**
 * 操作结束后把挑战的「确认 / 确定」按钮点掉
 *
 * 点选文字 / 图形这一类挑战，点完还得点「确定」才会提交；
 * 不点它，页面一直停在「请点完」，站点那边只判失败。
 * 页面上没有确认按钮（比如滑块拖完自动提交）时什么都不做。
 *
 * @param {object} o
 * @param {object} [o.confirm]   识别阶段缓存的按钮位置（重扫不到时用）
 * @param {string} [o.executor]  点击通道：internal 只走页面内合成，其它先走桥接、失败再退回页面内
 * @param {number} [o.waitMs]    等按钮出现 / 解锁的最长时间
 */
async function clickConfirm({ tab, info, settings, confirm, viewport, executor, waitMs = CONFIRM_WAIT_MS }) {
  await sleep(700); // 等组件把最后一下点击 / 拖动处理完
  const found = await findConfirmButton(tab.id, confirm, waitMs);
  if (!found) return { ok: false, skipped: true, reason: '页面上没有找到确认按钮' };
  const rect = found.rect;
  const x = Math.round(Number(rect.x) + Number(rect.width) / 2);
  const y = Math.round(Number(rect.y) + Number(rect.height) / 2);
  const meta = { x, y, text: found.text, source: found.source, disabled: found.disabled };
  const target = { index: 900, label: found.text || '确定', center: { x, y } };
  // 确认按钮是一次点击：按「点击界面」匹配通道（auto / 拖动档 → 真鼠标点击）
  const way = resolveExecutorForChallenge(executor || settings?.clickExecutor, false);
  if (way !== 'internal') {
    try {
      const r = await clickViaBridge({
        tab,
        info,
        targets: [target],
        viewport,
        settings,
        backend: executorToBackend(way),
      });
      return { ok: true, backend: r.backend, clicked: r.clicked.length, ...meta };
    } catch { /* 桥接不通：退回页面内合成点击 */ }
  }
  try {
    const r = await clickViaJs({ tab, targets: [target] });
    return { ok: r.clicked.length > 0, backend: 'internal', clicked: r.clicked.length, ...meta };
  } catch (e2) {
    return { ok: false, reason: String(e2?.message || e2), ...meta };
  }
}

// --------------------------------------------------------------------------
// 滑块验证：找缺口 → 算拖动距离 → 真鼠标拖过去
// --------------------------------------------------------------------------

/**
 * 取一张图片的像素
 *
 * 极验的图在 static.geetest.com 上，CDN 允许跨域取；
 * 取回来的 blob 是同源的，画到 OffscreenCanvas 上不会被污染，能读像素。
 *
 * canvas 版极验（贝壳那一支）没有图片地址，背景和拼图块由内容脚本
 * 从 <canvas> 上导出成 data: URL——那种地址直接 fetch 就行，不用跨域模式。
 */
async function loadImageData(url) {
  const raw = String(url || '');
  const res = await fetch(raw, raw.startsWith('data:') ? {} : { mode: 'cors' });
  if (!res.ok) throw new Error('取图失败 HTTP ' + res.status);
  const bmp = await createImageBitmap(await res.blob());
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { width: img.width, height: img.height, data: img.data };
}

/**
 * 找到滑块缺口，算出要拖多远
 *
 * 三条路：
 *   · 老版本极验（v3）：缺口是独立元素 .geetest_ques_gap，位置直接可读；
 *   · 极验 v4：缺口是画在背景图上的暗色拼图槽，拿拼图块的形状掩膜去匹配
 *     （算法见 src/lib/slider.js），能精确到 1~2 像素；
 *   · canvas 版极验（贝壳登录页那一支）：背景和拼图块都在 <canvas> 上，
 *     内容脚本把两张画布导出成 data: URL 送过来，拼图块按 alpha 裁出来再匹配。
 *
 * @returns {Promise<{gapLeft:number,distance:number,source:string,score:number}|null>}
 */
async function locateSliderGap(slider) {
  const win = slider?.windowRect || null;
  const piece = slider?.pieceRect || null;

  if (slider?.gapRect) {
    // v3：缺口是独立元素，位置直接给
    const gapLeft = slider.gapRect.x;
    const startX = piece ? piece.x : win ? win.x : gapLeft;
    return { gapLeft, distance: Math.max(0, gapLeft - startX), source: 'dom', score: 1 };
  }

  if (!slider?.bgUrl || !slider?.pieceUrl) return null;

  emitProgress('slider', 50, '正在找滑块缺口…');
  const bg = await loadImageData(slider.bgUrl);
  const pieceImg = await loadImageData(slider.pieceUrl);

  // canvas 版：拼图块画在整幅画布上，要按 alpha 裁成它自己的大小才能匹配；
  // 裁完顺便记住它当前在画布上的位置（拖动距离 = 缺口 − 当前位置）。
  let pieceForMatch = pieceImg;
  let pieceOffsetX = 0;
  if (slider.kind === 'geetest-canvas') {
    const cropped = cropToAlphaBox(pieceImg);
    if (!cropped) return null;
    pieceForMatch = cropped.img;
    pieceOffsetX = cropped.box.minX;
  }

  const found = findGapOffset(bg, pieceForMatch);
  await diag(
    'slider',
    '缺口匹配完成',
    {
      score: found?.score ?? null,
      dx: found?.dx ?? null,
      dy: found?.dy ?? null,
      threshold: found?.threshold ?? null,
      bgSize: [bg.width, bg.height],
      pieceSize: [pieceForMatch.width, pieceForMatch.height],
      kind: slider.kind || '',
      pieceOffsetX,
    },
    found && found.score >= SLIDER_MIN_SCORE ? 'info' : 'warn'
  );
  if (!found || found.score < SLIDER_MIN_SCORE) return null;

  const scale = displayScale(slider.displayWidth || win?.width || bg.width, bg.width);
  const gapLeft = (win ? win.x : 0) + found.dx * scale;
  // 拼图块现在的位置（canvas 版：画布上的偏移；图片版：DOM 里的位置）
  const startX = slider.kind === 'geetest-canvas'
    ? (win ? win.x : 0) + pieceOffsetX * scale
    : piece
      ? piece.x
      : win
        ? win.x
        : 0;
  return {
    gapLeft,
    distance: Math.max(0, gapLeft - startX),
    source: 'image',
    score: found.score,
    dx: found.dx,
    dy: found.dy,
    scale,
  };
}

/**
 * 滑块验证主流程
 *
 * 护栏照旧：默认（代点模式关着）不代替真人过验证——
 * 只把缺口标出来并告诉你往哪拖；打开代点模式后才真的用真鼠标拖过去。
 */
async function handleSliderChallenge({ tab, info, vp, slider, settings, msg }) {
  const allowVerify = true;
  await diag('slider', '进入滑块验证流程', {
    allowVerify,
    kind: slider?.kind || '',
    hasBg: Boolean(slider?.bgUrl),
    hasPiece: Boolean(slider?.pieceUrl),
    displayWidth: slider?.displayWidth || 0,
  });

  const base = {
    ok: true,
    mode: 'slider',
    taskMode: 'slider',
    taskModeUsed: 'slider',
    source: 'slider',
    url: tab.url || info?.url || '',
    title: tab.title || info?.title || '',
    viewport: vp,
    tabId: tab.id,
    targets: [],
    clicked: [],
    skipped: [],
    refused: false,
    reason: null,
  };

  let gap = null;
  try {
    gap = await locateSliderGap(slider);
  } catch (e) {
    await diag('slider', '找缺口失败', { error: String(e?.message || e) }, 'error');
  }

  const buttonRect = slider?.buttonRect || null;
  if (!gap || !buttonRect) {
    const focus = slider?.windowRect || null;
    if (focus) {
      await sendToTab(tab.id, {
        type: 'OVERLAY',
        targets: [{ index: 1, label: '滑块', rect: focus }],
        title: '滑块缺口没定位准',
        note: '没能算出缺口位置，请在页面上手动把滑块拖到缺口上。',
      });
    }
    notify('滑块缺口没定位准', '没能算出缺口位置，请在页面上手动拖动滑块');
    return { ...base, slider: { ok: false, reason: gap ? '页面上没找到滑块按钮' : '没能算出缺口位置' } };
  }

  // 行程上限：轨道宽 − 按钮宽（拖过头组件会自己弹回去）
  const maxTravel =
    slider?.trackRect && buttonRect
      ? Math.max(0, slider.trackRect.width - buttonRect.width)
      : Infinity;
  const distance = Math.round(Math.min(gap.distance, maxTravel) * 100) / 100;
  const from = {
    x: Math.round(buttonRect.x + buttonRect.width / 2),
    y: Math.round(buttonRect.y + buttonRect.height / 2),
  };
  const to = { x: Math.round(from.x + distance), y: from.y };

  const sliderInfo = {
    ok: true,
    distance,
    gapLeft: Math.round(gap.gapLeft),
    gapSource: gap.source,
    score: gap.score ?? null,
    from,
    to,
  };

  if (!allowVerify) {
    // 护栏：默认不代替真人过验证——把缺口标出来，让用户本人拖
    const win = slider.windowRect || {};
    await sendToTab(tab.id, {
      type: 'OVERLAY',
      targets: [
        {
          index: 1,
          label: '滑块缺口',
          rect: { x: Math.round(gap.gapLeft - 22), y: Math.round(win.y || 0), width: 44, height: Math.round(win.height || 40) },
        },
      ],
      title: '请本人拖动滑块',
      note: `缺口在 x=${Math.round(gap.gapLeft)}：把滑块从 x=${from.x} 拖到 x=${to.x}。`,
    });
    notify('请本人拖动滑块', `缺口在 x=${Math.round(gap.gapLeft)}，拖动 ${Math.round(distance)} 像素`);
    return { ...base, mode: 'assist', slider: sliderInfo, reason: '代点模式没开，滑块请本人拖动' };
  }

  // 拖动方式根据当前滑块界面自动匹配：auto / python-win32 / python-drag → python-drag，cdp / internal 保持各自通道
  const executorUsed = resolveExecutorForChallenge(msg.executor || settings.clickExecutor, true);
  emitProgress('slider', 88, `准备拖动滑块 ${Math.round(distance)} 像素…`);
  const plan = {
    from,
    to,
    distance,
    executor: executorUsed,
    url: tab.url || info?.url || '',
    title: tab.title || info?.title || '',
    viewport: vp,
    tabId: tab.id,
  };
  scheduleFallbackDrag(plan);
  return { ...base, executorUsed, slider: sliderInfo, pendingDrag: plan };
}

/**
 * 后台自己拖（弹窗没能把拖动下发过来时）
 */
async function runFallbackDrag(seq, plan) {
  if (seq !== fallbackClickSeq) return;
  await diag('exec', '弹窗没下发拖动，后台兜底执行', {
    seq,
    distance: plan?.distance || 0,
    from: plan?.from || null,
  });
  try {
    const r = await executeDrag({ ...plan, fallback: true });
    await diag('exec', '后台兜底拖动结束', {
      dragged: Boolean(r?.dragged),
      backend: r?.backend || '',
      error: r?.error || '',
    });
  } catch (e) {
    await diag('exec', '后台兜底拖动失败', { error: String(e?.message || e) }, 'error');
  }
}

/**
 * 安排一份后台兜底拖动
 */
function scheduleFallbackDrag(plan) {
  clearFallbackClick();
  const seq = ++fallbackClickSeq;
  plan.planId = `drag-${seq}-${Date.now()}`;
  fallbackClickTimer = setTimeout(() => {
    fallbackClickTimer = null;
    void runFallbackDrag(seq, plan);
  }, FALLBACK_CLICK_DELAY_MS);
  diag('exec', '已安排后台兜底拖动', {
    seq,
    delayMs: FALLBACK_CLICK_DELAY_MS,
    distance: plan?.distance || 0,
  });
}

/**
 * 弹窗关掉之后再拖动滑块
 *
 * 通道由「操作方式」决定：
 *   拖动 / 真实鼠标 / CDP —— 走本机 Python 桥接服务（/drag）
 *   页面内合成            —— 直接在页面里合成一次拖动
 * 桥接不通时回落页面内合成拖动，并如实告诉用户走了哪条路。
 */
async function executeDrag(msg) {
  clearFallbackClick();
  const planId = String(msg.planId || '');
  if (planId && planId === lastExecutedPlanId) {
    await diag('exec', '这份拖动计划已经执行过了，忽略', { planId }, 'warn');
    return { ok: true, dragged: false, backend: '', error: '', skipped: '这份计划已经执行过' };
  }
  if (planId) lastExecutedPlanId = planId;

  const settings = await getSettings();
  const from = msg.from || {};
  const to = msg.to || {};
  if (!Number.isFinite(Number(from.x)) || !Number.isFinite(Number(to.x))) {
    throw new Error('拖动计划里没有起止坐标');
  }
  const executor = normalizeExecutor(msg.executor || settings.clickExecutor);
  const tab = (msg.tabId ? await chrome.tabs.get(msg.tabId).catch(() => null) : null)
    || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || typeof tab.id !== 'number') throw new Error('找不到当前标签页');
  const info = await sendToTab(tab.id, { type: 'PING' });

  // 给弹窗一点时间彻底关掉
  await sleep(700);
  if (msg.fallback) {
    const closed = await waitPopupClosed(5000);
    if (!closed) await diag('exec', '兜底时弹窗还开着', null, 'warn');
  }
  await diag('exec', '开始执行滑块拖动', {
    tabId: tab.id,
    executor,
    from,
    to,
    distance: msg.distance ?? Math.round(Number(to.x) - Number(from.x)),
  });

  const res = await performDrag({ msg, tab, info, settings, executor, from, to });

  // 操作结束后点「确认 / 确定」：有的滑块拖完还要点确认才提交；极验这类拖完自动提交的，页面上没有确认按钮就不动
  if (res?.dragged) {
    res.confirm = await clickConfirm({
      tab,
      info,
      settings,
      confirm: msg.confirm || null,
      viewport: msg.viewport || info?.viewport,
      executor: res.backend === 'internal' ? 'internal' : executor,
      waitMs: CONFIRM_WAIT_AFTER_DRAG_MS,
    });
    await diag('exec', res.confirm?.ok ? '拖完已点确认' : '拖完没点确认', res.confirm || null, res.confirm?.ok || res.confirm?.skipped ? 'info' : 'warn');
  }
  return res;
}

/** 真正执行一次滑块拖动（通道按设置选，桥接不通时回落页面内合成） */
async function performDrag({ msg, tab, info, settings, executor, from, to }) {
  // 「页面内合成」这一档：不碰桥接服务，直接在页面里合成一次拖动
  if (executor === 'internal') {
    try {
      const r = await sendToTab(tab.id, { type: 'DRAG', from, to, steps: msg.steps || 26 });
      await diag('exec', '按设置走页面内合成拖动', { ok: Boolean(r?.ok) });
      notify('滑块已拖动', `从 x=${Math.round(Number(from.x))} 拖到 x=${Math.round(Number(to.x))}（页面内合成）`);
      return { ok: true, dragged: Boolean(r?.ok), backend: 'internal' };
    } catch (e3) {
      const error = String(e3?.message || e3);
      await diag('exec', '页面内合成拖动失败', { error }, 'error');
      return { ok: false, dragged: false, error };
    }
  }

  const payload = buildDragPayload({
    url: tab.url || info?.url || msg.url || '',
    title: tab.title || info?.title || msg.title || '',
    from,
    to,
    steps: msg.steps || 26,
    durationMs: msg.durationMs || 720,
    viewport: msg.viewport || info?.viewport || {},
    backend: executorToBackend(executor),
  });

  try {
    const res = await sendDragToBridge(dragUrlFrom(settings.bridgeUrl || DEFAULT_BRIDGE_URL), payload);
    const backend = res?.result?.backend || 'win32';
    notify('滑块已拖动', `从 x=${Math.round(Number(from.x))} 拖到 x=${Math.round(Number(to.x))}（${backend}）`);
    await diag('exec', '滑块拖动结束', { backend, moved: res?.result?.moved ?? null });
    return { ok: true, dragged: true, backend, bridge: res };
  } catch (e) {
    const error = String(e?.message || e);
    // 桥接不通时退回页面内合成拖动：普通滑块能成，极验多半不认
    try {
      const r = await sendToTab(tab.id, { type: 'DRAG', from, to, steps: msg.steps || 26 });
      await diag('exec', '桥接不可用，改用页面内合成拖动', { error, ok: r?.ok }, 'warn');
      return { ok: true, dragged: Boolean(r?.ok), backend: 'internal', error };
    } catch (e2) {
      return { ok: false, dragged: false, error: `${error} / ${String(e2?.message || e2)}` };
    }
  }
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: 'basic',
      // 用绝对 URL，Chrome 才能把图标取到（相对路径会报 "Unable to download all specified images"）
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      priority: 1,
    });
  } catch { /* 通知失败不影响主流程 */ }
}

/**
 * 取一张图给模型看
 *
 * 有验证组件时只截它那块区域（弹窗里的内容），否则截整个可见视口。
 * focusOverride 用来指定别的区域（易盾点选文字那一类：只看找字的那张画面）。
 */
async function grabScreenshot(tab, vp, candidates, focusOverride) {
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
  const dims = await imageSize(dataUrl);
  const focus = focusOverride || pickFocusRegion(candidates, vp);
  if (!focus) {
    return { kind: 'viewport', dataUrl, width: dims.width, height: dims.height, viewport: vp, crop: null };
  }
  const imgRect = regionToImageRect(focus, vp.dpr || 1, dims.width, dims.height);
  if (!imgRect) {
    return { kind: 'viewport', dataUrl, width: dims.width, height: dims.height, viewport: vp, crop: null };
  }
  const cropped = await cropImage(dataUrl, imgRect);
  return { kind: 'crop', dataUrl: cropped.dataUrl, width: cropped.width, height: cropped.height, viewport: vp, crop: focus };
}

/** 把有序落点拼成「1.小 → 2.微 → 3.企 → 4.业」 */
function formatSteps(targets) {
  return (targets || [])
    .map((t) => `${t.index}.${String(t.label || '目标').trim()}`)
    .join(' → ');
}

/**
 * 验证页上等挑战面板出现（最多 waitMs 毫秒）
 *
 * 判据：题干文字出现了，或者已经有一块像样的弹窗面板（和聚焦裁剪用同一把尺子）。
 * 用户点「开始验证」之后面板要等一会儿才画出来，这时干等一次模型调用纯属浪费。
 */
async function waitForChallenge(tabId, vp, waitMs) {
  const deadline = Date.now() + waitMs;
  let panelSince = 0;
  while (Date.now() < deadline) {
    // 等待期间也报进度：弹窗里的进度条要一直在动，用户才知道它没卡死
    const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    emitProgress('wait', 12, `等验证弹窗出现…（最多再等 ${left}s）`);
    await sleep(400);
    const s = await sendToTab(tabId, { type: 'SCAN_GUARD', selectors: VERIFY_SELECTORS });
    const cand = s?.candidates || [];
    // 判据是「弹窗面板真的可见」，不是 DOM 里有没有题干文字：
    // 面板隐藏时那行题干照样留在 DOM 里，照它判断会以为挑战一直都在。
    if (!pickFocusRegion(cand, vp)) {
      panelSince = 0;
      continue;
    }
    if (!panelSince) panelSince = Date.now();
    // 面板刚出来时画还没画完，再给它一点时间
    if (Date.now() - panelSince >= 1000) return { scan: s, candidates: cand };
  }
  return null;
}

/** 主流程 */
async function run(msg) {
  const { instruction, mode, clickAll } = msg;
  const settings = await getSettings();
  await diag('run', '收到识别请求', {
    version: MMVC_VERSION,
    mode,
    taskMode: msg.taskMode || null,
    executor: msg.executor || null,
    deferClick: Boolean(msg.deferClick),
    autoClick: Boolean(msg.autoClick),
    tabId: msg.tabId ?? null,
    settings: summarizeSettings(settings),
  });
  // 没有 Key 也要能往下走：本地识别（框出验证区域、读题干、抓截图）不依赖模型，
  // 只有「目标定位」这一段需要 Key。0.22 起不再因为没 Key 就把整条流程掐掉。
  const llmConfig = getActiveProviderConfig(settings);
  const hasKey = Boolean(llmConfig.apiKey);
  if (!hasKey) {
    await diag('run', '没有配置 API Key：继续做本地识别（只框出验证区域，不做目标定位）', null, 'warn');
  }

  // 题型档：弹窗单次选择优先，否则用设置里的默认值。
  // 'auto' 要等页面提示词抓出来才能定，所以这里先记着，等扫描完再挑。
  const requestedTaskMode = String(msg.taskMode || settings.taskMode || AUTO_TASK_MODE);

  // msg.tabId 存在时按指定标签页执行（调试/自动化场景用），否则取当前活动标签页
  const tab = msg.tabId
    ? await chrome.tabs.get(msg.tabId).catch(() => null)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || typeof tab.id !== 'number') {
    await diag('run', '找不到当前标签页', null, 'error');
    throw new Error('找不到当前标签页');
  }
  await diag('run', '目标标签页', { tabId: tab.id, url: tab.url || '', title: tab.title || '' });

  if (!(await ensureContent(tab.id))) {
    await diag('run', '内容脚本注入失败', { tabId: tab.id, url: tab.url || '' }, 'error');
    throw new Error('内容脚本无法注入该页面（chrome:// 、扩展商店等受限页面不支持）');
  }

  const info = await sendToTab(tab.id, { type: 'PING' });
  const vp = info?.viewport || { w: 1280, h: 800, dpr: 1 };

  // 1) 扫描页面里的验证组件
  emitProgress('scan', 8, '正在扫描页面上的验证组件…');
  let scan = await sendToTab(tab.id, { type: 'SCAN_GUARD', selectors: VERIFY_SELECTORS });
  let candidates = scan?.candidates || [];
  let regions = classifyCandidates(candidates);
  const urlBlocked = isVerificationUrl(tab.url || info?.url || '');
  let textMarker = findVerifyText(scan?.textSample || '');
  let challengeText = String(scan?.challengeText || '').trim();
  await diag('scan', '页面扫描完成', {
    candidates: candidates.length,
    regions: regions.length,
    urlBlocked,
    textMarker,
    challengeText,
  });

  // 1.5) 验证页上，挑战面板可能还没弹出来（用户刚点「开始验证」），
  //      或者内容脚本刚被重新注入、把验证码容器冲掉重绘了。
  //      这种情况下等面板真的可见再截图，别对着起始页白跑一次模型调用。
  if (urlBlocked && !pickFocusRegion(candidates, vp)) {
    emitProgress('wait', 12, '验证弹窗还没出现，正在等它…');
    const ready = await waitForChallenge(tab.id, vp, 12000);
    if (ready) {
      scan = ready.scan;
      candidates = ready.candidates;
      regions = classifyCandidates(candidates);
      textMarker = findVerifyText(scan?.textSample || '');
      challengeText = String(scan?.challengeText || '').trim();
    }
  }

  // 1.55) 滑块验证走另一条路：找缺口 → 拖，不走「模型定位 → 点击」那套。
  //        极验的第一屏是「点此开始验证」，点开才是滑块——
  //        面板还没出来时先把那一屏点开，再重新扫一次。
  //        只有题型是「滑块验证」或「自动」才走这条路：
  //        用户明确点了「按顺序点击图形」这类点击题型，就别把滑块抢走。
  const sliderAllowed =
    requestedTaskMode === AUTO_TASK_MODE || requestedTaskMode === SLIDER_TASK_MODE;
  let slider = sliderAllowed ? scan?.slider || null : null;
  // 只有「挑战面板还没打开」的时候，才去点极验第一屏的「点击按钮开始验证」。
  // 弹窗式极验（贝壳那支）页面上这个入口按钮是常驻的：
  // 面板已经开着的时候再点它 = 又发起一次新验证，页面当场弹「验证失败」。
  const openChallenge = shouldOpenGeetestChallenge({
    sliderFound: Boolean(slider),
    startButton: scan?.sliderStart || null,
    panelOpen: Boolean(scan?.panelOpen),
    sliderAllowed,
    autoClickVerify: true,
  });
  if (!openChallenge && scan?.sliderStart && !slider) {
    await diag('slider', '挑战面板已经开着，不点「点击按钮开始验证」', {
      panelOpen: Boolean(scan?.panelOpen),
      sliderAllowed,
      autoClickVerify: true,
    });
  }
  if (openChallenge) {
    const s = scan.sliderStart.rect;
    emitProgress('slider', 20, '正在打开验证面板…');
    await sendToTab(tab.id, {
      type: 'CLICK',
      x: Math.round(s.x + s.width / 2),
      y: Math.round(s.y + s.height / 2),
    });
    await sleep(1800);
    scan = await sendToTab(tab.id, { type: 'SCAN_GUARD', selectors: VERIFY_SELECTORS });
    candidates = scan?.candidates || [];
    regions = classifyCandidates(candidates);
    slider = scan?.slider || null;
    await diag('slider', '打开验证面板后重新扫描', { slider: Boolean(slider) });
  }
  if (slider) {
    const sliderResult = await handleSliderChallenge({ tab, info, vp, slider, settings, msg });
    if (sliderResult) return sliderResult;
  }

  // 1.6) 题型档：'auto' 时按页面提示词自动挑一档（挑完再往下走）
  let taskMode =
    requestedTaskMode === AUTO_TASK_MODE
      ? pickTaskModeForChallenge(challengeText)
      : normalizeTaskMode(requestedTaskMode);
  if (taskMode === SLIDER_TASK_MODE) {
    if (requestedTaskMode === AUTO_TASK_MODE) {
      // 自动档猜错了：题干里带「滑动」但页面上并没有滑块 → 回默认档，别卡在这儿
      taskMode = DEFAULT_TASK_MODE;
      await diag('run', '自动档猜成滑块，但页面上没有滑块，回默认档', { challengeText }, 'warn');
    } else {
      // 明确选了「滑块验证」却没找到滑块：说清楚，别退回去调模型
      await diag('run', '题型选了滑块验证，但页面上没找到滑块', { challengeText }, 'warn');
      return {
        ok: false,
        mode: 'slider',
        error: '页面上没找到滑块验证组件：请确认这一页有拼图滑块，或把「要操作什么」换回「自动」。',
        taskMode,
        taskModeRequested: requestedTaskMode,
        taskModeUsed: taskMode,
        source: 'slider',
        url: tab.url || info?.url || '',
        title: tab.title || info?.title || '',
        viewport: vp,
        tabId: tab.id,
        targets: [],
        clicked: [],
        skipped: [],
        refused: false,
        reason: '页面上没找到滑块组件',
      };
    }
  }
  const taskInfo = getTaskMode(taskMode);
  await diag('run', '题型已定', {
    requested: requestedTaskMode,
    taskMode,
    taskLabel: taskInfo.label,
    challengeText,
  });

  // 2) 目标解析：顺序是「本次指令 → 页面题干 → 设置页默认指令」
  //    验证页（URL 就是验证页，或页面上抓到了题干）只认题干，连默认指令也不采信，
  //    免得普通页面留下的旧指令在验证码页产出一堆无关坐标。
  const challengePage = urlBlocked || Boolean(challengeText);
  const resolved = resolveTarget({
    instruction,
    challengeText,
    defaultInstruction: settings.lastInstruction,
    isChallengePage: challengePage,
  });
  const target = resolved.target;
  emitProgress('target', 28, target ? `目标：${target}` : '题干在画面里，稍后让模型直接读');
  // DOM 里读不出题干（验证组件常在 iframe 里）时，让模型直接读截图里的那句指令
  const readFromImage = !target;

  // 3) 取图：有人机验证弹窗就只截弹窗那块，否则截整个可见视口
  //    易盾「点选文字」那一类：只截「要找字的那张画面」——
  //    顶上那排目标词小图别喂进去，不然模型会直接框住它们。
  const gt = scan?.geetest || null;
  const focusOverride =
    gt && Array.isArray(gt.wordImgs) && gt.wordImgs.length >= 2 && gt.picRect
      ? {
          x: gt.picRect.x,
          y: gt.picRect.y,
          width: gt.picRect.width,
          height: gt.picRect.height,
        }
      : null;
  emitProgress('shot', 40, '正在截取画面…');
  let shot;
  try {
    shot = await grabScreenshot(tab, vp, candidates, focusOverride);
  } catch (e) {
    throw new Error('截图失败：' + (e?.message || e));
  }
  const focused = shot.kind === 'crop';
  await diag('shot', '截图完成', { kind: shot.kind, width: shot.width, height: shot.height, crop: shot.crop || null });
  emitProgress('shot', 48, focused ? '已聚焦到验证弹窗那块画面' : '已截取当前视口');

  // 3.5) 目标词参照图：易盾点选文字的目标词是画成图片的，DOM 里读不到字；
  //      但那几张小图有确切位置和顺序，合成一张图当参照，模型就知道找哪几个字、按什么顺序点。
  let composite = null;
  let referenceCount = 0;
  if (gt && Array.isArray(gt.wordImgs) && gt.wordImgs.length >= 2) {
    const strip = await loadReferenceStrip(gt.wordImgs);
    if (strip) {
      // 画面优先用易盾的原图：截图里那份是浏览器缩放过的，再放大就糊，
      // 模型会认错字、还会想很久。
      let picSource = shot.dataUrl;
      if (gt.picUrl) {
        try {
          const res = await fetch(gt.picUrl, { mode: 'cors' });
          if (res.ok) picSource = await blobToDataUrl(await res.blob());
        } catch { /* 取不到就用截图 */ }
      }
      composite = await buildComposite(picSource, strip, {
        stripScale: GEETEST_STRIP_SCALE,
        picTargetWidth: GEETEST_PIC_WIDTH,
      });
      if (composite) {
        referenceCount = gt.wordImgs.length;
        await diag('vision', '目标词参照图已合成', {
          refs: referenceCount,
          composite: {
            width: composite.width,
            height: composite.height,
            stripH: composite.stripH,
          },
        });
      }
    }
  }

  // 4) 定位
  //    图形 / 图片内文字  —— 走视觉
  //    下方文字          —— 先走 DOM（页面上的真实文字元素），取不到再回落视觉
  let located = null;
  let source = 'vision';
  let usage = null;
  let taskModeUsed = taskMode;
  let visionError = null;

  if (target && taskInfo.strategy === 'dom-first') {
    emitProgress('dom', 54, '正在从页面读取文字位置…');
    const textScan = await sendToTab(tab.id, { type: 'SCAN_TEXT_TARGETS', regions });
    const matches = matchTextSequence(target, textScan?.candidates || []);
    if (matches && matches.length) {
      // DOM 坐标本来就是视口 CSS 像素，不用换算
      located = matches.map((m, i) => ({
        index: i + 1,
        label: m.text,
        rect: m.rect,
        center: rectCenter(m.rect),
      }));
      source = 'dom';
    }
  }

  if (!located) {
    // 视觉定位：先用用户选的题型；一个都没认出来时换一档（图形 ↔ 文字）再试一次，
    // 免得题型选错就白跑一场。
    // 有参照图时（易盾点选文字）只跑一轮：参照图已经把目标说死了，换题型没意义。
    const modeChain = composite ? [taskMode] : [taskMode, siblingTaskMode(taskMode)];
    let found = [];
    if (!hasKey) {
      visionError = '未配置 API Key：目标定位这一段没法做（本地识别照常，页面会框出验证区域）';
      await diag('vision', '跳过视觉定位：没有 API Key', null, 'warn');
    } else {
      for (const m of modeChain) {
        const retry = modeChain.indexOf(m) > 0;
        emitProgress(
          'vision',
          retry ? 74 : 62,
          retry ? '这档题型没认出来，换一档再试…' : '模型正在识别目标…'
        );
        try {
          const res = await locateTargets({
            provider: llmConfig.provider,
            protocol: llmConfig.protocol,
            endpoint: llmConfig.endpoint,
            apiKey: llmConfig.apiKey,
            model: llmConfig.model,
            effort: llmConfig.effort,
            instruction: composite
              ? '按顺序点击指定文字'
              : buildTaskInstruction(m, target),
            guidance: composite
              ? buildReferenceGuidance(referenceCount, composite)
              : buildTaskGuidance(m, { target, challengeText, readFromImage, focused }),
            imageDataUrl: composite ? composite.dataUrl : shot.dataUrl,
            imageWidth: composite ? composite.width : shot.width,
            imageHeight: composite ? composite.height : shot.height,
          });
          usage = res.usage;
          if (res.targets && res.targets.length) {
            // 合成图的坐标要换算回「画面」的坐标，再换算回页面视口
            found = composite
              ? res.targets.map((t) => ({
                  ...t,
                  box: compositeBoxToPictureBox(t.box, composite) || t.box,
                }))
              : res.targets;
            taskModeUsed = m;
            break;
          }
        } catch (e) {
          // 接口本身报错（401/402/网络）时，换题型再试也没意义，直接退回本地识别
          visionError = String(e?.message || e);
          await diag('vision', '模型调用失败，退回本地识别', { taskMode: m, error: visionError }, 'error');
          break;
        }
      }
    }

    // 模型给的顺序号优先，没有就按返回顺序；
    // 有参照图时以「参照图顺序」为准（小图 1 = 第 1 个要点的字）。
    const ordered = composite
      ? found.map((t, i) => ({ ...t, order: i + 1 }))
      : found
          .map((t, i) => ({ ...t, order: Number.isFinite(t.index) ? t.index : i + 1 }))
          .sort((a, b) => a.order - b.order);

    located = ordered.map((t, i) => {
      const index = i + 1;
      if (focused) {
        // 模型给的是裁剪图里的位置，换算回页面视口坐标
        const rect = cropBoxToViewportRect(t.box, shot.crop);
        return { index, label: t.label, rect, center: rectCenter(rect) };
      }
      const cssWidth = shot.width / (vp.dpr || 1);
      const cssHeight = shot.height / (vp.dpr || 1);
      const rect = boxToCssRect(t.box, cssWidth, cssHeight);
      return { index, label: t.label, rect, center: rectCenter(rect) };
    });
  }

  await diag('vision', '定位完成', {
    source,
    taskModeUsed,
    targets: (located || []).map((t) => ({
      index: t.index,
      label: t.label,
      x: Math.round(t.center?.x ?? 0),
      y: Math.round(t.center?.y ?? 0),
    })),
  });

  // 5) 护栏判定：固定按代点模式放行验证组件里的落点
  const allowVerify = true;
  emitProgress('guard', 88, '正在做安全判定…（代点模式）');
  const wholePageBlocked = !allowVerify && (urlBlocked || Boolean(textMarker));
  const { evaluated, clickable } = partitionClickable(located, regions, wholePageBlocked, { allowVerify });
  await diag('guard', '护栏判定完成', {
    allowVerify,
    wholePageBlocked,
    clickable: clickable.length,
    blocked: evaluated.length - clickable.length,
  });

  // 弹窗主流程：识别 → 坐标 → 直接交给本机 Python 脚本执行真实点击
  if (mode === 'locate') {
    const steps = formatSteps(evaluated);
    const from = focused ? '（截图已聚焦到人机验证弹窗，坐标已换算成页面位置）' : '';
    const blocked = evaluated.filter((t) => t.blocked);
    const clickable = evaluated.filter((t) => !t.blocked);

    // 本地识别：模型没跑起来（没 Key / 接口报错 / 模型没认出东西）时，
    // 不能让用户只看到一句「识别失败」。这一段完全不依赖模型：
    // 验证区域、题干、截图都已经拿到了，直接框出来给人看。
    let local = null;
    if (!evaluated.length) {
      const focus = pickFocusRegion(candidates, vp);
      if (focus) {
        local = {
          rect: focus,
          crop: shot.crop || null,
          challengeText,
          textMarker,
          shotKind: shot.kind,
          width: shot.width,
          height: shot.height,
          regionCount: regions.length,
          candidateCount: candidates.length,
        };
        await sendToTab(tab.id, {
          type: 'OVERLAY',
          targets: [{ index: 1, label: '验证区域', rect: focus }],
          title: 'cinData 本地识别',
          note: '模型没跑起来，这里只框出了人机验证弹窗所在区域',
        });
        await diag('local', '本地识别完成（未使用模型）', {
          rect: focus,
          challengeText,
          shotKind: shot.kind,
          reason: visionError || '',
        }, 'warn');
      }
    }

    let clicked = [];
    let backend = null;
    let refused = false;
    let reason = null;
    let clickError = null;
    let pendingClick = null;
    let confirmResult = null;

    let executorUsed = null;

    if (msg.autoClick) {
      if (clickable.length) {
        const clickWay = resolveExecutorForChallenge(msg.executor || settings.clickExecutor, false);
        executorUsed = clickWay;
        if (clickWay === 'python-win32' && msg.deferClick) {
          // 真鼠标：先把计划交给弹窗，等弹窗关掉（不再挡在页面上）再落指针
          pendingClick = {
            points: clickable.map((t) => ({ index: t.index, label: t.label, center: t.center })),
            // 「确定」按钮跟着计划走：弹窗关掉后点完字再点它（执行时还会现场重扫一次）
            confirm: gt?.confirm || scan?.confirm?.rect || null,
            executor: clickWay,
            url: tab.url || info?.url || '',
            title: tab.title || info?.title || '',
            viewport: vp,
            tabId: tab.id,
          };
          emitProgress('click', 92, '准备用真实鼠标依次点击…');
          // 弹窗要是没能把点击下发过来（被换掉 / 关掉了），后台 9s 后按同一份计划自己点
          scheduleFallbackClick(pendingClick);
        } else if (clickWay === 'python-win32' || clickWay === 'python-cdp') {
          const isWin32 = clickWay === 'python-win32';
          emitProgress('click', 92, isWin32 ? '正在用真实鼠标依次点击…' : '正在通过 CDP 精确点击…');
          try {
            const r = await clickViaBridge({
              tab,
              info,
              targets: clickable,
              viewport: vp,
              settings,
              backend: executorToBackend(clickWay),
            });
            clicked = r.clicked;
            backend = r.backend;
          } catch (e) {
            clickError = String(e?.message || e);
          }
        } else {
          emitProgress('click', 92, '正在页面内点击…');
          try {
            const r = await clickViaJs({ tab, targets: clickable });
            clicked = r.clicked;
            backend = r.backend;
            if (r.failed.length) {
              clickError = r.failed[0].error + (r.failed.length > 1 ? `（共 ${r.failed.length} 个没点成）` : '');
            }
          } catch (e) {
            // 没点成也不丢坐标：页面照旧标出来，你还能手动点
            clickError = String(e?.message || e);
          }
        }
        // 操作结束后点「确认 / 确定」：这类挑战不点确认就永远不提交（页面上没有确认按钮时不动）
        if (!(clickWay === 'python-win32' && msg.deferClick) && clicked.length) {
          emitProgress('click', 95, '正在点「确认」…');
          confirmResult = await clickConfirm({
            tab,
            info,
            settings,
            confirm: gt?.confirm || scan?.confirm?.rect || null,
            viewport: vp,
            executor: backend === 'internal' ? 'internal' : clickWay,
          });
          await diag('click', confirmResult?.ok ? '确认按钮已点' : '确认按钮没点', confirmResult || null, confirmResult?.ok || confirmResult?.skipped ? 'info' : 'warn');
        }
      } else {
        refused = true;
        reason = describeBlock(urlBlocked, textMarker) || '落点都落在人机验证组件内';
      }
      if (allowVerify && clicked.length) {
        notify('已代点验证组件内的落点', `共 ${clicked.length} 个落点已由脚本点击（代点模式）`);
      }
    }

    // 页面上不再画编号框；只有脚本没点的那几个（要你本人手点的）才留框
    const manual = msg.autoClick ? (clickError ? evaluated : blocked) : evaluated;
    if (manual.length) {
      emitProgress('mark', 97, '正在把要手点的落点标到页面上…');
      await sendToTab(tab.id, {
        type: 'OVERLAY',
        targets: manual,
        title: '需要你本人点击的落点',
        note: steps ? `按编号标注：${formatSteps(manual)}。${from}脚本没有代点这些位置，请手动点击。` : '',
      });
    }
    // 把这次的落点存下来：弹窗被点页面关掉时，重开还能看到坐标
    try {
      await saveSettings({
        lastResult: {
          at: Date.now(),
          taskMode,
          taskModeUsed,
          target,
          source,
          url: tab.url || info?.url || '',
          title: tab.title || info?.title || '',
          viewport: vp,
          shotKind: shot.kind,
          // 已经点掉的落点要一起存：弹窗重开时别把点过的又标成「需手点」
          clickedIndexes: clicked.map((t) => t.index),
          clickBackend: backend,
          clickError,
          // 「确定」按钮的位置也存下来：之后再点一次「直接点」时还能补点它
          confirm: gt?.confirm || scan?.confirm?.rect || null,
          targets: evaluated.map((t) => ({
            index: t.index,
            label: t.label,
            center: t.center,
            rect: t.rect,
          })),
        },
      });
    } catch { /* 存储失败不影响标注 */ }

    await diag('click', '点击阶段结束', {
      defer: Boolean(msg.deferClick),
      clicked: clicked.length,
      clickError,
      refused,
      reason,
      pending: Boolean(pendingClick),
      manual: manual.length,
      confirmed: Boolean(confirmResult?.ok),
    });

    return {
      ok: true,
      mode: 'locate',
      taskMode,
      taskModeRequested: requestedTaskMode,
      taskModeUsed,
      target,
      targetSource: resolved.source,
      source,
      url: tab.url || info?.url || '',
      title: tab.title || info?.title || '',
      viewport: vp,
      tabId: tab.id,
      shotKind: shot.kind,
      crop: shot.crop,
      targets: evaluated,
      clicked: clicked.map((t) => ({ index: t.index, label: t.label, center: t.center })),
      skipped: manual,
      refused,
      reason,
      backend,
      executorUsed,
      clickError,
      pendingClick,
      confirm: confirmResult,
      blockedReason: wholePageBlocked ? describeBlock(urlBlocked, textMarker) : null,
      usage,
      // 本地识别（没有模型参与时也有东西可看）
      local,
      warning: visionError || null,
    };
  }

  // 全部目标都命中护栏 → 拒绝自动点击，走人工辅助
  if (!clickable.length) {
    const reason = describeBlock(urlBlocked, textMarker) || '目标落在人机验证组件内';
    const steps = formatSteps(evaluated);
    await sendToTab(tab.id, {
      type: 'OVERLAY',
      targets: evaluated,
      title: '需要你本人完成人机验证',
      note: `扩展不会代替真人通过验证。已按顺序标出落点：${steps}。请按编号依次手动点击（${reason}）。`,
    });
    notify(
      '需要人工完成人机验证',
      `已按顺序标注 ${evaluated.length} 个落点：${steps}。请在页面上按编号依次手动点击。`
    );
    return {
      ok: true,
      mode: 'assist',
      taskMode,
      target,
      targetSource: resolved.source,
      source,
      reason,
      steps,
      targets: evaluated,
      usage,
    };
  }

  // 6) 执行点击（严格按 index 顺序）
  //    internal      —— 页面内合成鼠标事件（默认）
  //    python-win32  —— 本机 Python 脚本用 Win32 SendInput 发真实鼠标事件
  //    python-cdp    —— 本机 Python 脚本用 CDP Input.dispatchMouseEvent（精确、不动鼠标）
  const list = (clickAll ? clickable : [clickable[0]]).slice().sort((a, b) => a.index - b.index);
  const executor = resolveExecutorForChallenge(msg.executor || settings.clickExecutor, false);

  if (executor !== 'internal') {
    const payload = buildClickPayload({
      url: tab.url || info?.url || '',
      title: tab.title || '',
      targets: list,
      viewport: vp,
      backend: executorToBackend(executor),
    });
    try {
      const res = await sendToBridge(settings.bridgeUrl || DEFAULT_BRIDGE_URL, payload);
      const backend = res?.result?.backend || executorToBackend(executor);
      notify('已由 Python 脚本点击', `坐标已交给桥接服务（${backend}），共 ${list.length} 个落点，按顺序执行`);
      return {
        ok: true,
        mode: 'clicked',
        taskMode,
        target,
        targetSource: resolved.source,
        source,
        executor,
        clicked: list.map((t) => ({ ...t, clickResult: { via: 'python', backend } })),
        skipped: evaluated.filter((t) => t.blocked),
        bridge: res,
        usage,
      };
    } catch (e) {
      const reason = e?.message || String(e);
      notify('Python 桥接失败', `${reason}。已改用页面内合成点击`);
      // 桥接不通时回落到页面内合成点击，不让整次任务白跑
    }
  }

  const results = [];
  for (const t of list) {
    const res = await sendToTab(tab.id, { type: 'CLICK', x: t.center.x, y: t.center.y });
    results.push({ ...t, clickResult: res });
    await sleep(CLICK_GAP);
  }

  if (evaluated.some((t) => t.blocked)) {
    await sendToTab(tab.id, {
      type: 'OVERLAY',
      targets: evaluated.filter((t) => t.blocked),
      title: '以下目标需人工处理',
      note: '这些落点位于人机验证组件内，扩展已跳过自动点击，请手动完成。',
    });
    notify('部分目标需人工处理', '被护栏拦下的落点已在页面上标注，请手动点击。');
  }

  return {
    ok: true,
    mode: 'clicked',
    taskMode,
    target,
    targetSource: resolved.source,
    source,
    clicked: results,
    skipped: evaluated.filter((t) => t.blocked),
    usage,
  };
}

/**
 * 把落点交给页面内的内容脚本执行点击（JS 合成鼠标事件）
 *
 * 不依赖本机 Python 桥接服务——内容脚本在页面里派发 pointer/mouse 事件序列，
 * 命中不了坐标时会回报明确原因，弹窗把话说清楚。
 * 只接受已经通过护栏的落点（过滤由调用方负责）。
 */
async function clickViaJs({ tab, targets }) {
  const list = (Array.isArray(targets) ? targets : [])
    .slice()
    .sort((a, b) => (a.index || 0) - (b.index || 0));
  if (!list.length) throw new Error('没有可点的落点');

  const clicked = [];
  const failed = [];
  for (const t of list) {
    const x = Math.round(t.center?.x ?? 0);
    const y = Math.round(t.center?.y ?? 0);
    const res = await sendToTab(tab.id, { type: 'CLICK', x, y });
    if (res?.ok) {
      clicked.push(t);
    } else {
      failed.push({
        index: t.index,
        label: t.label,
        error: res?.error || '页面没有响应（内容脚本可能没注入）',
      });
    }
    await sleep(CLICK_GAP);
  }
  if (!clicked.length && failed.length) {
    throw new Error('没能点到任何落点：' + (failed[0].error || '未知原因'));
  }
  return { clicked, failed, backend: 'internal' };
}

/**
 * 把落点交给本机 Python 桥接服务，用真实鼠标（Win32 SendInput）依次点击
 *
 * 与页面内合成点击的区别：这是操作系统级的真鼠标事件——
 * 指针会真的移到落点上再按下，浏览器当成真人输入（isTrusted=true）。
 */
async function clickViaBridge({ tab, info, targets, viewport, settings, backend = 'win32' }) {
  const list = Array.isArray(targets) ? targets : [];
  if (!list.length) throw new Error('没有可点的落点');
  const payload = buildClickPayload({
    url: tab?.url || info?.url || '',
    title: tab?.title || info?.title || '',
    targets: list,
    viewport: viewport || {},
    backend,
  });
  const res = await sendToBridge(settings?.bridgeUrl || DEFAULT_BRIDGE_URL, payload);
  return { clicked: list, backend: res?.result?.backend || backend, bridge: res };
}

async function clickViaWin32({ tab, info, targets, viewport, settings }) {
  return clickViaBridge({ tab, info, targets, viewport, settings, backend: 'win32' });
}

/** 取消后台兜底点击（弹窗已经自己把点击下发过来了） */
function clearFallbackClick() {
  if (fallbackClickTimer) {
    clearTimeout(fallbackClickTimer);
    fallbackClickTimer = null;
  }
}

/**
 * 安排一份后台兜底点击
 * @param {object} plan 点击计划：points / confirm / viewport / tabId …
 */
function scheduleFallbackClick(plan) {
  clearFallbackClick();
  const seq = ++fallbackClickSeq;
  // 每份计划一个 id：弹窗下发和后台兜底带的是同一个 id，
  // 谁先到谁执行，后到的那次会被挡掉（不会点两遍）。
  plan.planId = `plan-${seq}-${Date.now()}`;
  fallbackClickTimer = setTimeout(() => {
    fallbackClickTimer = null;
    void runFallbackClick(seq, plan);
  }, FALLBACK_CLICK_DELAY_MS);
  diag('click', '已安排后台兜底点击', {
    seq,
    delayMs: FALLBACK_CLICK_DELAY_MS,
    points: plan?.points?.length || 0,
  });
}

/**
 * 后台自己按计划落点（弹窗没能把点击下发过来时）
 */
async function runFallbackClick(seq, plan) {
  // 期间又出了新计划：以新计划为准，别点两遍
  if (seq !== fallbackClickSeq) return;
  await diag('click', '弹窗没下发点击，后台兜底执行', {
    seq,
    points: plan?.points?.length || 0,
    hasConfirm: Boolean(plan?.confirm),
  });
  try {
    const r = await executeClick({ ...plan, executor: 'python-win32', fallback: true });
    await diag('click', '后台兜底点击结束', {
      clicked: r?.clicked?.length || 0,
      backend: r?.backend || '',
      error: r?.error || '',
      confirmed: Boolean(r?.confirm?.ok),
    });
  } catch (e) {
    await diag('click', '后台兜底点击失败', { error: String(e?.message || e) }, 'error');
  }
}

/**
 * 等扩展弹窗关掉
 *
 * 弹窗浮在页面上方时，指针落在弹窗上就点不到页面了。
 * 后台兜底时弹窗可能还开着（新开了一次弹窗），先等它关干净。
 */
async function waitPopupClosed(maxMs = 5000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    let open = false;
    try {
      if (typeof chrome?.extension?.isPopupOpen === 'function') {
        open = await new Promise((resolve) => chrome.extension.isPopupOpen(resolve));
      }
    } catch { /* 拿不到就当没开 */ }
    if (!open) return true;
    await sleep(500);
  }
  return false;
}

/**
 * 弹窗关掉之后再执行真实点击
 *
 * 扩展弹窗浮在页面上方，指针落在弹窗上就点不到页面了。
 * 所以弹窗先回一份计划、再自行关闭，这里等它关干净才让鼠标动。
 */
async function executeClick(msg) {
  // 弹窗把点击下发过来了：取消后台兜底，避免两边都点一遍
  clearFallbackClick();
  // 同一份计划只执行一次：兜底和弹窗可能撞在一起。
  // 但用户主动再点一次是另一份计划，照样执行。
  const planId = String(msg.planId || '');
  if (planId && planId === lastExecutedPlanId) {
    await diag('exec', '这份点击计划已经执行过了，忽略', { planId }, 'warn');
    return { ok: true, clicked: [], backend: '', error: '', skipped: '这份计划已经执行过' };
  }
  if (planId) lastExecutedPlanId = planId;
  const settings = await getSettings();
  const points = Array.isArray(msg.points) ? msg.points : [];
  if (!points.length) throw new Error('没有可点的落点');
  const tab = (msg.tabId ? await chrome.tabs.get(msg.tabId).catch(() => null) : null)
    || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || typeof tab.id !== 'number') throw new Error('找不到当前标签页');
  const info = await sendToTab(tab.id, { type: 'PING' });

  // 给弹窗一点时间彻底关掉
  await sleep(700);
  if (msg.fallback) {
    // 兜底路径：弹窗可能还开着（用户又开了一次），等它关干净再落指针
    const closed = await waitPopupClosed(5000);
    if (!closed) await diag('exec', '兜底时弹窗还开着', null, 'warn');
  }
  const clickWay = resolveExecutorForChallenge(msg.executor || settings.clickExecutor, false);
  await diag('exec', '开始执行真实点击', { tabId: tab.id, points: points.length, executor: clickWay });

  let clicked = [];
  let backend = null;
  let error = null;
  try {
    const r = await clickViaBridge({
      tab,
      info,
      targets: points,
      viewport: msg.viewport,
      settings,
      backend: executorToBackend(clickWay),
    });
    clicked = r.clicked;
    backend = r.backend;
    notify('真实鼠标已依次点击', `共 ${clicked.length} 个落点，按编号顺序执行完毕`);
  } catch (e) {
    error = String(e?.message || e);
    notify('真实鼠标点击失败', `${error}。已改用页面内合成点击`);
    try {
      const r = await clickViaJs({ tab, targets: points });
      clicked = r.clicked;
      backend = 'internal';
    } catch (e2) {
      error = `${error} / ${String(e2?.message || e2)}`;
    }
  }

  // 操作结束后把「确认 / 确定」也点掉（这类挑战不点确定就不会提交）
  // 按钮位置现场重扫，扫不到再用计划里缓存的；页面上没有确认按钮就不动
  let confirm = null;
  if (clicked.length) {
    confirm = await clickConfirm({
      tab,
      info,
      settings,
      confirm: msg.confirm || null,
      viewport: msg.viewport,
      executor: backend === 'internal' ? 'internal' : clickWay,
    });
    await diag('exec', confirm?.ok ? '确认按钮已点' : '确认按钮没点', confirm || null, confirm?.ok || confirm?.skipped ? 'info' : 'warn');
    if (confirm?.ok) {
      notify('已点「确定」', '目标点完并已提交，等待验证结果');
    }
  }

  // 结果写回 lastResult：重开弹窗能看到哪些已经点过
  try {
    const last = settings.lastResult;
    if (last) {
      await saveSettings({
        lastResult: {
          ...last,
          clickedIndexes: clicked.map((t) => t.index),
          clickBackend: backend,
          clickError: error,
          clickedAt: Date.now(),
        },
      });
    }
  } catch { /* 存盘失败不影响点击 */ }

  return { ok: true, clicked, backend, error, confirm };
}

async function runClickPoints(msg) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(msg.tabId).catch(() => null)
    || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || typeof tab.id !== 'number') throw new Error('找不到当前标签页');

  const last = settings.lastResult;
  if (!last || !Array.isArray(last.targets) || !last.targets.length) {
    throw new Error('还没有可点的落点，先点一次「标注位置」');
  }

  // 内容脚本可能因为扩展刚重载而不在这张页面上——补注入一次，省得让人手动刷新
  if (!(await ensureContent(tab.id))) {
    throw new Error('内容脚本无法注入该页面（chrome:// 、扩展商店等受限页面不支持）');
  }
  const info = await sendToTab(tab.id, { type: 'PING' });
  if (!info?.ok) {
    throw new Error('内容脚本没响应：先刷新一下这个页面再试（chrome:// 、扩展商店这类页面本来就点不了）');
  }
  const vp = info?.viewport || last.viewport || { w: 1280, h: 800, dpr: 1 };

  // 页面换过就作废：旧坐标点在新页面上没有意义
  // 只比域名 + 路径：验证码页常带一次性 query/hash，那不算换页
  if (last.url && info.url && !isSamePage(last.url, info.url)) {
    throw new Error('已经换到别的页面了，请回到原页面再点，或重新点一次「识别并操作」');
  }

  emitProgress('scan', 25, '正在复核页面上的验证组件…');
  const scan = await sendToTab(tab.id, { type: 'SCAN_GUARD', selectors: VERIFY_SELECTORS });
  const regions = classifyCandidates(scan?.candidates || []);
  const urlBlocked = isVerificationUrl(tab.url || info.url || '');
  const textMarker = findVerifyText(scan?.textSample || '');
  const wholePageBlocked = urlBlocked || Boolean(textMarker);

  emitProgress('guard', 55, '正在做安全判定…');
  const allowVerify = true;
  const { evaluated, clickable, blocked } = partitionClickable(
    last.targets, regions, !allowVerify && wholePageBlocked, { allowVerify });

  // 脚本点不了的那几个，仍在页面上留编号，方便你本人手点
  if (blocked.length) {
    emitProgress('mark', 70, '正在把要手点的落点标到页面上…');
    await sendToTab(tab.id, {
      type: 'OVERLAY',
      targets: blocked,
      title: '需要你本人点击的落点',
      note: `按编号标注：${formatSteps(blocked)}。脚本没有代点这些位置，请手动点击。`,
    });
  }

  if (!clickable.length) {
    const reason = describeBlock(urlBlocked, textMarker) || '落点都落在人机验证组件内';
    notify('需要你本人完成人机验证', `${reason}。已保留页面上的编号标注，请你手动点击。`);
    return { ok: true, mode: 'refused', reason, targets: evaluated, blocked };
  }

  const clickWay = resolveExecutorForChallenge(msg.executor || settings.clickExecutor, false);

  if (clickWay === 'python-win32' && msg.deferClick) {
    // 真鼠标：先把计划交给弹窗，弹窗关掉之后再落指针
    emitProgress('click', 75, '准备用真实鼠标依次点击…');
    const plan = {
      points: clickable.map((t) => ({ index: t.index, label: t.label, center: t.center })),
      // 上一轮存下来的「确定」按钮位置：点完字还要点它才会提交
      confirm: last?.confirm || null,
      executor: clickWay,
      url: tab.url || info?.url || '',
      title: tab.title || info?.title || '',
      viewport: vp,
      tabId: tab.id,
    };
    // 弹窗要是没能把点击下发过来，后台自己按这份计划点
    scheduleFallbackClick(plan);
    return {
      ok: true,
      mode: 'ready',
      backend: clickWay,
      executor: clickWay,
      points: plan.points,
      confirm: plan.confirm,
      planId: plan.planId,
      url: plan.url,
      title: plan.title,
      viewport: plan.viewport,
      tabId: plan.tabId,
      skipped: blocked,
    };
  }

  emitProgress(
    'click',
    75,
    clickWay === 'python-win32'
      ? '正在用真实鼠标依次点击…'
      : clickWay === 'python-cdp'
        ? '正在通过 CDP 精确点击…'
        : '正在页面内点击…'
  );
  let r;
  if (clickWay === 'python-win32' || clickWay === 'python-cdp') {
    r = await clickViaBridge({
      tab,
      info,
      targets: clickable,
      viewport: vp,
      settings,
      backend: executorToBackend(clickWay),
    });
  } else {
    r = await clickViaJs({ tab, targets: clickable });
  }
  // 操作结束后点「确认 / 确定」（页面上没有确认按钮时不动）
  let confirm = null;
  if ((r?.clicked || []).length) {
    emitProgress('click', 92, '正在点「确认」…');
    confirm = await clickConfirm({
      tab,
      info,
      settings,
      confirm: last?.confirm || null,
      viewport: vp,
      executor: r.backend === 'internal' ? 'internal' : clickWay,
    });
    await diag('click', confirm?.ok ? '确认按钮已点' : '确认按钮没点', confirm || null, confirm?.ok || confirm?.skipped ? 'info' : 'warn');
  }
  return {
    ok: true,
    mode: 'clicked',
    backend: r.backend,
    clicked: (r.clicked || []).map((t) => ({ index: t.index, label: t.label, center: t.center })),
    failed: r.failed || [],
    skipped: blocked,
    confirm,
  };
}

function describeBlock(urlBlocked, textMarker) {
  if (urlBlocked) return '当前页面就是人机验证/风控拦截页';
  if (textMarker) return `页面出现验证文案「${textMarker}」`;
  return null;
}

// 调试钩子：可在 Service Worker 控制台直接调用 __MMVC_RUN__({instruction, mode, clickAll, tabId, taskMode, executor})
globalThis.__MMVC_RUN__ = run;

// 调试钩子：取消挂着的后台兜底点击（自测脚本用得上，免得上一轮的定时器跑到下一轮）
globalThis.__MMVC_CLEAR_FALLBACK__ = clearFallbackClick;

// 快捷键：Alt+Shift+V —— 用设置页里的默认指令在当前页定位并点击。
// 键盘命令同样算"扩展被用户调用"，能让 activeTab 生效（截图所需）。
chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'run-locate-click') return;
  const s = await getSettings();
  const instruction = s.lastInstruction;
  if (!instruction) {
    notify('还没有指令', '先在扩展设置页里写一条要操作的目标');
    return;
  }
  try {
    const result = await run({ instruction, mode: 'click', clickAll: false });
    if (result?.mode === 'assist') {
      notify('需要人工完成人机验证', `已按顺序标注 ${result.targets?.length || 0} 个落点，请手动点击`);
    }
  } catch (e) {
    notify('执行失败', String(e?.message || e));
  }
});

// 这个监听器必须是「同步函数 + 同步 return true」。
// 写成 async 时返回的是 Promise，Chrome 不认，消息通道会立刻关闭：
// 弹窗当场拿到 undefined（显示「定位失败」），永远收不到 pendingClick，
// 于是 EXECUTE_CLICK 从来没被发出去——扩展自己的点击只能靠命令行。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => handleMessage(msg, sender, sendResponse));

async function detectPageKind(tabId) {
  const tab = tabId
    ? await chrome.tabs.get(tabId).catch(() => null)
    : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab || typeof tab.id !== 'number') return { ok: false, kind: null, viewport: null };
  if (!(await ensureContent(tab.id))) return { ok: false, kind: null, viewport: null };
  const [info, scan] = await Promise.all([
    sendToTab(tab.id, { type: 'PING' }).catch(() => null),
    sendToTab(tab.id, { type: 'SCAN_GUARD', selectors: VERIFY_SELECTORS }).catch(() => null),
  ]);
  const viewport = info?.viewport || null;
  if (!scan) return { ok: false, kind: null, viewport };
  const hasSlider = Boolean(scan.slider);
  const byText = pickTaskModeForChallenge(scan.challengeText || '') === SLIDER_TASK_MODE;
  return {
    ok: true,
    kind: hasSlider || byText ? 'slider' : 'click',
    hasSlider,
    viewport,
  };
}

/** 同步返回 true 表示「稍后用 sendResponse 回复」；false 表示已经同步回复或不回复 */
function handleMessage(msg, sender, sendResponse) {
  if (msg?.type === 'DETECT_PAGE_KIND') {
    detectPageKind(msg.tabId)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, kind: null }));
    return true;
  }
  if (msg?.type === 'RUN') {
    // 记住上次的指令（存盘失败不影响本次执行）
    if (msg.instruction) {
      // 不 await：监听器必须是同步的；存盘失败也不影响本次执行
      saveSettings({ lastInstruction: msg.instruction }).catch(() => {});
    }
    run(msg)
      .then((result) => {
        emitProgress('done', 100, result?.targets?.length ? `识别到 ${result.targets.length} 个落点` : '识别完成');
        sendResponse(result);
      })
      .catch((e) => {
        emitProgress('error', 100, String(e?.message || e));
        diag('run', '识别流程失败', {
          error: String(e?.message || e),
          stack: String(e?.stack || '').split('\n').slice(0, 6).join(' | '),
        }, 'error');
        sendResponse({ ok: false, error: String(e?.message || e) });
      });
    return true; // 异步响应
  }
  if (msg?.type === 'CLICK_POINTS') {
    runClickPoints(msg)
      .then((result) => {
        emitProgress('done', 100, result?.mode === 'refused' ? '已拦截，未点击' : `已点 ${result?.clicked?.length || 0} 个落点`);
        sendResponse(result);
        diag('click', '直接点返回', { mode: result?.mode, clicked: result?.clicked?.length || 0, reason: result?.reason || '' });
      })
      .catch((e) => {
        emitProgress('error', 100, String(e?.message || e));
        diag('click', '直接点失败', { error: String(e?.message || e) }, 'error');
        sendResponse({ ok: false, error: String(e?.message || e) });
      });
    return true; // 异步响应
  }
  if (msg?.type === 'EXECUTE_CLICK') {
    executeClick(msg)
      .then((result) => {
        emitProgress('done', 100, result?.error ? `点击未完全成功：${result.error}` : `已点 ${result?.clicked?.length || 0} 个落点`);
        sendResponse(result);
        diag('exec', '真实点击结束', { clicked: result?.clicked?.length || 0, backend: result?.backend || '', error: result?.error || '' });
      })
      .catch((e) => {
        emitProgress('error', 100, String(e?.message || e));
        diag('exec', '真实点击失败', { error: String(e?.message || e) }, 'error');
        sendResponse({ ok: false, error: String(e?.message || e) });
      });
    return true; // 异步响应
  }
  if (msg?.type === 'EXECUTE_DRAG') {
    executeDrag(msg)
      .then((result) => {
        emitProgress('done', 100, result?.dragged ? '滑块已拖动' : '滑块没拖成');
        sendResponse(result);
        diag('exec', '滑块拖动返回', { dragged: Boolean(result?.dragged), backend: result?.backend || '', error: result?.error || '' });
      })
      .catch((e) => {
        emitProgress('error', 100, String(e?.message || e));
        diag('exec', '滑块拖动失败', { error: String(e?.message || e) }, 'error');
        sendResponse({ ok: false, error: String(e?.message || e) });
      });
    return true; // 异步响应
  }
  if (msg?.type === 'DIAG') {
    // 弹窗侧的日志：弹窗自己崩了也要记下来，所以这一条不看 diagEnabled 开关
    getSettings()
      .then((s) => logDiag({
        level: msg.level || 'info',
        tag: msg.tag || 'popup',
        message: msg.message || '',
        data: msg.data ?? null,
        bridgeUrl: s.bridgeUrl,
      }))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'PING') {
    sendResponse({ ok: true, from: 'background' });
    return false;
  }
  return false;
}