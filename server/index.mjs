import fs from "node:fs";
import { convertMotionsToWebp } from "./convert.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createPresetStore, motionFiles, presetId, nameSchema, characterSchema, slots, uploadToken, chunkSchema } from "./presets.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { PLUGIN_ROOT, defaultDataDir, readState, updateState } from "../hooks/update-state.mjs";
import { createUsageManager } from "./usage.mjs";
import { usageSource } from "./usage-schema.js";

const option = key => process.argv.slice(2).find(arg => arg.startsWith(key + "="))?.slice(key.length + 1);
const dataDir = option("--data_dir") || defaultDataDir;
const usageManager = createUsageManager(dataDir);
const panelPath = fileURLToPath(new URL("./dist/panel.html", import.meta.url));
const customAvatarPath = path.join(PLUGIN_ROOT, "assets", "avatar-base.png");
const avatarPath = fs.existsSync(customAvatarPath)
  ? customAvatarPath
  : path.join(PLUGIN_ROOT, "assets", "logo.png");
const motionsDir = path.resolve(option("--motions_dir") || path.join(PLUGIN_ROOT, "assets", "motions"));
const store = createPresetStore(motionsDir, avatarPath);
const { activeDir } = store;
if (!fs.existsSync(path.join(activeDir, ".seeded"))) {
  const legacy = option("--motions_dir") ? undefined : path.join(PLUGIN_ROOT, "assets", "presets");
  await updateState(dataDir, current => store.initialize(legacy, current));
} else store.initialize();
const resourceUri = "ui://avatar-companion/panel.html";
const marker = "<!--AVATAR_BOOTSTRAP-->";
const limit = 9 * 1024 * 1024;
const base64Length = size => Math.ceil(size / 3) * 4;
const avatarPrefix = "data:image/png;base64,";

// Use the same byte accounting on polls and reads, without loading media on each poll.
function assets(embed = false, panel = false) {
  const template = panel ? fs.readFileSync(panelPath, "utf8") : null;
  const avatarSize = fs.statSync(avatarPath, { throwIfNoEntry: false })?.size || 0;
  const bootstrap = { avatarUri: "", customMotions: {}, presetPreviews: {} };
  let bytes = (panel ? Buffer.byteLength(template) : fs.statSync(panelPath).size)
    - marker.length + Buffer.byteLength(JSON.stringify(bootstrap));
  const avatarBytes = avatarPrefix.length + base64Length(avatarSize);
  if (avatarSize && bytes + avatarBytes <= limit) {
    bytes += avatarBytes;
    if (embed) {
      const avatar = fs.readFileSync(avatarPath);
      if (avatar.length !== avatarSize) throw new Error("Avatar changed");
      bootstrap.avatarUri = avatarPrefix + avatar.toString("base64");
    }
  }
  const customFiles = [];
  for (const { state, name, mime } of motionFiles(activeDir)) {
    const file = path.join(activeDir, name);
    const kind = mime.startsWith("video/") ? "video" : "image";
    const info = { state, name, kind, skipped: true };
    customFiles.push(info);
    if (bootstrap.customMotions[state]) {
      info.reason = "더 높은 우선순위의 파일 사용 중";
      continue;
    }
    try {
      const stat = fs.statSync(file);
      info.size = stat.size;
      info.modified = stat.mtimeMs;
      const item = { uri: `data:${mime};base64,`, kind, name, modified: info.modified };
      const extra = Buffer.byteLength(JSON.stringify({ [state]: item })) - 2
        + (Object.keys(bootstrap.customMotions).length ? 1 : 0) + base64Length(info.size);
      if (!info.size || bytes + extra > limit) {
        info.reason = info.size ? "패널 용량 9 MiB 초과" : "빈 파일";
        continue;
      }
      if (embed) {
        const data = fs.readFileSync(file);
        if (data.length !== info.size) throw new Error("File changed");
        item.uri += data.toString("base64");
      }
      bootstrap.customMotions[state] = item;
      bytes += extra;
      info.skipped = false;
    } catch {
      info.reason = "파일을 읽을 수 없음";
    }
  }
  if (!panel) return { customFiles, activeMedia: embed ? {
    avatarUri: bootstrap.avatarUri, customMotions: bootstrap.customMotions,
  } : undefined };
  bootstrap.presetPreviews = store.list(true, limit - bytes).presetPreviews;
  if (!template.includes(marker)) throw new Error("Missing bootstrap marker");
  const html = template.replace(marker, () => JSON.stringify(bootstrap));
  if (Buffer.byteLength(html) > limit) throw new Error("Panel exceeds 9 MiB");
  return { html, customFiles };
}

