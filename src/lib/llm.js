/**
 * 多运营商视觉定位调用层
 *
 * 统一封装三种协议适配器：
 *   - anthropic : Anthropic Messages 兼容（MiniMax、Anthropic Claude 等）
 *   - openai    : OpenAI Chat Completions 兼容（OpenAI、通义千问、智谱 GLM、Moonshot、SiliconFlow、OpenRouter、自建网关等）
 *   - gemini    : Google Gemini generateContent
 */

import {
  buildGeminiEndpoint,
  getProvider,
  inferProtocol,
  normalizeProtocol,
} from './providers.js';

const SYSTEM_PROMPT = [
  'You are a high-precision UI and visual grounding model for a Chrome extension.',
  'You receive ONE image (either the browser viewport, a close-up crop of a verification dialog, or a vertical composite with a top reference strip and a bottom picture) and a user instruction.',
  'Core Rules:',
  '1. Coordinate system: ALWAYS return normalized integers 0-1000 relative to the ENTIRE provided image (NOT raw pixel coordinates; never exceed 1000). Origin (0,0) is top-left; X increases rightward, Y increases downward.',
  '2. Box format: "box": [xmin, ymin, xmax, ymax] — X BEFORE Y (xmin=left edge, ymin=top edge, xmax=right edge, ymax=bottom edge), with 0 <= xmin < xmax <= 1000 and 0 <= ymin < ymax <= 1000.',
  '3. Click-center precision: The geometric center ((xmin+xmax)/2, (ymin+ymax)/2) will be clicked directly. Make every box as TIGHT and CENTERED as possible around ONLY the visible strokes/pixels of that single target — never include empty margins, borders, adjacent items, or the whole container.',
  '4. Visual matching: Targets inside challenge pictures may be rotated, tilted, scaled, hollow/outlined, or drawn in decorative/artistic styles. Match by glyph/shape structure, not color or orientation.',
  '5. Strict exclusion: NEVER locate the instruction bar, prompt text, reference strip/icons, refresh/submit buttons, or background container unless the instruction explicitly asks for them.',
  '6. Order & completeness: When N items are requested, output EXACTLY N targets in the exact requested order, with 1-based "index" (1..N) and one distinct location per slot (never repeat the same coordinate/character for different slots unless the prompt genuinely repeats it).',
  '7. Output format: Reply with ONE raw JSON object and NOTHING ELSE (no markdown fences, no commentary): {"targets":[{"label":"short label","box":[xmin,ymin,xmax,ymax],"index":1}]}. If nothing matches, reply {"targets":[]}.',
].join('\n');

// Gemini 在空间理解微调阶段原生使用 box_2d: [ymin, xmin, ymax, xmax]（y 在前、x 在后，0-1000 归一化）。
// 若强行要求通用 "box":[x1,y1,x2,y2]，Gemini 常仍按 [ymin,xmin,ymax,xmax] 输出导致 X/Y 坐标整体错位。
const GEMINI_SYSTEM_PROMPT = [
  'You are a high-precision 2D spatial grounding model for a Chrome extension.',
  'You receive ONE image (either the browser viewport, a close-up crop of a verification dialog, or a vertical composite with a top reference strip and a bottom picture) and a user instruction.',
  'Core Rules:',
  '1. Coordinate system: ALWAYS return normalized integers 0-1000 relative to the ENTIRE provided image (NOT raw pixel coordinates; never exceed 1000). Origin (0,0) is top-left; Y increases downward, X increases rightward.',
  '2. Box format: "box_2d" MUST strictly follow Gemini spatial format [ymin, xmin, ymax, xmax] — Y BEFORE X (ymin=top edge, xmin=left edge, ymax=bottom edge, xmax=right edge), with 0 <= ymin < ymax <= 1000 and 0 <= xmin < xmax <= 1000.',
  '3. Click-center precision: The geometric center ((xmin+xmax)/2, (ymin+ymax)/2) will be clicked directly. Make every box as TIGHT and CENTERED as possible around ONLY the visible strokes/pixels of that single target — never include empty margins, borders, adjacent items, or the whole container.',
  '4. Visual matching: Targets inside challenge pictures may be rotated, tilted, scaled, hollow/outlined, or drawn in decorative/artistic styles. Match by glyph/shape structure, not color or orientation.',
  '5. Strict exclusion: NEVER locate the instruction bar, prompt text, reference strip/icons, refresh/submit buttons, or background container unless the instruction explicitly asks for them.',
  '6. Order & completeness: When N items are requested, output EXACTLY N targets in the exact requested order, with 1-based "index" (1..N) and one distinct location per slot.',
  '7. Output format: Reply with ONE JSON object matching {"targets":[{"label":"short label","box_2d":[ymin,xmin,ymax,xmax],"index":1}]}. If nothing matches, reply {"targets":[]}.',
].join('\n');

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    targets: {
      type: 'ARRAY',
      description: 'Detected visual targets ordered as requested by the instruction.',
      items: {
        type: 'OBJECT',
        properties: {
          label: {
            type: 'STRING',
            description: 'Short label of the target (e.g. the matched character or object name).',
          },
          box_2d: {
            type: 'ARRAY',
            description: '2D bounding box in [ymin, xmin, ymax, xmax] order, normalized integers 0-1000.',
            items: { type: 'INTEGER' },
          },
          index: {
            type: 'INTEGER',
            description: '1-based click order when multiple targets are required.',
          },
        },
        required: ['label', 'box_2d'],
      },
    },
  },
  required: ['targets'],
};

