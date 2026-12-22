/**
 * Python 桥接：把 M3.1 Flash 定位到的坐标交给本机 Python 脚本执行真实点击。
 *
 * 与内容脚本里的「合成点击」是两条路：
 *   internal —— 页面内 dispatchEvent 合成鼠标事件（默认，无需外部进程）
 *   python   —— POST 给本机 Python 桥接服务，由脚本用 CDP / SendInput 真点
 *
 * 这里只放纯逻辑（组装 payload、发送请求），方便在 Node 里直接测。
 */

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765/click';
export const DEFAULT_DRAG_URL = 'http://127.0.0.1:8765/drag';

/**
 * 点击地址 → 拖拽地址（同一个桥接服务，换个路径）
 * 填的是 http://127.0.0.1:8765/click 就得到 http://127.0.0.1:8765/drag
 */
export function dragUrlFrom(bridgeUrl) {
  const raw = String(bridgeUrl || '').trim();
  if (!raw) return DEFAULT_DRAG_URL;
  if (/\/drag\/?$/i.test(raw)) return raw;
  const base = raw.replace(/\/click\/?$/i, '').replace(/\/+$/, '');
  return base + '/drag';
}

/**
 * 五档操作方式
 *   auto          —— 按当前界面自动匹配：滑块用拖动，点击用真实鼠标（推荐默认）
 *   python-win32  —— 本机 Python 脚本用 Win32 SendInput 发真实鼠标事件（会移动指针）
 *   internal      —— 页面内合成鼠标事件（不依赖外部进程）
 *   python-cdp    —— 本机 Python 脚本用 CDP Input.dispatchMouseEvent（精确、不动鼠标）
 *   python-drag   —— 本机 Python 脚本按住不放、把滑块拖到位（滑块验证用）
 */
export const AUTO_EXECUTOR = 'auto';

export const EXECUTORS = [
  { id: 'auto', label: '自动 · 按界面匹配（滑块拖动 / 点击依次点）' },
  { id: 'python-win32', label: 'Python 脚本 · Win32 真鼠标（会移动指针）' },
  { id: 'internal', label: '页面内合成点击（不依赖外部进程）' },
  { id: 'python-cdp', label: 'Python 脚本 · CDP 精确点击（不动鼠标）' },
  { id: 'python-drag', label: '拖动 · 按住滑块拖到位' },
];

export const DEFAULT_EXECUTOR = 'auto';

/** 拖动档：滑块验证默认走这一档 */
export const DRAG_EXECUTOR = 'python-drag';

/** 这个操作方式是不是「拖动」那一档 */
export function isDragExecutor(value) {
  return value === DRAG_EXECUTOR;
}

/** 把任意来源的执行方式取值归一化（兼容旧的 'python'） */
export function normalizeExecutor(value) {
  if (
    value === AUTO_EXECUTOR ||
    value === 'internal' ||
    value === 'python-win32' ||
    value === 'python-cdp' ||
    value === DRAG_EXECUTOR
  ) {
    return value;
  }
  if (value === 'python') return 'python-win32'; // 旧版本只有一种 Python 通道
  return DEFAULT_EXECUTOR;
}

/**
 * 根据当前界面是「滑块」还是「点击」，自动匹配具体执行方式：
 *   - 滑块界面：auto / python-win32 / python-drag → python-drag（Python 真鼠标拖动）；
 *              python-cdp → python-cdp；internal → internal
 *   - 点击界面：auto / python-drag → python-win32（Python 真鼠标依次点击）；
 *              python-win32 / python-cdp / internal 保持各自点击通道
 */
export function resolveExecutorForChallenge(executor, isSlider = false) {
  const mode = normalizeExecutor(executor);
  if (isSlider) {
    if (mode === 'internal' || mode === 'python-cdp') return mode;
    return DRAG_EXECUTOR;
  }
  if (mode === AUTO_EXECUTOR || mode === DRAG_EXECUTOR) {
    return 'python-win32';
  }
  return mode;
}

/**
 * 执行方式 → 传给 Python 脚本的后端偏好
 *
 * 拖动档走 Win32 真鼠标（按住不放才能拖），所以映射到 win32。
 */
export function executorToBackend(executor) {
  if (executor === 'python-cdp') return 'cdp';
  if (executor === 'python-win32') return 'win32';
  if (executor === DRAG_EXECUTOR) return 'win32';
  return 'auto';
}

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const round2 = (v) => Math.round(num(v) * 100) / 100;

/**
 * 组装发给 Python 的 payload
 * @param {object} args
 * @param {string} args.url        当前页面地址
 * @param {string} args.title      当前页面标题（Python 用它找浏览器窗口）
 * @param {Array}  args.targets    通过护栏的目标（必须只含可点击项）
 * @param {object} args.viewport   内容脚本回报的视口 / 窗口几何信息
 */
