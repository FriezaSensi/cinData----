/**
 * 截图区域裁剪与坐标换算（纯函数模块，浏览器与 Node 测试共用）
 *
 * 页面上出现人机验证组件（Geetest 面板这类弹窗）时，定位不必看整页：
 * 只截那块区域喂给模型，画面更聚焦、token 更省；
 * 模型给的坐标是在裁剪图里的，换算回页面视口时加回裁剪偏移即可。
 *
 * 选区域有个坑：验证组件常常自带一层铺满视口的遮罩
 * （Geetest 的 geetest_popup_ghost、页面自己的 captcha 容器），
 * 它面积最大却只是背景板；真正的弹窗是里面那块面板。
 * 所以先排掉「几乎铺满视口」的容器，再在剩下的里面挑弹窗面板。
 */

/** 裁剪区域四周留白（CSS 像素） */
export const CROP_PADDING = 12;

/** 宽高都达到视口这个比例的，视为遮罩/页面容器而不是弹窗 */
const PAGE_SCALE = 0.85;

/** 弹窗面板的最小边长（CSS 像素）：比这更小的多是按钮/图标，不值得单独截 */
const MIN_PANEL = 120;

/** 明确属于「弹窗/面板」的选择器（优先选这类，哪怕外面还有更大的容器） */
const PANEL_SELECTORS = new Set([
  '.geetest_box',
  '.geetest_panel',
  '.geetest_popup',
  '.geetest_holder',
  '.geetest_captcha',
  '.geetest_container',
  '.geetest_wrap',
  '.yidun',
  '.yidun_modal',
  '#nc_1_wrapper',
  '.nc-container',
  '.g-recaptcha',
  'iframe[src*="recaptcha"]',
  'iframe[title*="recaptcha"]',
  'iframe[src*="geetest"]',
  'iframe[src*="captcha"]',
]);

function areaOf(r) {
  return (Number(r?.width) || 0) * (Number(r?.height) || 0);
}

/**
 * 选出要聚焦的区域：验证组件里那块真正的弹窗面板
 *
 * @param {Array<{sel?:string, rect:{x,y,width,height}}>} candidates 原始候选（视口 CSS 像素）
 * @param {{w:number,h:number}} viewport 视口 CSS 尺寸
 * @returns {{x:number,y:number,width:number,height:number}|null} null 表示不聚焦（退回截整个视口）
 */
export function pickFocusRegion(candidates, viewport) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.rect);
  if (!list.length) return null;
  const vw = Math.max(0, Number(viewport?.w) || 0);
  const vh = Math.max(0, Number(viewport?.h) || 0);

  // 1) 排掉几乎铺满视口的遮罩 / 页面级容器
  const notBackdrop = list.filter(({ rect }) => {
    const pageish =
      vw > 0 && vh > 0 && rect.width >= vw * PAGE_SCALE && rect.height >= vh * PAGE_SCALE;
    return !pageish;
  });

  // 2) 剩下里只留够大的（按钮、图标不算弹窗）
  const panels = notBackdrop.filter(
    ({ rect }) => rect.width >= MIN_PANEL && rect.height >= MIN_PANEL
  );
  if (!panels.length) return null;

  // 3) 优先选明确是面板容器的；同类里取面积最大的
  const explicit = panels.filter((c) => PANEL_SELECTORS.has(c.sel));
  const pool = explicit.length ? explicit : panels;
  const biggest = pool.reduce((a, b) => (areaOf(b.rect) > areaOf(a.rect) ? b : a));

  // 4) 扩边留白后裁进视口
  const r = biggest.rect;
  let x = Math.round(r.x) - CROP_PADDING;
  let y = Math.round(r.y) - CROP_PADDING;
  let width = Math.round(r.width) + CROP_PADDING * 2;
  let height = Math.round(r.height) + CROP_PADDING * 2;
  x = Math.max(0, Math.min(x, Math.max(0, vw - 1)));
  y = Math.max(0, Math.min(y, Math.max(0, vh - 1)));
  width = Math.min(width, Math.max(1, vw - x));
  height = Math.min(height, Math.max(1, vh - y));
  if (width < 80 || height < 50) return null;
  return { x, y, width, height };
}

/**
 * 视口 CSS 区域 → 截图里的设备像素矩形
 *
 * @param {{x,y,width,height}} region 视口 CSS 区域
 * @param {number} dpr 设备像素比
 * @param {number} imageWidth 截图宽度（设备像素）
 * @param {number} imageHeight 截图高度（设备像素）
 */
export function regionToImageRect(region, dpr, imageWidth, imageHeight) {
  if (!region) return null;
  const k = Number(dpr) || 1;
  let x = Math.round(region.x * k);
  let y = Math.round(region.y * k);
  let width = Math.round(region.width * k);
  let height = Math.round(region.height * k);
  x = Math.max(0, Math.min(x, Math.max(0, imageWidth - 1)));
  y = Math.max(0, Math.min(y, Math.max(0, imageHeight - 1)));
  width = Math.max(1, Math.min(width, imageWidth - x));
  height = Math.max(1, Math.min(height, imageHeight - y));
  return { x, y, width, height };
}

/**
 * 裁剪图里的归一化 box（0-1000）→ 页面视口 CSS 矩形
 *
 * @param {number[]} box [x1,y1,x2,y2] 归一化坐标（相对裁剪图）
 * @param {{x,y,width,height}} crop 裁剪区域（视口 CSS 像素）
 */
export function cropBoxToViewportRect(box, crop) {
  if (!Array.isArray(box) || box.length !== 4 || !crop) return null;
  const x1 = crop.x + (box[0] / 1000) * crop.width;
  const y1 = crop.y + (box[1] / 1000) * crop.height;
  const x2 = crop.x + (box[2] / 1000) * crop.width;
  const y2 = crop.y + (box[3] / 1000) * crop.height;
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

/**
 * 合成图里的归一化 box → 「画面」自己的归一化 box
 *
 * 易盾点选文字那一类挑战，喂给模型的图是「顶上参照字条 + 下面画面」拼起来的，
 * 模型给的坐标是相对整张合成图的；这里把顶上那条参照字去掉，
 * 换算成相对画面本身的坐标，后面才能接 cropBoxToViewportRect。
 *
 * @param {number[]} box 相对整张合成图的归一化 box
 * @param {{width:number,height:number,stripH:number,picW:number,picH:number}} comp 合成图信息
 */
export function compositeBoxToPictureBox(box, comp) {
  if (!Array.isArray(box) || box.length !== 4 || !comp) return null;
  const picW = Number(comp.picW) || 0;
  const picH = Number(comp.picH) || 0;
  if (!picW || !picH) return null;
  const x1 = (box[0] / 1000) * comp.width;
  const x2 = (box[2] / 1000) * comp.width;
  const y1 = (box[1] / 1000) * comp.height - (Number(comp.stripH) || 0);
  const y2 = (box[3] / 1000) * comp.height - (Number(comp.stripH) || 0);
  return [
    (x1 / picW) * 1000,
    (y1 / picH) * 1000,
    (x2 / picW) * 1000,
    (y2 / picH) * 1000,
  ];
}