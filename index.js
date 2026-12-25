// 调试弹窗
// alert("【调试】工作流+ID绑定版已加载！");

import { extension_settings, getContext } from "../../../extensions.js";
import { eventSource, event_types, saveSettingsDebounced, updateMessageBlock, appendMediaToMessage } from "../../../../script.js";
import { regexFromString } from '../../../utils.js';
import { readLoraState, applyLoraGroup, normalizeLoraEntries, sameLoraEntries, entriesToLoraSyntax, parseLoraText } from './lora-switcher.js';
import { escapeHtmlAttr, makeJobId, replacePendingMarker, replaceImageTag, stripComfyUiMarkup, randomizeWorkflowSeeds } from './gen-control.js';
import {
    MossDirectorService,
    applyMossDirectorBypass,
    applyMossDirectorNodeMode,
    getMessageText,
    normalizeMossDirectorNodeMode,
    renderMossDirectorPanel,
    stripMossDirectorUi,
} from './moss-director.js';

const extensionName = "ST-Comfyui-Simplified";
const extensionFolderPath = `scripts/extensions/third-party/${extensionName}`;
// const COMFY_API_URL = "http://127.0.0.1:8188"; // 删除硬编码地址

const defaultSettings = {
    insertType: 'replace', 
    comfyUrl: "http://127.0.0.1:8188", // 新增：默认地址
    promptInjection: {
        enabled: false, 
        regex: '/<(moss_prompt|moss_page)>((?:(?!<\\/?(?:moss_prompt|moss_page|think_nya|report_nya|story_driver|combat_driver|lore_search|acg_think|think|thinking|reasoning|game|story_scene|moss_cast)\\b)[\\s\\S])*?)<\\/\\1>/g',
        prompt: "",
        position: 'deep_system',
        depth: 0
    },
    // 存储结构： { "WorkflowName": { data: JSON, nodeId: "6", outputNodeId: "9" } }
    savedWorkflows: {}, 
    activeWorkflowName: "",
    // LoRA 切换器：groups = { "组名": [{ name, strength, clipStrength, active, ... }] }
    loraSwitcher: {
        nodeId: "",
        activeGroup: "",
        groups: {},
        showQuickBar: true,
        quickBarOpen: true
    },
    // 手动生成按钮：manual = 收到回复只放「生成插图」按钮，由用户点按钮才发请求；auto = 收到回复立即请求出图
    generationMode: "manual",
    // 每次生成/重抽都用新的随机种子（不勾则始终用工作流里存的固定种子）
    randomizeSeed: true,
    // MOSS Director v6 短场景：默认只展示可编辑预览入口，不自动润色；token 不入设置。
    mossDirectorMode: "manual",
    mossDirectorProfile: "default",
    // 普通生成的 MossDirector 节点 mode；默认 bypass 保持旧行为，短场景成稿始终强制 bypass。
    mossDirectorNodeMode: "bypass"
};

let loadedWorkflowData = null; // 当前加载的完整数据对象 (包含 json 和 id)
let lastComfyError = ""; // 最近一次 ComfyUI 请求失败原因（给按钮 toast / 手动测试 alert 用）
let mossDirectorService = null;
const directorRenderTimers = new Map();

$(function () {
    (async function () {
        extension_settings[extensionName] = extension_settings[extensionName] || {};
        // 合并默认设置
        for (const key in defaultSettings) {
            if (!(key in extension_settings[extensionName])) {
                extension_settings[extensionName][key] = defaultSettings[key];
            }
        }
        // LoRA 切换器是嵌套对象，旧设置里可能缺字段，单独做一次深合并
        const s = extension_settings[extensionName];
        s.loraSwitcher = $.extend(true, {}, defaultSettings.loraSwitcher, s.loraSwitcher || {});
        if (!s.loraSwitcher.groups || typeof s.loraSwitcher.groups !== "object") s.loraSwitcher.groups = {};
        
        // 尝试迁移旧数据 (防止旧版纯JSON数据导致报错)
        migrateOldData();

        // 初始化加载
        loadActiveWorkflowFromSettings();
        // LoRA 切换器：首次使用时把当前工作流的 LoRA 抓成「默认」组，并挂上悬浮快速栏
        ensureLoraDefaultGroup();
        ensurePluginCss();
        ensureLoraQuickBar();
        renderLoraUI();
        initMossDirectorService();

        // 强制UI加载
        setInterval(() => {
            if ($("#comfy_ui_drawer").length > 0) return; 
            const container = $("#extensions_settings");
            if (container.length > 0) injectUI(container);
        }, 1000);

        eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, handlePromptInjection);
        eventSource.on(event_types.MESSAGE_RECEIVED, handleIncomingMessage);
        bindMossDirectorEvents();

        // 消息内的「生成插图」占位按钮 / 图片旁「重抽」按钮（消息会被反复重渲染，所以用委托）
        // 注意：酒馆的 DOMPurify MESSAGE_SANITIZE 钩子会给消息里 HTML 的 class 统一加 custom- 前缀，
        // 所以消息内的按钮/图片一律用 data-comfy-* 属性选择，不能依赖 class 名。
        $(document).on("click", "[data-comfy-gen]", handlePendingGenerateClick);
        $(document).on("click", "[data-comfy-reroll]", handleRerollClick);
        scheduleMossDirectorRenderAll(150);
    })();
});

// 获取当前的 API 地址（去除末尾斜杠）
function getComfyUrl() {
    let url = extension_settings[extensionName].comfyUrl || "http://127.0.0.1:8188";
    return url.replace(/\/$/, "");
}

// 数据迁移函数：将纯 JSON 转换为带 ID 的对象结构
function migrateOldData() {
    const s = extension_settings[extensionName];
    if (!s.savedWorkflows) return;

    for (const key in s.savedWorkflows) {
        const entry = s.savedWorkflows[key];
        // 如果该项没有 .data 属性，说明是旧版的纯 JSON，需要包裹一层
        if (!entry.data && !entry.nodeId) {
            console.log(`[Comfy] 迁移旧数据格式: ${key}`);
            s.savedWorkflows[key] = {
                data: entry,          // 原本的 JSON
                nodeId: "6",          // 默认值
                outputNodeId: ""      // 默认值
            };
        }
    }

    // 旧版默认正则（<pic prompt="..."> 或旧版 MOSS 正则）自动升级到最新防吞标签版
    const LEGACY_REGEX = '/<pic[^>]*\\sprompt="([^"]*)"[^>]*?>/g';
    const PREV_MOSS_REGEX = '/<(?:moss_prompt|moss_page)>([\\s\\S]*?)<\\/(?:moss_prompt|moss_page)>/g';
    const PREV_MOSS_REGEX2 = '/<(moss_prompt|moss_page)>((?:(?!<\\/?(?:moss_prompt|moss_page|think_nya|report_nya|think|thinking|reasoning|game|moss_cast)\\b)[\\s\\S])*?)<\\/\\1>/g';
    const MOSS_REGEX = '/<(moss_prompt|moss_page)>((?:(?!<\\/?(?:moss_prompt|moss_page|think_nya|report_nya|story_driver|combat_driver|lore_search|acg_think|think|thinking|reasoning|game|story_scene|moss_cast)\\b)[\\s\\S])*?)<\\/\\1>/g';
    if (s.promptInjection && (s.promptInjection.regex === LEGACY_REGEX || s.promptInjection.regex === PREV_MOSS_REGEX || s.promptInjection.regex === PREV_MOSS_REGEX2)) {
        s.promptInjection.regex = MOSS_REGEX;
        if (s.insertType === 'inline') {
            s.insertType = 'replace';
        }
        saveSettingsDebounced();
        console.log("[Comfy] 已把默认正则与插入方式自动升级为 MOSS Replace 模式");
    }
}

