/**
 * 内容脚本：DOM 命中测试、合成点击事件、辅助标注叠加层。
 *
 * 注意：这是经典脚本（content script 不支持 ESM），所以不 import 其它模块；
 * 验证组件的选择器与区域由后台通过消息传进来，保证与 src/lib/guard.js 单一来源一致。
 */

(() => {
  if (window.__MMVC_LOADED__) return;
  window.__MMVC_LOADED__ = true;

  const OVERLAY_ID = 'mmvc-overlay-root';
  const PALETTE = ['#ff3b30', '#34c759', '#0a84ff', '#ff9f0a', '#bf5af2', '#ffd60a'];
  const MAX_SCAN_NODES = 6000;
  const TEXT_CANDIDATE_MAX = 24;

  // ---------- 基础工具 ----------

  function viewportInfo() {
    return {
      w: window.innerWidth,
      h: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      // 浏览器窗口在屏幕上的位置与外框尺寸：Python 的 Win32 后端据此换算屏幕坐标
      screenX: window.screenX ?? window.screenLeft ?? 0,
      screenY: window.screenY ?? window.screenTop ?? 0,
      outerW: window.outerWidth || window.innerWidth,
      outerH: window.outerHeight || window.innerHeight,
      innerW: window.innerWidth,
      innerH: window.innerHeight,
    };
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    if (Number(cs.opacity || 1) < 0.05) return false;
    return true;
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  // ---------- 验证组件扫描 ----------

  function scanGuard(selectors) {
    const candidates = [];
    const seen = new Set();
    const list = Array.isArray(selectors) && selectors.length ? selectors : ['[class*="captcha"]'];

    for (const sel of list) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue; // 选择器非法则跳过
      }
      for (const el of nodes) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el)) continue;
        candidates.push({ sel, rect: rectOf(el), text: (el.innerText || '').trim().slice(0, 80) });
      }
    }

    // 页面文案样本（后台据此识别"这是个人机验证页"）
    const textSample = (document.body ? document.body.innerText : '').slice(0, 4000);

    return {
      ok: true,
      candidates,
      textSample,
      challengeText: extractChallengeText(),
      geetest: scanGeetest(),
      slider: scanGeetestSlider(),
      sliderStart: scanGeetestStart(),
      panelOpen: geetestPanelOpen(),
      confirm: scanConfirm(list),
      url: location.href,
    };
  }

  // ---------- 极验的「点此开始验证」按钮（点开才是滑块） ----------

  /**
   * 挑战面板（弹窗/挑战窗口）是不是已经打开了？
   *
   * 弹窗式极验（贝壳/极盾这一支）页面上常驻一个 .geetest_btn_click 入口按钮，
   * 真正的挑战在 .geetest_popup_wrap 弹窗里。
   * 挑战已经开着的时候再点那个入口 = 又发起一次新验证，页面当场报错。
   * 所以这里先把「面板开没开」报给后台，由后台决定要不要点那个入口。
   */
  function geetestPanelOpen() {
    const sels = [
      '.geetest_popup_wrap',
      '.geetest_box',
      '.geetest_window',
      '.geetest_panel',
      '.geetest_slider',
      '.geetest_slide_icon',
    ];
    for (const sel of sels) {
      let el = null;
      try {
        el = document.querySelector(sel);
      } catch {
        continue;
      }
      if (!el || !isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      // 面积太小的多半是占位元素，不算「面板已打开」
      if (r.width >= 40 && r.height >= 40) return true;
    }
    return false;
  }

  /**
   * 极验的第一屏是「Click to verify」，点开之后才换成滑块挑战。
   * 这个按钮的位置要报给后台，让它能先把挑战推进到滑块那一屏。
   */
  function scanGeetestStart() {
    const btn = document.querySelector('.geetest_btn_click');
    if (!btn || !isVisible(btn)) return null;
    // 挑战面板已经开着的时候，这个入口不是「第一屏按钮」，点了等于重开一次验证
    if (geetestPanelOpen()) return null;
    return { rect: rectOf(btn) };
  }

  // ---------- 易盾（Geetest）点选文字：目标词小图 / 画面 / 确定按钮 ----------

  /**
   * 采集易盾「点选文字」挑战的结构
   *
   * 这一类挑战的目标词是画成图片的（防文本抓取），DOM 里读不到字，
   * 但那几张小图在页面上有确切位置，而且 DOM 顺序就是点击顺序：
   *   wordImgs —— 目标词的字形小图（阅 / 喜 / 饼 这种）
   *   picRect  —— 真正要找字的那张画面
   *   confirm  ——「确定」按钮：点完字还得点它，挑战才会提交
   */
  function scanGeetest() {
    const q = (sel) => {
      try { return document.querySelector(sel); } catch { return null; }
    };

    const wordImgs = [];
    const tips = q('.geetest_ques_tips');
    if (tips) {
      const imgs = tips.querySelectorAll('img');
      for (const el of imgs) {
        if (!isVisible(el)) continue;
        const rect = rectOf(el);
        if (rect.width < 6 || rect.height < 6) continue;
        const src = el.currentSrc || el.src || '';
        if (!/^https?:/i.test(src)) continue;
        wordImgs.push({ src, rect });
      }
    }

    const pic = q('.geetest_bg') || q('.geetest_window');
    const submit = q('.geetest_submit');
    const tipsText = (q('.geetest_text_tips')?.innerText || '').trim();

    if (!wordImgs.length && !pic && !submit) return null;

    // 画面本身是一张背景图：把它原来的地址取出来，后台直接取原图，
    // 不用截图里那份（截图是浏览器缩放过的，再放大就糊了）
    let picUrl = '';
    if (pic) {
      try {
        const bi = window.getComputedStyle(pic).backgroundImage || '';
        const m = bi.match(/url\(["']?([^"')]+)["']?\)/);
        if (m && /^https?:/i.test(m[1])) picUrl = m[1];
      } catch { /* 拿不到就用截图 */ }
    }

    return {
      wordImgs,
      picUrl,
      picRect: pic ? rectOf(pic) : null,
      confirm: submit ? rectOf(submit) : null,
      confirmDisabled: submit
        ? /geetest_disable/.test(String(submit.className && submit.className.baseVal !== undefined ? submit.className.baseVal : submit.className || ''))
        : false,
      tipsText: tipsText.slice(0, 120),
    };
  }

  // ---------- 通用「确认 / 确定 / 提交」按钮：操作结束后要点它才会提交 ----------

  // 已知验证组件的确认按钮
  const CONFIRM_SELECTORS = [
    '.geetest_submit',
    '.geetest_commit',
    '[class*="yidun"] [class*="confirm"]',
    '[class*="yidun"] [class*="submit"]',
    '[class*="captcha"] [class*="confirm"]',
    '[class*="captcha"] [class*="submit"]',
    '[class*="verify"] [class*="confirm"]',
    '[class*="verify"] [class*="submit"]',
  ];
  // 按文案认确认按钮：必须整段文字就是这些词，避免把「点击验证」「刷新」之类当成确认
  const CONFIRM_TEXT_RE = /^(确\s*定|确\s*认|提\s*交|完\s*成|验\s*证|ok|submit|confirm|verify|done)$/i;
  const CLICKABLE_SEL = 'button, a, [role="button"], input[type="button"], input[type="submit"], div[class*="btn"], span[class*="btn"], div[class*="button"], span[class*="button"], div[class*="submit"], div[class*="confirm"]';
  // 入口按钮（点了等于重开验证）不能当确认
  const CONFIRM_EXCLUDE_SEL = '.geetest_btn_click, .geetest_refresh, [class*="refresh"], [class*="close"], #' + OVERLAY_ID;

  function classText(el) {
    const c = el && el.className;
    if (!c) return '';
    return String(c.baseVal !== undefined ? c.baseVal : c);
  }

  function isDisabledButton(el) {
    if (!el) return false;
    if (el.disabled) return true;
    if (String(el.getAttribute('aria-disabled') || '') === 'true') return true;
    return /(^|[\s_-])disabled?($|[\s_-])/i.test(classText(el));
  }

  function insideCaptcha(el, selectors) {
    for (const sel of selectors) {
      try {
        if (el.closest(sel)) return true;
      } catch { /* 选择器非法则跳过 */ }
    }
    return false;
  }

  /**
   * 找验证组件里的「确认 / 确定 / 提交」按钮
   *
   * 先按已知选择器找，再按文案在验证组件范围内找（只认组件内部的按钮，
   * 不会去点页面上无关的「确定」）。返回按钮位置与是否处于禁用状态。
   */
  function scanConfirm(selectors) {
    const scope = Array.isArray(selectors) && selectors.length ? selectors : ['[class*="captcha"]'];
    const ok = (el) => {
      if (!el || !isVisible(el)) return false;
      try {
        if (el.closest(CONFIRM_EXCLUDE_SEL)) return false;
      } catch { /* ignore */ }
      const r = el.getBoundingClientRect();
      return r.width >= 8 && r.height >= 8;
    };
    const pack = (el, source) => ({
      rect: rectOf(el),
      disabled: isDisabledButton(el),
      text: (el.innerText || el.value || '').trim().slice(0, 20),
      source,
    });

    for (const sel of CONFIRM_SELECTORS) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (ok(el)) return pack(el, sel);
      }
    }

    let nodes = [];
    try { nodes = document.querySelectorAll(CLICKABLE_SEL); } catch { nodes = []; }
    let count = 0;
    for (const el of nodes) {
      if (++count > MAX_SCAN_NODES) break;
      const text = (el.innerText || el.value || '').trim();
      if (!text || text.length > 12 || !CONFIRM_TEXT_RE.test(text)) continue;
      if (!ok(el) || !insideCaptcha(el, scope)) continue;
      return pack(el, 'text');
    }
    return null;
  }

  // ---------- 极验（Geetest）滑块验证：轨道 / 滑块按钮 / 背景图 / 拼图块 ----------

  /**
   * canvas 版极验（贝壳等站点用的就是这一支）
   *
   * 那一版极验没有 CSS 背景图：背景和拼图块都画在两个 <canvas> 上
   * （.geetest_canvas_bg / .geetest_canvas_slice），
   * 缺口是画在背景画布上的一片暗区。
   *
   * 好在 canvas 允许直接读像素（没被跨域污染），所以把两张画布
   * 各自导成 data: URL 交给后台：后台会按 alpha 把拼图块裁出来再匹配。
   */
  function canvasSliderAssets(bgCanvas, sliceCanvas) {
    try {
      return {
        bgUrl: bgCanvas.toDataURL('image/png'),
        pieceUrl: sliceCanvas.toDataURL('image/png'),
      };
    } catch {
      // canvas 被跨域图污染过就导不出来：这一支认不出来
      return null;
    }
  }

  /**
   * 采集滑块验证的结构
   *
   * 极验 v4（static.geetest.com/v4，结构实测自 2026-12 的官方 Demo）：
   *   .geetest_window    画面区（301×201）
   *   .geetest_bg        背景图（CSS background-image；缺口是画在上面的暗色拼图槽）
   *   .geetest_slice     拼图块（80×80，初始压在画面左下角）
   *   .geetest_slice_bg  拼图块贴图（只有拼图形状那部分不透明）
   *   .geetest_track     轨道（301×18）
   *   .geetest_btn       可拖动的滑块按钮（81×50）
   *
   * 极验 v3（老版本，canvas 版，贝壳登录页就是这一支）：
   *   .geetest_window / .geetest_canvas_bg / .geetest_canvas_slice
   *   .geetest_slider（轨道）/ .geetest_slider_button（可拖的按钮）
   *   背景和拼图块都在 canvas 上，见 canvasSliderAssets()。
   *
   * 极验 v3 还有一种形态：缺口是独立元素 .geetest_ques_gap，位置直接能读，
   * 不用做图像匹配；这一支也一并兼容。
   *
   * 点选文字那一类挑战里没有 track / btn，这里会返回 null。
   */
  function scanGeetestSlider() {
    const q = (sel) => {
      try { return document.querySelector(sel); } catch { return null; }
    };
    const bgUrlOf = (el) => {
      if (!el) return '';
      try {
        const bi = window.getComputedStyle(el).backgroundImage || '';
        const m = bi.match(/url\(["']?([^"')]+)["']?\)/);
        return m && /^https?:/i.test(m[1]) ? m[1] : '';
      } catch { return ''; }
    };

    const win = q('.geetest_window');
    const bg = q('.geetest_bg');
    const piece = q('.geetest_slice') || q('.geetest_ques_btn');
    const pieceBg = q('.geetest_slice_bg') || piece;
    const track = q('.geetest_track') || q('.geetest_slider');
    const button = q('.geetest_btn') || q('.geetest_slider_button') || q('.geetest_slider_icon');
    const gap = q('.geetest_ques_gap');

    const gapVisible = gap && isVisible(gap) ? gap : null;
    let bgUrl = bgUrlOf(bg);
    let pieceUrl = bgUrlOf(pieceBg);
    let kind = 'geetest-slide';

    // canvas 版：背景图和拼图块都拿不到 CSS 地址，改从画布上取
    const bgCanvas = q('.geetest_canvas_bg');
    const sliceCanvas = q('.geetest_canvas_slice');
    if ((!bgUrl || !pieceUrl) && bgCanvas && sliceCanvas && isVisible(bgCanvas)) {
      const assets = canvasSliderAssets(bgCanvas, sliceCanvas);
      if (assets) {
        bgUrl = assets.bgUrl;
        pieceUrl = assets.pieceUrl;
        kind = 'geetest-canvas';
      }
    }

    // 不是滑块：背景图都没有，也没有独立的缺口元素
    if (!bgUrl && !gapVisible) return null;
    // 轨道和按钮都看不见 → 组件还没展开（极验会把旧结构留在 DOM 里但隐藏）
    if (!isVisible(track) && !isVisible(button)) return null;

    const winRect = win ? rectOf(win) : null;
    return {
      kind,
      windowRect: winRect,
      trackRect: track ? rectOf(track) : null,
      buttonRect: button ? rectOf(button) : null,
      pieceRect: piece ? rectOf(piece) : null,
      bgUrl,
      pieceUrl,
      // v3：缺口位置直接可读
      gapRect: gapVisible ? rectOf(gapVisible) : null,
      displayWidth: winRect ? winRect.width : 0,
      titleText: (q('.geetest_title')?.innerText || '').trim().slice(0, 80),
    };
  }

  // ---------- 题干提取（"请点击【小微企业】"） ----------

  const CHALLENGE_RE = /(请[^，。\s]{0,8}(依次)?点击|按顺序点击|依次点击|请点击|点击下图|点击图中的)/;

  /**
   * 找出页面上"要求按顺序点某样东西"的那句话。
   * 带【…】的优先（信息最全），否则取最短的一条。
   */
  function extractChallengeText() {
    let best = '';
    let bestWithBracket = '';
    let nodes;
    try {
      nodes = document.querySelectorAll('body *');
    } catch {
      return '';
    }
    let count = 0;
    for (const el of nodes) {
      if (count++ > 3000) break;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
      const text = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length > 60) continue;
      if (!CHALLENGE_RE.test(text)) continue;
      if (/[【\[]/.test(text)) {
        if (!bestWithBracket || text.length < bestWithBracket.length) bestWithBracket = text;
      }
      if (!best || text.length < best.length) best = text;
    }
    return bestWithBracket || best;
  }

  // ---------- 页面文字候选（第三档：按顺序点击下方文字） ----------

  function isInteractive(el) {
    const tag = el.tagName;
    if (tag === 'A' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'SUMMARY') return true;
    const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (role && ['button', 'tab', 'link', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].includes(role)) return true;
    if (el.hasAttribute && el.hasAttribute('onclick')) return true;
    if (typeof el.tabIndex === 'number' && el.tabIndex >= 0) return true;
    try {
      if (window.getComputedStyle(el).cursor === 'pointer') return true;
    } catch { /* 忽略 */ }
    return false;
  }

  /** 元素中心点是否落在某个验证组件区域内 */
  function insideAny(regions, rect) {
    if (!Array.isArray(regions) || !regions.length) return false;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const pad = 8;
    return regions.some((r) => {
      const rr = (r && r.rect) || r;
      if (!rr) return false;
      return cx >= rr.x - pad && cx <= rr.x + rr.width + pad && cy >= rr.y - pad && cy <= rr.y + rr.height + pad;
    });
  }

  /** 阅读顺序：先按行分组，行内从左到右 */
  function sortReadingOrder(list) {
    const items = list
      .slice()
      .sort((a, b) => a.rect.y + a.rect.height / 2 - (b.rect.y + b.rect.height / 2));
    const rows = [];
    for (const it of items) {
      const cy = it.rect.y + it.rect.height / 2;
      let row = null;
      for (const r of rows) {
        if (Math.abs(r.cy - cy) <= 10) {
          row = r;
          break;
        }
      }
      if (row) {
        row.items.push(it);
        row.cy = (row.cy * (row.items.length - 1) + cy) / row.items.length;
      } else {
        rows.push({ cy, items: [it] });
      }
    }
    const out = [];
    for (const r of rows) {
      r.items.sort((a, b) => a.rect.x - b.rect.x);
      out.push(...r.items);
    }
    return out;
  }

  /**
   * 采集页面上的短文字元素候选（元素级文字，不是图片里的像素）
   * @param {Array} regions 验证组件区域（后台算好传进来），落在区域内的元素会被标 inChallenge
   */
  function collectTextCandidates(regions) {
    const out = [];
    const seen = new Set();
    let nodes;
    try {
      nodes = document.querySelectorAll('body *');
    } catch {
      return [];
    }
    let count = 0;
    for (const el of nodes) {
      if (count++ > MAX_SCAN_NODES) break;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') continue;

      const text = (el.innerText || '').trim().replace(/\s+/g, ' ');
      if (!text || text.length > TEXT_CANDIDATE_MAX) continue;

      // 只取叶子文字：子元素里没有实质文字，否则父元素会被重复收进来
      let childHasText = false;
      for (const c of el.children) {
        if ((c.innerText || '').trim()) {
          childHasText = true;
          break;
        }
      }
      if (childHasText) continue;

      if (!isVisible(el)) continue;
      const rect = rectOf(el);
      if (rect.width < 4 || rect.height < 4) continue;

      const inChallenge = insideAny(regions, rect);
      const interactive = isInteractive(el);
      if (!interactive && !inChallenge) continue;

      const key = `${text}@${Math.round(rect.x)},${Math.round(rect.y)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({ text, rect, interactive, inChallenge });
    }
    return sortReadingOrder(out);
  }

  // ---------- 合成点击 ----------

  function buildEvent(type, x, y, Ctor) {
    const ev = new Ctor(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: window.screenX + x,
      screenY: window.screenY + y,
      button: 0,
      buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0,
      detail: 1,
    });
    return ev;
  }

  function clickAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return { ok: false, error: '该坐标没有命中任何元素' };

    const PointerEventCtor = window.PointerEvent || MouseEvent;
    const MouseEventCtor = MouseEvent;

    const seq = [
      [PointerEventCtor, 'pointerover'],
      [PointerEventCtor, 'pointerenter'],
      [MouseEventCtor, 'mouseover'],
      [MouseEventCtor, 'mouseenter'],
      [PointerEventCtor, 'pointermove'],
      [MouseEventCtor, 'mousemove'],
      [PointerEventCtor, 'pointerdown'],
      [MouseEventCtor, 'mousedown'],
      [PointerEventCtor, 'pointerup'],
      [MouseEventCtor, 'mouseup'],
      [MouseEventCtor, 'click'],
    ];

    for (const [Ctor, type] of seq) {
      const ev = buildEvent(type, x, y, Ctor);
      if (type === 'mouseenter' || type === 'pointerenter') ev.bubbles = false;
      el.dispatchEvent(ev);
    }

    // 有些组件只认原生 .click()
    if (typeof el.click === 'function' && el.tagName !== 'SVG') {
      try {
        el.click();
      } catch { /* 忽略 */ }
    }

    return {
      ok: true,
      hit: {
        tag: el.tagName,
        id: el.id || '',
        cls: (el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '')
          .toString()
          .slice(0, 80),
        text: (el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 60),
      },
    };
  }

  /**
   * 页面内合成一次拖动（按下 → 移动 → 抬起）
   *
   * 极验这类组件会检查事件是不是真人产生的（isTrusted），
   * 合成事件多半不被认；这条路的用处是应付那些没做这层检查的普通滑块，
   * 以及桥接服务没起来时至少把位移做出来。
   */
  function dragAt(x1, y1, x2, y2, steps = 20) {
    const el = document.elementFromPoint(x1, y1);
    if (!el) return { ok: false, error: '起点没有命中任何元素' };

    const PointerEventCtor = window.PointerEvent || MouseEvent;
    const fire = (type, x, y, target, buttons) => {
      const ev = new PointerEventCtor(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: x,
        clientY: y,
        screenX: window.screenX + x,
        screenY: window.screenY + y,
        button: 0,
        buttons,
        detail: 1,
      });
      target.dispatchEvent(ev);
    };

    fire('pointerdown', x1, y1, el, 1);
    fire('mousedown', x1, y1, el, 1);
    for (let i = 1; i <= steps; i++) {
      const r = i / steps;
      const x = x1 + (x2 - x1) * r;
      const y = y1 + (y2 - y1) * r;
      fire('pointermove', x, y, document, 1);
      fire('mousemove', x, y, document, 1);
    }
    fire('pointerup', x2, y2, document, 0);
    fire('mouseup', x2, y2, document, 0);
    return { ok: true, from: { x: x1, y: y1 }, to: { x: x2, y: y2 } };
  }

  // ---------- 辅助标注叠加层 ----------

  function clearOverlay() {
    const el = document.getElementById(OVERLAY_ID);
    if (el) el.remove();
  }

  function renderOverlay(payload) {
    clearOverlay();
    const { targets = [], title = 'cinData 人机验证', note = '' } = payload || {};

    const root = document.createElement('div');
    root.id = OVERLAY_ID;
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';

    targets.forEach((t, i) => {
      const color = PALETTE[i % PALETTE.length];
      const box = document.createElement('div');
      box.style.cssText = [
        'position:fixed',
        `left:${Math.round(t.rect.x)}px`,
        `top:${Math.round(t.rect.y)}px`,
        `width:${Math.round(t.rect.width)}px`,
        `height:${Math.round(t.rect.height)}px`,
        `border:2px solid ${color}`,
        'border-radius:4px',
        'box-shadow:0 0 0 2px rgba(255,255,255,.65), 0 0 14px rgba(0,0,0,.35)',
        'box-sizing:border-box',
      ].join(';');

      const badge = document.createElement('div');
      badge.textContent = String(t.index ?? i + 1);
      badge.style.cssText = [
        'position:absolute',
        'top:-12px',
        'left:-12px',
        `background:${color}`,
        'color:#fff',
        'font:bold 13px/20px system-ui,sans-serif',
        'width:22px',
        'height:22px',
        'border-radius:50%',
        'text-align:center',
        'box-shadow:0 1px 4px rgba(0,0,0,.4)',
      ].join(';');
      box.appendChild(badge);
      root.appendChild(box);
    });

    // 坐标与标签一律显示在扩展弹窗里；网页上只留编号框。

    document.documentElement.appendChild(root);

    // 页面滚动后标注会失效，给出提示
    let scrollTimer = null;
    const onScroll = () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        if (!document.getElementById(OVERLAY_ID)) return;
        const w = document.querySelector('#' + OVERLAY_ID + ' .mmvc-stale');
        if (!w) {
          const stale = document.createElement('div');
          stale.className = 'mmvc-stale';
          stale.textContent = '页面已滚动，标注位置可能失效——按 Esc 清除后重新定位';
          stale.style.cssText =
            'position:fixed;left:50%;top:12px;transform:translateX(-50%);background:rgba(255,159,10,.95);color:#111;padding:6px 12px;border-radius:8px;font:12px/1.5 system-ui,sans-serif;';
          root.appendChild(stale);
        }
      }, 200);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return { ok: true, count: targets.length };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') clearOverlay();
  });

  // debug/test hook: expose internals for console + automation
  window.__MMVC__ = { scanGuard, clickAt, dragAt, renderOverlay, clearOverlay, viewportInfo, collectTextCandidates, extractChallengeText, scanGeetestSlider, scanConfirm };

  // ---------- 消息路由 ----------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const type = msg?.type;
    if (type === 'PING') {
      sendResponse({ ok: true, viewport: viewportInfo(), url: location.href });
      return false;
    }
    if (type === 'SCAN_GUARD') {
      sendResponse(scanGuard(msg.selectors));
      return false;
    }
    if (type === 'SCAN_CONFIRM') {
      sendResponse({ ok: true, confirm: scanConfirm(msg.selectors) });
      return false;
    }
    if (type === 'SCAN_TEXT_TARGETS') {
      sendResponse({ ok: true, candidates: collectTextCandidates(msg.regions || []) });
      return false;
    }
    if (type === 'CLICK') {
      sendResponse(clickAt(msg.x, msg.y));
      return false;
    }
    if (type === 'DRAG') {
      sendResponse(dragAt(msg.from.x, msg.from.y, msg.to.x, msg.to.y, msg.steps || 20));
      return false;
    }
    if (type === 'OVERLAY') {
      sendResponse(renderOverlay(msg));
      return false;
    }
    if (type === 'CLEAR_OVERLAY') {
      clearOverlay();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();