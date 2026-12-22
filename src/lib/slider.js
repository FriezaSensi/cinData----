/**
 * 滑块验证（极验 slide / 拼图拖动）：找缺口、算拖动距离。
 *
 * 纯函数模块，浏览器与 Node 测试共用。
 *
 * 原理（实测自极验 v4，2026-12）：
 *   · 背景图 bg/xxx.png（300×200）是整张画面，缺口是**画在画面上的拼图形状暗区**；
 *   · 拼图块 slice/xxx.png（80×80）是那块拼图，透明的地方就是拼图形状；
 *   · 缺口和拼图块**形状完全一样**，只是明暗不同；
 *   · 所以拿拼图块的**轮廓**去背景图的**边缘图**上匹配，峰值就是拼图块该摆的位置。
 *
 * 为什么不用「找暗区」：
 *   画面偏亮时（浅色 3D 场景）暗区好找，画面偏暗时（深色电路板）暗区跟背景几乎一样，
 *   两种都试过，边缘轮廓是唯一两种画面都稳的信号。
 *
 * 实测两张真图，误差都在 ±1 像素（极验的容差是 ±5 像素）。
 */

/** 匹配得分低于这个值，认为没找到缺口（实测真图在 30~55，凑齐位置一般在 0 附近） */
export const SLIDER_MIN_SCORE = 8;

/** 从 CSS background-image 串里取出图片地址 */
export function cssBackgroundUrl(value) {
  const m = String(value || '').match(/url\(["']?([^"')]+)["']?\)/);
  return m ? m[1] : '';
}

/** 灰度亮度（Rec.601） */
function lumaOf(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * 图片像素 → 灰度数组
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 * @returns {Float32Array}
 */
export function toLuma(img) {
  const w = img?.width || 0;
  const h = img?.height || 0;
  const data = img?.data;
  const out = new Float32Array(w * h);
  if (!data) return out;
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    out[i] = lumaOf(data[p], data[p + 1], data[p + 2]);
  }
  return out;
}

/**
 * 梯度幅值图（简化 Sobel）
 *
 * 拼图槽的轮廓是一圈很利落的边，梯度图上就是一圈亮点；
 * 拼图块轮廓套上去，亮边重合的地方就是答案。
 */
export function edgeMap(img) {
  const w = img?.width || 0;
  const h = img?.height || 0;
  const L = toLuma(img);
  const G = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = L[y * w + x + 1] - L[y * w + x - 1];
      const gy = L[(y + 1) * w + x] - L[(y - 1) * w + x];
      G[y * w + x] = Math.sqrt(gx * gx + gy * gy);
    }
  }
  return { width: w, height: h, data: G };
}

/**
 * 从拼图块的 alpha 通道取形状掩膜
 * @param {{width:number,height:number,data:Uint8ClampedArray}} pieceImg
 * @returns {{mask:Uint8Array,width:number,height:number,area:number,bbox:object|null}}
 */
export function buildMask(pieceImg, { alphaMin = 128 } = {}) {
  const w = pieceImg?.width || 0;
  const h = pieceImg?.height || 0;
  const data = pieceImg?.data;
  const mask = new Uint8Array(w * h);
  let area = 0;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  if (data) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] >= alphaMin) {
          mask[y * w + x] = 1;
          area++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
  }
  return {
    mask,
    width: w,
    height: h,
    area,
    bbox: area ? { minX, minY, maxX, maxY } : null,
  };
}

/**
 * 掩膜的轮廓像素（挨着非掩膜的那些像素）
 * @returns {Array<[number,number]>} [x, y] 列表
 */
export function maskBoundary(maskObj) {
  const { mask, width: w, height: h } = maskObj || {};
  const out = [];
  if (!mask) return out;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      const left = x > 0 && mask[y * w + x - 1];
      const right = x < w - 1 && mask[y * w + x + 1];
      const up = y > 0 && mask[(y - 1) * w + x];
      const down = y < h - 1 && mask[(y + 1) * w + x];
      if (!left || !right || !up || !down) out.push([x, y]);
    }
  }
  return out;
}

/**
 * 按 alpha 把图片里的形状裁出来
 *
 * canvas 版极验（贝壳那一支）：拼图块画在一张和背景一样大的画布上，
 * 贴图四周是透明的。匹配时必须先把拼图块裁成它自己的大小——
 * 否则拼图块和背景一样大，横向就没有可以搜索的位移空间了。
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} img
 * @param {{alphaMin?:number}} opts
 * @returns {{img:{width:number,height:number,data:Uint8ClampedArray}, box:object}|null}
 */
export function cropToAlphaBox(img, { alphaMin = 128 } = {}) {
  const w = img?.width || 0;
  const h = img?.height || 0;
  const data = img?.data;
  if (!w || !h || !data) return null;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] >= alphaMin) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const src = ((y + minY) * w + minX) * 4;
    out.set(data.subarray(src, src + cw * 4), y * cw * 4);
  }
  return {
    img: { width: cw, height: ch, data: out },
    box: { minX, minY, maxX, maxY },
  };
}

/**
 * 某个偏移上的匹配分
 *
 *   分 = 轮廓处的平均边缘强度 − 整块 80×80 范围的平均边缘强度
 *
 * 对齐时拼图槽那圈边正好压在轮廓上，前者高、后者一般，分数就冲上去。
 */