function isGeminiTarget({ protocol, model }) {
  return String(protocol || '').toLowerCase() === 'gemini' || /gemini/i.test(String(model || ''));
}

function buildUserPrompt(instruction, imageWidth, imageHeight, guidance, { useBox2d = false } = {}) {
  const lines = [
    `Image dimensions: ${imageWidth}x${imageHeight} px (for aspect-ratio reference ONLY — output MUST be normalized 0-1000 integers, NEVER raw pixel values > 1000).`,
    'Instruction: ' + instruction,
  ];
  if (guidance) lines.push(String(guidance));
  if (useBox2d) {
    lines.push('Return ONLY valid JSON: {"targets":[{"label":"...","box_2d":[ymin,xmin,ymax,xmax],"index":1}]}');
    lines.push('box_2d MUST use [ymin, xmin, ymax, xmax] order (Y BEFORE X), normalized integers 0-1000.');
  } else {
    lines.push('Return ONLY valid JSON: {"targets":[{"label":"...","box":[xmin,ymin,xmax,ymax],"index":1}]}');
    lines.push('box MUST use [xmin, ymin, xmax, ymax] order (X BEFORE Y), normalized integers 0-1000.');
  }
  return lines.join('\n');
}

function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch { /* 继续尝试截取 */ }
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** 从 Anthropic / OpenAI / Gemini 响应里统一取出文本内容 */
export function extractText(data, protocol = 'anthropic') {
  const p = String(protocol || 'anthropic').toLowerCase();

  if (p === 'openai') {
    const msg = data?.choices?.[0]?.message;
    if (typeof msg?.content === 'string') return msg.content;
    if (Array.isArray(msg?.content)) {
      return msg.content
        .filter((part) => part && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    }
    return '';
  }

  if (p === 'gemini') {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      return parts
        .filter((part) => part && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    }
    return '';
  }

  // anthropic（默认）
  if (Array.isArray(data?.content)) {
    return data.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  if (typeof data?.completion === 'string') return data.completion;
  return '';
}

/** 解析模型返回的定位结果，容错到规范结构（自动把 box_2d [ymin,xmin,ymax,xmax] 转为 [x1,y1,x2,y2]） */
export function parseTargets(text) {
  const json = parseJsonLoose(text);
  const raw = Array.isArray(json?.targets) ? json.targets : [];
  const targets = [];
  for (const item of raw) {
    if (!item) continue;
    let x1, y1, x2, y2;
    const box2d = Array.isArray(item.box_2d) ? item.box_2d.map(Number) : null;
    const box = Array.isArray(item.box) ? item.box.map(Number) : null;
    if (box2d && box2d.length === 4 && !box2d.some((n) => !Number.isFinite(n))) {
      // Gemini box_2d 顺序为 [ymin, xmin, ymax, xmax]
      [y1, x1, y2, x2] = box2d;
    } else if (box && box.length === 4 && !box.some((n) => !Number.isFinite(n))) {
      [x1, y1, x2, y2] = box;
    } else {
      continue;
    }
    x1 = Math.min(1000, Math.max(0, x1));
    y1 = Math.min(1000, Math.max(0, y1));
    x2 = Math.min(1000, Math.max(0, x2));
    y2 = Math.min(1000, Math.max(0, y2));
    if (x2 < x1) [x1, x2] = [x2, x1];
    if (y2 < y1) [y1, y2] = [y2, y1];
    targets.push({
      label: String(item.label || item.name || 'target').slice(0, 120),
      box: [x1, y1, x2, y2],
      confidence: typeof item.confidence === 'number' ? item.confidence : null,
      index: typeof item.index === 'number' && Number.isFinite(item.index) ? item.index : null,
    });
  }
  return targets;
}

/**
 * 把接口错误翻译成可读中文
 */
export function explainApiError(status, detail, { provider = 'minimax', protocol = 'anthropic' } = {}) {
  const d = String(detail || '');
  const code = Number(status) || 0;
  const prov = getProvider(provider);

  if (code === 401 || /login fail|authentication_error|invalid api key|incorrect api key/i.test(d)) {
    if (prov.id === 'minimax') {
      return '接口返回 401：Key 不被接受。要么 Key 填错或已失效，要么 Key 与域名不匹配（国内站 api.minimax.cn、国际站 api.minimax.io 不能混用），要么订阅 Key（sk-cp-…）和按量付费 Key（sk-api-…）混用了。';
    }
    return `接口返回 401：${prov.label} 的 API Key 不被接受，请检查 Key 是否正确、有效，以及是否匹配当前节点地址。`;
  }
  if (code === 402 || /insufficient_balance|insufficient balance|insufficient_quota/i.test(d)) {
    if (prov.id === 'minimax') {
      return '接口返回 402：账户余额 / 积分不足。按量付费 Key（sk-api-…）要先充值；也可以改用 M Plan 订阅 Key（sk-cp-…），走订阅额度。';
    }
    return `接口返回 ${code || 402}：账户余额或配额不足，请检查运营商控制台额度。`;
  }
  if (code === 404) {
    const hint = prov.defaultEndpoint ? `参考地址：${prov.defaultEndpoint}` : `请核对 ${protocol} 协议的完整接口 URL`;
    const extra = d ? `（服务端返回：${d.slice(0, 180)}）` : '';
    return `接口返回 404：地址不对或模型路径不存在。${hint}${extra}`;
  }
  if (code === 429) {
    const extra = d ? `（${d.slice(0, 180)}）` : '';
    return `接口返回 429：请求太频繁或超出速率限制，稍后再试。${extra}`;
  }
  if (code === 400 && /unknown model|model.*not found|does not exist/i.test(d)) {
    const samples = prov.models?.length ? `常用模型：${prov.models.join(' / ')}。` : '';
    return `接口返回 400：模型名不被当前账号或接口识别。${samples}`;
  }
  if (code >= 500) {
    const extra = d ? `（${d.slice(0, 180)}）` : '';
    return `接口返回 ${code}：服务端错误，稍后再试。${extra}`;
  }
  return `接口返回 ${code || '未知状态'}：${d.slice(0, 240) || '（服务端没有给具体原因）'}`;
}

function splitDataUrl(imageDataUrl) {
  const raw = String(imageDataUrl || '');
  const base64 = raw.replace(/^data:[^;]+;base64,/, '');
  const mediaType = raw.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';
  return { base64, mediaType, dataUrl: raw };
}

function extractUsage(data, protocol) {
  if (!data?.usage && !data?.usageMetadata) return null;
  if (protocol === 'gemini') return data.usageMetadata || null;
  return data.usage || null;
}

function parseErrorDetail(rawText) {
  let detail = String(rawText || '').slice(0, 300);
  try {
    const j = JSON.parse(rawText);
    detail = j?.error?.message || j?.error || j?.message || detail;
    if (typeof detail !== 'string') detail = JSON.stringify(detail).slice(0, 300);
  } catch { /* 非 JSON 错误体 */ }
  return detail;
}

/**
 * 构造不同协议的 HTTP 请求参数
 */
function resolveProtocol({ provider, protocol, endpoint }) {
  const inferred = inferProtocol(endpoint, provider);
  return (String(endpoint || '').toLowerCase().includes('generativelanguage.googleapis.com') &&
    !String(endpoint || '').toLowerCase().includes('/openai'))
    ? 'gemini'
    : protocol
      ? normalizeProtocol(protocol, provider)
      : inferred;
}

/**
 * 构造不同协议的 HTTP 请求参数
 */
function buildRequest({
  provider,
  protocol,
  endpoint,
  apiKey,
  model,
  effort,
  userPrompt,
  imageDataUrl,
  isTest = false,
}) {
  const resolvedProtocol = resolveProtocol({ provider, protocol, endpoint });
  const prov = getProvider(provider);
  const resolvedModel = String(model || prov.defaultModel || '').trim();
  if (!resolvedModel) throw new Error('未配置模型：当前运营商没有预设 flash 模型，请在扩展选项页手动填写模型 ID');
  const useGeminiPrompt = isGeminiTarget({ protocol: resolvedProtocol, model: resolvedModel });
  const sysPrompt = useGeminiPrompt ? GEMINI_SYSTEM_PROMPT : SYSTEM_PROMPT;

  if (resolvedProtocol === 'openai') {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    const body = isTest
      ? {
          model: resolvedModel,
          max_tokens: 16,
          messages: [{ role: 'user', content: 'ping' }],
        }
      : {
          model: resolvedModel,
          max_tokens: 4096,
          temperature: 0,
          messages: [
            { role: 'system', content: sysPrompt },
            {
              role: 'user',
              content: [
                { type: 'text', text: userPrompt },
                { type: 'image_url', image_url: { url: imageDataUrl } },
              ],
            },
          ],
        };
    return { protocol: 'openai', url: endpoint, headers, body, model: resolvedModel };
  }

  if (resolvedProtocol === 'gemini') {
    const url = buildGeminiEndpoint(endpoint, resolvedModel);
    const headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    };
    const body = isTest
      ? {
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
          generationConfig: { maxOutputTokens: 16 },
        }
      : (() => {
          const { base64, mediaType } = splitDataUrl(imageDataUrl);
          return {
            systemInstruction: { parts: [{ text: GEMINI_SYSTEM_PROMPT }] },
            contents: [
              {
                role: 'user',
                parts: [
                  { inlineData: { mimeType: mediaType, data: base64 } },
                  { text: userPrompt },
                ],
              },
            ],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 16384,
              responseMimeType: 'application/json',
              responseSchema: GEMINI_RESPONSE_SCHEMA,
            },
          };
        })();
    return { protocol: 'gemini', url, headers, body, model: resolvedModel };
  }

  // anthropic（兼容 MiniMax / Anthropic Claude）
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    Authorization: `Bearer ${apiKey}`,
    'anthropic-version': '2023-06-01',
  };
  const body = isTest
    ? {
        model: resolvedModel,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'ping' }],
      }
    : (() => {
        const { base64, mediaType } = splitDataUrl(imageDataUrl);
        const b = {
          model: resolvedModel,
          // max_tokens 包含思考 token，设太小会导致思考完没有文本输出
          max_tokens: 16384,
          system: sysPrompt,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: userPrompt },
                { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
              ],
            },
          ],
        };
        if (effort) b.output_config = { effort };
        return b;
      })();
  return { protocol: 'anthropic', url: endpoint, headers, body, model: resolvedModel };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const raw = await res.text();
    return { ok: res.ok, status: res.status, raw };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用配置好的大模型运营商做视觉定位
 * @returns {Promise<{targets:Array, raw:string, usage:object|null, provider:string, protocol:string, model:string}>}
 */
