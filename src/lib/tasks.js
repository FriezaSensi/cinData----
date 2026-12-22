/**
 * 操作题型：决定「怎么定位目标」。
 *
 * 与 src/lib/bridge.js 里的「操作方式」（谁来执行）是两个正交维度：
 *   题型档 —— 找目标的方式（视觉定位 / DOM 优先 + 视觉回落 / 滑块缺口）
 *   通道档 —— 找到之后由谁按下鼠标（页面内合成 / Python·Win32 / Python·CDP / 拖动）
 *
 *   第一档 按顺序点击图形     —— 视觉：在图片里按序找图形（图标、图块、符号）
 *   第二档 按顺序点击文字     —— 视觉：在图片里按序找文字（逐字给出坐标）
 *   第三档 按顺序点击下方文字 —— DOM 优先：先取页面下方的真实文字元素，取不到再回落视觉
 *   滑块档 滑块验证           —— 不找目标：算出拼图缺口，把滑块拖过去（不走模型）
 *
 * 纯函数模块，浏览器与 Node 测试共用。
 */

/** 三档题型 */
export const TASK_MODES = [
  {
    id: 'shapes-in-order',
    label: '按顺序点击图形',
    hint: '在图片里按顺序点选指定图形（图标、图块、符号）',
    strategy: 'vision',
    instructionPrefix: '按顺序点击图形',
    guidance:
      'The targets are GRAPHICS (icons, symbols, objects, pictograms) drawn inside the main challenge picture. ' +
      'Matched graphics inside the picture may differ in color, rotation, tilt, or line-art vs filled style from the prompt icons. ' +
      'Locate each matching graphic ONLY inside the main picture area (never box the reference icons in the prompt header/footer), ' +
      'outputting exactly ONE tight box per item in the exact requested order, centered on the visible strokes of that single graphic.',
  },
  {
    id: 'text-in-order',
    label: '按顺序点击文字',
    hint: '在图片里按顺序点选文字（逐字给出坐标）',
    strategy: 'vision',
    instructionPrefix: '按顺序点击文字',
    guidance:
      'The targets are single TEXT CHARACTERS drawn inside the main challenge picture. ' +
      'Characters in the picture may be rotated, skewed, hollow/outlined, or rendered in artistic fonts among distractor characters. ' +
      'Output ONE tight box per individual character in the exact requested order (index 1, 2, ...), centered strictly on that single character, never the whole word, line, or prompt bar.',
  },
  {
    id: 'text-below-in-order',
    label: '按顺序点击下方文字',
    hint: '优先点页面下方的真实文字元素；取不到再按视觉定位图片内文字',
    strategy: 'dom-first',
    instructionPrefix: '按顺序点击下方文字',
    guidance:
      'First check if clickable text tiles/buttons are shown BELOW the main picture as separate UI elements (read left-to-right, top-to-bottom). ' +
      'If so, output one tight box around each requested tile/character in exact order. ' +
      'If no separate text elements exist below the picture, locate each requested character tightly inside the picture in exact order.',
  },
];

export const DEFAULT_TASK_MODE = 'shapes-in-order';

/** 题型「自动」：按页面上的提示词自己挑一档（弹窗里的「要操作什么 → 自动」） */
export const AUTO_TASK_MODE = 'auto';

/**
 * 滑块档：唯一一个「不找目标」的题型
 *
 * 前面三档都是「在画面里找目标 → 点一下」，这一档是「算出缺口在哪 → 拖过去」，
 * 整条路上没有模型的位置（缺口靠图像匹配算，见 src/lib/slider.js）。
 * 所以它单独定义，不混进 TASK_MODES 那一组视觉题型里。
 */
export const SLIDER_TASK_MODE = 'slider';

export const SLIDER_MODE = {
  id: SLIDER_TASK_MODE,
  label: '滑块验证',
  hint: '找拼图缺口，把滑块拖过去',
  strategy: 'slider',
  instructionPrefix: '滑块验证',
  guidance: '', // 这一档不调模型，没有给模型看的提示词
};

