// MOSS Director v6 短场景导演：纯逻辑 + 可注入环境的任务服务（不直接依赖 DOM / SillyTavern）。

export const MOSS_DIRECTOR_VERSION = 1;
export const MOSS_DIRECTOR_MODES = ["manual", "auto"];
export const MOSS_DIRECTOR_CONTEXT_LIMIT = 1200;

// 这些区块只供模型思考/维护状态，不参与正文里的场景标记扫描。
export const THINKING_TAGS = [
    "think", "thinking", "reasoning", "analysis", "thought", "reflect", "reflection", "scratchpad",
    "think_nya", "report_nya", "story_driver", "combat_driver", "lore_search", "acg_think",
];
export const STATE_TAGS = [
    "moss_cast", "moss_state", "moss_status", "moss_meta", "moss_plan", "moss_status_block",
    "state", "state_block", "status", "status_bar", "status_block", "game_state", "story_state",
    "scene_state", "world_state", "variables", "variable", "vars", "存档", "状态", "状态栏",
    "状态块", "人物状态", "角色状态", "属性面板",
];
const EXCLUDED_TAGS = [...THINKING_TAGS, ...STATE_TAGS];
const EXCLUDED_TAG_SET = new Set(EXCLUDED_TAGS);
const ANY_TAG_RE = /<(\/?)([^\s<>/~]+)(?=[\s/>~])[^>]*>/g;

function normalizeText(value) {
    return String(value ?? "").replace(/\r\n?/g, "\n");
}

export function hashText(value) {
    const s = normalizeText(value);
    let a = 0x811c9dc5;
    let b = 0x9e3779b9;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b ^ (c + i), 2246822507);
        b = (b << 13) | (b >>> 19);
    }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

// 把指定区块（含嵌套同名块，未闭合块到文末）替换为等长空白，保留原始下标用于截取上下文。
export function maskExcludedBlocks(text, tags = EXCLUDED_TAGS) {
    const source = normalizeText(text);
    const excluded = new Set(tags.map(t => String(t).toLowerCase()));
    const ranges = [];
    let depth = 0;
    let root = "";
    let start = 0;
    ANY_TAG_RE.lastIndex = 0;
    for (const match of source.matchAll(ANY_TAG_RE)) {
        const closing = match[1] === "/";
        const name = match[2].toLowerCase();
        if (!excluded.has(name)) continue;
        const selfClosing = /\/\s*>$/.test(match[0]);
        if (!closing) {
            if (selfClosing) {
                if (depth === 0) ranges.push([match.index, match.index + match[0].length]);
                continue;
            }
            if (depth === 0) {
                depth = 1;
                root = name;
                start = match.index;
            } else if (name === root) depth++;
        } else if (depth > 0 && name === root) {
            depth--;
            if (depth === 0) ranges.push([start, match.index + match[0].length]);
        }
    }
    if (depth > 0) ranges.push([start, source.length]);
    if (!ranges.length) return source;
    let out = "";
    let pos = 0;
    for (const [from, to] of ranges) {
        if (from < pos) continue;
        out += source.slice(pos, from) + source.slice(from, to).replace(/[^\r\n]/g, " ");
        pos = to;
    }
    return out + source.slice(pos);
}

function cleanNarrative(value) {
    return normalizeText(value)
        .replace(/<[^>]*>/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{2,}/g, "\n")
        .trim();
}

function cleanShortText(value) {
    return cleanNarrative(value).replace(/\s+/g, " ").trim();
}