export async function locateTargets({
  provider = 'minimax',
  protocol,
  endpoint,
  apiKey,
  model,
  effort,
  instruction,
  imageDataUrl,
  imageWidth,
  imageHeight,
  guidance,
  timeoutMs = 120000,
}) {
  if (!endpoint) throw new Error('未配置 API endpoint');
  if (!apiKey) throw new Error('未配置 API Key，请先在扩展选项页填写');

  const resolvedProtocol = resolveProtocol({ provider, protocol, endpoint });
  const prov = getProvider(provider);
  const resolvedModel = String(model || prov.defaultModel || '').trim();
  if (!resolvedModel) throw new Error('未配置模型：当前运营商没有预设 flash 模型，请在扩展选项页手动填写模型 ID');
  const userPrompt = buildUserPrompt(instruction, imageWidth, imageHeight, guidance, {
    useBox2d: isGeminiTarget({ protocol: resolvedProtocol, model: resolvedModel }),
  });
  const req = buildRequest({
    provider,
    protocol: resolvedProtocol,
    endpoint,
    apiKey,
    model: resolvedModel,
    effort,
    userPrompt,
    imageDataUrl,
    isTest: false,
  });

  // 遇到 503 算力拥堵时短间隔重试（1s / 2s），减少偶发失败
  const retryDelays = [1000, 2000];
  let resp;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      resp = await fetchWithTimeout(
        req.url,
        {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(req.body),
        },
        timeoutMs
      );
    } catch (e) {
      if (e?.name === 'AbortError') {
        throw new Error(
          `模型接口超时（${Math.round(timeoutMs / 1000)}s 没回话）。可以先用设置页的「测试连接」测一下延迟，或稍后重试。`
        );
      }
      throw new Error(`模型接口连不上：${String(e?.message || e)}`);
    }
    if (resp.status !== 503 || attempt === retryDelays.length) break;
    await sleep(retryDelays[attempt]);
  }

  if (!resp.ok) {
    const detail = parseErrorDetail(resp.raw);
    throw new Error(explainApiError(resp.status, detail, { provider, protocol: req.protocol }));
  }

  let data;
  try {
    data = JSON.parse(resp.raw);
  } catch {
    throw new Error(`${getProvider(provider).label} 接口返回的不是 JSON`);
  }

  const text = extractText(data, req.protocol);
  return {
    targets: parseTargets(text),
    raw: text,
    usage: extractUsage(data, req.protocol),
    provider,
    protocol: req.protocol,
    model: req.model,
  };
}

