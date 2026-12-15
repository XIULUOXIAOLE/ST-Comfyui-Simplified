// LoRA 组切换器的纯逻辑（不依赖 DOM / SillyTavern，可被 node 直接 import 做回归测试）。
// 工作流为 ComfyUI API prompt 格式：{ "<nodeId>": { class_type, inputs } }。
//
// 关键点：ComfyUI 的 validate_inputs 把「长度为 2 的数组」当作节点连线，
// 所以列表型 widget 在 API prompt 里必须包成 { __value__: [...] }（execution.py 会解包）。
// LoraManager 的 get_loras_list 同时接受 list 与 { __value__: list }，这里写回统一用 __value__。

const MANAGER_TYPES = new Set([
    "Lora Loader (LoraManager)",
    "LoraLoaderLM",
]);
const MANAGER_TEXT_TYPES = new Set([
    "LoRA Text Loader (LoraManager)",
    "LoraTextLoaderLM",
]);

function isStandardLoraLoader(type) {
    return /^LoraLoader(\|.*)?$/.test(type);
}

function isModelOnlyLoraLoader(type) {
    return /^LoraLoaderModelOnly(\|.*)?$/.test(type);
}

function isApiWorkflow(workflow) {
    return !!workflow && typeof workflow === "object" && !Array.isArray(workflow) && !Array.isArray(workflow.nodes);
}

export function getLoraKind(node) {
    const type = String((node && (node.class_type || node.type)) || "");
    if (MANAGER_TYPES.has(type)) return "loramanager";
    if (MANAGER_TEXT_TYPES.has(type)) return "loramanager-text";
    if (isModelOnlyLoraLoader(type)) return "loraloader-model";
    if (isStandardLoraLoader(type)) return "loraloader";
    return "";
}

export function findLoraNodes(workflow) {
    if (!isApiWorkflow(workflow)) return [];
    const rank = { "loramanager": 0, "loramanager-text": 1, "loraloader": 2, "loraloader-model": 3 };
    const out = [];
    for (const [id, node] of Object.entries(workflow)) {
        if (!node || typeof node !== "object") continue;
        const kind = getLoraKind(node);
        if (kind) out.push({ id, kind, node });
    }
    out.sort((a, b) => {
        const d = rank[a.kind] - rank[b.kind];
        if (d !== 0) return d;
        return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
    return out;
}

export function resolveLoraNode(workflow, preferredId) {
    const nodes = findLoraNodes(workflow);
    const pid = preferredId === undefined || preferredId === null ? "" : String(preferredId).trim();
    if (pid) {
        const hit = nodes.find(n => String(n.id) === pid);
        if (hit) return hit;
    }
    return nodes[0] || null;
}

function toFiniteNumber(value, fallback) {
    if (value === "" || value === null || value === undefined) return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

export function unwrapLoraList(raw) {
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object" && Array.isArray(raw.__value__)) return raw.__value__;
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed;
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.__value__)) return parsed.__value__;
        } catch { /* 非 JSON，按空处理 */ }
    }
    return [];
}

export function normalizeLoraEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const name = String(entry.name ?? entry.lora_name ?? "").trim();
    if (!name) return null;
    const strength = toFiniteNumber(entry.strength ?? entry.strength_model, 1);
    const clipStrength = toFiniteNumber(entry.clipStrength ?? entry.strength_clip ?? entry.strength, strength);
    return {
        name,
        strength,
        clipStrength,
        active: entry.active === undefined ? true : !!entry.active,
        expanded: !!entry.expanded,
        locked: !!entry.locked,
        selected: false,
    };
}

export function normalizeLoraEntries(entries) {
    return unwrapLoraList(entries).map(normalizeLoraEntry).filter(Boolean);
}

export function parseLoraSyntax(text) {
    const entries = [];
    const re = /<lora:([^:>]+):([^:>]+)(?::([^:>]+))?>/gi;
    let m;
    while ((m = re.exec(String(text || "")))) {
        const strength = toFiniteNumber(m[2], 1);
        entries.push({
            name: m[1].trim(),
            strength,
            clipStrength: toFiniteNumber(m[3], strength),
            active: true,
            expanded: false,
            locked: false,
            selected: false,
        });
    }
    return entries;
}