function loadActiveWorkflowFromSettings() {
    const s = extension_settings[extensionName];
    if (s.activeWorkflowName && s.savedWorkflows && s.savedWorkflows[s.activeWorkflowName]) {
        loadedWorkflowData = s.savedWorkflows[s.activeWorkflowName];
        console.log(`[Comfy] 已加载工作流: ${s.activeWorkflowName} (In: ${loadedWorkflowData.nodeId}, Out: ${loadedWorkflowData.outputNodeId || 'Auto'})`);
    } else {
        loadedWorkflowData = null;
    }
}

async function injectUI(container) {
    let htmlContent = "";
    try { htmlContent = await $.get(`${extensionFolderPath}/settings.html`); } catch (e) {}

    const drawerHtml = `
    <div id="comfy_ui_drawer" class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>ComfyUI Pro 连接器</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="display:none;">${htmlContent}</div>
    </div>`;

    container.prepend(drawerHtml);
    bindUIEvents();
    ensurePluginCss();
    ensureLoraQuickBar();
    
    // 初始化 UI 状态
    updateGlobalSettingsUI();
    renderWorkflowList();
    renderLoraUI();
    if ($("#comfy_lora_manual_text").length && !String($("#comfy_lora_manual_text").val() || "").trim()) {
        loadGroupTextToTextarea(getLoraSwitcher().activeGroup);
    }
    // 如果有加载的工作流，立刻更新 ID 输入框的显示
    if (loadedWorkflowData) {
        updateIdInputs(loadedWorkflowData.nodeId, loadedWorkflowData.outputNodeId);
    }
}

function renderWorkflowList() {
    const s = extension_settings[extensionName];
    const $select = $("#comfy_workflow_select");
    $select.empty();
    
    $select.append(`<option value="" disabled ${!s.activeWorkflowName ? 'selected' : ''}>-- 请选择或导入 --</option>`);

    if (s.savedWorkflows) {
        Object.keys(s.savedWorkflows).forEach(name => {
            const selected = name === s.activeWorkflowName ? "selected" : "";
            $select.append(`<option value="${name}" ${selected}>${name}</option>`);
        });
    }
    
    updateStatusText();
}

function updateStatusText() {
    const s = extension_settings[extensionName];
    if (loadedWorkflowData) {
        $("#comfy_file_status").html(`✅ 当前: <b>${s.activeWorkflowName}</b>`).css("color", "#90ff90");
    } else {
        $("#comfy_file_status").text("(未加载工作流)").css("color", "#aaa");
    }
}

// 辅助函数：更新界面上的 ID 输入框
function updateIdInputs(nid, oid) {
    $("#comfy_node_id").val(nid || "6");
    $("#comfy_output_node_id").val(oid || "");
}