export function buildClickPayload({ url, title, targets, viewport, backend } = {}) {
  const vp = viewport || {};
  const points = (targets || []).map((t) => ({
    index: t?.index ?? 0,
    label: t?.label || '',
    x: round2(t?.center?.x),
    y: round2(t?.center?.y),
  }));
  return {
    version: 1,
    source: 'cindata-human-verify',
    url: url || '',
    title: title || '',
    // 后端偏好：cdp / win32 / auto，由扩展侧的执行方式决定
    backend: ['cdp', 'win32', 'auto'].includes(backend) ? backend : 'auto',
    points,
    viewport: {
      w: num(vp.w),
      h: num(vp.h),
      dpr: num(vp.dpr, 1),
      screenX: num(vp.screenX),
      screenY: num(vp.screenY),
      outerW: num(vp.outerW, num(vp.w)),
      outerH: num(vp.outerH, num(vp.h)),
      innerW: num(vp.innerW, num(vp.w)),
      innerH: num(vp.innerH, num(vp.h)),
    },
  };
}

/**
 * 组装发给 Python 的拖拽 payload
 *
 * 滑块验证要的不是「点一下」，而是「按住 → 拖过去 → 松手」，
 * 所以单独走一套：起点、终点、步数、时长都写清楚，脚本照着发鼠标事件。
 *
 * @param {object} args
 * @param {string} args.url       当前页面地址
 * @param {string} args.title     当前页面标题
 * @param {{x:number,y:number}} args.from 起点（页面视口 CSS 像素）
 * @param {{x:number,y:number}} args.to   终点（页面视口 CSS 像素）
 * @param {number} args.steps     中间移动多少步
 * @param {number} args.durationMs 整个拖动大致耗时
 * @param {object} args.viewport  内容脚本回报的视口 / 窗口几何信息
 */
export function buildDragPayload({
  url,
  title,
  from,
  to,
  steps = 24,
  durationMs = 700,
  viewport,
  backend,
} = {}) {
  const vp = viewport || {};
  return {
    version: 1,
    source: 'cindata-human-verify',
    action: 'drag',
    url: url || '',
    title: title || '',
    backend: ['cdp', 'win32', 'auto'].includes(backend) ? backend : 'auto',
    from: { x: round2(from?.x), y: round2(from?.y) },
    to: { x: round2(to?.x), y: round2(to?.y) },
    steps: Math.max(2, Math.min(240, Number(steps) || 24)),
    durationMs: Math.max(120, Math.min(5000, Number(durationMs) || 700)),
    viewport: {
      w: num(vp.w),
      h: num(vp.h),
      dpr: num(vp.dpr, 1),
      screenX: num(vp.screenX),
      screenY: num(vp.screenY),
      outerW: num(vp.outerW, num(vp.w)),
      outerH: num(vp.outerH, num(vp.h)),
      innerW: num(vp.innerW, num(vp.w)),
      innerH: num(vp.innerH, num(vp.h)),
    },
  };
}

/**
 * 把 payload 发给 Python 桥接服务
 * @returns {Promise<{ok:boolean, result?:object, error?:string}>}
 */
export async function sendToBridge(bridgeUrl, payload, { timeoutMs = 8000 } = {}) {
  const url = bridgeUrl || DEFAULT_BRIDGE_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
    } catch (firstErr) {
      // 兜底：no-cors + text/plain，绕开预检（Chrome 的私有网络访问会拦掉普通请求）。
      // 这条路读不到响应体，但点击已经在桥接那边执行了。
      try {
        await fetch(url, {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        });
        return { ok: true, result: { backend: 'unknown' }, opaque: true };
      } catch {
        throw firstErr;
      }
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `桥接服务返回 HTTP ${res.status}`);
    }
    return data;
  } catch (e) {
    if (e?.name === 'AbortError') {
      throw new Error(`桥接服务超时（${timeoutMs}ms）：${url}。先在扩展目录运行 python python/mmvc_bridge.py 再点一次`);
    }
    throw new Error(`桥接服务没起来（${url}）：${e?.message || e}。先在扩展目录运行 python python/mmvc_bridge.py，再点一次`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 发一次拖拽请求（滑块验证用）
 * @param {string} bridgeUrl 拖拽地址（一般由 dragUrlFrom 从点击地址换出来）
 * @param {object} payload buildDragPayload 产出的内容
 */
export async function sendDragToBridge(bridgeUrl, payload, { timeoutMs = 15000 } = {}) {
  return sendToBridge(bridgeUrl || DEFAULT_DRAG_URL, payload, { timeoutMs });
}