function matchScore(G, W, bnd, pw, ph, dx, dy, bndStep, boxStep) {
  let bs = 0;
  let bn = 0;
  for (let i = 0; i < bnd.length; i += bndStep) {
    const p = bnd[i];
    bs += G[(dy + p[1]) * W + dx + p[0]];
    bn++;
  }
  if (!bn) return 0;
  let all = 0;
  let an = 0;
  for (let y = 0; y < ph; y += boxStep) {
    for (let x = 0; x < pw; x += boxStep) {
      all += G[(dy + y) * W + dx + x];
      an++;
    }
  }
  return bs / bn - all / an;
}

/**
 * 在背景图里找缺口
 *
 * 两步走：
 *   1) 粗定位——在稀疏的候选位置上扫一遍，先圈出几个可能的区域；
 *   2) 精定位——在这些区域附近用全分辨率再扫一遍，取最高分。
 *
 * @param {{width:number,height:number,data:Uint8ClampedArray}} bgImg 背景图
 * @param {{width:number,height:number,data:Uint8ClampedArray}} pieceImg 拼图块
 * @returns {{dx:number,dy:number,score:number}|null}
 */
export function findGapOffset(bgImg, pieceImg, opts = {}) {
  const W = bgImg?.width || 0;
  const H = bgImg?.height || 0;
  if (!W || !H) return null;

  const piece = buildMask(pieceImg);
  if (!piece.area) return null;
  const pw = piece.width;
  const ph = piece.height;
  if (pw > W || ph > H) return null;

  const bnd = maskBoundary(piece);
  if (!bnd.length) return null;

  const G = edgeMap(bgImg);
  const gw = G.data;

  // 1) 粗定位：候选位置按 3 像素跳，轮廓像素也按 3 个取 1 个
  const step = opts.step ?? 3;
  const coarse = [];
  for (let dy = 0; dy <= H - ph; dy += step) {
    for (let dx = 0; dx <= W - pw; dx += step) {
      coarse.push([dx, dy, matchScore(gw, W, bnd, pw, ph, dx, dy, 3, 4)]);
    }
  }
  if (!coarse.length) return null;
  coarse.sort((a, b) => b[2] - a[2]);

  // 2) 精定位：粗定位前几名各展开一圈，全分辨率再扫
  const win = opts.window ?? 8;
  const top = coarse.slice(0, opts.candidates ?? 4);
  let best = null;
  for (const [cx, cy] of top) {
    const x0 = Math.max(0, cx - win);
    const x1 = Math.min(W - pw, cx + win);
    const y0 = Math.max(0, cy - win);
    const y1 = Math.min(H - ph, cy + win);
    for (let dy = y0; dy <= y1; dy++) {
      for (let dx = x0; dx <= x1; dx++) {
        const sc = matchScore(gw, W, bnd, pw, ph, dx, dy, 1, 1);
        if (!best || sc > best.score) best = { dx, dy, score: sc };
      }
    }
  }
  if (!best) return null;
  return { dx: best.dx, dy: best.dy, score: Math.round(best.score * 100) / 100 };
}

/**
 * 缺口横坐标 → 要拖动的距离（页面 CSS 像素）
 *
 * 拼图块初始压在画面左边，所以拖动距离就是缺口在背景图里的横坐标
 * （乘上「背景原图 → 页面显示」的缩放）。
 *
 * @param {number} dx 缺口横坐标（背景原图像素）
 * @param {object} o
 * @param {number} o.scale 显示缩放（页面宽度 ÷ 原图宽度）
 * @param {number} o.maxTravel 滑块最大行程（轨道宽 − 按钮宽）
 * @returns {number} 拖动距离（CSS 像素）
 */
export function dragDistanceFor(dx, { scale = 1, maxTravel = Infinity, minTravel = 0 } = {}) {
  const raw = (Number(dx) || 0) * (Number(scale) || 1);
  return Math.round(Math.max(minTravel, Math.min(maxTravel, raw)) * 100) / 100;
}

/**
 * 显示缩放：页面上的显示宽度 ÷ 原图宽度
 */
export function displayScale(displayWidth, naturalWidth) {
  const d = Number(displayWidth) || 0;
  const n = Number(naturalWidth) || 0;
  if (!d || !n) return 1;
  return d / n;
}

/**
 * 要不要去点极验第一屏的「点击按钮开始验证」？
 *
 * 弹窗式极验（贝壳/极盾这一支）页面上常驻一个 .geetest_btn_click 入口按钮，
 * 真正的挑战在 .geetest_popup_wrap 弹窗里。
 * 挑战已经弹出来的时候再去点那个入口 = 又发起一次新验证，
 * 页面当场弹「验证失败 请重新尝试」，之前一次白点就是这么来的。
 * 所以只有「挑战面板还没打开」时，那个入口才是该点的那一个。
 *
 * @param {object} o
 * @param {boolean} o.sliderFound 页面上已经找得到滑块组件
 * @param {object|null} o.startButton 扫到的「点击按钮开始验证」入口
 * @param {boolean} o.panelOpen 挑战面板（弹窗/挑战窗口）已经可见
 * @param {boolean} o.sliderAllowed 题型允许走滑块这条路
 * @param {boolean} o.autoClickVerify 代点模式开着
 */
export function shouldOpenGeetestChallenge({
  sliderFound = false,
  startButton = null,
  panelOpen = false,
  sliderAllowed = false,
  autoClickVerify = false,
} = {}) {
  if (!autoClickVerify) return false;   // 代点模式关着 → 不代点
  if (!sliderAllowed) return false;     // 用户明确选了点击类题型 → 别抢
  if (sliderFound) return false;        // 滑块已经在页面上 → 不用再点开始
  if (!startButton) return false;       // 没扫到入口按钮 → 没得点
  if (panelOpen) return false;          // 挑战面板开着 → 再点入口 = 重新发起一次验证
  return true;
}