function bindUIEvents() {
    $("#comfy_ui_drawer .inline-drawer-toggle").off("click").on("click", function(e) {
        e.stopPropagation(); e.preventDefault();
        $(this).parent().find(".inline-drawer-content").slideToggle(200);
        $(this).find(".inline-drawer-icon").toggleClass("down up");
    });

    // 0. 保存地址配置
    $("#comfy_api_url").on("input", function() {
        extension_settings[extensionName].comfyUrl = $(this).val();
        saveSettingsDebounced();
    });

    // 1. 上传并保存 (初始化 ID)
    $("#comfy_upload_json").on("change", function(e) {
        const file = e.target.files[0];
        if(!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            try {
                const json = JSON.parse(ev.target.result);
                const name = file.name.replace(/\.json$/i, "");
                
                // 保存新结构：包含 JSON 和 默认 ID
                if (!extension_settings[extensionName].savedWorkflows) extension_settings[extensionName].savedWorkflows = {};
                
                // 如果已存在，保留之前的 ID 配置，只更新 JSON；如果是新的，用默认值
                const existing = extension_settings[extensionName].savedWorkflows[name];
                
                extension_settings[extensionName].savedWorkflows[name] = {
                    data: json,
                    nodeId: existing ? existing.nodeId : "6",
                    outputNodeId: existing ? existing.outputNodeId : ""
                };

                extension_settings[extensionName].activeWorkflowName = name;
                saveSettingsDebounced();
                
                loadActiveWorkflowFromSettings();
                renderWorkflowList();
                ensureLoraDefaultGroup();
                renderLoraUI();
                // 上传后，UI 也要更新为这个工作流的 ID
                updateIdInputs(extension_settings[extensionName].savedWorkflows[name].nodeId, extension_settings[extensionName].savedWorkflows[name].outputNodeId);
                
                toastr.success(`工作流 "${name}" 已导入`);
            } catch(err) { 
                console.error(err);
                toastr.error("JSON 解析错误"); 
            }
            $(this).val('');
        };
        reader.readAsText(file);
    });

    // 2. 下拉菜单切换 (自动加载对应的 ID)
    $("#comfy_workflow_select").on("change", function() {
        const name = $(this).val();
        if (name) {
            extension_settings[extensionName].activeWorkflowName = name;
            saveSettingsDebounced();
            loadActiveWorkflowFromSettings();
            updateStatusText();
            
            // 关键：切换工作流时，界面 ID 变更为该工作流保存的 ID
            if (loadedWorkflowData) {
                updateIdInputs(loadedWorkflowData.nodeId, loadedWorkflowData.outputNodeId);
            }
            ensureLoraDefaultGroup();
            renderLoraUI();
        }
    });

    // 3. 删除当前工作流
    $("#comfy_btn_delete_wf").on("click", function() {
        const name = extension_settings[extensionName].activeWorkflowName;
        if (!name || !extension_settings[extensionName].savedWorkflows[name]) return;
        
        if (confirm(`确定要删除工作流 "${name}" 吗?`)) {
            delete extension_settings[extensionName].savedWorkflows[name];
            extension_settings[extensionName].activeWorkflowName = "";
            saveSettingsDebounced();
            loadActiveWorkflowFromSettings();
            renderWorkflowList();
            updateIdInputs("6", ""); // 重置为默认
            renderLoraUI();
            toastr.info("工作流已删除");
        }
    });

    // 4. 保存 ID (保存到当前选中的工作流中)
    $("#comfy_btn_save_id").on("click", () => {
        const s = extension_settings[extensionName];
        const currentName = s.activeWorkflowName;

        if (!currentName || !s.savedWorkflows[currentName]) {
            toastr.warning("请先选择或导入一个工作流，才能保存 ID 配置。");
            return;
        }

        const nodeIdVal = $("#comfy_node_id").val();
        const outputIdVal = $("#comfy_output_node_id").val();

        // 更新内存对象
        s.savedWorkflows[currentName].nodeId = nodeIdVal;
        s.savedWorkflows[currentName].outputNodeId = outputIdVal;
        
        // 同时也更新一下 active 的缓存
        loadedWorkflowData.nodeId = nodeIdVal;
        loadedWorkflowData.outputNodeId = outputIdVal;

        saveSettingsDebounced();
        toastr.success(`已保存 "${currentName}" 的节点配置 (In:${nodeIdVal}, Out:${outputIdVal || 'Auto'})`);
    });

    $("#image_generation_insert_type").on("change", function() { extension_settings[extensionName].insertType = $(this).val(); saveSettingsDebounced(); });
    $("#prompt_injection_regex").on("input", function() { extension_settings[extensionName].promptInjection.regex = $(this).val(); saveSettingsDebounced(); });
    
    $("#comfy_btn_reset").on("click", (e) => { e.stopPropagation(); $("#comfy_global_status").text("状态已重置"); });
    $("#comfy_btn_generate").on("click", async (e) => { e.stopPropagation(); const p = $("#comfy_test_prompt").val(); if(p) await runComfyGeneration(p, "manual"); });
    $("#comfy_ui_drawer .inline-drawer-content").on("click", (e) => e.stopPropagation());

    // ---- LoRA 切换器 ----
    $("#comfy_lora_node_id").on("change", function() {
        getLoraSwitcher().nodeId = String($(this).val() || "").trim();
        saveSettingsDebounced();
        renderLoraUI();
    });

    $("#comfy_lora_show_quickbar").on("change", function() {
        getLoraSwitcher().showQuickBar = $(this).is(":checked");
        saveSettingsDebounced();
        renderLoraUI();
    });

    // ---- 生成控制（手动按钮 / 自动；随机种子）----
    $("#comfy_generation_mode").on("change", function() {
        extension_settings[extensionName].generationMode = $(this).val() === "auto" ? "auto" : "manual";
        saveSettingsDebounced();
    });

    $("#comfy_randomize_seed").on("change", function() {
        extension_settings[extensionName].randomizeSeed = $(this).is(":checked");
        saveSettingsDebounced();
    });

    // ---- MOSS Director v6 短场景导演 ----
    $("#moss_director_mode").on("change", function() {
        extension_settings[extensionName].mossDirectorMode = $(this).val() === "auto" ? "auto" : "manual";
        saveSettingsDebounced();
    });
    $("#moss_director_node_mode").on("change", function() {
        extension_settings[extensionName].mossDirectorNodeMode = normalizeMossDirectorNodeMode($(this).val());
        saveSettingsDebounced();
    });
    // 可选访问令牌仅保存在 mossDirectorService 的内存字段；input 事件不调用 saveSettingsDebounced。
    $("#moss_director_token").on("input", function() {
        if (mossDirectorService) mossDirectorService.setToken($(this).val());
    });

    // 注意：.inline-drawer-content 自身绑了 stopPropagation，所以委托要挂在它身上（同一元素上两个处理器都会执行）
    $("#comfy_ui_drawer .inline-drawer-content").on("click", ".comfy-lora-chip", function(e) {
        e.stopPropagation();
        applyLoraGroupToWorkflow($(this).attr("data-group"));
    });

    $("#comfy_lora_btn_save_group").on("click", function() {
        const gs = getLoraSwitcher();
        const name = String($("#comfy_lora_new_group").val() || "").trim();
        if (!name) { toastr.warning("先给 LoRA 组起个名字"); return; }
        const state = getCurrentLoraState();
        if (!state.ok) { toastr.warning(state.error || "当前工作流没有可保存的 LoRA"); return; }
        if (gs.groups[name] && !confirm(`LoRA 组「${name}」已存在，覆盖吗？`)) return;
        gs.groups[name] = cloneLoraEntries(state.entries);
        gs.activeGroup = name;
        $("#comfy_lora_new_group").val("");
        saveSettingsDebounced();
        renderLoraUI();
        toastr.success(`已保存 LoRA 组「${name}」（${state.entries.filter(e => e.active).length} 个生效）`);
    });

    $("#comfy_lora_btn_update_group").on("click", function() {
        const gs = getLoraSwitcher();
        const name = gs.activeGroup;
        if (!name || !gs.groups[name]) { toastr.warning("先点选一个 LoRA 组"); return; }
        const state = getCurrentLoraState();
        if (!state.ok) { toastr.warning(state.error || "当前工作流没有可保存的 LoRA"); return; }
        gs.groups[name] = cloneLoraEntries(state.entries);
        saveSettingsDebounced();
        renderLoraUI();
        toastr.success(`已用当前工作流的 LoRA 更新组「${name}」`);
    });

    $("#comfy_lora_btn_delete_group").on("click", function() {
        const gs = getLoraSwitcher();
        const name = gs.activeGroup;
        if (!name || !gs.groups[name]) { toastr.warning("先点选一个 LoRA 组"); return; }
        if (!confirm(`确定删除 LoRA 组「${name}」吗？`)) return;
        delete gs.groups[name];
        gs.activeGroup = "";
        saveSettingsDebounced();
        renderLoraUI();
        toastr.info(`LoRA 组「${name}」已删除`);
    });

    $("#comfy_lora_btn_refresh").on("click", function() {
        renderLoraUI();
    });

    // 手动输入 LoRA 串：保存为新组（用上面的新组名输入框）/ 载入选中组 / 更新选中组
    $("#comfy_lora_btn_save_text").on("click", function() {
        const name = String($("#comfy_lora_new_group").val() || "").trim();
        if (!name) { toastr.warning("先在「新组名」输入框填写组名"); return; }
        if (saveGroupFromTextarea(name)) $("#comfy_lora_new_group").val("");
    });

    $("#comfy_lora_btn_load_text").on("click", function() {
        const gs = getLoraSwitcher();
        const name = gs.activeGroup;
        if (!name || !gs.groups[name]) { toastr.warning("先点选一个 LoRA 组"); return; }
        loadGroupTextToTextarea(name);
        toastr.info(`已把组「${name}」的 LoRA 串载入文本框`);
    });

    $("#comfy_lora_btn_update_text").on("click", function() {
        const gs = getLoraSwitcher();
        const name = gs.activeGroup;
        if (!name || !gs.groups[name]) { toastr.warning("先点选一个 LoRA 组"); return; }
        saveGroupFromTextarea(name);
    });

    $("#comfy_lora_current_list").on("change", ".comfy-lora-row input", function() {
        const $row = $(this).closest(".comfy-lora-row");
        const index = Number($row.attr("data-index"));
        const state = getCurrentLoraState();
        if (!state.ok || !state.entries[index]) return;

        const entries = cloneLoraEntries(state.entries);
        const entry = entries[index];
        entry.active = $row.find(".comfy-lora-active").is(":checked");
        const modelVal = Number($row.find(".comfy-lora-strength").val());
        const clipVal = Number($row.find(".comfy-lora-clip").val());
        entry.strength = Number.isFinite(modelVal) ? modelVal : state.entries[index].strength;
        entry.clipStrength = Number.isFinite(clipVal) ? clipVal : state.entries[index].clipStrength;

        // 和 LoraManager 控件一致：未展开时 CLIP 强度跟随模型强度
        const cls = String($(this).attr("class") || "");
        if (cls.includes("comfy-lora-strength") && !entry.expanded) {
            entry.clipStrength = entry.strength;
        } else if (cls.includes("comfy-lora-clip")) {
            entry.expanded = entry.clipStrength !== entry.strength;
        }
        writeLoraEntriesToWorkflow(entries);
    });
}