function stripJsonFence(value) {
    return String(value || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

// <moss_cast> 是角色档案区块：正文扫描要排除它，但档案本身要存进消息 extra。
export function extractMossCast(text) {
    const source = normalizeText(text);
    const thinkingFree = maskExcludedBlocks(source, THINKING_TAGS);
    const re = /<moss_cast\b[^>]*>([\s\S]*?)<\/moss_cast~?\s*>/gi;
    const cast = [];
    const seen = new Set();
    const rawBlocks = [];
    for (const match of thinkingFree.matchAll(re)) {
        const raw = stripJsonFence(match[1]);
        if (!raw) continue;
        rawBlocks.push(raw);
        let parsed;
        try { parsed = JSON.parse(raw); } catch { continue; }
        const items = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? [parsed] : []);
        for (const item of items) {
            if (!item || typeof item !== "object") continue;
            const key = item.id != null ? "id:" + String(item.id) : "json:" + JSON.stringify(item);
            if (seen.has(key)) continue;
            seen.add(key);
            cast.push(item);
        }
    }
    const characters = cast.length ? JSON.stringify(cast) : rawBlocks.join("\n");
    return { cast, characters, rawBlocks };
}

// 只收集成对的顶层 <story_scene> / <game>，返回其中内部正文的下标区间。
function collectBodyRegions(masked) {
    const tagRe = /<(\/?)(story_scene|game)(?=[\s/>~])[^>]*>/gi;
    const stack = [];
    const regions = [];
    for (const match of masked.matchAll(tagRe)) {
        const closing = match[1] === "/";
        const name = match[2].toLowerCase();
        if (!closing) {
            if (/\/\s*>$/.test(match[0])) continue;
            stack.push({ name, start: match.index, innerStart: match.index + match[0].length });
            continue;
        }
        let idx = -1;
        for (let i = stack.length - 1; i >= 0; i--) {
            if (stack[i].name === name) { idx = i; break; }
        }
        if (idx < 0) continue;
        const opened = stack[idx];
        stack.length = idx;
        if (idx === 0) regions.push([opened.innerStart, match.index]);
    }
    return regions;
}

function extractLocalSnapshot(masked, regionStart, markerStart, limit) {
    let prefix = masked.slice(regionStart, markerStart);
    // 前一个场景的短描述是标注而不是剧情，快照里移除已闭合标注，保留它之后的正文。
    prefix = prefix.replace(/<moss_scene\b[^>]*>[\s\S]*?<\/moss_scene~?\s*>/gi, " ");
    const narrative = cleanNarrative(prefix).replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
    const chars = Array.from(narrative);
    if (chars.length > limit) return "…" + chars.slice(-limit).join("");
    return narrative;
}

export function parseMossScenes(text, { contextLimit = MOSS_DIRECTOR_CONTEXT_LIMIT } = {}) {
    const source = normalizeText(text);
    const masked = maskExcludedBlocks(source, EXCLUDED_TAGS);
    const regions = collectBodyRegions(masked);
    const scenes = [];
    const seenRanges = new Set();
    for (const [regionStart, regionEnd] of regions) {
        const inner = masked.slice(regionStart, regionEnd);
        const sceneRe = /<moss_scene(?=[\s/>~])([^>]*)>([\s\S]*?)<\/moss_scene~?\s*>/gi;
        for (const match of inner.matchAll(sceneRe)) {
            const absolute = regionStart + match.index;
            const rangeKey = absolute + ":" + match[0].length;
            if (seenRanges.has(rangeKey)) continue;
            seenRanges.add(rangeKey);
            const short = cleanShortText(match[2]);
            if (!short) continue;
            const order = scenes.length;
            const attrs = match[1] || "";
            const idAttr = attrs.match(/\b(?:id|scene|scene_id|key)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
            const label = idAttr ? (idAttr[1] || idAttr[2] || idAttr[3] || "").trim() : "";
            const snapshot = extractLocalSnapshot(masked, regionStart, absolute, Math.max(0, Number(contextLimit) || 0));
            const stableId = "ms-" + order + "-" + hashText(short + "\u0001" + snapshot + "\u0001" + order).slice(0, 10);
            scenes.push({ id: stableId, index: order, order, label, source: short, snapshot, offset: absolute });
        }
    }
    const { cast, characters } = extractMossCast(source);
    return { scenes, cast, characters, bodyRegions: regions.length };
}

export function stripMossDirectorUi(value) {
    if (typeof value !== "string" || !value.includes("<moss-director-panel")) return value;
    return value
        .replace(/[ \t]*<moss-director-panel\b[^>]*>[\s\S]*?<\/moss-director-panel\s*>/gi, "")
        .replace(/\n{3,}/g, "\n\n");
}

export function getSwipeId(message) {
    const n = Number(message && message.swipe_id);
    return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function getMessageText(message) {
    if (!message || typeof message !== "object") return "";
    if (Array.isArray(message.swipes)) {
        const swipe = message.swipes[getSwipeId(message)];
        if (typeof swipe === "string") return swipe;
    }
    return typeof message.mes === "string" ? message.mes : "";
}

// 可写进 extra 的稳定聊天键：角色/群组 + 聊天文件 ID，不依赖会变化的数组引用。
export function makeChatKey(context) {
    const ctx = context || {};
    const read = (key) => { try { return typeof ctx[key] === "function" ? ctx[key]() : ctx[key]; } catch { return ""; } };
    const chatId = String(read("getCurrentChatId") || ctx.chatId || ctx.chatMetadata?.chat_id || "").trim();
    if (ctx.groupId != null && String(ctx.groupId).trim()) return "group:" + String(ctx.groupId).trim() + "/" + chatId;
    const charIndex = Number.isInteger(ctx.characterId) ? ctx.characterId : 0;
    const owner = ctx.characterId != null && String(ctx.characterId) !== ""
        ? String(ctx.characterId)
        : (ctx.name2 || ctx.characters?.[charIndex]?.avatar || ctx.characters?.[0]?.avatar || ctx.characterName || "default");
    return "character:" + String(owner) + "/" + chatId;
}

function validDimension(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 16 && n <= 16384 && n % 8 === 0 ? n : null;
}

export function directorSceneSignature({ source, snapshot, characters = "", profile = "default", width = null, height = null }) {
    const dims = [validDimension(width), validDimension(height)];
    return "s" + hashText(JSON.stringify([String(source ?? ""), String(snapshot ?? ""), String(characters ?? ""), String(profile || "default"), dims[0], dims[1]]));
}

function pruneCache(cache, max = 48) {
    const keys = Object.keys(cache);
    if (keys.length <= max) return;
    keys.sort((a, b) => Number(cache[a]?.at || 0) - Number(cache[b]?.at || 0));
    for (const key of keys.slice(0, keys.length - max)) delete cache[key];
}

function makeScene(parsed, index, signature, cached, now) {
    const prompt = cached && typeof cached.prompt === "string" ? cached.prompt : "";
    return {
        id: parsed.id || ("ms-" + index + "-" + signature.slice(1, 11)),
        index,
        label: parsed.label || "",
        source: parsed.source,
        snapshot: parsed.snapshot || "",
        signature,
        status: prompt ? "ready" : "idle",
        draft: prompt || parsed.source,
        originalPrompt: prompt,
        edited: false,
        fromCache: !!prompt,
        resultWidth: prompt && Number.isInteger(cached.width) ? cached.width : null,
        resultHeight: prompt && Number.isInteger(cached.height) ? cached.height : null,
        report: prompt && cached.report && typeof cached.report === "object" ? cached.report : null,
        error: "",
        imageUrl: "",
        lastSubmittedPrompt: "",
        lastSubmittedRevision: -1,
        submittedAt: 0,
        requestId: "",
        revision: 0,
        updatedAt: now,
    };
}

export function summarizeDirectorTask(scenes) {
    const task = { total: 0, idle: 0, preparing: 0, ready: 0, failed: 0, submitting: 0, imageReady: 0, edited: 0, completed: 0 };
    for (const scene of Array.isArray(scenes) ? scenes : []) {
        task.total++;
        if (scene.status === "image_ready") task.imageReady++;
        else if (Object.prototype.hasOwnProperty.call(task, scene.status)) task[scene.status]++;
        if (scene.edited) task.edited++;
    }
    task.completed = task.ready + task.imageReady;
    return task;
}

function refreshDirectorSlice(slice, now) {
    slice.task = summarizeDirectorTask(slice.scenes);
    slice.updatedAt = now;
    return slice;
}

// 创建/恢复一条消息的导演状态。同聊天同 swipe 同正文完全幂等；缓存命中直接进入 ready。
export function syncDirectorMessage(message, chatKey, options = {}) {
    if (!message || typeof message !== "object") return { changed: false, message: null, slice: null, director: null, parsed: null };
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const text = normalizeText(options.text !== undefined ? options.text : getMessageText(message));
    const swipeId = Number.isInteger(options.swipeId) ? options.swipeId : getSwipeId(message);
    const swipeKey = String(swipeId);
    const textHash = hashText(text);
    const parsed = options.parsed || parseMossScenes(text, options.parseOptions);
    if (!message.extra || typeof message.extra !== "object") message.extra = {};
    let director = message.extra.mossDirector;
    let changed = false;
    if (!director || typeof director !== "object" || director.version !== MOSS_DIRECTOR_VERSION || director.chatKey !== chatKey) {
        director = { version: MOSS_DIRECTOR_VERSION, chatKey, bySwipe: {}, cache: {} };
        message.extra.mossDirector = director;
        changed = true;
    }
    if (!director.bySwipe || typeof director.bySwipe !== "object" || Array.isArray(director.bySwipe)) { director.bySwipe = {}; changed = true; }
    if (!director.cache || typeof director.cache !== "object" || Array.isArray(director.cache)) { director.cache = {}; changed = true; }

    const existing = director.bySwipe[swipeKey];
    const sameText = !!(existing && existing.version === MOSS_DIRECTOR_VERSION && existing.textHash === textHash && Array.isArray(existing.scenes));
    const hasProfile = Object.prototype.hasOwnProperty.call(options, "profile");
    const hasWidth = Object.prototype.hasOwnProperty.call(options, "width");
    const hasHeight = Object.prototype.hasOwnProperty.call(options, "height");
    const profile = String((hasProfile ? options.profile : existing?.profile) || "default");
    const width = hasWidth ? validDimension(options.width) : (validDimension(existing?.width) ?? null);
    const height = hasHeight ? validDimension(options.height) : (validDimension(existing?.height) ?? null);

    if (!sameText) {
        const scenes = parsed.scenes.map((item, index) => {
            const signature = directorSceneSignature({ source: item.source, snapshot: item.snapshot, characters: parsed.characters, profile, width, height });
            return makeScene(item, index, signature, director.cache[signature], now);
        });
        const slice = {
            version: MOSS_DIRECTOR_VERSION,
            swipeId,
            textHash,
            characters: parsed.characters,
            cast: parsed.cast,
            profile,
            width,
            height,
            scenes,
            task: summarizeDirectorTask(scenes),
            createdAt: now,
            updatedAt: now,
        };
        director.bySwipe[swipeKey] = slice;
        pruneCache(director.cache);
        return { changed: true, message, slice, director, parsed };
    }

    const slice = existing;
    if (slice.profile !== profile || (slice.width ?? null) !== width || (slice.height ?? null) !== height || slice.characters !== parsed.characters) {
        slice.profile = profile;
        slice.width = width;
        slice.height = height;
        slice.characters = parsed.characters;
        slice.cast = parsed.cast;
        changed = true;
        for (let index = 0; index < slice.scenes.length; index++) {
            const old = slice.scenes[index];
            const signature = directorSceneSignature({
                source: old.source, snapshot: old.snapshot, characters: slice.characters, profile, width, height,
            });
            if (old.signature === signature) continue;
            const cached = director.cache[signature];
            const replacement = makeScene({ id: old.id, label: old.label, source: old.source, snapshot: old.snapshot }, index, signature, cached, now);
            // 仅设置/工作流改变时走这里；未编辑过的旧预览随签名失效，手动保存的 draft 也以新缓存/源文为准。
            slice.scenes[index] = replacement;
        }
        refreshDirectorSlice(slice, now);
    }
    return { changed, message, slice, director, parsed };
}

// ---------- 工作流与 HTTP 协议 ----------

export function findMossDirectorNode(workflow) {
    if (!workflow || typeof workflow !== "object") return null;
    for (const node of Object.values(workflow)) {
        if (node && typeof node === "object" && String(node.class_type || "").toLowerCase() === "mossdirector") return node;
    }
    return null;
}

export function getDirectorWorkflowDims(workflow) {
    const inputs = findMossDirectorNode(workflow)?.inputs || {};
    return { width: validDimension(inputs.width), height: validDimension(inputs.height) };
}

export const MOSS_DIRECTOR_NODE_MODES = ["bypass", "direct", "enhance", "reconstruct"];

export function normalizeMossDirectorNodeMode(value) {
    const mode = String(value ?? "").trim().toLowerCase();
    return MOSS_DIRECTOR_NODE_MODES.includes(mode) ? mode : "bypass";
}

function applyMossDirectorInput(workflow, prompt, mode) {
    const node = findMossDirectorNode(workflow);
    if (!node) return null;
    if (!node.inputs || typeof node.inputs !== "object") node.inputs = {};
    node.inputs.page_json = String(prompt ?? "");
    node.inputs.mode = mode;
    return node;
}

// 提交阶段只做 bypass：写入已处理 prompt、禁用导演再次调用；quality / trigger 等连线原样保留。
export function applyMossDirectorBypass(workflow, prompt) {
    return applyMossDirectorInput(workflow, prompt, "bypass");
}

// 普通生成由酒馆选择节点 mode；非法值回退 bypass，保持已验收的透传行为。
export function applyMossDirectorNodeMode(workflow, prompt, mode = "bypass") {
    return applyMossDirectorInput(workflow, prompt, normalizeMossDirectorNodeMode(mode));
}

export function buildMossDirectorWorkflow(workflow, prompt) {
    if (!workflow || typeof workflow !== "object") return null;
    const copy = JSON.parse(JSON.stringify(workflow));
    return applyMossDirectorBypass(copy, prompt) ? copy : null;
}

export function buildPreparePayload({ source, snapshot, characters = "", profile = "default", width = null, height = null }) {
    const payload = {
        source: String(source ?? ""),
        context: String(snapshot ?? ""),
        characters: String(characters ?? ""),
        mode: "direct",
        profile: String(profile || "default"),
    };
    const w = validDimension(width);
    const h = validDimension(height);
    if (w !== null) payload.width = w;
    if (h !== null) payload.height = h;
    return payload;
}

export async function requestMossDirectorPrepare({ apiUrl, payload, token = "", fetchImpl } = {}) {
    const base = String(apiUrl || "http://127.0.0.1:8188").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    const secret = String(token || "").trim();
    if (secret) headers["X-Moss-Token"] = secret;
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== "function") throw new Error("当前环境没有 fetch");
    const response = await doFetch(base + "/moss-director/prepare", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await response.json(); } catch { /* 非 JSON 响应按 HTTP 错误处理 */ }
    const detail = data && typeof data.error === "string" ? data.error.trim() : "";
    if (!response.ok) throw new Error(detail || ("MOSS Director 请求失败（HTTP " + response.status + "）"));
    if (!data || typeof data !== "object") throw new Error("MOSS Director 返回了无效 JSON");
    if (detail) throw new Error(detail);
    if (typeof data.prompt !== "string" || !data.prompt.trim()) throw new Error("MOSS Director 返回缺少 prompt");
    return {
        prompt: data.prompt,
        width: Number.isInteger(data.width) ? data.width : (Number.isInteger(payload?.width) ? payload.width : null),
        height: Number.isInteger(data.height) ? data.height : (Number.isInteger(payload?.height) ? payload.height : null),
        report: data.report && typeof data.report === "object" ? data.report : {},
    };
}

// ---------- 任务服务 ----------

function errorText(error) {
    return error && error.message ? String(error.message) : String(error || "未知错误");
}

function safeUrl(value) {
    const url = String(value || "").trim();
    return /^(https?:\/\/|\/)/i.test(url) ? url : "";
}

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
        .replace(/\r?\n/g, "&#10;");
}

const STATUS_TEXT = {
    idle: "待准备", preparing: "润色中…", ready: "预览就绪", failed: "失败",
    submitting: "出图中…", image_ready: "已出图",
};

// 只渲染插件自己的附加面板；不写回 message.mes / swipes，因此不会进入发送给模型的主对话历史。
export function renderMossDirectorPanel(slice, { mode = "manual" } = {}) {
    if (!slice || !Array.isArray(slice.scenes) || !slice.scenes.length) return "";
    const task = slice.task || summarizeDirectorTask(slice.scenes);
    const cards = slice.scenes.map((scene, i) => {
        const busy = scene.status === "preparing" || scene.status === "submitting";
        const editable = scene.status === "ready" || scene.status === "image_ready";
        const sid = escapeHtml(scene.id);
        const status = STATUS_TEXT[scene.status] || scene.status;
        const label = scene.label ? ` · ${escapeHtml(scene.label)}` : "";
        const dims = scene.resultWidth && scene.resultHeight ? ` · ${scene.resultWidth}×${scene.resultHeight}` : "";
        const draftDirty = editable && scene.draft !== scene.originalPrompt;
        const staleImage = scene.status === "image_ready" && scene.lastSubmittedPrompt && scene.draft !== scene.lastSubmittedPrompt;
        let actions = "";
        if (scene.status === "preparing") actions = `<span class="moss-director-wait">正在生成可编辑预览…</span>`;
        else if (scene.status === "submitting") actions = `<span class="moss-director-wait">正在提交 ComfyUI，请稍候…</span>`;
        else if (scene.status === "idle") actions = `<button type="button" class="menu_button moss-btn" data-moss-action="prepare" data-moss-scene="${sid}">✨ 生成预览</button>`;
        else if (scene.status === "failed") actions = `<button type="button" class="menu_button moss-btn" data-moss-action="prepare" data-moss-scene="${sid}">↻ 重试预览</button>`;
        else if (scene.status === "ready") actions = `<button type="button" class="menu_button moss-btn moss-primary" data-moss-action="submit" data-moss-scene="${sid}">🎨 生成图片</button>`;
        else if (scene.status === "image_ready") actions = `
            <button type="button" class="menu_button moss-btn moss-primary" data-moss-action="submit" data-moss-scene="${sid}">🎨 按编辑生成</button>
            <button type="button" class="menu_button moss-btn" data-moss-action="reroll" data-moss-scene="${sid}">🔄 重抽图片（不重润色）</button>`;
        const image = safeUrl(scene.imageUrl)
            ? `<img class="moss-director-image" src="${escapeHtml(safeUrl(scene.imageUrl))}" alt="MOSS 导演场景 ${i + 1}" loading="lazy">`
            : "";
        const note = staleImage ? `<div class="moss-director-hint">已编辑：点「按编辑生成」用新稿；「重抽图片」沿用上次提交稿。</div>` : (draftDirty && editable ? `<div class="moss-director-hint">预览稿已手动编辑，不会重新调用润色接口。</div>` : "");
        const err = scene.error ? `<div class="moss-director-error" role="alert">⚠ ${escapeHtml(scene.error)}</div>` : "";
        return `<section class="moss-scene-card" data-moss-scene-card="${sid}">
            <div class="moss-scene-head"><span>场景 ${i + 1}${label}</span><span class="moss-scene-status" data-status="${escapeHtml(scene.status)}">${escapeHtml(status)}${dims}</span></div>
            <textarea class="text_pole moss-scene-draft" data-moss-draft="${sid}" rows="3" spellcheck="false" ${editable ? "" : "disabled"} placeholder="先生成预览，再在这里编辑出图提示词">${escapeHtml(scene.draft)}</textarea>
            <details class="moss-scene-context"><summary>局部上下文快照</summary><div>${escapeHtml(scene.snapshot || "（场景标记前没有正文快照）")}</div></details>
            ${note}${err}${image}<div class="moss-scene-actions">${actions}</div>
        </section>`;
    }).join("");
    const castCount = Array.isArray(slice.cast) ? slice.cast.length : 0;
    return `<moss-director-panel class="moss-director-panel" data-moss-panel="1" data-moss-message="" data-moss-swipe="${escapeHtml(slice.swipeId)}">
        <div class="moss-director-head"><strong>🎬 MOSS 短场景导演</strong><span>${mode === "auto" ? "自动润色" : "手动确认"} · 就绪 ${task.completed}/${task.total}${castCount ? " · 角色档案 " + castCount : ""}</span></div>
        ${cards}
    </moss-director-panel>`;
}

export class MossDirectorService {
    constructor(options = {}) {
        if (typeof options.getContext !== "function") throw new Error("MossDirectorService 需要 getContext");
        this.getContext = options.getContext;
        this.getSettings = typeof options.getSettings === "function" ? options.getSettings : () => ({});
        this.getWorkflow = typeof options.getWorkflow === "function" ? options.getWorkflow : () => null;
        this.getBaseUrl = typeof options.getBaseUrl === "function" ? options.getBaseUrl : () => (this.getSettings().comfyUrl || "http://127.0.0.1:8188");
        this.submit = typeof options.submit === "function" ? options.submit : async () => "";
        this.persist = typeof options.persist === "function" ? options.persist : () => {};
        this.onChange = typeof options.onChange === "function" ? options.onChange : () => {};
        this.now = typeof options.now === "function" ? options.now : () => Date.now();
        this.fetchImpl = options.fetchImpl;
        this._token = "";
        this.inflight = new Map();
        this._seq = 0;
    }

    // 可选 X-Moss-Token 只放在此内存字段，永不写 settings / extra / 请求体。
    setToken(value) { this._token = String(value || "").trim(); }
    clearToken() { this._token = ""; }

    _requestOptions() {
        const settings = this.getSettings() || {};
        const dims = getDirectorWorkflowDims(this.getWorkflow());
        return { profile: settings.mossDirectorProfile || "default", width: dims.width, height: dims.height };
    }

    _inflightKey(chatKey, swipeId, kind, sceneId) { return [chatKey, swipeId, kind, sceneId].join("\u0000"); }

    _syncCore(msgId) {
        const ctx = this.getContext();
        if (!ctx || !Array.isArray(ctx.chat)) return { ok: false, error: "没有打开的聊天" };
        const message = ctx.chat[msgId];
        if (!message || message.is_user) return { ok: false, error: "找不到助手消息" };
        const chatKey = makeChatKey(ctx);
        const swipeId = getSwipeId(message);
        const text = getMessageText(message);
        const opts = this._requestOptions();
        const now = this.now();
        const synced = syncDirectorMessage(message, chatKey, { text, swipeId, ...opts, now });
        let recovered = false;
        const slice = synced.slice;
        for (const scene of slice.scenes) {
            if (scene.status !== "preparing" && scene.status !== "submitting") continue;
            const kind = scene.status === "preparing" ? "prepare" : "submit";
            if (this.inflight.has(this._inflightKey(chatKey, swipeId, kind, scene.id))) continue;
            if (scene.status === "preparing") {
                scene.status = "failed";
                scene.error = "上次预览任务已中断，请重试";
            } else {
                scene.status = scene.imageUrl ? "image_ready" : "ready";
                scene.error = "上次出图任务已中断，请重试";
            }
            scene.requestId = "";
            scene.updatedAt = now;
            recovered = true;
        }
        if (recovered) refreshDirectorSlice(slice, now);
        return {
            ok: true, ctx, chatRef: ctx.chat, chatKey, swipeId, message, text,
            textHash: synced.slice.textHash, director: synced.director, slice, synced,
            changed: synced.changed || recovered,
        };
    }

    _emit(info, { silent = false } = {}) {
        try { this.persist(info); } catch (err) { console.error("[MossDirector] persist", err); }
        if (silent) return;
        try { this.onChange({ msgId: info.ctx.chat.indexOf(info.message), message: info.message, chatKey: info.chatKey, swipeId: info.swipeId }); }
        catch (err) { console.error("[MossDirector] onChange", err); }
    }

    syncMessage(msgId, { silent = false } = {}) {
        const info = this._syncCore(Number(msgId));
        if (!info.ok) return info;
        if (info.changed) this._emit(info, { silent });
        return info;
    }

    _resolveScene(msgId, sceneId) {
        const info = this.syncMessage(msgId);
        if (!info.ok) return info;
        const scene = info.slice.scenes.find(item => item.id === sceneId);
        if (!scene) return { ok: false, error: "场景不存在或消息已更新" };
        return { ...info, scene };
    }

    _sceneIsCurrent(guard, expectedStatus) {
        const ctx = this.getContext();
        if (!ctx || !Array.isArray(ctx.chat) || ctx.chat !== guard.chatRef) return false;
        if (makeChatKey(ctx) !== guard.chatKey) return false;
        if (ctx.chat[guard.msgId] !== guard.message) return false;
        if (getSwipeId(guard.message) !== guard.swipeId) return false;
        if (getMessageText(guard.message) !== guard.text) return false;
        const director = guard.message.extra && guard.message.extra.mossDirector;
        if (!director || director.chatKey !== guard.chatKey) return false;
        const slice = director.bySwipe && director.bySwipe[String(guard.swipeId)];
        if (!slice || slice.textHash !== guard.textHash) return false;
        const scene = slice.scenes.find(item => item.id === guard.sceneId);
        return !!(scene && scene.signature === guard.signature && scene.requestId === guard.requestId && scene.status === expectedStatus);
    }

    async prepareScene(msgIdRaw, sceneId) {
        const msgId = Number(msgIdRaw);
        const info = this._resolveScene(msgId, sceneId);
        if (!info.ok) return info;
        const { ctx, chatKey, swipeId, message, scene, slice, director } = info;
        if (scene.status === "ready" || scene.status === "image_ready") {
            return { ok: true, cached: true, sceneId, prompt: scene.lastSubmittedPrompt || scene.originalPrompt || scene.draft };
        }
        const key = this._inflightKey(chatKey, swipeId, "prepare", scene.id);
        if (this.inflight.has(key)) return this.inflight.get(key);
        if (scene.status === "submitting") return { ok: false, error: "该场景正在出图，请稍候" };

        // 同一内容已在 extra 的聊天缓存里：恢复预览，不再发 HTTP。
        const cached = director.cache[scene.signature];
        if (cached && typeof cached.prompt === "string" && cached.prompt.trim()) {
            const prompt = cached.prompt;
            const hadEdited = scene.draft !== scene.originalPrompt && scene.draft !== scene.source;
            scene.originalPrompt = prompt;
            scene.draft = hadEdited ? scene.draft : prompt;
            scene.edited = scene.draft !== prompt;
            scene.fromCache = true;
            scene.resultWidth = Number.isInteger(cached.width) ? cached.width : null;
            scene.resultHeight = Number.isInteger(cached.height) ? cached.height : null;
            scene.report = cached.report && typeof cached.report === "object" ? cached.report : null;
            scene.status = "ready";
            scene.error = "";
            refreshDirectorSlice(slice, this.now());
            this._emit(info);
            return { ok: true, cached: true, sceneId, prompt };
        }

        const payload = buildPreparePayload({
            source: scene.source, snapshot: scene.snapshot, characters: slice.characters,
            profile: slice.profile, width: slice.width, height: slice.height,
        });
        const requestId = "p" + (++this._seq) + "-" + this.now().toString(36);
        const guard = {
            chatRef: ctx.chat, chatKey, swipeId, msgId, message,
            text: info.text, textHash: info.textHash, sceneId: scene.id,
            signature: scene.signature, requestId, revision: scene.revision,
        };
        const draftAtStart = scene.draft;
        scene.status = "preparing";
        scene.requestId = requestId;
        scene.error = "";
        refreshDirectorSlice(slice, this.now());
        this._emit(info);

        const task = (async () => {
            let result;
            try {
                result = await requestMossDirectorPrepare({
                    apiUrl: this.getBaseUrl(), payload, token: this._token, fetchImpl: this.fetchImpl,
                });
            } catch (error) {
                if (!this._sceneIsCurrent(guard, "preparing")) return { ok: false, stale: true, error: errorText(error) };
                scene.status = "failed";
                scene.requestId = "";
                scene.error = errorText(error);
                refreshDirectorSlice(slice, this.now());
                this._emit(info);
                return { ok: false, error: scene.error };
            } finally {
                this.inflight.delete(key);
            }
            if (!this._sceneIsCurrent(guard, "preparing")) return { ok: false, stale: true };
            scene.originalPrompt = result.prompt;
            // 请求期间若用户已经编辑过文本框，不覆盖；正常只读态渲染则切换到后端润色稿。
            scene.draft = scene.revision === guard.revision ? result.prompt : (scene.draft === draftAtStart ? result.prompt : scene.draft);
            scene.edited = scene.draft !== result.prompt;
            scene.fromCache = false;
            scene.resultWidth = result.width;
            scene.resultHeight = result.height;
            scene.report = result.report;
            scene.error = "";
            scene.requestId = "";
            scene.status = "ready";
            director.cache[scene.signature] = { prompt: result.prompt, width: result.width, height: result.height, report: result.report, at: this.now() };
            pruneCache(director.cache);
            refreshDirectorSlice(slice, this.now());
            this._emit(info);
            return { ok: true, cached: false, sceneId, prompt: result.prompt };
        })();
        this.inflight.set(key, task);
        return task;
    }

    async autoProcess(msgIdRaw) {
        if (String(this.getSettings().mossDirectorMode || "manual") !== "auto") return { ok: true, skipped: true, results: [] };
        const msgId = Number(msgIdRaw);
        const info = this.syncMessage(msgId);
        if (!info.ok) return info;
        const ids = info.slice.scenes.filter(scene => scene.status === "idle").map(scene => scene.id);
        const results = await Promise.all(ids.map(sceneId => this.prepareScene(msgId, sceneId)));
        return { ok: results.every(item => item && item.ok), skipped: false, results };
    }

    editScene(msgIdRaw, sceneId, draft, { silent = false } = {}) {
        const info = this._resolveScene(Number(msgIdRaw), sceneId);
        if (!info.ok) return info;
        const { scene, slice } = info;
        if (scene.status !== "ready" && scene.status !== "image_ready") {
            return { ok: false, error: "先完成预览，再编辑出图提示词" };
        }
        const next = String(draft ?? "");
        if (scene.draft === next) return { ok: true, unchanged: true, draft: next };
        scene.draft = next;
        scene.edited = next !== scene.originalPrompt;
        scene.revision++;
        scene.updatedAt = this.now();
        refreshDirectorSlice(slice, this.now());
        this._emit(info, { silent });
        return { ok: true, draft: next };
    }

    async _submitPrompt(msgIdRaw, sceneId, { reroll = false } = {}) {
        const msgId = Number(msgIdRaw);
        const info = this._resolveScene(msgId, sceneId);
        if (!info.ok) return info;
        const { ctx, chatKey, swipeId, message, scene, slice, director } = info;
        if (scene.status !== "ready" && scene.status !== "image_ready") {
            return { ok: false, error: scene.status === "failed" ? "预览失败，请先重试预览" : "请先生成并确认预览" };
        }
        let prompt;
        if (reroll) {
            const cached = director.cache[scene.signature];
            prompt = String(scene.lastSubmittedPrompt || (cached && cached.prompt) || scene.originalPrompt || "").trim();
        } else {
            prompt = String(scene.draft || "").trim();
        }
        if (!prompt) return { ok: false, error: "出图提示词为空，请先编辑预览" };
        const key = this._inflightKey(chatKey, swipeId, "submit", scene.id);
        if (this.inflight.has(key)) return this.inflight.get(key);

        const requestId = "u" + (++this._seq) + "-" + this.now().toString(36);
        const guard = {
            chatRef: ctx.chat, chatKey, swipeId, msgId, message,
            text: info.text, textHash: info.textHash, sceneId: scene.id,
            signature: scene.signature, requestId, revision: scene.revision,
        };
        const previous = { status: scene.status, imageUrl: scene.imageUrl, lastSubmittedPrompt: scene.lastSubmittedPrompt };
        scene.status = "submitting";
        scene.requestId = requestId;
        scene.error = "";
        refreshDirectorSlice(slice, this.now());
        this._emit(info);

        const task = (async () => {
            let url;
            try {
                url = await this.submit(prompt, { sceneId: scene.id, forceRandomSeed: reroll, mode: reroll ? "reroll" : "submit", msgId });
                if (typeof url !== "string" || !url.trim()) throw new Error("ComfyUI 未返回图片地址");
            } catch (error) {
                if (!this._sceneIsCurrent(guard, "submitting")) return { ok: false, stale: true, error: errorText(error) };
                scene.status = previous.status;
                scene.imageUrl = previous.imageUrl;
                scene.lastSubmittedPrompt = previous.lastSubmittedPrompt;
                scene.requestId = "";
                scene.error = errorText(error);
                refreshDirectorSlice(slice, this.now());
                this._emit(info);
                return { ok: false, error: scene.error };
            } finally {
                this.inflight.delete(key);
            }
            if (!this._sceneIsCurrent(guard, "submitting")) return { ok: false, stale: true };
            scene.status = "image_ready";
            scene.imageUrl = url;
            scene.lastSubmittedPrompt = prompt;
            scene.lastSubmittedRevision = guard.revision;
            scene.submittedAt = this.now();
            scene.requestId = "";
            scene.error = "";
            refreshDirectorSlice(slice, this.now());
            this._emit(info);
            return { ok: true, url, prompt };
        })();
        this.inflight.set(key, task);
        return task;
    }

    submitScene(msgId, sceneId) { return this._submitPrompt(msgId, sceneId, { reroll: false }); }

    // 重抽只复用已处理的稿（及缓存），绝不再次 POST /prepare。
    rerollScene(msgId, sceneId) { return this._submitPrompt(msgId, sceneId, { reroll: true }); }
}