/** 下拉里能选的全部题型（视觉三档 + 滑块档）；「自动」由界面单独插在最前面 */
export const TASK_MODE_OPTIONS = [...TASK_MODES, SLIDER_MODE];

/**
 * 按页面提示词自动匹配题型
 *
 * 页面提示词大致两类：
 *   · 图形题：点图标 / 图形 / 图案 / 物体
 *   · 文字题：点文字 / 汉字 / 字符 / 按语序；字往往就画在图里
 * 「依次点击下图」「按语序依次点击」都归到「图片内文字」这一档——
 * 那类挑战的目标是画在画面上的字，逐字给坐标才对。
 *
 * 滑块题（滑动 / 拖动 / 滑到缺口）归到「滑块验证」这一档——
 * 那一类根本不找目标，要的是把滑块拖到缺口上。
 *
 * 挑不出来就回默认档；后台还有「换个题型再试一次」的兜底。
 */
export function pickTaskModeForChallenge(text) {
  const s = String(text || '');
  if (!s.trim()) return DEFAULT_TASK_MODE;
  if (/(滑动|滑块|向右滑|拖动滑块|拖到缺口|滑过|puzzle|slide|drag\s+(the\s+)?(slider|to))/i.test(s)) {
    return SLIDER_TASK_MODE;
  }
  if (/(图形|图案|图标|标志|物体|物件|轮廓)/.test(s)) return 'shapes-in-order';
  if (/(下方|下面|以下)[^，。！？]{0,4}(文字|文本|汉字|字符)/.test(s)) return 'text-below-in-order';
  if (/(文字|文本|汉字|字符|字|语序|词语|句子|下图|图中|图片里|画面里)/.test(s)) return 'text-in-order';
  return DEFAULT_TASK_MODE;
}

/** 归一化题型取值（滑块档也在内） */
export function normalizeTaskMode(value) {
  if (TASK_MODE_OPTIONS.some((m) => m.id === value)) return value;
  return DEFAULT_TASK_MODE;
}

/** 取题型定义 */
export function getTaskMode(value) {
  const id = normalizeTaskMode(value);
  return TASK_MODE_OPTIONS.find((m) => m.id === id) || TASK_MODE_OPTIONS[0];
}

/**
 * 视觉定位没认出目标时换一档题型再试（图形 ↔ 文字）
 *
 * 用户选的题型可能和当前挑战对不上（挑战是文字题、题型选了图形），
 * 按原题型跑一遍多半返回空数组；换一档再跑就有机会拿到落点。
 */
export function siblingTaskMode(value) {
  const id = normalizeTaskMode(value);
  if (id === SLIDER_TASK_MODE) return SLIDER_TASK_MODE; // 滑块档没有「另一档」
  if (id === 'shapes-in-order') return 'text-in-order';
  if (id === 'text-in-order') return 'shapes-in-order';
  return 'text-in-order';
}

// ---------- 文本清洗与序列匹配 ----------

/** 需要忽略的标点与空白（题干常带【】《》等包裹符） */
const NOISE = new Set([
  ' ', '\t', '\n', '\r', '\u3000', '\u00a0',
  '【', '】', '[', ']', '（', '）', '(', ')',
  '《', '》', '〈', '〉', '「', '」', '『', '』',
  '"', '"', "'", "'", '‘', '’',
  '，', ',', '。', '.', '、', ';', '；', ':', '：',
  '!', '！', '?', '？', '~', '～', '-', '_', '/', '\\', '|', '*', '#',
  '　',
]);

/** 去掉空白与标点，只留可比较的字符 */
export function stripNoise(text) {
  if (!text) return '';
  let out = '';
  for (const ch of String(text)) {
    if (!NOISE.has(ch)) out += ch;
  }
  return out;
}

/**
 * 题干里出现这些说法，讲的是"点按钮开始验证"这类流程话，不是要找的目标
 */
const NON_TARGET_RE = /(开始验证|去验证|立即验证|点击按钮|点击开始|滑动验证|向右滑|拖动滑块|完成验证)/;

