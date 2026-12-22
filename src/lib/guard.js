/**
 * 人机验证护栏（纯函数模块，浏览器与 Node 测试共用）
 *
 * 目的：Geetest / 腾讯防水墙 / reCAPTCHA 这类组件的作用是确认"操作者是真人"。
 * 本扩展不代替真人完成它们——一旦检测到这类组件，自动点击一律拒绝，
 * 改为生成带标注的落点提示，由用户本人手动点击。
 *
 * 这里只放"判定规则"，DOM 采集由内容脚本完成，判定发生在后台，两者解耦便于测试。
 */

/** 命中即视为人机验证/风控拦截页的 URL 特征 */
export const VERIFY_URL_PATTERNS = [
  /(?:^|\.)hip\.ke\.com/i,
  /captcha/i,
  /\/verify(?:[/?#]|$)/i,
  /challenge/i,
  /security[-_]?check/i,
  /risk[-_]?control/i,
];

/** 页面文案特征 */
export const VERIFY_TEXT_MARKERS = [
  '人机验证',
  '滑动验证',
  '拖动滑块',
  '安全验证',
  '请完成验证',
  '点击按钮开始验证',
  '依次点击',
  '请输入验证码',
  '验证码',
  '访问已被拦截',
  '异常访问',
];

/** 内容脚本用来采集候选元素的选择器 */
export const VERIFY_SELECTORS = [
  // 极验 Geetest
  '.geetest_captcha',
  '.geetest_holder',
  '.geetest_box',
  '.geetest_popup',
  '.geetest_btn_click',
  '[class^="geetest_"]',
  '[id^="geetest_"]',
  // 腾讯防水墙
  '.yidun',
  '[class*="yidun"]',
  '#nc_1_wrapper',
  '.nc-container',
  // reCAPTCHA
  '.g-recaptcha',
  'iframe[src*="recaptcha"]',
  'iframe[title*="recaptcha"]',
  // 其它常见形态
  '[class*="captcha"]',
  '[id*="captcha"]',
  '[class*="slider-verify"]',
  '[class*="verify-slider"]',
  'iframe[src*="geetest"]',
  'iframe[src*="captcha"]',
];

/** 判定 URL 是否是人机验证/风控页 */
export function isVerificationUrl(url) {
  if (!url) return false;
  return VERIFY_URL_PATTERNS.some((re) => re.test(url));
}

/** 在页面文本里找验证类文案，命中返回文案本身 */
export function findVerifyText(text) {
  if (!text) return null;
  const flat = String(text).replace(/\s+/g, '');
  for (const marker of VERIFY_TEXT_MARKERS) {
    if (flat.includes(marker.replace(/\s+/g, ''))) return marker;
  }
  return null;
}

/**
 * 把内容脚本采集到的原始候选，收敛成"验证组件区域"
 * @param {Array<{sel:string, rect:{x,y,width,height}, text?:string}>} candidates
 * @returns {Array<{sel:string, rect:object}>}
 */
export function classifyCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const usable = list.filter((c) => {
    const r = c?.rect;
    if (!r) return false;
    // 太小的多半是脚本节点或隐藏元素
    return r.width >= 80 && r.height >= 50;
  });

  // 去掉被更大区域完全包含的候选（嵌套结构里只保留最外层）
  const kept = usable.filter((a) => {
    return !usable.some((b) => {
      if (a === b) return false;
      const ra = a.rect;
      const rb = b.rect;
      const contains =
        rb.x <= ra.x + 2 &&
        rb.y <= ra.y + 2 &&
        rb.x + rb.width >= ra.x + ra.width - 2 &&
        rb.y + rb.height >= ra.y + ra.height - 2;
      const bigger = rb.width * rb.height > ra.width * ra.height + 400;
      return contains && bigger;
    });
  });

  return kept.map((c) => ({ sel: c.sel, rect: c.rect }));
}

/**
 * 判断一个点击点是否落在验证组件内
 * @param {number} x 视口 CSS 像素
 * @param {number} y 视口 CSS 像素
 * @param {Array<{rect:object}>} regions
 * @param {number} padding 容差
 */
export function isPointBlocked(x, y, regions, padding = 6) {
  if (!Array.isArray(regions)) return false;
  return regions.some(({ rect }) => {
    if (!rect) return false;
    return (
      x >= rect.x - padding &&
      x <= rect.x + rect.width + padding &&
      y >= rect.y - padding &&
      y <= rect.y + rect.height + padding
    );
  });
}

/**
 * 把落点按护栏分成「可点」和「需人工」两拨
 *
 * @param {Array<{index:number,label:string,center:{x:number,y:number}}>} targets 落点
 * @param {Array<{rect:object}>} regions 验证组件区域
 * @param {boolean} wholePageBlocked 整页就是验证/风控页
 * @param {{allowVerify?:boolean}} opts
 *        allowVerify=true 时，验证组件里的落点也放行（代点模式）。
 *        只在「这套人机验证是你自己的、且你在授权测试」时打开；
 *        默认 false，护栏照旧——落点只标注、由你本人点。
 * @returns {{evaluated:Array, clickable:Array, blocked:Array}}
 */
export function partitionClickable(targets, regions, wholePageBlocked = false, opts = {}) {
  const allowVerify = Boolean(opts && opts.allowVerify);
  const list = Array.isArray(targets) ? targets : [];
  const evaluated = list.map((t) => ({
    ...t,
    blocked: allowVerify
      ? false
      : Boolean(wholePageBlocked) || isPointBlocked(t?.center?.x ?? 0, t?.center?.y ?? 0, regions),
  }));
  return {
    evaluated,
    clickable: evaluated.filter((t) => !t.blocked),
    blocked: evaluated.filter((t) => t.blocked),
  };
}

/**
 * 判断两个地址算不算同一个页面
 *
 * 只比域名 + 路径：query / hash 变了不算换页（验证码页常带一次性参数）。
 */
export function isSamePage(a, b) {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname;
  } catch {
    return String(a) === String(b);
  }
}

/**
 * 归一化坐标（0-1000）→ 视口 CSS 像素矩形
 * @param {number[]} box [x1,y1,x2,y2] 归一化
 * @param {number} cssWidth 视口 CSS 宽度
 * @param {number} cssHeight 视口 CSS 高度
 */
export function boxToCssRect(box, cssWidth, cssHeight) {
  const [x1, y1, x2, y2] = box;
  const x = (x1 / 1000) * cssWidth;
  const y = (y1 / 1000) * cssHeight;
  const w = ((x2 - x1) / 1000) * cssWidth;
  const h = ((y2 - y1) / 1000) * cssHeight;
  return { x, y, width: w, height: h };
}

/** 取矩形中心点 */
export function rectCenter(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}