const wakeDelayMs = Math.max(0, Number(process.env.AVATAR_WAKE_DELAY_MS) || 5 * 60_000);

function result(data, message, usage = usageManager.getCachedSnapshot(true), options = {}) {
  const now = Date.now();
  let effectiveState = data.state;
  let wakePending = false;
  if (data.previewOverride !== "auto") {
    effectiveState = data.previewOverride;
  } else if (data.state === "celebrate" && now <= data.celebrateUntil) {
    effectiveState = "celebrate";
  } else if (data.state === "working" || data.state === "waiting") {
    effectiveState = data.state;
  } else if (data.wakingUntil > now) {
    effectiveState = "waking";
  } else if (data.idleSince > 0 && now - Math.max(data.idleSince, data.lastActiveAt || 0) >= wakeDelayMs) {
    effectiveState = "waking";
    wakePending = true;
  } else {
    effectiveState = "idle";
  }
  const { customFiles, activeMedia } = assets(options.media);
  const { presets, presetPreviews } = store.list(options.previews);
  const status = { idle: "아이들", working: "작업 중", waiting: "대기 중", celebrate: "작업 완료!", waking: "깨어남" };
  const structuredContent = {
    ...data,
    effectiveState,
    wakePending,
    waitingReason: data.waitingReason || "",
    wakingUntil: data.wakingUntil || 0,
    customFiles,
    motionsDir,
    activeDir,
    usage,
    presets,
  };
  // Very large collections can exceed the trajectory limit even without pictures.
  // Let the app fetch the complete catalog once per revision in that case.
  if (Buffer.byteLength(JSON.stringify(structuredContent)) > 1024 * 1024 - 4096) {
    structuredContent.catalogHash = createHash("sha256").update(JSON.stringify(presets)).digest("hex");
    if (!options.previews && !activeMedia && !options.extra) structuredContent.presets = [];
  }
  return {
    content: [{ type: "text", text: `${message} 현재 상태는 ‘${status[effectiveState]}’입니다.` }],
    structuredContent: { ...structuredContent, ...(activeMedia && { activeMedia }),
      ...(options.previews && { presetPreviews }), ...options.extra },
  };
}

const server = new McpServer({ name: "avatar-companion", version: "1.0.0" });
const appOnly = { ui: { resourceUri, visibility: ["app"] } };

registerAppTool(server, "open_avatar_panel", {
  title: "아바타",
  description: "아바타의 실시간 활동, 사용량과 모션을 사이드 패널에 표시합니다.",
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  _meta: {
    ui: { resourceUri },
    "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "아바타" }] },
  },
}, async () => result(readState(dataDir), "아바타 패널을 열었습니다."));

registerAppTool(server, "get_mascot_state", {
  title: "아바타 활동 조회",
  inputSchema: z.object({}),
  annotations: { readOnlyHint: true },
  _meta: appOnly,
}, async () => result(readState(dataDir), "아바타의 활동을 조회했습니다."));

registerAppTool(server, "set_preview_mode", {
  title: "아바타 모션 선택",
  inputSchema: z.object({ mode: z.enum(["auto", "idle", "working", "waiting", "celebrate", "waking"]) }),
  _meta: appOnly,
}, async ({ mode }) => {
  const data = await updateState(dataDir, current => { current.previewOverride = mode; });
  return result(data, "미리보기 모드를 변경했습니다.");
});