/**
 * 题干里的套话 / 操作提示（"请在下图依次点击，看不清可刷新"里的后半句），
 * 抽出来也不是目标名——这种情况说明目标只存在于图片里，要交给模型去读图。
 */
const BOILERPLATE_RE = /(看不清|可刷新|刷新|重新加载|重试|否则|如果|错误|失效|已过期|看不清可刷新)/;

/**
 * 太泛的词：抠出来也没用（"请点击图中的内容"里的"内容"）
 */
const GENERIC_TARGETS = new Set([
  '内容', '目标', '目标物', '文字', '文字内容', '汉字', '字符', '图片', '图像', '图形', '符号', '图标',
  '物体', '东西', '区域', '位置', '下方', '上方', '下面', '上面', '图中', '下图', '上图中', '依次', '顺序',
  '全部', '所有', '匹配', '指定', '如下', '所示', '相同的', '不一样的', '任意',
]);

/** 候选里出现这些词，说明它是一句描述而不是目标名 */
const NOT_A_NAME_RE = /(找出|选择|所有|全部|一个|任意|任何|指定|如下|所示|对应|包含|带有|相同|不同)/;

/** 无括号题干的宾语位置 */
const CHALLENGE_TAIL_RES = [
  /(?:图片?|图框|画面)中(?:的|里的|里面|内的)?[：:\s]*(.+)$/,
  /(?:依次|顺序)?点击(?:下方|下面|下图|图中|图片中|下图中)?(?:的|里的|中)?[：:\s]*(.+)$/,
];

/** 把抽出来的宾语洗成目标词 */
function cleanTarget(raw) {
  let s = String(raw || '');
  // 结构词之后都是描述，不是目标：例如"出现的文字"
  s = s.split(/出现|文字|图片|图框|画面|下方|下面|上面|图中|里面|里的|中的/)[0];
  s = s.replace(/^[的了把和与或及]+/, '').replace(/[的了把和与或及]+$/, '');
  return stripNoise(s);
}

/** 从题干句式里剥出宾语 */
function extractTail(text, allowBare) {
  for (const re of CHALLENGE_TAIL_RES) {
    const m = String(text).match(re);
    if (!m) continue;
    const v = cleanTarget(m[1]);
    if (!v || v.length > 12) continue;
    if (GENERIC_TARGETS.has(v) || NOT_A_NAME_RE.test(v) || BOILERPLATE_RE.test(v)) continue;
    return v;
  }
  // 冒号后面直接就是目标："点击下图中的文字：小微企业"
  if (allowBare) {
    const v = cleanTarget(text);
    if (
      v &&
      v.length <= 12 &&
      !GENERIC_TARGETS.has(v) &&
      !NOT_A_NAME_RE.test(v) &&
      !BOILERPLATE_RE.test(v) &&
      !/点击|验证|滑动|拖动/.test(v)
    ) {
      return v;
    }
  }
  return '';
}

/**
 * 从题干里抠出目标串
 *
 * 优先认【…】/[] 包裹的内容（信息最全）；
 * 没有包裹时，按「请依次点击图中的汽车」这类句式剥出宾语；
 * 「点击按钮开始验证」「看不清可刷新」这类流程话/套话不算目标——
 * 返回空串，让调用方退回「让模型读图」的路子。
 */
export function extractTargetFromChallenge(text) {
  if (!text) return '';
  const s = String(text).trim();
  if (!s) return '';

  // 1) 带【】/[] 的最明确，优先
  const m = s.match(/[【\[]([^】\]]{1,24})[】\]]/);
  if (m) {
    const v = stripNoise(m[1]);
    return v && !GENERIC_TARGETS.has(v) && !BOILERPLATE_RE.test(v) ? v : '';
  }

  // 2) 启动/滑块类话术不是目标
  if (NON_TARGET_RE.test(s)) return '';

  // 3) 冒号后面通常就是目标
  const segs = s.split(/[：:]/);
  const tail = segs.length > 1 ? String(segs[segs.length - 1] || '').trim() : '';
  if (tail) {
    const v = extractTail(tail, true);
    if (v) return v;
  }

  // 4) 从句式里剥宾语
  return extractTail(s, false);
}