function updateGlobalSettingsUI() {
    const s = extension_settings[extensionName];
    if(!s) return;
    $("#comfy_api_url").val(s.comfyUrl || "http://127.0.0.1:8188"); // 更新地址输入框
    $("#image_generation_insert_type").val(s.insertType || "inline");
    $("#prompt_injection_regex").val(s.promptInjection.regex);
    $("#comfy_lora_node_id").val(s.loraSwitcher.nodeId || "");
    $("#comfy_lora_show_quickbar").prop("checked", s.loraSwitcher.showQuickBar !== false);
    $("#comfy_generation_mode").val(s.generationMode === "auto" ? "auto" : "manual");
    $("#comfy_randomize_seed").prop("checked", s.randomizeSeed !== false);
    $("#moss_director_mode").val(s.mossDirectorMode === "auto" ? "auto" : "manual");
    $("#moss_director_node_mode").val(normalizeMossDirectorNodeMode(s.mossDirectorNodeMode));
}

// ===================== LoRA 切换器 =====================

const LORA_KIND_LABELS = {
    "loramanager": "LoraManager 加载器",
    "loramanager-text": "LoraManager 文本加载器",
    "loraloader": "LoraLoader",
    "loraloader-model": "LoraLoaderModelOnly"
};

function getLoraSwitcher() {
    const s = extension_settings[extensionName];
    if (!s.loraSwitcher) s.loraSwitcher = $.extend(true, {}, defaultSettings.loraSwitcher);
    if (!s.loraSwitcher.groups) s.loraSwitcher.groups = {};
    return s.loraSwitcher;
}

function cloneLoraEntries(entries) {
    return normalizeLoraEntries(entries).map(e => ({ ...e }));
}

function getCurrentLoraState() {
    const wf = loadedWorkflowData && loadedWorkflowData.data;
    if (!wf) return { ok: false, error: "尚未加载工作流", nodeId: "", kind: "", entries: [] };
    return readLoraState(wf, getLoraSwitcher().nodeId || "");
}

function ensurePluginCss() {
    for (const file of ["lora-switcher.css", "gen-control.css", "moss-director.css"]) {
        const id = "comfy-css-" + file.replace(/\W+/g, "-");
        if (document.getElementById(id)) continue;
        const link = document.createElement("link");
        link.id = id;
        link.rel = "stylesheet";
        link.href = `${extensionFolderPath}/${file}`;
        document.head.appendChild(link);
    }
}

function ensureLoraDefaultGroup() {
    const gs = getLoraSwitcher();
    if (Object.keys(gs.groups).length) return;
    const state = getCurrentLoraState();
    if (!state.ok || !state.entries.length) return;
    gs.groups["默认"] = cloneLoraEntries(state.entries);
    gs.activeGroup = "默认";
    saveSettingsDebounced();
}

function renderLoraChips($container, compact) {
    const gs = getLoraSwitcher();
    $container.empty();
    const names = Object.keys(gs.groups);
    if (!names.length) {
        $container.append($("<span class='comfy-lora-empty'>").text("还没有 LoRA 组"));
        return;
    }
    for (const name of names) {
        const entries = normalizeLoraEntries(gs.groups[name]);
        const active = entries.filter(e => e.active).length;
        const $chip = $("<button type='button' class='comfy-lora-chip'>")
            .attr("data-group", name)
            .attr("title", `${name} · ${active}/${entries.length} 生效`)
            .toggleClass("active", gs.activeGroup === name);
        $chip.append($("<span class='comfy-lora-chip-name'>").text(name));
        $chip.append($("<small class='comfy-lora-chip-count'>").text(compact ? String(active) : `${active}/${entries.length}`));
        $container.append($chip);
    }
}

function ensureLoraQuickBar() {
    if ($("#comfy_lora_quickbar").length) return;
    const $bar = $(`
        <div id="comfy_lora_quickbar" class="comfy-lora-quickbar comfy-lora-collapsed">
            <div class="comfy-lora-qb-head">
                <button type="button" class="comfy-lora-qb-toggle" title="展开 / 收起 LoRA 快速切换">🎨 <span class="comfy-lora-qb-label">LoRA</span> <span class="comfy-lora-qb-caret">▾</span></button>
            </div>
            <div class="comfy-lora-qb-body">
                <div class="comfy-lora-chips comfy-lora-qb-chips"></div>
                <div class="comfy-lora-qb-current"></div>
            </div>
        </div>`);
    $("body").append($bar);
    $bar.on("click", ".comfy-lora-qb-toggle", function(e) {
        e.stopPropagation();
        const cur = getLoraSwitcher();
        cur.quickBarOpen = !cur.quickBarOpen;
        saveSettingsDebounced();
        renderLoraQuickBar();
    });
    $bar.on("click", ".comfy-lora-chip", function(e) {
        e.stopPropagation();
        applyLoraGroupToWorkflow($(this).attr("data-group"));
    });
}

function renderLoraQuickBar() {
    const $bar = $("#comfy_lora_quickbar");
    if (!$bar.length) return;
    const gs = getLoraSwitcher();
    const hasGroups = Object.keys(gs.groups).length > 0;
    const visible = gs.showQuickBar !== false && hasGroups;
    $bar.toggle(visible);
    if (!visible) return;

    $bar.toggleClass("comfy-lora-collapsed", gs.quickBarOpen === false);
    renderLoraChips($bar.find(".comfy-lora-qb-chips"), true);

    const $cur = $bar.find(".comfy-lora-qb-current");
    const state = getCurrentLoraState();
    if (!state.ok) {
        $cur.text(state.error);
    } else {
        const names = state.entries.filter(e => e.active).map(e => e.name);
        $cur.text(names.length ? `当前: ${names.join(" + ")}` : "当前: 无生效 LoRA");
    }
}

function renderLoraUI() {
    const gs = getLoraSwitcher();
    ensureLoraQuickBar();

    const $chips = $("#comfy_lora_group_chips");
    if ($chips.length) renderLoraChips($chips, false);

    const state = getCurrentLoraState();
    const $status = $("#comfy_lora_node_status");
    if ($status.length) {
        if (!state.ok) {
            $status.text(`⚠️ ${state.error}`).css("color", "#ffb46b");
        } else {
            const active = state.entries.filter(e => e.active).length;
            let text = `节点 ${state.nodeId} · ${LORA_KIND_LABELS[state.kind] || state.kind} · 生效 ${active}/${state.entries.length}`;
            if (gs.activeGroup && gs.groups[gs.activeGroup] && !sameLoraEntries(state.entries, gs.groups[gs.activeGroup])) {
                text += ` · 与组「${gs.activeGroup}」不一致`;
            }
            $status.text(text).css("color", "#9fe29f");
        }
    }

    const $list = $("#comfy_lora_current_list");
    if ($list.length) {
        $list.empty();
        if (!state.ok) {
            $list.append($("<div class='comfy-lora-empty'>").text("加载 API 格式工作流并选中 LoRA 节点后，这里显示当前 LoRA。"));
        } else if (!state.entries.length) {
            $list.append($("<div class='comfy-lora-empty'>").text("当前节点没有 LoRA。"));
        } else {
            state.entries.forEach((entry, index) => {
                const $row = $("<div class='comfy-lora-row'>").toggleClass("off", !entry.active).attr("data-index", index);
                const $check = $("<input type='checkbox' class='comfy-lora-active'>").prop("checked", !!entry.active).attr("title", "启用 / 停用");
                const $name = $("<span class='comfy-lora-name'>").text(entry.name).attr("title", entry.name);
                const $strength = $("<input type='number' class='comfy-lora-strength' step='0.05' min='-10' max='10'>")
                    .val(entry.strength).attr("title", "模型强度 strength");
                const $clip = $("<input type='number' class='comfy-lora-clip' step='0.05' min='-10' max='10'>")
                    .val(entry.clipStrength).attr("title", "CLIP 强度 clipStrength");
                $row.append($check, $name, $strength, $clip);
                $list.append($row);
            });
        }
    }

    $("#comfy_lora_show_quickbar").prop("checked", gs.showQuickBar !== false);
    $("#comfy_lora_node_id").val(gs.nodeId || "");
    renderLoraQuickBar();
}

