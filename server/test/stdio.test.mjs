import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { Script } from "node:vm";
import { usageSnapshot } from "../usage-schema.js";

test("MCP stdio tools, concurrent state reads and embedded panel", { timeout: 45_000 }, async t => {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("./.stdio-", import.meta.url)));
  const motions = path.join(dir, "motions");
  const now = path.join(motions, "NOW");
  const sample = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
  fs.mkdirSync(motions);
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"), "", { mode: 0o755 });
  for (const slot of ["idle", "working", "celebrate"]) {
    fs.writeFileSync(path.join(motions, slot + ".webp"), sample);
  }
  const server = spawn(process.execPath, [
    "--import", new URL("./mock-cli.mjs", import.meta.url).href,
    fileURLToPath(new URL("../index.mjs", import.meta.url)), "--data_dir=" + dir,
    "--motions_dir=" + motions,
  ], { shell: false, windowsHide: true, stdio: "pipe",
    env: { ...process.env, AVATAR_NO_SHELL_OPEN: "1", LOCALAPPDATA: dir, APPDATA: dir, PATH: dir } });
  const closed = once(server, "close");
  t.after(async () => {
    if (server.exitCode === null) server.kill("SIGKILL");
    await closed;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  let stderr = "";
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(0, 4096); });
  const pending = new Map();
  let nextId = 0;
  const lines = createInterface({ input: server.stdout });
  lines.on("line", line => {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  lines.on("close", () => {
    for (const request of pending.values()) request.reject(new Error("stdio closed: " + stderr));
  });
  function send(method, params, id) {
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  }
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      pending.set(++nextId, { resolve, reject });
      send(method, params, nextId);
    });
  }
  async function call(name, args = {}) {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.ok(!response.isError, name + " " + response.content[0].text);
    if (["open_avatar_panel", "get_mascot_state", "set_preview_mode", "refresh_usage"].includes(name)) {
      const serialized = JSON.stringify(response.structuredContent);
      assert.ok(Buffer.byteLength(serialized) < 1024 * 1024);
      assert.doesNotMatch(serialized, /;base64,|avatarUri|customMotions|presetPreviews/);
    }
    if (name === "open_folder" || name === "stage_preset_upload") return response.structuredContent;
    usageSnapshot.parse(response.structuredContent.usage);
    return response.structuredContent;
  }
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  send("notifications/initialized", {});
  const { tools } = await rpc("tools/list", {});
  for (const name of ["set_mascot_name", "open_folder", "get_active_motions", "list_avatar_presets",
    "convert_motions_webp", "stage_preset_upload", "save_avatar_preset", "apply_avatar_preset",
    "delete_avatar_preset", "acknowledge_wake"]) {
    assert.deepEqual(tools.find(tool => tool.name === name)?._meta.ui.visibility, ["app"], name);
  }
  const open = tools.find(tool => tool.name === "open_avatar_panel");
  assert.equal(open.title, "아바타");
  assert.equal(open.description, "아바타의 실시간 활동, 사용량과 모션을 사이드 패널에 표시합니다.");
  assert.equal(open._meta["com.google.antigravity/ui"].entrypoints[0].title, "아바타");
  const { resources } = await rpc("resources/list", {});
  assert.equal(resources.find(r => r.uri === open._meta.ui.resourceUri).name, "아바타");
  const plugin = JSON.parse(fs.readFileSync(new URL("../../plugin.json", import.meta.url)));
  assert.deepEqual(Object.keys(plugin).sort(), ["description", "displayName", "license", "logo", "name", "repository", "version"]);
  assert.equal(plugin.name, "avatar-companion");
  assert.equal(plugin.displayName, "아바타");
  assert.equal(plugin.logo, "assets/logo.png");
  const refresh = tools.find(tool => tool.name === "refresh_usage");
  assert.deepEqual(refresh._meta.ui.visibility, ["app"]);
  assert.equal(refresh.inputSchema.properties.force.type, "boolean");
  const saveSources = tools.find(tool => tool.name === "save_usage_sources");
  assert.deepEqual(saveSources?._meta.ui.visibility, ["app"]);
  assert.equal(saveSources?.inputSchema.properties.sources.type, "array");
  console.log("tools/list refresh_usage visibility=" + JSON.stringify(refresh._meta.ui.visibility));
  const start = performance.now();
  const first = await call("get_mascot_state");
  const elapsed = Math.round(performance.now() - start);
  assert.equal(first.motionsDir, motions);
  assert.equal(first.activeDir, now);
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "아바타"]);
  assert.equal(first.mascotName, "아바타");
  assert.equal(first.activePresetId, "아바타");
  assert.equal(first.presets.length, 1);
  assert.equal(first.presets[0].name, "아바타");
  assert.deepEqual(first.presets[0].slots, ["idle", "working", "celebrate"]);
  assert.equal(first.usage.refreshing, true);
  assert.equal(first.usage.providers.length, 4);
  assert.ok(elapsed < 1000);
  console.log("get_mascot_state " + elapsed + "ms, refreshing=true, providers=4 (mock delay 1200ms)");
  const waiting = call("refresh_usage", { force: true });
  assert.equal((await call("open_avatar_panel")).usage.refreshing, true);
  assert.equal((await call("set_preview_mode", { mode: "working" })).effectiveState, "working");
  assert.equal((await call("get_mascot_state")).usage.refreshing, true);
  const updated = await waiting;
  assert.equal(updated.effectiveState, "working");
  assert.equal(updated.usage.refreshing, false);
  const peaks = updated.usage.providers.map(row => row.highestUsedPct);
  assert.deepEqual(peaks, [51, 70, 90, 89]);
  assert.deepEqual((await call("get_mascot_state")).usage, updated.usage);
  console.log("refresh_usage peaks=" + JSON.stringify(peaks) + ", refreshing=false, concurrent preview=working");

  const { contents: [panel] } = await rpc("resources/read", { uri: refresh._meta.ui.resourceUri });
  assert.match(panel.mimeType, /^text\/html/);
  const html = panel.text;
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes < 9 * 1024 * 1024);
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<\/nav>\s*<div id="usageStrip"[^]*?id="usageChips"[^]*?id="usageRefresh"[^]*?id="usageDrawer"[^>]*hidden>[^]*?id="usageCards"[^]*?id="toggleUsageMgr"[^]*?id="usageMgr"[^>]*hidden[^]*?<\/div>\s*<section role="tabpanel"/);
  assert.doesNotMatch(html, /<!--AVATAR_/);
  const bootstrap = JSON.parse(html.match(/<script id="avatar-bootstrap" type="application\/json">(.*?)<\/script>/s)[1]);
  const files = [];
  for (const state of ["idle", "working", "celebrate"]) {
    const motion = bootstrap.customMotions[state];
    assert.equal(motion.name, state + ".webp");
    assert.ok(motion.uri.startsWith("data:image/webp;base64,"));
    const data = Buffer.from(motion.uri.split(",")[1], "base64");
    assert.equal(data.toString("ascii", 8, 12), "WEBP");
    assert.deepEqual(data, sample);
    files.push(motion.name);
  }
  new Script(html.match(/<script>(.*?)<\/script>/s)[1]);
  console.log("resources/read " + bytes + " bytes < 9437184, #usageStrip #usageDrawer, " + files.join(" "));
  const base = fs.readFileSync(new URL("../../assets/logo.png", import.meta.url));
  const preview = "data:image/png;base64," + base.toString("base64");
  assert.ok(bootstrap.presetPreviews["아바타"] === preview);
  assert.ok(fs.readFileSync(path.join(motions, "아바타", "preview.png")).equals(base));
  assert.match(html, /id="tab-avatar"[^>]+aria-controls="avatar"/);
  assert.doesNotMatch(html, /id="cycle"/);
  const reject = async (name, args) => {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.equal(response.isError, true, name);
  };
  assert.equal((await call("set_mascot_name", { name: "  별이  " })).mascotName, "별이");
  for (const name of ["  ", "x".repeat(25)]) await reject("set_mascot_name", { name });
  await reject("save_usage_sources", { sources: [{ id: "bad", kind: "codex", label: "Bad", title: "Bad", profile: "../oops" }] });
  await reject("save_usage_sources", { sources: [
    { id: "dup", kind: "codex", label: "A", title: "A" },
    { id: "DUP", kind: "codex", label: "B", title: "B" },
  ] });
  const savedSources = await call("save_usage_sources", { sources: [
    { id: "agy", kind: "agy", label: "AGY", title: "Antigravity", profile: "", enabled: true },
    { id: "codex", kind: "codex", label: "Codex", title: "Codex", profile: "", enabled: true },
    { id: "claude", kind: "claude", label: "Claude", title: "Claude", profile: "", enabled: true },
    { id: "omp", kind: "omp", label: "OC", title: "OpenCode Go", profile: "", enabled: true },
    { id: "custom-oc", kind: "omp", label: "OC2", title: "OpenCode 2", profile: "", enabled: false },
  ] });
  assert.equal(savedSources.usage.sources.length, 5);
  assert.equal(savedSources.usage.providers.length, 4);
  assert.equal(fs.existsSync(path.join(dir, "usage-config.json")), true);
  await call("save_usage_sources", { sources: [
    { id: "agy", kind: "agy", label: "AGY", title: "Antigravity", profile: "", enabled: true },
    { id: "codex", kind: "codex", label: "Codex", title: "Codex", profile: "", enabled: true },
    { id: "claude", kind: "claude", label: "Claude", title: "Claude", profile: "", enabled: true },
    { id: "omp", kind: "omp", label: "OC", title: "OpenCode Go", profile: "", enabled: true },
  ] });
  for (const args of [{}, { target: "now" }, { target: "motions" }, { target: "presets" }]) {
    assert.deepEqual(await call("open_folder", args), { opened: true, simulated: true });
  }
  await reject("open_folder", { target: "../" });
  await reject("open_folder", { path: dir });
  const listing = await call("list_avatar_presets");
  assert.ok(listing.presetPreviews["아바타"] === preview);
  const input = { name: "Sun Day", characterName: "하늘", refreshFromDisk: true };
  for (const id of ["../dir", "a/b", "a\\b", "..", "invalid.", "NOW", "noW", "x".repeat(49), "missing"]) {
    await reject("apply_avatar_preset", { id });
    await reject("delete_avatar_preset", { id });
    await reject("save_avatar_preset", { ...input, id });
  }
  for (const previewDataUrl of ["data:video/mp4;base64,AA==", "data:image/gif;base64,AA==",
    "data:image/webp;base64,AAAA", preview.replace("image/png", "image/jpeg"),
    "data:image/png;base64," + Buffer.alloc(262145).toString("base64")]) {
    await reject("save_avatar_preset", { ...input, previewDataUrl });
  }
  assert.equal((await call("get_mascot_state")).presets.length, 1);
  fs.writeFileSync(path.join(now, "idle.mp4"), "movie");
  fs.unlinkSync(path.join(now, "working.webp"));
  fs.mkdirSync(path.join(now, "source_mp4"), { recursive: true });
  fs.writeFileSync(path.join(now, "source_mp4", "working.mp4"), "original");
  fs.writeFileSync(path.join(now, "README.txt"), "keep me");
  const active = await call("get_active_motions");
  assert.equal(active.activeMedia.customMotions.idle.uri, "data:video/mp4;base64,bW92aWU=");
  assert.ok(active.activeMedia.avatarUri === preview);
  assert.equal(active.activeMedia.customMotions.working, undefined);
  const saved = await call("save_avatar_preset", { ...input, previewDataUrl: preview });
  assert.equal(saved.activePresetId, "Sun Day");
  assert.equal(saved.mascotName, "하늘");
  assert.equal(saved.previewOverride, "working");
  assert.deepEqual(saved.preset.motions, { idle: "idle.mp4", celebrate: "celebrate.webp" });
  assert.equal(fs.readFileSync(path.join(motions, "Sun Day", "idle.mp4"), "utf8"), "movie");
  assert.ok(saved.previewUri === preview);
  const duplicate = await call("save_avatar_preset", input);
  assert.equal(duplicate.activePresetId, "Sun Day (2)");
  assert.ok(duplicate.previewUri === preview);
  const overwrite = await call("save_avatar_preset", { ...input, id: "Sun Day", characterName: "별이" });
  assert.equal(overwrite.preset.createdAt, saved.preset.createdAt);
  assert.ok(overwrite.previewUri === preview);
  assert.equal((await call("delete_avatar_preset", { id: "Sun Day (2)" })).activePresetId, "Sun Day");
  const applied = await call("apply_avatar_preset", { id: "아바타" });
  assert.equal(applied.mascotName, "아바타");
  assert.ok(applied.presetPreviews["Sun Day"] === preview);
  assert.equal(fs.existsSync(path.join(now, "idle.mp4")), false);
  for (const name of files) {
    assert.ok(fs.readFileSync(path.join(now, name)).equals(sample));
  }
  assert.equal(fs.existsSync(path.join(now, "source_mp4", "working.mp4")), false);
  const back = await call("apply_avatar_preset", { id: "Sun Day" });
  assert.equal(back.mascotName, "별이");
  assert.equal(back.activeMedia.customMotions.idle.name, "idle.mp4");
  assert.equal(fs.existsSync(path.join(now, "working.webp")), false);
  assert.equal(fs.readFileSync(path.join(now, "README.txt"), "utf8"), "keep me");
  assert.equal(fs.readFileSync(path.join(now, "source_mp4", "working.mp4"), "utf8"), "original");
  for (const target of ["..", "missing", "source_mp4", ".seeded", "CON"]) {
    await reject("convert_motions_webp", { target });
  }
  const converted = await call("convert_motions_webp", { target: "Sun Day" });
  assert.deepEqual(converted.conversion.converted.map(row => row.slot), ["idle", "working"]);
  assert.equal(converted.activeMedia.customMotions.idle.name, "idle.webp");
  assert.equal(converted.activeMedia.customMotions.working.name, "working.webp");
  assert.deepEqual(converted.presets.find(p => p.id === "Sun Day").sourceSlots, ["idle", "working"]);
  const manifest = JSON.parse(fs.readFileSync(path.join(motions, "Sun Day", "preset.json")));
  assert.deepEqual(manifest.motions, { idle: "idle.webp", working: "working.webp", celebrate: "celebrate.webp" });
  assert.deepEqual(manifest.sourceMotions, { idle: "idle.mp4", working: "working.mp4" });
  assert.equal(fs.readFileSync(path.join(now, "source_mp4", "idle.mp4"), "utf8"), "movie");
  const manual = path.join(motions, "새 캐릭터");
  fs.mkdirSync(manual);
  fs.writeFileSync(path.join(manual, "idle.gif"), "gif");
  const inactive = await call("convert_motions_webp", { target: "새 캐릭터", aspectMode: "contain" });
  assert.equal(inactive.activeMedia, undefined);
  assert.equal(fs.existsSync(path.join(manual, "preset.json")), false);
  assert.equal(inactive.conversion.converted[0].aspectMode, "contain");
  assert.ok(inactive.presetPreviews["아바타"]);
  for (const args of [{}, { target: "" }, { target: "now" }, { target: "__active__" }, { target: "active" }]) {
    const again = await call("convert_motions_webp", args);
    assert.equal(again.activeMedia.customMotions.idle.name, "idle.webp");
    assert.equal(again.conversion.converted[0].sourceFile, path.join("source_mp4", "idle.mp4"));
  }
  const removed = await call("delete_avatar_preset", { id: "Sun Day" });
  assert.equal(removed.activePresetId, "");
  assert.equal(removed.presetPreviews["Sun Day"], undefined);
  assert.equal(fs.existsSync(path.join(motions, "Sun Day")), false);

  const token = "a1".repeat(16);
  const chunk = { token, slot: "idle", ext: "mp4", chunkIndex: 0, totalChunks: 2, dataBase64: "YWJj" };
  await reject("stage_preset_upload", { ...chunk, token: "../oops" });
  await reject("stage_preset_upload", { ...chunk, chunkIndex: 1 });
  await reject("save_avatar_preset", { ...input, name: "NOW" });
  const original = fs.readFileSync(path.join(now, "source_mp4", "idle.mp4"));
  const ffmpeg = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  fs.renameSync(ffmpeg, ffmpeg + ".disabled");
  await call("stage_preset_upload", { ...chunk, totalChunks: 1 });
  await reject("save_avatar_preset", { ...input, uploadToken: token, autoConvert: true });
  assert.ok(fs.readdirSync(motions).every(name => !name.startsWith(".")));
  assert.equal(fs.existsSync(path.join(motions, input.name)), false);
  assert.deepEqual(fs.readFileSync(path.join(now, "source_mp4", "idle.mp4")), original);
  fs.renameSync(ffmpeg + ".disabled", ffmpeg);
  assert.equal((await call("stage_preset_upload", chunk)).complete, false);
  await reject("stage_preset_upload", chunk);
  assert.equal((await call("stage_preset_upload", { ...chunk, chunkIndex: 1, dataBase64: "ZA==" })).complete, true);
  const staged = await call("save_avatar_preset", { ...input, name: "업로드", uploadToken: token, applyNow: false });
  assert.equal(staged.activePresetId, "");
  assert.equal(staged.activeMedia, undefined);
  assert.deepEqual(staged.preset.motions, { idle: "idle.mp4" });
  assert.deepEqual(staged.preset.sourceMotions, {});
  assert.equal(fs.readFileSync(path.join(motions, "업로드", "idle.mp4"), "utf8"), "abcd");
  assert.deepEqual(fs.readFileSync(path.join(now, "source_mp4", "idle.mp4")), original);
  await reject("save_avatar_preset", { ...input, uploadToken: token });
  const blank = await call("save_avatar_preset", { ...input, name: "빈칸", copyNowSlots: [], applyNow: false });
  assert.deepEqual(blank.preset.motions, {});
  assert.deepEqual(blank.preset.sourceMotions, {});
  await call("stage_preset_upload", { ...chunk, totalChunks: 1, ext: "gif" });
  await call("stage_preset_upload", { ...chunk, totalChunks: 1, slot: "celebrate" });
  // Hold the state writer lock. Encoding must still finish, with nothing installed yet.
  const lock = path.join(dir, "state.json.lock");
  fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  const saving = call("save_avatar_preset", {
    name: "변환", characterName: "별", uploadToken: token, copyNowSlots: ["idle", "working"],
    autoConvert: true, aspectMode: "contain", sizePreset: "light", applyNow: true,
  });
  try {
    const deadline = Date.now() + 2000;
    let stagedDir;
    while (Date.now() < deadline) {
      const temp = fs.readdirSync(motions).find(name => name.startsWith(".save-"));
      if (temp && fs.existsSync(path.join(motions, temp, "celebrate.webp"))) {
        stagedDir = path.join(motions, temp);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(stagedDir, "WebP conversion must precede updateState");
    assert.equal(fs.readFileSync(path.join(stagedDir, "source_mp4", "idle.gif"), "utf8"), "abc");
    assert.deepEqual(fs.readFileSync(path.join(now, "source_mp4", "idle.mp4")), original);
    assert.equal(fs.existsSync(path.join(motions, "변환")), false);
  } finally {
    fs.unlinkSync(lock);
  }
  const created = await saving;
  assert.equal(created.activePresetId, "변환");
  assert.equal(created.mascotName, "별");
  assert.equal(created.activeMedia.customMotions.idle.name, "idle.webp");
  assert.equal(created.conversion.converted[0].aspectMode, "contain");
  assert.equal(created.conversion.converted[0].size, 256);
  assert.deepEqual(created.preset.sourceMotions, { idle: "idle.gif", working: "working.mp4", celebrate: "celebrate.mp4" });
  for (const dest of [path.join(motions, "변환"), now]) {
    for (const file of files) assert.deepEqual(fs.readFileSync(path.join(dest, file)), sample);
    const archive = path.join(dest, "source_mp4");
    assert.deepEqual(fs.readdirSync(archive).sort(), ["celebrate.mp4", "idle.gif", "working.mp4"]);
    assert.equal(fs.readFileSync(path.join(archive, "idle.gif"), "utf8"), "abc");
    assert.equal(fs.readFileSync(path.join(archive, "working.mp4"), "utf8"), "original");
  }
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "변환", "빈칸", "새 캐릭터", "업로드", "아바타"].sort());

  // Leave less than one photo's worth of space after the only motion.
  for (const name of files) fs.unlinkSync(path.join(now, name));
  const spare = 9 * 1024 * 1024 - fs.statSync(new URL("../dist/panel.html", import.meta.url)).size - preview.length;
  fs.writeFileSync(path.join(now, "idle.mp4"), Buffer.alloc(Math.floor((spare - 1024) * 3 / 4)));
  const tight = (await rpc("resources/read", { uri: refresh._meta.ui.resourceUri })).contents[0].text;
  const size = Buffer.byteLength(tight);
  assert.ok(size <= 9437184 && size > 9437184 - 2048);
  assert.ok(tight.includes('"presetPreviews":{}'));
  assert.ok(tight.includes('"name":"idle.mp4"'));
  console.log("resources/read near limit " + size + " bytes, omitted preview, motion retained");
  assert.equal(stderr, "");
});