registerAppTool(server, "acknowledge_wake", {
  title: "깨어남 확인",
  inputSchema: z.object({ action: z.enum(["dismiss", "play", "touch"]).default("dismiss") }).strict(),
  _meta: appOnly,
}, async ({ action }) => {
  const data = await updateState(dataDir, current => {
    const now = Date.now();
    if (current.state === "working" || current.state === "waiting") return;
    if (current.state === "celebrate") {
      if (now <= current.celebrateUntil) return;
      current.state = "idle";
      current.celebrateUntil = 0;
    }
    const prevLastActive = current.lastActiveAt || 0;
    const away = current.idleSince > 0 && now - Math.max(current.idleSince, prevLastActive) >= wakeDelayMs;
    if (action === "dismiss") {
      current.state = "idle";
      current.wakingUntil = 0;
      current.idleSince = now;
      current.lastActiveAt = now;
    } else if (action === "play") {
      if (away || current.wakingUntil > now || current.state === "waking") {
        current.state = "idle";
        current.wakingUntil = now + 5000;
        current.idleSince = now + 5000;
        current.lastActiveAt = now;
      }
    } else if (action === "touch") {
      current.lastActiveAt = now;
      if (away) {
        current.wakingUntil = 0;
        current.idleSince = now;
        current.state = "idle";
      }
    }
  });
  return result(data, "깨어남 상태를 갱신했습니다.");
});

registerAppTool(server, "refresh_usage", {
  title: "AI 사용량 새로고침",
  inputSchema: z.object({ force: z.boolean().optional() }),
  _meta: appOnly,
}, async ({ force }) => {
  const usage = await usageManager.refresh(Boolean(force));
  return result(readState(dataDir), "AI 사용량을 확인했습니다.", usage);
});

registerAppTool(server, "save_usage_sources", {
  title: "사용량 항목 저장",
  inputSchema: z.object({ sources: z.array(usageSource).max(12) }).strict(),
  _meta: appOnly,
}, async ({ sources }) => {
  const usage = usageManager.setSources(sources);
  return result(readState(dataDir), "사용량 항목을 저장했습니다.", usage);
});

registerAppTool(server, "set_mascot_name", {
  title: "이름 변경", inputSchema: z.object({ name: characterSchema }), _meta: appOnly,
}, async ({ name }) => {
  const data = await updateState(dataDir, current => { current.mascotName = name; });
  return result(data, "이름을 변경했습니다.");
});

