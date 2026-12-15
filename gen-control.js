// 手动生成按钮 / 重新抽卡 / 种子随机化 的纯逻辑（不依赖 DOM 与 SillyTavern，可被 node 直接 import 测试）。

export function escapeHtmlAttr(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\r?\n/g, "&#10;");
}

export function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function makeJobId(now = Date.now(), rand = Math.random) {
    return "cj" + Number(now).toString(36) + Math.floor(rand() * 0x100000).toString(36);
}

// 把消息里的「生成插图」占位按钮（按 data-comfy-job 精确匹配）换成成功后的图片 HTML。
export function replacePendingMarker(mes, jobId, replacementHtml) {
    const text = String(mes ?? "");
    const re = new RegExp(`<span\\b[^>]*\\bdata-comfy-job="${escapeRegExp(jobId)}"[^>]*>[\\s\\S]*?<\\/span>`);
    if (!re.test(text)) return { mes: text, replaced: false };
    return { mes: text.replace(re, () => replacementHtml), replaced: true };
}

// 重抽：按 data-comfy-img 精确替换消息里那张 <img> 标签（新标签由调用方构建）。
export function replaceImageTag(mes, imgId, newTag) {
    const text = String(mes ?? "");
    const re = new RegExp(`<img\\b[^>]*\\bdata-comfy-img="${escapeRegExp(imgId)}"[^>]*>`);
    if (!re.test(text)) return { mes: text, replaced: false };
    return { mes: text.replace(re, () => newTag), replaced: true };
}

const IMG_TAG = `<img\\b[^>]*\\bst-comfy-inline-img\\b[^>]*>`;
const REROLL_SPAN = `<span\\b[^>]*\\bcomfy-reroll-btn\\b[^>]*>[\\s\\S]*?<\\/span>`;
const PENDING_SPAN = `<span\\b[^>]*\\bcomfy-gen-btn\\b[^>]*>[\\s\\S]*?<\\/span>`;
// 完整图片块（可选 <br> + img + 可选重抽按钮 + 可选 <br>）优先整体删掉，再删孤立按钮。
const UI_MARKUP_RE = new RegExp(
    `(?:<br>\\s*)?${IMG_TAG}(?:\\s*${REROLL_SPAN})?(?:\\s*<br>)?|${REROLL_SPAN}|${PENDING_SPAN}`,
    "gi"
);
const UI_MARKUP_HINT_RE = /comfy-gen-btn|comfy-reroll-btn|st-comfy-inline-img/;

// 给 AI 的提示词上下文里不应出现插件的图片 / 按钮标记（预设隐藏正则之外再兜底一层）。
export function stripComfyUiMarkup(text) {
    if (typeof text !== "string" || !text) return text;
    if (!UI_MARKUP_HINT_RE.test(text)) return text;
    return text
        .replace(UI_MARKUP_RE, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n");
}

// 每次生成前把工作流里的字面量种子改成新随机数（种子是连线数组的跳过，由上游节点负责）。
// 覆盖 KSampler 的 seed、RandomNoise 的 noise_seed、SeedNode 的 seed 等。
const SEED_KEYS = ["seed", "noise_seed"];

export function randomizeWorkflowSeeds(workflow, random = Math.random) {
    if (!workflow || typeof workflow !== "object") return 0;
    let changed = 0;
    for (const node of Object.values(workflow)) {
        if (!node || typeof node !== "object") continue;
        const inputs = node.inputs;
        if (!inputs || typeof inputs !== "object") continue;
        for (const key of SEED_KEYS) {
            if (typeof inputs[key] === "number" && Number.isFinite(inputs[key])) {
                inputs[key] = Math.floor(random() * 1e15);
                changed++;
            }
        }
    }
    return changed;
}