function writeLoraEntriesToWorkflow(entries) {
    const wf = loadedWorkflowData && loadedWorkflowData.data;
    if (!wf) { toastr.warning("尚未加载工作流"); return; }
    const gs = getLoraSwitcher();
    const res = applyLoraGroup(wf, entries, gs.nodeId || "");
    if (!res.ok) { toastr.warning(res.error || "写入 LoRA 失败"); return; }
    saveSettingsDebounced();
    renderLoraUI();
}

function applyLoraGroupToWorkflow(name) {
    if (!name) return;
    const gs = getLoraSwitcher();
    const group = gs.groups[name];
    if (!group) return;
    const wf = loadedWorkflowData && loadedWorkflowData.data;
    if (!wf) { toastr.warning("尚未加载工作流，无法切换 LoRA 组"); return; }
    const res = applyLoraGroup(wf, group, gs.nodeId || "");
    if (!res.ok) { toastr.warning(res.error || "切换 LoRA 组失败"); return; }
    gs.activeGroup = name;
    saveSettingsDebounced();
    renderLoraUI();
    loadGroupTextToTextarea(name);
    toastr.success(`LoRA 组「${name}」已生效（${res.activeCount} 个 LoRA）`);
}

function loadGroupTextToTextarea(name) {
    const $ta = $("#comfy_lora_manual_text");
    if (!$ta.length) return;
    const gs = getLoraSwitcher();
    const group = name && gs.groups ? gs.groups[name] : null;
    $ta.val(group ? entriesToLoraSyntax(group) : "");
}

// 文本框内容 → 解析成 LoRA 条目 → 存进组并尽量应用到当前工作流（已有同名组时先确认覆盖）
function saveGroupFromTextarea(name) {
    const gs = getLoraSwitcher();
    const entries = normalizeLoraEntries(parseLoraText($("#comfy_lora_manual_text").val() || ""));
    if (!entries.length) {
        toastr.warning("没有识别到 LoRA：用 <lora:名字:强度> 标签，或每行写「名字 强度」");
        return false;
    }
    if (gs.groups[name] && !confirm(`LoRA 组「${name}」已存在，覆盖吗？`)) return false;
    gs.groups[name] = entries;
    gs.activeGroup = name;
    const wf = loadedWorkflowData && loadedWorkflowData.data;
    const res = wf ? applyLoraGroup(wf, entries, gs.nodeId || "") : { ok: false, error: "尚未加载工作流" };
    saveSettingsDebounced();
    renderLoraUI();
    loadGroupTextToTextarea(name);
    if (res.ok) toastr.success(`LoRA 组「${name}」已保存并应用（${res.activeCount} 个生效）`);
    else toastr.info(`LoRA 组「${name}」已保存（未应用到工作流：${res.error || "未知原因"}）`);
    return true;
}

async function handlePromptInjection(eventData) {
    // 不做提示词注入（由世界书控制）；只在发给 AI 的聊天上下文里剥掉插件自己的图片 / 生成按钮标记，
    // 防止 AI 在历史里看到 <span class="comfy-gen-btn"> 或重抽按钮（预设隐藏正则之外再兜底一层）。
    const chat = eventData && Array.isArray(eventData.chat) ? eventData.chat : null;
    if (!chat) return;
    for (const item of chat) {
        if (!item || typeof item.content !== "string") continue;
        // 兜底清除误入主历史/旧存档的旧 Comfy 控件与新导演面板；extra 不在发送内容里。
        item.content = stripMossDirectorUi(stripComfyUiMarkup(item.content));
    }
}

function getGenerationMode() {
    return extension_settings[extensionName].generationMode === "auto" ? "auto" : "manual";
}

function setMessageText(message, text) {
    message.mes = text;
    if (Array.isArray(message.swipes) && typeof message.swipe_id === 'number') {
        message.swipes[message.swipe_id] = text;
    }
}

function ensureComfyJobs(message) {
    if (!message.extra || typeof message.extra !== "object") message.extra = {};
    if (!message.extra.comfyJobs || typeof message.extra.comfyJobs !== "object") message.extra.comfyJobs = {};
    return message.extra.comfyJobs;
}

// 等待 ComfyUI 出图期间用户可能切换了聊天：回来后如果不在同一个聊天里就别再动 DOM。
function isSameChat(context, chatRef, chatFileId) {
    const cur = getContext();
    if (cur.chat !== chatRef) return false;
    if (chatFileId && typeof cur.getCurrentChatId === "function" && cur.getCurrentChatId() !== chatFileId) return false;
    return true;
}

function buildPendingHtml(jobId) {
    return `<span class="comfy-gen-btn" data-comfy-gen="1" data-comfy-job="${escapeHtmlAttr(jobId)}" role="button" title="点击让 ComfyUI 生成这张插图">🎨 生成插图</span>`;
}

function buildImageTag(imgUrl, prompt, imgId) {
    const safeTitle = escapeHtmlAttr(prompt);
    return `<img class="st-comfy-inline-img" data-comfy-img="${escapeHtmlAttr(imgId)}" src="${escapeHtmlAttr(imgUrl)}" title="${safeTitle}" style="max-width:80%; border-radius:5px; cursor:pointer;" onclick="window.open(this.src)">`;
}

function buildImageHtml(imgUrl, prompt, imgId) {
    return `<br>${buildImageTag(imgUrl, prompt, imgId)}<span class="comfy-reroll-btn" data-comfy-reroll="1" data-comfy-img="${escapeHtmlAttr(imgId)}" role="button" title="重新抽卡（换一个种子再生成）">🔄 重抽</span><br>`;
}

// 酒馆设置「Show <tags> in responses（encode_tags）」开启时，消息里的 HTML 会被转义成纯文字，按钮无法渲染。
// 渲染后做一次探测并提示（只提示一次，避免刷屏）。
let comfyEncodeTagsWarned = false;
function warnIfComfyMarkupEscaped(mesid) {
    if (comfyEncodeTagsWarned) return;
    const $text = $(`.mes[mesid="${mesid}"] .mes_text`);
    if (!$text.length || $text.find("[data-comfy-gen]").length) return;
    if (String($text.text() || "").includes("comfy-gen-btn")) {
        comfyEncodeTagsWarned = true;
        toastr.warning("「生成插图」按钮被酒馆转义成了文字：请到用户设置关闭「Show <tags> in responses（显示标签）」后刷新页面", "生成按钮", { timeOut: 8000 });
    }
}