/**
 * 解析这次要标注的目标
 *
 * 优先级：本次指令 → 页面题干 → 设置页「默认指令」
 * 验证页只认题干（连本次指令也不采信）：否则普通页面留下的旧指令
 * 会在验证码页产出一堆无关坐标。
 *
 * @param {object} o
 * @param {string} o.instruction       本次显式给出的指令（快捷键 / 旧调用路径）
 * @param {string} o.challengeText      页面上抓到的题干
 * @param {string} o.defaultInstruction 设置页里的默认指令
 * @param {boolean} o.isChallengePage   当前是不是验证/风控页
 * @returns {{target:string, source:'instruction'|'challenge'|'default'|'none'}}
 */
export function resolveTarget({
  instruction = '',
  challengeText = '',
  defaultInstruction = '',
  isChallengePage = false,
} = {}) {
  const typed = String(instruction || '').trim();
  const fromChallenge = extractTargetFromChallenge(challengeText);

  if (isChallengePage) {
    if (fromChallenge) return { target: fromChallenge, source: 'challenge' };
    return { target: '', source: 'none' };
  }

  if (typed) return { target: typed, source: 'instruction' };
  if (fromChallenge) return { target: fromChallenge, source: 'challenge' };

  const fallback = String(defaultInstruction || '').trim();
  if (fallback) return { target: fallback, source: 'default' };

  return { target: '', source: 'none' };
}

/**
 * 在候选文字里按阅读顺序找出能拼出目标串的元素
 *
 * 优先只在验证组件内部找（inChallenge），找不到再退回整页的交互元素，
 * 避免把页面正文里的同名字符误当成目标。
 *
 * @param {string} instruction 目标串，例如「小微企业」
 * @param {Array<{text:string, rect:object, interactive?:boolean, inChallenge?:boolean}>} candidates
 * @returns {Array|null} 命中的元素（已按点击顺序排好）；没命中返回 null
 */
export function matchTextSequence(instruction, candidates) {
  const want = stripNoise(instruction);
  if (!want || !Array.isArray(candidates)) return null;

  const usable = candidates.filter((c) => c && (c.interactive || c.inChallenge));
  if (!usable.length) return null;
  const inChallenge = usable.filter((c) => c.inChallenge);
  const pool = inChallenge.length ? inChallenge : usable;

  // 情况一：单个元素本身就是整串（例如一个写着完整短语的按钮）
  const single = pool.find((c) => stripNoise(c.text) === want);
  if (single) return [single];

  // 情况二：逐字在候选里按阅读顺序找（验证码常见：每个字一个元素）
  const picked = [];
  let cursor = 0;
  for (const ch of want) {
    let found = null;
    for (let i = cursor; i < pool.length; i++) {
      if (stripNoise(pool[i].text) === ch) {
        found = pool[i];
        cursor = i + 1;
        break;
      }
    }
    if (!found) return null;
    picked.push(found);
  }
  return picked;
}

/** 拼给模型的指令：题型 + 目标 */
export function buildTaskInstruction(modeId, target) {
  const mode = getTaskMode(modeId);
  const t = String(target || '').trim();
  return t ? `${mode.instructionPrefix}：${t}` : mode.instructionPrefix;
}

/**
 * 拼给模型的追加提示：题型规则 + 页面题干上下文 + 整屏口径
 *
 * readFromImage：目标压根不是 DOM 文字（Geetest 之类把目标字做成图片贴在题干旁边），
 * 这时让模型自己读截图里的那行字，认出要点谁，再去图里找同样的字。
 *
 * focused：这次给模型看的是人机验证弹窗那块区域的特写，
 * 得告诉模型只在这块画面里找。
 */