test("5-state wake trigger, acknowledge_wake guards, 5-slot preset upload and 5 synthetic WebPs under 9 MiB", { timeout: 45_000 }, async t => {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("./.stdio-wake-", import.meta.url)));
  const motions = path.join(dir, "motions");
  const sampleWebp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
  const slots5 = ["idle", "working", "waiting", "celebrate", "waking"];
  fs.mkdirSync(motions);
  for (const slot of slots5) {
    fs.writeFileSync(path.join(motions, slot + ".webp"), sampleWebp);
  }
  const server = spawn(process.execPath, [
    "--import", new URL("./mock-cli.mjs", import.meta.url).href,
    fileURLToPath(new URL("../index.mjs", import.meta.url)), "--data_dir=" + dir,
    "--motions_dir=" + motions,
  ], { shell: false, windowsHide: true, stdio: "pipe",
    env: { ...process.env, AVATAR_NO_SHELL_OPEN: "1", AVATAR_WAKE_DELAY_MS: "120", LOCALAPPDATA: dir, APPDATA: dir, PATH: dir } });
  const closed = once(server, "close");
  t.after(async () => {
    if (server.exitCode === null) server.kill("SIGKILL");
    await closed;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  let stderr = "";
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(0, 4096); });
  const pending = new Map();
  let nextId = 0;
  const lines = createInterface({ input: server.stdout });
  lines.on("line", line => {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  const send = (method, params, id) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const rpc = (method, params) => new Promise((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    send(method, params, nextId);
  });
  const call = async (name, args = {}) => {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.ok(!response.isError, name + " " + response.content[0].text);
    return response.structuredContent;
  };
  const setState = patch => {
    const file = path.join(dir, "state.json");
    const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    fs.writeFileSync(file, JSON.stringify({ ...prev, ...patch }));
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  send("notifications/initialized", {});

  // Verify embedded HTML with all 5 real WebPs stays comfortably under 9 MiB.
  const initial = await call("get_mascot_state");
  assert.deepEqual(initial.presets[0].slots, slots5);
  const { contents: [panel] } = await rpc("resources/read", { uri: "ui://avatar-companion/panel.html" });
  const htmlBytes = Buffer.byteLength(panel.text);
  assert.ok(htmlBytes < 9 * 1024 * 1024, "HTML exceeded 9 MiB: " + htmlBytes);
  const bootstrap = JSON.parse(panel.text.match(/<script id="avatar-bootstrap" type="application\/json">(.*?)<\/script>/s)[1]);
  assert.deepEqual(Object.keys(bootstrap.customMotions).sort(), [...slots5].sort());
  console.log("5-motion resources/read " + htmlBytes + " bytes < 9437184");

  // Preview modes support all 5 motion states + auto.
  for (const mode of slots5) {
    assert.equal((await call("set_preview_mode", { mode })).effectiveState, mode);
  }
  await call("set_preview_mode", { mode: "auto" });

  // NEVER trigger waking while working or waiting (question or task), even long after wakeDelayMs.
  const old = Date.now() - 10_000;
  for (const [state, waitingReason] of [["working", ""], ["waiting", "question"], ["waiting", "task"]]) {
    setState({ state, waitingReason, previewOverride: "auto", idleSince: old, lastActiveAt: old, wakingUntil: 0, celebrateUntil: 0 });
    const s = await call("get_mascot_state");
    assert.equal(s.effectiveState, state);
    assert.equal(s.wakePending, false);
    assert.equal(s.waitingReason, waitingReason);
    const ack = await call("acknowledge_wake", { action: "dismiss" });
    assert.equal(ack.effectiveState, state);
    assert.equal(ack.state, state);
  }

  // Active celebrate must not be disturbed either.
  setState({ state: "celebrate", waitingReason: "", celebrateUntil: Date.now() + 5000, idleSince: old, lastActiveAt: old, wakingUntil: 0 });
  assert.equal((await call("acknowledge_wake", { action: "dismiss" })).effectiveState, "celebrate");
  assert.equal((await call("acknowledge_wake", { action: "play" })).effectiveState, "celebrate");

  // Idle after wakeDelayMs -> wakePending: true; play -> 5s wake motion; dismiss -> idle.
  setState({ state: "idle", waitingReason: "", celebrateUntil: 0, idleSince: old, lastActiveAt: old, wakingUntil: 0 });
  const pendingWake = await call("get_mascot_state");
  assert.equal(pendingWake.effectiveState, "waking");
  assert.equal(pendingWake.wakePending, true);

  const playing = await call("acknowledge_wake", { action: "play" });
  assert.equal(playing.effectiveState, "waking");
  assert.equal(playing.wakePending, false);
  assert.ok(playing.wakingUntil > Date.now() + 3000);

  const dismissed = await call("acknowledge_wake", { action: "dismiss" });
  assert.equal(dismissed.effectiveState, "idle");
  assert.equal(dismissed.wakePending, false);
  assert.equal(dismissed.wakingUntil, 0);

  // Touch while recently idle keeps idle and advances lastActiveAt; touch when away resets cleanly to idle.
  const touched = await call("acknowledge_wake", { action: "touch" });
  assert.equal(touched.effectiveState, "idle");
  assert.equal(touched.wakePending, false);
  setState({ state: "idle", idleSince: old, lastActiveAt: old, wakingUntil: 0 });
  const touchedAway = await call("acknowledge_wake", { action: "touch" });
  assert.equal(touchedAway.effectiveState, "idle");
  assert.equal(touchedAway.wakePending, false);
  assert.equal(touchedAway.wakingUntil, 0);

  // Play when NOT away does nothing.
  const noPlay = await call("acknowledge_wake", { action: "play" });
  assert.equal(noPlay.effectiveState, "idle");
  assert.equal(noPlay.wakingUntil, 0);

  // 5-slot preset upload + save + apply + copyNowSlots(5).
  const token = "f0".repeat(16);
  const sample = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64").toString("base64");
  for (const slot of ["waiting", "waking"]) {
    await call("stage_preset_upload", { token, slot, ext: "webp", chunkIndex: 0, totalChunks: 1, dataBase64: sample });
  }
  const uploaded = await call("save_avatar_preset", {
    name: "다섯칸", characterName: "다섯", uploadToken: token,
    copyNowSlots: slots5, autoConvert: false, applyNow: true,
  });
  assert.deepEqual(Object.keys(uploaded.preset.motions).sort(), [...slots5].sort());
  assert.deepEqual(Object.keys(uploaded.activeMedia.customMotions).sort(), [...slots5].sort());
  assert.equal(stderr, "");
});