// 用户点击「生成插图」占位按钮：此时才真正向 ComfyUI 发送请求（手动模式 / 自动模式失败后的重试共用）。
async function handlePendingGenerateClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const $btn = $(this);
    if ($btn.hasClass("is-loading")) return;

    const $mesEl = $btn.closest(".mes");
    const mesid = Number($mesEl.attr("mesid"));
    const context = getContext();
    const chatRef = context.chat;
    const chatFileId = typeof context.getCurrentChatId === "function" ? context.getCurrentChatId() : "";
    const message = chatRef && chatRef[mesid];
    const jobId = $btn.attr("data-comfy-job");
    const job = message && message.extra && message.extra.comfyJobs && message.extra.comfyJobs[jobId];
    if (!message || !job || !job.prompt) {
        toastr.warning("找不到这条生成任务（可能消息已被编辑）");
        return;
    }
    if (!loadedWorkflowData) {
        toastr.warning("未加载工作流，无法生成");
        return;
    }

    $btn.addClass("is-loading").removeClass("is-failed").text("⏳ 生成中...");
    const imgUrl = await runComfyGeneration(job.prompt, "button");
    if (!isSameChat(context, chatRef, chatFileId)) return; // 等待期间切换了聊天，不再改旧消息

    if (!imgUrl) {
        job.status = "failed";
        job.error = lastComfyError || "";
        $btn.removeClass("is-loading").addClass("is-failed").text("⚠️ 生成失败，点此重试");
        toastr.error(`生成失败${lastComfyError ? "：" + lastComfyError : ""}`);
        return;
    }

    job.status = "done";
    job.url = imgUrl;
    job.error = "";
    const imgId = makeJobId();
    const res = replacePendingMarker(message.mes, jobId, buildImageHtml(imgUrl, job.prompt, imgId));
    if (!res.replaced) {
        toastr.warning("图片已生成，但消息里找不到生成按钮（消息可能已被编辑或切换了回复）");
        return;
    }
    setMessageText(message, res.mes);
    updateMessageBlock(mesid, message);
    context.saveChat();
    toastr.success("插图已生成");
}

// 用户点击图片旁的「重抽」：用原提示词 + 新随机种子重新出图，并替换消息里那张图。
async function handleRerollClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const $btn = $(this);
    if ($btn.hasClass("is-loading")) return;

    const $mesEl = $btn.closest(".mes");
    const mesid = Number($mesEl.attr("mesid"));
    const context = getContext();
    const chatRef = context.chat;
    const chatFileId = typeof context.getCurrentChatId === "function" ? context.getCurrentChatId() : "";
    const message = chatRef && chatRef[mesid];
    if (!message) return;

    const imgId = $btn.attr("data-comfy-img");
    let $img = $mesEl.find("img[data-comfy-img]").filter(function() {
        return $(this).attr("data-comfy-img") === imgId;
    }).first();
    if (!$img.length) $img = $btn.prevAll("img").first();
    const prompt = $img.length ? $img.attr("title") : "";
    if (!prompt) {
        toastr.warning("找不到这张图的提示词，无法重抽");
        return;
    }
    if (!loadedWorkflowData) {
        toastr.warning("未加载工作流，无法重抽");
        return;
    }

    const oldLabel = $btn.text();
    $btn.addClass("is-loading").text("⏳");
    const imgUrl = await runComfyGeneration(prompt, "button", { forceRandomSeed: true });
    if (!isSameChat(context, chatRef, chatFileId)) return;
    if (!imgUrl) {
        $btn.removeClass("is-loading").text(oldLabel);
        toastr.error(`重抽失败${lastComfyError ? "：" + lastComfyError : ""}`);
        return;
    }

    const res = replaceImageTag(message.mes, imgId, buildImageTag(imgUrl, prompt, imgId));
    if (!res.replaced) {
        $btn.removeClass("is-loading").text(oldLabel);
        toastr.warning("重抽完成，但消息里找不到这张图的记录");
        return;
    }
    setMessageText(message, res.mes);
    updateMessageBlock(mesid, message);
    context.saveChat();
    toastr.success("已重新抽卡");
}

function initMossDirectorService() {
    if (mossDirectorService) return;
    mossDirectorService = new MossDirectorService({
        getContext,
        getSettings: () => extension_settings[extensionName] || {},
        getWorkflow: () => (loadedWorkflowData && loadedWorkflowData.data) || null,
        getBaseUrl: getComfyUrl,
        submit: async (prompt, options = {}) => {
            const url = await runComfyGeneration(prompt, "moss-director", { forceRandomSeed: options.forceRandomSeed === true });
            if (!url) throw new Error(lastComfyError || "出图失败");
            return url;
        },
        persist: () => {
            const current = getContext();
            if (current && typeof current.saveChat === "function") {
                try {
                    const pending = current.saveChat();
                    if (pending && typeof pending.catch === "function") pending.catch(err => console.error("[MossDirector] saveChat", err));
                } catch (err) { console.error("[MossDirector] saveChat", err); }
            }
        },
        onChange: ({ msgId }) => {
            if (Number.isInteger(msgId) && msgId >= 0) scheduleMossDirectorRender(msgId, 40);
        },
    });
}

function resolveMossDirectorMessageId(arg) {
    const context = getContext();
    if (!context || !Array.isArray(context.chat)) return -1;
    let candidate = arg;
    if (arg && typeof arg === "object") candidate = arg.messageId ?? arg.message_id ?? arg.mesid ?? arg.id;
    let id = Number(candidate);
    if (Number.isInteger(id) && id >= 0 && context.chat[id]) return id;
    const $last = $("#chat .mes[mesid]").last();
    id = Number($last.attr("mesid"));
    if (Number.isInteger(id) && id >= 0 && context.chat[id]) return id;
    return context.chat.length - 1;
}

// 面板作为消息的附加 DOM 节点存在；不写 message.mes / swipes，主历史保持干净。
function renderMossDirectorMessage(msgId) {
    if (!mossDirectorService) return true;
    const id = Number(msgId);
    if (!Number.isInteger(id) || id < 0) return true;
    const info = mossDirectorService.syncMessage(id, { silent: true });
    const context = getContext();
    if (!context || !Array.isArray(context.chat) || context.chat[id] !== info.message) return false;
    const $mes = $(`.mes[mesid="${id}"]`);
    if (!$mes.length) return false;
    $mes.children("moss-director-panel").remove();
    if (!info.ok || !info.slice.scenes.length) return true;
    const mode = extension_settings[extensionName].mossDirectorMode === "auto" ? "auto" : "manual";
    const $panel = $(renderMossDirectorPanel(info.slice, { mode }));
    $panel.attr("data-moss-message", String(id));
    $mes.append($panel);
    return true;
}

function scheduleMossDirectorRender(msgId, delay = 0, attempt = 0) {
    const id = Number(msgId);
    if (!Number.isInteger(id) || id < 0 || directorRenderTimers.has(id)) return;
    const timer = setTimeout(() => {
        directorRenderTimers.delete(id);
        let found = true;
        try { found = renderMossDirectorMessage(id); }
        catch (err) { console.error("[MossDirector] render", err); }
        if (!found && attempt < 8) scheduleMossDirectorRender(id, 100, attempt + 1);
    }, Math.max(0, delay));
    directorRenderTimers.set(id, timer);
}