export function buildTaskGuidance(modeId, { target = '', challengeText = '', readFromImage = false, focused = false } = {}) {
  const mode = getTaskMode(modeId);
  const parts = [mode.guidance];
  const ctx = String(challengeText || '').trim();
  if (ctx) {
    parts.push(`The visible page instruction says: "${ctx}". Follow its target sequence strictly.`);
  }
  if (focused) {
    parts.push(
      'This image is a close-up crop of ONLY the human-verification dialog. ' +
        'All coordinates are relative to this cropped image (0-1000). Ignore any decorative header/footer controls such as refresh or submit buttons.'
    );
  }
  if (readFromImage) {
    parts.push(
      'Perform these steps internally (output ONLY the final JSON): ' +
        'Step 1: Read the prompt/instruction line inside the screenshot (the target characters or icons may appear as small embedded images or decorative glyphs next to the prompt text) to determine the ordered list [item_1, item_2, ...]. ' +
        'Step 2: Locate each matching item IN THAT EXACT ORDER inside the main challenge picture ONLY. ' +
        'NEVER output coordinates from the prompt sentence, the decorative reference glyphs/icons next to the prompt, or the confirm/refresh buttons — ONLY the targets inside the challenge picture.'
    );
  }
  if (target) {
    parts.push(`Exact ordered targets to locate: ${String(target).trim()}.`);
  }
  return parts.join(' ');
}

/**
 * 拼给模型的追加提示：合成图里「顶上参照字条 + 下面画面」怎么读
 *
 * 极验（Geetest）点选文字那一类挑战，目标词是画成图片的（防文本抓取），
 * DOM 里读不到文字，但那些小图在页面里有确切位置和顺序：
 * 小图 1 = 第 1 个要点的字，小图 2 = 第 2 个……顺序就是点击顺序。
 *
 * 实测：MiniMax 的 Anthropic 兼容接口对「一次传多张图」支持不好，参照图基本会被无视，
 * 所以参照字条和画面是拼成一张图发过去的（见 background.js 的 buildComposite）。
 * 这段提示必须照着「一张图、上下两块」来写——
 * 早先写成「前 N 张图 / 最后一张图」，模型以为要给多张图看，结果跑去找图形，回了一堆 emoji。
 */
export function buildReferenceGuidance(count, composite = null) {
  const n = Math.max(1, Number(count) || 1);
  const hasSplit =
    composite && Number(composite.stripH) > 0 && Number(composite.height) > Number(composite.stripH);
  const splitY = hasSplit
    ? Math.max(1, Math.min(999, Math.round((Number(composite.stripH) / Number(composite.height)) * 1000)))
    : null;
  const regionRule = splitY
    ? `Layout boundary (normalized Y, 0-1000): the TOP reference band occupies 0 <= y < ${splitY}, and the BOTTOM challenge picture occupies ${splitY} <= y <= 1000. Read targets ONLY from 0 <= y < ${splitY}, and return bounding boxes ONLY inside ${splitY} <= y <= 1000 (every ymin MUST be >= ${splitY}).`
    : 'Coordinates are normalized integers 0-1000 relative to the WHOLE composite image (top band plus bottom picture), so every box MUST lie strictly in the LOWER challenge picture below the top band.';

  return [
    'The targets are single Chinese characters drawn inside the challenge picture.',
    `This ONE composite image has two stacked parts. The TOP band shows ${n} reference cells from left to right (cell 1 is leftmost, cell ${n} is rightmost) giving the EXACT click order.`,
    'The BOTTOM picture is the challenge scene where those same characters are hidden among unrelated distractor characters (possibly rotated, tilted, hollow/outlined, or stylized).',
    regionRule,
    `Internally: (1) recognize each character in cells 1..${n} of the top band; (2) locate the matching character for each cell inside the BOTTOM picture ONLY; (3) output EXACTLY ${n} targets in strict order index 1..${n}, putting the recognized character in "label".`,
    `Never output any character from the top reference band, never invent characters outside those ${n} references, and never assign two slots to the same location.`,
    'Each box must tightly enclose ONLY the visible strokes of that single character so its center lands directly on the glyph.',
  ].join(' ');
}