registerAppTool(server, "open_folder", {
  title: "폴더 열기",
  inputSchema: z.object({ target: z.enum(["now", "motions", "presets"]).optional().default("now") }).strict(),
  _meta: appOnly,
}, async ({ target }) => {
  const dir = target === "now" ? activeDir : motionsDir;
  fs.mkdirSync(dir, { recursive: true });
  const simulated = process.env.AVATAR_NO_SHELL_OPEN === "1";
  if (!simulated) {
    const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
    await new Promise((resolve, reject) => {
      const child = spawn(command, [dir], { shell: false, stdio: "ignore", detached: true });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  }
  return { content: [{ type: "text", text: "폴더를 열었습니다." }],
    structuredContent: { opened: true, ...(simulated && { simulated: true }) } };
});

registerAppTool(server, "get_active_motions", {
  title: "모션 다시 읽기", inputSchema: z.object({}), _meta: appOnly,
  annotations: { readOnlyHint: true },
}, async () => result(readState(dataDir), "모션을 읽었습니다.", undefined, { media: true }));

registerAppTool(server, "list_avatar_presets", {
  title: "아바타 프리셋 조회", inputSchema: z.object({}), _meta: appOnly,
  annotations: { readOnlyHint: true },
}, async () => result(readState(dataDir), "프리셋을 읽었습니다.", undefined, { previews: true }));

let converting = false;
function requireIdleConverter() {
  if (converting) throw new Error("모션을 변환하고 있습니다. 잠시 기다려 주세요.");
}

function activate(current, preset) {
  current.activePresetId = preset.id;
  current.mascotName = preset.characterName;
}

const conversionOptions = {
  aspectMode: z.enum(["cover", "contain", "stretch"]).default("cover"),
  sizePreset: z.enum(["light", "standard", "high"]).default("standard"),
};

registerAppTool(server, "stage_preset_upload", {
  title: "프리셋 모션 업로드", _meta: appOnly, inputSchema: chunkSchema,
}, async input => ({
  content: [{ type: "text", text: "모션 조각을 받았습니다." }],
  structuredContent: store.stageUpload(input),
}));

registerAppTool(server, "save_avatar_preset", {
  title: "아바타 프리셋 저장", _meta: appOnly,
  inputSchema: z.object({ id: presetId.optional(), name: nameSchema, characterName: characterSchema,
    previewDataUrl: z.string().optional(), refreshFromDisk: z.boolean().optional(),
    uploadToken: uploadToken.optional(), copyNowSlots: z.array(z.enum(slots)).max(slots.length).optional(),
    autoConvert: z.boolean().default(false), applyNow: z.boolean().default(true), ...conversionOptions }).strict(),
}, async input => {
  const staged = store.prepare(input, assets().customFiles);
  try {
    let saved, conversion;
    if (input.autoConvert && motionFiles(staged.dir).some(file => /\.(mp4|gif)$/i.test(file.name))) {
      const { aspectMode, sizePreset } = input;
      conversion = await convertMotionsToWebp(staged.dir, { aspectMode, sizePreset, isPreset: false });
    }
    const data = await updateState(dataDir, current => {
      requireIdleConverter();
      saved = staged.install(preset => {
        if (input.applyNow) activate(current, store.apply(preset.id));
      });
    });
    return result(data, "프리셋을 저장했습니다.", undefined, {
      media: input.applyNow, extra: { ...saved, ...(conversion && { conversion }) },
    });
  } finally {
    staged.cleanup();
  }
});

registerAppTool(server, "apply_avatar_preset", {
  title: "아바타 프리셋 적용", inputSchema: z.object({ id: presetId }), _meta: appOnly,
}, async ({ id }) => {
  const data = await updateState(dataDir, current => {
    requireIdleConverter();
    activate(current, store.apply(id));
  });
  return result(data, "프리셋을 적용했습니다.", undefined, { media: true, previews: true });
});

registerAppTool(server, "delete_avatar_preset", {
  title: "아바타 프리셋 삭제", inputSchema: z.object({ id: presetId }), _meta: appOnly,
}, async ({ id }) => {
  const data = await updateState(dataDir, current => {
    requireIdleConverter();
    store.remove(id);
    if (current.activePresetId === id) current.activePresetId = "";
  });
  return result(data, "프리셋을 삭제했습니다.", undefined, { previews: true });
});

registerAppTool(server, "convert_motions_webp", {
  title: "WebP 자동 변환", _meta: appOnly,
  inputSchema: z.object({
    target: z.union([presetId, z.literal(""), z.string().regex(/^now$/i)]).optional(),
    targetPresetId: presetId.optional(),
    ...conversionOptions,
  }).strict(),
}, async ({ target, targetPresetId, aspectMode, sizePreset }) => {
  requireIdleConverter();
  const id = targetPresetId ?? (/^now$/i.test(target) || ["active", "__active__"].includes(target) ? undefined : target);
  const dir = id ? store.directory(id) : activeDir;
  converting = true;
  try {
    const conversion = await convertMotionsToWebp(dir, { aspectMode, sizePreset, isPreset: Boolean(id) });
    const current = readState(dataDir);
    const refreshPreset = id && id === current.activePresetId;
    if (refreshPreset) store.apply(id);
    const media = refreshPreset || (!id && conversion.converted.length > 0);
    return result(current, conversion.converted.length ? "WebP로 변환했습니다." : "변환할 원본이 없습니다.",
      undefined, { media, previews: true, extra: { conversion } });
  } finally {
    converting = false;
  }
});

registerAppResource(server, "아바타", resourceUri, {
  _meta: { ui: { prefersBorder: false } },
}, async uri => {
  const { html, customFiles } = assets(true, true);
  return { contents: [{
    uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: html,
    _meta: { ui: { prefersBorder: false }, customFiles },
  }] };
});

await server.connect(new StdioServerTransport());