function scheduleMossDirectorRenderAll(delay = 0) {
    const context = getContext();
    if (!context || !Array.isArray(context.chat)) return;
    context.chat.forEach((message, id) => {
        if (!message || message.is_user) return;
        if (message.extra && message.extra.mossDirector) scheduleMossDirectorRender(id, delay);
        else if (/<moss_scene\b/i.test(getMessageText(message))) scheduleMossDirectorRender(id, delay);
    });
}

async function handleMossDirectorAction(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!mossDirectorService) return;
    const $btn = $(event.currentTarget);
    if ($btn.prop("disabled") || $btn.hasClass("is-loading")) return;
    const $panel = $btn.closest("[data-moss-panel]");
    const msgId = Number($panel.attr("data-moss-message"));
    const sceneId = String($btn.attr("data-moss-scene") || "");
    const action = String($btn.attr("data-moss-action") || "");
    if (!Number.isInteger(msgId) || !sceneId) return;
    $btn.addClass("is-loading").prop("disabled", true);
    let result;
    try {
        if (action === "prepare") result = await mossDirectorService.prepareScene(msgId, sceneId);
        else if (action === "submit") result = await mossDirectorService.submitScene(msgId, sceneId);
        else if (action === "reroll") result = await mossDirectorService.rerollScene(msgId, sceneId);
        else return;
    } catch (err) {
        result = { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
        $btn.removeClass("is-loading");
    }
    if (!result || result.stale) return;
    if (!result.ok) { toastr.error(`MOSS 导演：${result.error || "请求失败"}`); return; }
    if (action === "prepare" && !result.cached) toastr.success("场景预览已就绪，可编辑后再生成图片");
    else if (action === "submit") toastr.success("场景图片已生成");
    else if (action === "reroll") toastr.success("已重抽图片（复用原稿，未重复润色）");
}

function handleMossDirectorDraftInput(event) {
    if (!mossDirectorService) return;
    const $input = $(event.currentTarget);
    const $panel = $input.closest("[data-moss-panel]");
    const msgId = Number($panel.attr("data-moss-message"));
    const sceneId = String($input.attr("data-moss-draft") || "");
    if (!Number.isInteger(msgId) || !sceneId) return;
    const result = mossDirectorService.editScene(msgId, sceneId, $input.val(), { silent: true });
    if (!result.ok && !result.unchanged) scheduleMossDirectorRender(msgId, 30);
}

function bindMossDirectorEvents() {
    const on = (name, handler) => { if (event_types[name]) eventSource.on(event_types[name], handler); };
    const argOf = (arg) => (arg && typeof arg === "object" ? (arg.messageId ?? arg.message_id ?? arg.mesid ?? arg.id) : arg);
    for (const name of ["CHARACTER_MESSAGE_RENDERED", "MESSAGE_SWIPED", "MESSAGE_EDITED", "MESSAGE_UPDATED"]) {
        on(name, arg => scheduleMossDirectorRender(resolveMossDirectorMessageId(argOf(arg)), 60));
    }
    on("CHAT_CHANGED", () => scheduleMossDirectorRenderAll(80));
    on("MESSAGE_DELETED", () => scheduleMossDirectorRenderAll(80));
    $(document).on("click", "[data-moss-action]", handleMossDirectorAction);
    $(document).on("input", "[data-moss-draft]", handleMossDirectorDraftInput);
}

function handleMossDirectorIncoming(msgId) {
    if (!mossDirectorService) return;
    mossDirectorService.syncMessage(msgId);
    scheduleMossDirectorRender(msgId, 120);
    if (extension_settings[extensionName].mossDirectorMode !== "auto") return;
    mossDirectorService.autoProcess(msgId).then(result => {
        if (!result || result.skipped) return;
        for (const item of result.results || []) {
            if (item && !item.ok && !item.stale) toastr.error(`MOSS 自动预览失败：${item.error || "请手动重试"}`);
        }
    }).catch(err => console.error("[MossDirector] auto", err));
}