function formatStrength(value) {
    const n = toFiniteNumber(value, 0);
    return String(Math.round(n * 10000) / 10000);
}

export function entriesToLoraSyntax(entries) {
    return normalizeLoraEntries(entries)
        .filter(e => e.active)
        .map(e => {
            const model = formatStrength(e.strength);
            const clip = formatStrength(e.clipStrength);
            return model === clip
                ? `<lora:${e.name}:${model}>`
                : `<lora:${e.name}:${model}:${clip}>`;
        })
        .join(" ");
}

export function readLoraState(workflow, preferredId) {
    if (!isApiWorkflow(workflow)) {
        return { ok: false, error: "当前工作流不是 API 格式（需用 Save (API Format) 导出）", nodeId: "", kind: "", entries: [] };
    }
    const target = resolveLoraNode(workflow, preferredId);
    if (!target) {
        return { ok: false, error: "当前工作流未找到 LoRA 加载节点", nodeId: "", kind: "", entries: [] };
    }
    const inputs = target.node.inputs || {};
    let entries = [];
    if (target.kind === "loramanager") {
        entries = normalizeLoraEntries(inputs.loras);
    } else if (target.kind === "loramanager-text") {
        entries = parseLoraSyntax(inputs.lora_syntax);
    } else {
        const modelStrength = toFiniteNumber(inputs.strength_model, 0);
        const clipStrength = target.kind === "loraloader" ? toFiniteNumber(inputs.strength_clip, 0) : modelStrength;
        const entry = normalizeLoraEntry({
            name: inputs.lora_name,
            strength: modelStrength,
            clipStrength,
            active: modelStrength !== 0 || (target.kind === "loraloader" && clipStrength !== 0),
        });
        if (entry) entries.push(entry);
    }
    return { ok: true, nodeId: String(target.id), kind: target.kind, entries };
}

function toWidgetEntry(entry) {
    return {
        name: entry.name,
        strength: entry.strength,
        clipStrength: entry.clipStrength,
        active: entry.active,
        expanded: entry.expanded === true,
        selected: false,
        locked: entry.locked === true,
    };
}

export function applyLoraGroup(workflow, entries, preferredId) {
    if (!isApiWorkflow(workflow)) {
        return { ok: false, error: "当前工作流不是 API 格式（需用 Save (API Format) 导出）", activeCount: 0 };
    }
    const target = resolveLoraNode(workflow, preferredId);
    if (!target) {
        return { ok: false, error: "当前工作流未找到 LoRA 加载节点", activeCount: 0 };
    }
    const list = normalizeLoraEntries(entries);
    const inputs = target.node.inputs || (target.node.inputs = {});
    let activeCount = 0;

    if (target.kind === "loramanager") {
        inputs.loras = { __value__: list.map(toWidgetEntry) };
        inputs.text = entriesToLoraSyntax(list);
        activeCount = list.filter(e => e.active).length;
    } else if (target.kind === "loramanager-text") {
        inputs.lora_syntax = entriesToLoraSyntax(list);
        activeCount = list.filter(e => e.active).length;
    } else {
        // 单 LoRA 节点：只调整它当前指向的那一条（按名字在组里找）
        const currentName = String(inputs.lora_name || "");
        const match = list.find(e => e.name === currentName);
        if (!match) {
            return {
                ok: false,
                error: `节点 ${target.id} 是单 LoRA 加载器（${currentName || "空"}），组里没有同名项`,
                activeCount: 0,
            };
        }
        inputs.strength_model = match.active ? match.strength : 0;
        if (target.kind === "loraloader") {
            inputs.strength_clip = match.active ? match.clipStrength : 0;
        }
        activeCount = match.active ? 1 : 0;
    }

    return { ok: true, nodeId: String(target.id), kind: target.kind, activeCount };
}

export function sameLoraEntries(a, b) {
    const x = normalizeLoraEntries(a);
    const y = normalizeLoraEntries(b);
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
        if (x[i].name !== y[i].name) return false;
        if (x[i].strength !== y[i].strength) return false;
        if (x[i].clipStrength !== y[i].clipStrength) return false;
        if (x[i].active !== y[i].active) return false;
    }
    return true;
}