/**
 * 轻量连通性测试（设置页「测试连接」复用此函数）
 */
export async function testProviderConnection({
  provider = 'minimax',
  protocol,
  endpoint,
  apiKey,
  model,
  timeoutMs = 20000,
}) {
  if (!endpoint) throw new Error('接口地址不能为空');
  if (!apiKey) throw new Error('还没填 API Key');

  const req = buildRequest({
    provider,
    protocol,
    endpoint,
    apiKey,
    model,
    isTest: true,
  });

  const startedAt = Date.now();
  const resp = await fetchWithTimeout(
    req.url,
    {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
    },
    timeoutMs
  );
  const latencyMs = Date.now() - startedAt;

  if (!resp.ok) {
    const detail = parseErrorDetail(resp.raw);
    return {
      ok: false,
      status: resp.status,
      latencyMs,
      url: req.url,
      protocol: req.protocol,
      message: explainApiError(resp.status, detail, { provider, protocol: req.protocol }),
    };
  }

  let brief = '接口正常返回了内容，Key 可用';
  try {
    const j = JSON.parse(resp.raw);
    const extracted = extractText(j, req.protocol).trim();
    if (extracted) brief = `返回：${extracted.slice(0, 80)}`;
  } catch { /* 非 JSON 也按可用提示 */ }

  return {
    ok: true,
    status: resp.status,
    latencyMs,
    url: req.url,
    protocol: req.protocol,
    message: brief,
  };
}

export { SYSTEM_PROMPT, buildUserPrompt, buildRequest, parseJsonLoose };