async function handleIncomingMessage(msgId) {
    const s = extension_settings[extensionName];
    if (!s) return;

    const context = getContext();
    const lastMsgId = (typeof msgId === 'number' && msgId >= 0 && msgId < context.chat.length)
        ? msgId
        : context.chat.length - 1;
    const message = context.chat[lastMsgId];

    if (!message || message.is_user) return;
    handleMossDirectorIncoming(lastMsgId);
    if (s.insertType === 'disabled') return;

    try {
        // 先用占位符把思维链区块（<think_nya>/<story_driver>/<think>/<thinking>…）隔离出来，
        // 避免模型在思考过程里写了未闭合的 <moss_prompt> 把后面的 </think_nya> / </story_driver> 和正文一起吞掉。
        // 只在正文区匹配与替换，结束后再把思维链原样还原。
        const thinkBlockRe = /<(?:think_nya|report_nya|story_driver|combat_driver|lore_search|acg_think|think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/(?:think_nya|report_nya|story_driver|combat_driver|lore_search|acg_think|think|thinking|reasoning)\s*>/gi;
        const thinkBlocks = [];
        let workText = message.mes.replace(thinkBlockRe, (block) => {
            const token = `\u0000COMFY_THINK_${thinkBlocks.length}\u0000`;
            thinkBlocks.push(block);
            return token;
        });

        const imgRegex = regexFromString(s.promptInjection.regex); 
        let rawMatches = [];
        if (imgRegex.global) {
            rawMatches = [...workText.matchAll(imgRegex)].map(m => ({ full: m[0], prompt: m[2] ?? m[1] }));
        } else {
            const m = workText.match(imgRegex);
            if (m) rawMatches.push({ full: m[0], prompt: m[2] ?? m[1] });
        }

        if (rawMatches.length > 0) {
            // 手动模式：只把 MOSS 标签换成「生成插图」按钮，不发送任何请求，等用户主动点按钮。
            if (getGenerationMode() === "manual") {
                setTimeout(() => {
                    const jobs = ensureComfyJobs(message);
                    for (const item of rawMatches) {
                        const jobId = makeJobId();
                        jobs[jobId] = { prompt: item.prompt, status: "pending", createdAt: Date.now() };
                        workText = workText.replace(item.full, buildPendingHtml(jobId));
                    }
                    // 还原被隔离的思维链区块
                    thinkBlocks.forEach((block, i) => {
                        workText = workText.replace(`\u0000COMFY_THINK_${i}\u0000`, block);
                    });
                    setMessageText(message, workText);
                    updateMessageBlock(lastMsgId, message);
                    context.saveChat();
                    warnIfComfyMarkupEscaped(lastMsgId);
                }, 100);
                return;
            }

            if (!loadedWorkflowData) {
                toastr.warning("⚠️ 拦截：未选择工作流");
                return;
            }

            setTimeout(async () => {
                for (const item of rawMatches) {
                    const prompt = item.prompt;
                    toastr.info(`生成中: ${prompt.substring(0,10)}...`);
                    const imgUrl = await runComfyGeneration(prompt, "auto");
                    
                    if (imgUrl) {
                        if (s.insertType === 'inline') {
                            if (!message.extra) message.extra = {};
                            if (!message.extra.image_swipes) message.extra.image_swipes = [];
                            message.extra.image_swipes.push(imgUrl);
                            message.extra.image = imgUrl;
                            message.extra.title = prompt;
                            message.extra.inline_image = true; 
                            
                            const msgEl = $(`.mes[mesid="${lastMsgId}"]`);
                            appendMediaToMessage(message, msgEl); 
                        } 
                        else if (s.insertType === 'replace') {
                            // prompt 里可能含中文双引号或 JSON 引号，直接塞进 title="" 会截断属性，必须先转义；
                            // 还要把换行/回车转成实体，否则 CommonMark 遇到空行会截断跨行 HTML 标签导致 <img> 不显示。
                            const imgId = makeJobId();
                            workText = workText.replace(item.full, buildImageHtml(imgUrl, prompt, imgId));
                        }
                    } else {
                        toastr.error(`生成失败${lastComfyError ? "：" + lastComfyError : ""}`);
                        // 失败时也换成「生成插图」按钮（带失败记录），断线后可随时点按钮重试，标签也不会裸露在正文里
                        if (s.insertType === 'replace') {
                            const jobs = ensureComfyJobs(message);
                            const jobId = makeJobId();
                            jobs[jobId] = { prompt, status: "failed", error: lastComfyError || "", createdAt: Date.now() };
                            workText = workText.replace(item.full, buildPendingHtml(jobId));
                        }
                    }
                }
                // 还原被隔离的思维链区块
                thinkBlocks.forEach((block, i) => {
                    workText = workText.replace(`\u0000COMFY_THINK_${i}\u0000`, block);
                });
                setMessageText(message, workText);
                updateMessageBlock(lastMsgId, message);
                context.saveChat();
            }, 100);
        }
    } catch (err) { console.error(err); }
}

async function runComfyGeneration(promptText, mode, options = {}) {
    lastComfyError = "";
    if (!loadedWorkflowData || !loadedWorkflowData.data) { 
        lastComfyError = "未加载工作流";
        if(mode === 'manual') alert("请先选择或导入 API JSON！");
        return null; 
    }

    const apiUrl = getComfyUrl(); // 使用动态获取的 URL
    const nodeId = loadedWorkflowData.nodeId || "6";
    const outputId = loadedWorkflowData.outputNodeId || "";
    
    try {
        const workflow = JSON.parse(JSON.stringify(loadedWorkflowData.data));
        // 短场景成稿已由 /prepare 处理，固定 bypass；普通生成才采用酒馆选择的节点 mode。
        // 两种路径都保留 quality/trigger 等连线，且只写入本次提交副本。
        let directorHandled = false;
        if (mode === "moss-director") {
            directorHandled = !!applyMossDirectorBypass(workflow, promptText);
        } else {
            const nodeMode = normalizeMossDirectorNodeMode(extension_settings[extensionName].mossDirectorNodeMode);
            directorHandled = !!applyMossDirectorNodeMode(workflow, promptText, nodeMode);
        }
        if (!directorHandled) {
            const targetNode = workflow[nodeId];
            if (!targetNode || !targetNode.inputs) throw new Error(`节点 ID ${nodeId} 不存在 (请检查当前工作流配置)`);

            const allowed = ["page_json", "text", "opt_text", "string", "text_positive", "positive", "prompt", "wildcard_text"];
            let found = false;
            for (const k of allowed) {
                if (k in targetNode.inputs) {
                    targetNode.inputs[k] = promptText;
                    found = true;
                    break;
                }
            }
            if (!found) throw new Error("输入节点无文本字段");
        }

        // 每次生成/重抽随机种子（抽卡）；用户可在设置里关闭，重抽按钮强制随机
        const shouldRandomize = options.forceRandomSeed === true || extension_settings[extensionName].randomizeSeed !== false;
        if (shouldRandomize) randomizeWorkflowSeeds(workflow);

        const res = await fetch(`${apiUrl}/prompt`, {
            method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({ prompt: workflow })
        });
        
        if (!res.ok) {
            // 把 ComfyUI 的校验错误（例如缺 LoRA、节点报错）带出来，方便排查 / 重新选 LoRA 组
            let detail = "";
            try {
                const body = await res.json();
                const parts = [];
                if (body) {
                    const err = body.error;
                    if (typeof err === "string") parts.push(err);
                    else if (err && typeof err === "object") parts.push([err.message, err.details].filter(Boolean).join(" "));
                    if (body.node_errors && typeof body.node_errors === "object") {
                        for (const [nid, info] of Object.entries(body.node_errors)) {
                            const msgs = (info && Array.isArray(info.errors) ? info.errors : []).map(x => {
                                if (typeof x === "string") return x;
                                return [x && x.message, x && x.details].filter(Boolean).join(" ");
                            }).filter(Boolean);
                            if (msgs.length) parts.push(`节点${nid}: ${msgs.join("; ")}`);
                        }
                    }
                }
                detail = parts.filter(Boolean).join(" | ").slice(0, 300);
            } catch (e) { /* 响应不是 JSON 就只报状态码 */ }
            throw new Error(`ComfyUI 拒绝了请求（HTTP ${res.status}）${detail ? "：" + detail : "，请检查 URL 和跨域设置"}`);
        }
        const data = await res.json();
        const pid = data.prompt_id;
        if (!pid) throw new Error("ComfyUI 返回里没有 prompt_id");
        
        const url = await waitForImageSafe(pid, outputId);
        
        if (mode === 'manual') window.open(url, "_blank");
        return url;

    } catch (err) {
        lastComfyError = err && err.message ? err.message : String(err);
        console.error(err);
        if (mode === 'manual') alert(lastComfyError);
        return null;
    }
}

async function waitForImageSafe(promptId, targetOutputId) {
    const apiUrl = getComfyUrl(); // 使用动态获取的 URL
    return new Promise((resolve, reject) => {
        let attempts = 0;
        let failStreak = 0;
        const timer = setInterval(async () => {
            attempts++;
            if (attempts > 600) { clearInterval(timer); reject(new Error("等待出图超时")); return; }
            try {
                const hRes = await fetch(`${apiUrl}/history/${promptId}`);
                if (!hRes.ok) throw new Error(`HTTP ${hRes.status}`);
                failStreak = 0;
                const hData = await hRes.json();
                
                if (hData[promptId] && hData[promptId].outputs) {
                     clearInterval(timer);
                     const outputs = hData[promptId].outputs;
                     let imgInfo = null;

                     if (targetOutputId && outputs[targetOutputId]) {
                         if (outputs[targetOutputId].images && outputs[targetOutputId].images.length > 0) {
                             imgInfo = outputs[targetOutputId].images[0];
                         }
                     } else {
                         for (const key in outputs) {
                             if (outputs[key].images && outputs[key].images.length > 0) {
                                 imgInfo = outputs[key].images[0];
                                 break;
                             }
                         }
                     }

                     if (imgInfo) {
                         // 构造完整的图片 URL
                         resolve(`${apiUrl}/view?filename=${imgInfo.filename}&subfolder=${imgInfo.subfolder}&type=${imgInfo.type}`);
                     } else {
                         reject(new Error("无图片输出"));
                     }
                     return;
                }
            } catch (e) {
                // 连续多次连不上 ComfyUI（断线 / 服务关闭）就尽快失败，让按钮回到可重试状态
                failStreak++;
                if (failStreak >= 5) {
                    clearInterval(timer);
                    reject(new Error(`与 ComfyUI 的连接中断（${apiUrl}）`));
                }
            }
        }, 1000);
    });
}
