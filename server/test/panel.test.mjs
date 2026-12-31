import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { App } from "@modelcontextprotocol/ext-apps";
import { parseAgy, parseCodex, parseClaude, parseOmp } from "../usage.mjs";
import { agy, codex, claude, omp } from "./fixtures.mjs";

// Exercise the actual client handlers with an offline host and minimal DOM.
class Element {
  constructor(tag) {
    this.tag = tag;
    this.value = "";
    this.dataset = {};
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.listeners = new Map();
    this.children = [];
    this.attributes = {};
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(name, value) { this.attributes[name] = value; }
  querySelector(tag) { return this.children.find(item => item.tag === tag); }
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) { delete this.attributes[name]; delete this[name]; }
  focus() { document.activeElement = this; }
  select() { this.selected = true; }
  click() { if (!this.disabled) return this.onclick?.(); }
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  removeEventListener(type, handler) {
    if (this.listeners.get(type) === handler) this.listeners.delete(type);
  }
  emit(type, event = {}) { return this.listeners.get(type)?.(event); }
}

async function usagePanel(t, providers, onCall) {
  const elements = new Map();
  function byId(id) {
    if (!elements.has(id)) elements.set(id, Object.assign(new Element("div"), { id }));
    return elements.get(id);
  }
  byId("avatar-bootstrap").textContent = '{"avatarUri":"","customMotions":{}}';
  byId("avatar").hidden = true;
  const popover = byId("usagePopover");
  popover.hidden = true;
  const drawer = byId("usageDrawer");
  drawer.hidden = true;
  globalThis.document = Object.assign(new Element("document"), {
    getElementById: byId, querySelectorAll: () => [],
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
  });
  globalThis.window = new Element("window");
  globalThis.matchMedia = () => new Element("media");
  const data = {
    state: "idle", effectiveState: "idle", previewOverride: "auto", updatedAt: 0, lastEvent: "",
    motionsDir: "", customFiles: [], history: [], usage: { providers, checkedAt: Date.now(), refreshing: false },
  };
  let app;
  let poll;
  t.mock.method(globalThis, "setInterval", handler => { poll = handler; });
  t.mock.method(App.prototype, "connect", async function () { app = this; });
  t.mock.method(App.prototype, "getHostContext", () => ({}));
  t.mock.method(App.prototype, "callServerTool", async request => {
    await onCall?.(request);
    return { structuredContent: data };
  });
  t.after(async () => { await app?.onteardown?.(); });
  await import("../ui/client.js?test=" + encodeURIComponent(t.name));
  await new Promise(resolve => setImmediate(resolve));
  const chips = byId("usageChips").children;
  return { chips, drawer, byId, popover, app, poll };
}

test("panel chips toggle all four cards and keep manual refresh independent", async t => {
  const providers = [
    parseAgy(JSON.stringify(agy)), parseCodex(codex), parseClaude(JSON.stringify(claude)), parseOmp(JSON.stringify(omp)),
  ].map((data, i) => ({ ...data, id: ["agy", "codex", "claude", "omp"][i], checkedAt: Date.now(), status: "ok" }));
  let complete;
  const { chips, drawer, byId } = await usagePanel(t, providers, async request => {
    if (request.name === "refresh_usage") {
      assert.equal(request.arguments.force, true);
      await new Promise(resolve => { complete = resolve; });
    }
  });
  assert.deepEqual(chips.map(chip => chip.querySelector("b").textContent), ["51%", "70%", "90%", "89%"]);
  assert.deepEqual(chips.map(chip => chip.dataset.level), ["normal", "warning", "high", "warning"]);
  assert.equal(drawer.hidden, true);
  chips[2].onclick();
  assert.equal(drawer.hidden, false);
  const cards = byId("usageCards").children;
  assert.equal(cards.length, 4);
  assert.equal(cards[0].querySelector("h3").textContent, "AGY Claude/GPT");
  assert.deepEqual(cards.map(card => card.children.filter(row => row.className === "usage-track").length), [4, 2, 2, 3]);
  chips[0].onclick();
  assert.equal(drawer.hidden, true);
  const button = byId("usageRefresh");
  const refreshing = button.onclick();
  assert.equal(button.disabled, true);
  Object.assign(providers[0], { status: "login", stale: true });
  Object.assign(providers[1], { status: "error", limits: [], highestUsedPct: null });
  complete();
  await refreshing;
  assert.equal(button.disabled, false);
  assert.equal(chips[0].dataset.stale, "true");
  assert.match(chips[0].getAttribute("aria-label"), /이전 값/);
  assert.equal(chips[0].getAttribute("title"), undefined);
  assert.equal(chips[1].querySelector("b").textContent, "오류");
});

const flush = () => new Promise(resolve => setImmediate(resolve));

function quotaProviders() {
  const hour = 3_600_000;
  const limit = (label, usedPct, delay) => ({
    label, usedPct, remainingPct: 100 - usedPct, resetsAt: delay == null ? null : Date.now() + delay,
  });
  return ["agy", "codex", "claude", "omp"].map(id => ({
    id, status: "ok", checkedAt: Date.now(), highestUsedPct: 90,
    // Deliberately return shuffled rows and monthly limits for every provider.
    limits: [limit("월간", 90, null), limit("주간", 70, 51 * hour + 10000), limit("5시간", 29, 89_000)],
    ...(id === "agy" && { subLimits: [limit("주간", 100, -1), limit("5시간", 0, 75 * 60_000 + 10000)] }),
  }));
}

test("usage hover delays, ordered quota rings, chip switching and close grace", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const tick = ms => t.mock.timers.tick(ms);
  const { chips, drawer, byId, popover } = await usagePanel(t, quotaProviders());
  const rows = () => popover.children.filter(row => row.className === "quota-row");
  const title = () => popover.children[0].querySelector("strong").textContent;
  const resets = () => rows().map(row => row.children[0].querySelector("span").textContent);
  for (const chip of chips) {
    assert.equal(chip.title, undefined);
    assert.match(chip.getAttribute("aria-label"), /최대 사용률 90% · 정상 · 전체 사용량 상세/);
  }
  chips[0].onmouseenter();
  tick(419);
  assert.ok(popover.hidden);
  chips[0].onmouseleave();
  tick(500);
  assert.ok(popover.hidden);
  const titles = ["Antigravity", "Codex", "Claude", "OpenCode Go"];
  for (const [i, chip] of chips.entries()) {
    if (i) chips[i - 1].onmouseleave();
    chip.onmouseenter();
    tick(i ? 79 : 419);
    if (i) assert.equal(title(), titles[i - 1]);
    else assert.ok(popover.hidden);
    tick(1);
    assert.equal(popover.hidden, false);
    assert.equal(title(), titles[i]);
    assert.equal(chip.getAttribute("aria-describedby"), "usagePopover");
    assert.equal(popover.style["--tip-x"], (i + 0.5) * 25 + "%");
    const expected = ["5시간", "주간"];
    if (i === 0) expected.push("5시간", "주간");
    if (i === 3) expected.push("월간");
    assert.deepEqual(rows().map(row => row.children[0].querySelector("b").textContent), expected);
    assert.equal(popover.querySelector("h3")?.textContent, i ? undefined : "AGY Claude/GPT");
    assert.deepEqual(resets().slice(0, 2), ["2분 후 초기화", "2일 3시간 후 초기화"]);
    if (i === 0) assert.deepEqual(resets().slice(2), ["1시간 15분 후 초기화", "곧 초기화"]);
    if (i === 3) assert.equal(resets()[2], "초기화 시간 미정");
    const percentages = i === 0 ? [71, 30, 100, 0] : i === 3 ? [71, 30, 10] : [71, 30];
    for (const [index, remaining] of percentages.entries()) {
      const row = rows()[index];
      assert.equal(row.dataset.level, remaining <= 10 ? "high" : remaining <= 30 ? "warning" : "normal");
      const right = row.children[1];
      assert.equal(right.textContent, remaining + "% 남음");
      const svg = right.querySelector("svg");
      assert.equal(svg.getAttribute("viewBox"), "0 0 24 24");
      const [track, fill] = svg.children;
      for (const circle of [track, fill]) {
        assert.equal(circle.tag, "circle");
        assert.equal(circle.getAttribute("r"), "8.5");
      }
      assert.equal(fill.getAttribute("class"), "ring-fill");
      assert.equal(fill.getAttribute("transform"), "rotate(-90 12 12)");
      assert.equal(fill.getAttribute("stroke-dasharray"), remaining / 100 * 53.41 + " 53.41");
    }
    tick(150);
    assert.equal(popover.hidden, false);
  }
  byId("usageStrip").getBoundingClientRect = () => ({ left: 10, width: 300 });
  chips[3].getBoundingClientRect = () => ({ left: 220, width: 60 });
  window.emit("resize");
  assert.equal(popover.style["--tip-x"], "80%");
  chips[3].onmouseleave();
  tick(139);
  popover.onmouseenter();
  tick(300);
  assert.equal(popover.hidden, false);
  popover.onmouseleave();
  tick(139);
  assert.equal(popover.hidden, false);
  tick(1);
  assert.ok(popover.hidden);
  assert.equal(chips[3].getAttribute("aria-describedby"), undefined);
  chips[0].onmouseenter();
  tick(420);
  chips[0].onmouseleave();
  chips[1].onmouseenter();
  chips[1].click();
  assert.ok(popover.hidden);
  assert.equal(drawer.hidden, false);
  chips[2].onmouseenter();
  tick(500);
  assert.ok(popover.hidden);
});

test("visible usage refresh, fallback messages, Escape, visibility and teardown", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const tick = ms => t.mock.timers.tick(ms);
  const providers = quotaProviders();
  const { chips, popover, poll, app } = await usagePanel(t, providers);
  const chip = chips[1];
  const provider = providers[1];
  chip.onmouseenter();
  tick(420);
  const resets = () => popover.children.slice(1).map(row => row.children[0].querySelector("span").textContent);
  tick(30_000);
  await poll();
  assert.equal(resets()[0], "1분 후 초기화");
  provider.limits = [
    { label: "5시간", usedPct: 5, remainingPct: 95, resetsAt: Date.now() + 3_600_000 },
    { label: "주간", usedPct: 82, remainingPct: 18, resetsAt: Date.now() + 86_400_000 },
  ];
  provider.stale = true;
  await poll();
  assert.deepEqual(resets(), ["1시간 후 초기화", "1일 후 초기화"]);
  assert.equal(popover.children[1].children[1].textContent, "95% 남음");
  assert.equal(popover.children[0].querySelector("span").textContent, "이전 값");
  for (const [status, message] of [["login", "로그인이 필요합니다."], ["error", "사용량을 확인하지 못했습니다."], ["pending", "확인 중입니다."]]) {
    Object.assign(provider, { stale: false, status, limits: [] });
    await poll();
    assert.equal(popover.querySelector("p").textContent, message);
  }
  provider.note = "다시 시도해 주세요.";
  await poll();
  assert.equal(popover.querySelector("p").textContent, provider.note);
  document.emit("keydown", { key: "Escape" });
  assert.ok(popover.hidden);
  chip.onmouseenter();
  tick(200);
  document.hidden = true;
  document.emit("visibilitychange");
  document.hidden = false;
  document.emit("visibilitychange");
  tick(420);
  assert.ok(popover.hidden);
  chip.onmouseenter();
  tick(420);
  assert.equal(popover.hidden, false);
  document.hidden = true;
  document.emit("visibilitychange");
  assert.ok(popover.hidden);
  document.hidden = false;
  document.emit("visibilitychange");
  chip.onmouseenter();
  tick(420);
  assert.equal(popover.hidden, false);
  chip.onmouseleave();
  chips[0].onmouseenter();
  await app.onteardown();
  tick(500);
  assert.ok(popover.hidden);
  assert.equal(document.listeners.has("keydown"), false);
  assert.equal(window.listeners.has("resize"), false);
});

test("four tabs, inline name, folder, media reload and static preset actions stay live", async t => {
  const html = fs.readFileSync(new URL("../ui/template.html", import.meta.url), "utf8");
  const elements = new Map();
  const tabs = [];
  for (const [, tag, attributes, id] of html.matchAll(/<(\w+)([^>]*?\bid="([^"]+)"[^>]*)>/g)) {
    assert.ok(!elements.has(id), "duplicate id " + id);
    const item = Object.assign(new Element(tag), { id, hidden: /\bhidden\b/.test(attributes) });
    item.checked = /\bchecked\b/.test(attributes);
    elements.set(id, item);
    if (attributes.includes('role="tab"')) {
      item.setAttribute("aria-controls", attributes.match(/aria-controls="([^"]+)"/)[1]);
      tabs.push(item);
    }
  }
  const byId = id => {
    assert.ok(elements.has(id), id);
    return elements.get(id);
  };
  assert.deepEqual(tabs.map(tab => tab.id), ["tab-activity", "tab-motion", "tab-avatar", "tab-files"]);
  assert.equal(byId("nameEditor").tag, "div");
  assert.match(html, /<nav role="tablist" aria-label="아바타 패널">/);
  const rootCss = html.match(/^\s*html\s*\{([^}]*)\}/m)?.[1] ?? "";
  const panelCss = html.match(/^\s*\[role="tabpanel"\]\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(rootCss, /scrollbar-gutter:\s*stable\s*(?:;|$)/);
  assert.match(panelCss, /min-width:\s*0\s*(?:;|$)/);
  assert.match(panelCss, /overflow-x:\s*clip\s*(?:;|$)/);
  assert.match(html, /#nameRow \{position:relative;display:inline-flex;align-items:center;justify-content:center;max-width:calc\(100% - 64px\)/);
  assert.match(html, /#editName \{position:absolute;left:calc\(100% \+ 4px\);top:50%;transform:translateY\(-50%\)/);
  assert.match(html, /#nameEditor \{justify-content:center/);
  assert.match(html, /#usageChips \{[^}]*grid-template-columns:repeat\(var\(--usage-cols,4\),minmax\(0,1fr\)\)/);
  assert.match(html, /\.usage-chip \{gap:4px;padding:0 6px;text-align:center\}/);
  assert.match(html, /@media \(min-width:280px\) and \(max-width:449px\), \(max-width:229px\) \{[^}]*justify-content:center;align-content:center;\s*align-items:center;justify-items:start/);
  assert.match(html, /#usagePopover\[data-caret="hidden"\]::before \{display:none\}/);
  assert.match(html, /\.usage-title \{display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px\}/);
  assert.match(html, /\.usage-line \{display:grid;grid-template-columns:minmax\(0,1fr\) auto minmax\(0,1fr\);align-items:center;gap:2px 6px;margin-top:7px;font-size:11px\}/);
  assert.match(html, /\.usage-line b\+span \{grid-column:2;justify-self:center;text-align:center;color:var\(--level\);font-weight:600;white-space:nowrap\}/);
  assert.match(html, /\.usage-line span:last-child \{grid-column:3;justify-self:end;text-align:right;white-space:nowrap\}/);
  assert.match(html, /@media \(max-width:399px\) \{\s*\.usage-line \{grid-template-columns:minmax\(0,1fr\) auto\}\s*\.usage-line b \{grid-column:1;grid-row:1\}\s*\.usage-line span:last-child \{grid-column:2;grid-row:1;justify-self:end;text-align:right;white-space:nowrap\}\s*\.usage-line b\+span \{grid-column:1 \/ -1;grid-row:2;justify-self:center;text-align:center\}\s*\}/);
  assert.doesNotMatch(html, /\.usage-line span:last-child \{width:100%;text-align:right\}/);
  assert.match(html, /\.usage-source-actions \{display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:3px;flex:none\}/);
  assert.match(html, /#usageMgr \.usage-move \{min-width:26px;padding:4px 6px\}/);
  assert.match(html, /#usageMgr button:disabled \{opacity:\.35;cursor:default;box-shadow:none;color:var\(--muted\)\}/);
  assert.equal(byId("addUsageForm").tag, "div");
  assert.equal(byId("usageMgr").hidden, true);
  assert.match(html, /MP4 · GIF → WebP 자동 변환[^]*현재 모션 폴더[^]*채움[^]*맞춤[^]*늘림[^]*가볍게[^]*표준[^]*고화질/);
  assert.equal(byId("convertTarget").tag, "select");
  assert.match(html, /<form id="presetForm">\s*<h2>새 프리셋 만들기<\/h2>/);
  assert.match(html, /<select id="builderAspect"><option value="cover">/);
  assert.match(html, /<select id="builderSize">.*value="standard" selected/);
  byId("builderAspect").value = "cover";
  byId("builderSize").value = "standard";
  byId("savePresetBtn").onclick = () => byId("presetForm").onsubmit({ preventDefault() {} });
  assert.equal(byId("autoConvertCheck").checked, true);
  assert.equal(byId("applyAfterSave").checked, true);
  assert.equal(elements.has("cycle"), false);
  assert.match(html, /<div id="usageStrip"[^>]*>\s*<div id="usageChips"><\/div>\s*<button id="usageRefresh"[^]*?<\/button>\s*<div id="usagePopover" role="tooltip" hidden><\/div>\s*<\/div>/);
  assert.match(html, /@media \(max-width:320px\)\s*\{\s*\[role="tab"\] svg \{display:none/);
  assert.match(html, /\[role="tab"\] \{[^}]*white-space:nowrap/);
  const frames = [];
  const png = "data:image/png;base64,cGhvdG8=";
  const webp = "data:image/webp;base64,Y2FwdHVyZQ==";
  const createElement = tag => {
    const item = new Element(tag);
    if (tag === "img" || tag === "video") {
      item.naturalWidth = item.videoWidth = 400;
      item.naturalHeight = item.videoHeight = 300;
      item.load = item.pause = () => {};
      queueMicrotask(() => (item.onload || item.onloadeddata)?.());
    }
    if (tag === "canvas") {
      item.getContext = () => ({ drawImage(media, ...args) { frames.push([media.tag, media.src, ...args]); } });
      item.toDataURL = mime => item.width === 192 && item.height === 192 && mime === "image/webp" ? webp : png;
    }
    return item;
  };
  globalThis.document = Object.assign(new Element("document"), {
    getElementById: byId, querySelectorAll: () => tabs, createElement,
    createElementNS: (_, tag) => new Element(tag),
  });
  globalThis.window = new Element("window");
  globalThis.matchMedia = () => new Element("media");
  globalThis.FileReader = class {
    readAsDataURL(file) { this.result = file.uri; this.onload(); }
  };
  const data = {
    state: "idle", effectiveState: "idle", previewOverride: "auto", updatedAt: 0, lastEvent: "",
    motionsDir: "motions", activeDir: "motions/NOW", customFiles: [], history: [], mascotName: "아바타", activePresetId: "", presets: [],
  };
  byId("avatar-bootstrap").textContent = JSON.stringify({ avatarUri: png, customMotions: {}, presetPreviews: {} });
  let app, poll;
  const calls = [];
  const progress = [];
  const idle = { kind: "video", uri: "data:video/mp4;base64,AAAA", name: "idle.mp4", modified: 1 };
  const activeMedia = { avatarUri: png, customMotions: { idle } };
  t.mock.method(globalThis, "setInterval", callback => { poll = callback; });
  t.mock.method(App.prototype, "connect", async function () { app = this; });
  t.mock.method(App.prototype, "getHostContext", () => ({}));
  let timeout;
  t.mock.method(App.prototype, "callServerTool", async ({ name, arguments: args }, options) => {
    calls.push({ name, args });
    if (name === "stage_preset_upload" || name === "save_avatar_preset") progress.push(byId("savePresetBtn").textContent);
    const extra = {};
    if (name === "convert_motions_webp") {
      timeout = options.timeout;
      extra.activeMedia = { avatarUri: png, customMotions: { idle: { ...idle, kind: "image", uri: webp, name: "idle.webp" } } };
      extra.conversion = { converted: [{ slot: "idle", beforeBytes: 1468006, afterBytes: 696320 }], skipped: [] };
      data.presets[0].sourceSlots = ["idle"];
      extra.presetPreviews = { saved: webp };
    }
    if (name === "set_mascot_name") data.mascotName = args.name;
    if (name === "get_active_motions") extra.activeMedia = activeMedia;
    if (name === "save_avatar_preset") {
      const preset = { id: "saved", name: args.name, characterName: args.characterName, updatedAt: 1,
        slots: ["idle"], previewHash: "v1" };
      data.presets = [preset];
      if (args.applyNow) Object.assign(data, { activePresetId: preset.id, mascotName: preset.characterName });
      Object.assign(extra, { preset, previewUri: args.previewDataUrl });
    }
    if (name === "apply_avatar_preset") {
      data.mascotName = data.presets[0].characterName;
      data.customFiles = [];
      extra.activeMedia = { avatarUri: png, customMotions: {} };
      extra.presetPreviews = { saved: webp };
    }
    if (name === "delete_avatar_preset") {
      Object.assign(data, { activePresetId: "", presets: [] });
      extra.presetPreviews = {};
    }
    if (name === "list_avatar_presets") extra.presetPreviews = { external: png };
    return { structuredContent: { ...data, ...extra } };
  });
  t.after(async () => { await app?.onteardown?.(); delete globalThis.FileReader; });
  await import("../ui/client.js?avatar-test");
  await flush();
  const key = (item, key) => item.onkeydown({ key, preventDefault() {} });
  key(tabs[0], "ArrowLeft");
  assert.equal(document.activeElement.id, "tab-files");
  key(tabs[3], "ArrowRight");
  assert.equal(document.activeElement.id, "tab-activity");
  key(tabs[0], "End");
  assert.equal(byId("files").hidden, false);
  await byId("openFolder").click();
  assert.equal(byId("path").value, "motions/NOW");
  assert.deepEqual(calls.at(-1), { name: "open_folder", args: { target: "now" } });
  assert.equal(byId("copyStatus").textContent, "모션 폴더를 열었습니다.");
  key(tabs[3], "Home");
  assert.equal(document.activeElement.id, "tab-activity");
  byId("editName").click();
  const field = byId("nameInput");
  assert.equal(document.activeElement.id, field.id);
  assert.ok(field.selected && field.value === "아바타");
  field.value = "취소";
  key(field, "Escape");
  assert.ok(byId("nameEditor").hidden);
  assert.equal(calls.some(c => c.name === "set_mascot_name"), false);
  byId("editName").click();
  field.value = "  새별 ";
  field.onkeydown({ key: "Enter", isComposing: true });
  assert.equal(byId("nameEditor").hidden, false);
  key(field, "Enter");
  await flush();
  assert.equal(document.title, "새별");
  assert.equal(byId("mascotName").textContent, "새별");
  assert.equal(byId("portrait").querySelector("img").alt, "새별");
  assert.equal(byId("presetCharInput").value, "새별");
  key(tabs[1], "ArrowRight");
  await flush();
  assert.equal(byId("avatar").hidden, false);
  await byId("openPresetsFolder").click();
  assert.deepEqual(calls.at(-1), { name: "open_folder", args: { target: "motions" } });
  const slots = ["idle", "working", "waiting", "celebrate", "waking"];
  const sources = () => slots.map(slot => byId(slot + "Source").textContent);
  byId("fillNowSlots").click();
  assert.deepEqual(sources(), slots.map(() => "현재 NOW"));
  byId("workingClear").click();
  assert.deepEqual(sources(), ["현재 NOW", "미선택", "현재 NOW", "현재 NOW", "현재 NOW"]);
  byId("clearSlots").click();
  assert.deepEqual(sources(), slots.map(() => "미선택"));
  assert.ok(slots.every(slot => byId(slot + "Clear").hidden));
  await flush();
  assert.equal(byId("presetPhoto").src, webp);
  assert.deepEqual(frames.at(-1), ["img", png, 50, 0, 300, 300, 0, 0, 192, 192]);
  const upload = byId("photoInput");
  upload.files = [{ uri: "data:image/gif;base64,R0lG" }];
  upload.onchange({ target: upload });
  await flush();
  assert.equal(frames.at(-1)[1], upload.files[0].uri);
  assert.equal(byId("presetPhoto").src, webp);
  byId("autoPhoto").click();
  await flush();
  assert.equal(frames.at(-1)[1], png);
  data.customFiles = [{ ...idle, state: "idle", skipped: false }];
  await poll();
  assert.equal(byId("reloadFiles").hidden, false);
  assert.equal(byId("reloadMotions").hidden, false);
  byId("presetNameInput").value = "봄";
  byId("presetCharInput").value = "봄이";
  byId("presetCharInput").oninput();
  await byId("savePresetBtn").click();
  assert.deepEqual(calls.slice(-3).map(c => c.name), ["get_mascot_state", "get_active_motions", "save_avatar_preset"]);
  assert.equal(calls.at(-1).args.previewDataUrl, webp);
  assert.equal(calls.at(-1).args.characterName, "봄이");
  assert.deepEqual(calls.at(-1).args.copyNowSlots, []);
  assert.equal(calls.at(-1).args.autoConvert, true);
  assert.equal(calls.at(-1).args.applyNow, true);
  assert.equal(progress.at(-1), "변환·저장 중…");
  assert.equal(frames.at(-1)[0], "video");
  assert.equal(byId("portrait").querySelector("video").src, idle.uri);
  assert.ok(byId("reloadFiles").hidden);
  const card = () => byId("presetList").children[0];
  const action = label => card().children.at(-1).children.find(item => item.textContent === label).click();
  assert.equal(card().querySelector("img").src, webp);
  assert.equal(card().querySelector("img").width, 48);
  assert.equal(card().querySelector("video"), undefined);
  const target = byId("convertTarget");
  assert.equal(target.children[0].textContent, "현재 모션 폴더 (NOW)");
  assert.deepEqual(target.children.map(item => item.value), ["", "saved"]);
  target.value = "saved";
  byId("contain").click();
  byId("high").click();
  assert.equal(byId("cover").getAttribute("aria-pressed"), "false");
  const button = byId("convertBtn");
  const converting = button.click();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "변환 중…");
  await converting;
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "WebP 자동 변환");
  assert.equal(timeout, 120000);
  assert.deepEqual(calls.at(-1), { name: "convert_motions_webp", args: {
    target: "saved", aspectMode: "contain", sizePreset: "high",
  } });
  assert.equal(byId("convertStatus").textContent, "idle: 1.4 MB → 680 KB");
  assert.equal(target.value, "saved");
  assert.equal(byId("portrait").querySelector("img").src, webp);
  assert.match(card().children[1].children.at(-1).textContent, /원본 있음 · idle/);
  target.value = "";
  byId("stretch").click();
  byId("light").click();
  await button.click();
  assert.deepEqual(calls.at(-1).args, { aspectMode: "stretch", sizePreset: "light" });
  await action("덮어쓰기");
  assert.equal(calls.at(-1).args.id, "saved");
  assert.deepEqual(calls.at(-1).args.copyNowSlots, slots);
  byId("editName").click();
  field.value = "겨울";
  await byId("saveName").click();
  assert.equal(document.title, "겨울");
  await action("적용");
  assert.equal(document.title, "봄이");
  assert.equal(byId("portrait").querySelector("img").src, png);
  assert.equal(byId("portrait").querySelector("img").alt, "봄이");
  action("삭제");
  await poll();
  action("취소");
  assert.equal(data.presets.length, 1);
  action("삭제");
  await action("확인");
  assert.equal(calls.at(-1).name, "delete_avatar_preset");
  assert.equal(card().tag, "p");
  assert.equal(target.children.length, 1);
  data.presets.push({ id: "수동", name: "수동", characterName: "수동", updatedAt: 1, slots: [], previewHash: "" });
  await poll();
  assert.equal(card().children[0].textContent, "수");
  data.presets.pop();
  data.presets.push({ id: "external", name: "다른 사진", characterName: "외부", updatedAt: 2, slots: [], previewHash: "abc" });
  data.customFiles = [{ ...idle, state: "idle", skipped: false }];
  await poll();
  await flush();
  assert.equal(card().querySelector("img").src, png);
  tabs[3].click();
  await byId("reloadFiles").click();
  assert.ok(byId("reloadFiles").hidden);
  assert.equal(byId("portrait").querySelector("video").src, idle.uri);

  tabs[2].click();
  const urls = [];
  t.mock.method(URL, "createObjectURL", file => "blob:" + file.name);
  t.mock.method(URL, "revokeObjectURL", url => urls.push(url));
  const pick = (slot, file) => {
    const input = byId(slot + "Input");
    input.files = [file];
    input.onchange({ target: input });
  };
  byId("fillNowSlots").click();
  const binary = Buffer.alloc(768 * 1024, 7);
  pick("idle", new File([binary], "첫 장면.MP4"));
  pick("working", new File(["gif"], "work.gif"));
  pick("celebrate", new File(["picture"], "last.jpg"));
  await flush();
  assert.deepEqual(sources(), ["첫 장면.MP4", "work.gif", "현재 NOW", "last.jpg", "현재 NOW"]);
  assert.equal(byId("presetPhoto").src, webp);
  assert.ok(frames.some(([tag, url]) => tag === "video" && url === "blob:첫 장면.MP4"));
  assert.deepEqual(urls, ["blob:첫 장면.MP4"]);
  pick("photo", new File(["photo"], "manual.png"));
  await flush();
  pick("idle", new File([binary], "new.webm"));
  await flush();
  assert.equal(frames.at(-1)[1], "blob:manual.png");
  byId("autoPhoto").click();
  await flush();
  assert.equal(frames.at(-1)[1], "blob:new.webm");
  assert.equal(urls.at(-1), "blob:new.webm");
  const check = byId("autoConvertCheck");
  for (const checked of [false, true, false]) {
    check.checked = checked;
    check.onchange();
    assert.equal(byId("builderOptions").hidden, !checked);
  }
  byId("applyAfterSave").checked = false;
  byId("builderSize").value = "light";
  byId("builderAspect").value = "contain";
  byId("presetNameInput").value = "업로드";
  byId("presetCharInput").value = "달";
  byId("presetCharInput").oninput();
  await byId("savePresetBtn").click();
  const chunks = calls.filter(c => c.name === "stage_preset_upload").map(c => c.args);
  assert.deepEqual(chunks.map(c => [c.slot, c.ext, c.chunkIndex, c.totalChunks]), [
    ["idle", "webm", 0, 2], ["idle", "webm", 1, 2], ["working", "gif", 0, 1], ["celebrate", "jpg", 0, 1],
  ]);
  assert.deepEqual(Buffer.concat(chunks.slice(0, 2).map(c => Buffer.from(c.dataBase64, "base64"))), binary);
  const args = calls.at(-1).args;
  assert.match(args.uploadToken, /^[0-9a-f]{32}$/);
  assert.ok(chunks.every(c => c.token === args.uploadToken));
  assert.deepEqual(args.copyNowSlots, ["waiting", "waking"]);
  assert.equal(args.autoConvert, false);
  assert.equal(args.applyNow, false);
  assert.equal(args.aspectMode, "contain");
  assert.equal(args.sizePreset, "light");
  assert.deepEqual(progress.slice(-2), ["업로드 중…", "저장 중…"]);
  assert.equal(byId("savePresetBtn").textContent, "새 프리셋 만들기");
  assert.deepEqual(sources(), slots.map(() => "미선택"));
  assert.equal(byId("presetNameInput").value, "");
  assert.notEqual(document.title, "달");
  byId("fillNowSlots").click();
  byId("idleClear").click();
  byId("presetNameInput").value = "두 칸만";
  await byId("savePresetBtn").click();
  assert.deepEqual(calls.at(-1).args.copyNowSlots, ["working", "waiting", "celebrate", "waking"]);
  assert.equal(calls.at(-1).args.uploadToken, undefined);
});

test("6 modes, 5 slot pickers, waiting/waking badges, wake dismiss/play/touch and preview guard", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const html = fs.readFileSync(new URL("../ui/template.html", import.meta.url), "utf8");
  assert.match(html, /<symbol id="wait"/);
  assert.match(html, /<symbol id="wake"/);
  assert.match(html, /waiting\(대기\)과 waking\(깨어남\)은 선택 사항/);
  const elements = new Map();
  for (const [, tag, attributes, id] of html.matchAll(/<(\w+)([^>]*?\bid="([^"]+)"[^>]*)>/g)) {
    const item = Object.assign(new Element(tag), { id, hidden: /\bhidden\b/.test(attributes) });
    elements.set(id, item);
  }
  const byId = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new Element("div"), { id }));
    return elements.get(id);
  };
  for (const slot of ["idle", "working", "waiting", "celebrate", "waking"]) {
    assert.ok(elements.has(slot + "Pick"), slot + "Pick missing");
    assert.ok(elements.has(slot + "Input"), slot + "Input missing");
    assert.ok(elements.has(slot + "Source"), slot + "Source missing");
    assert.ok(elements.has(slot + "Clear"), slot + "Clear missing");
  }
  byId("avatar-bootstrap").textContent = '{"avatarUri":"","customMotions":{}}';
  globalThis.document = Object.assign(new Element("document"), {
    getElementById: byId, querySelectorAll: () => [],
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
  });
  globalThis.window = new Element("window");
  globalThis.matchMedia = () => new Element("media");
  const state = {
    state: "idle", effectiveState: "idle", previewOverride: "auto",
    wakePending: false, waitingReason: "", wakingUntil: 0,
    updatedAt: 0, lastEvent: "", motionsDir: "", customFiles: [], history: [],
  };
  const calls = [];
  let app, poll;
  t.mock.method(globalThis, "setInterval", handler => { poll = handler; });
  t.mock.method(App.prototype, "connect", async function () { app = this; });
  t.mock.method(App.prototype, "getHostContext", () => ({}));
  t.mock.method(App.prototype, "callServerTool", async ({ name, arguments: args }) => {
    calls.push({ name, args });
    if (name === "acknowledge_wake" && args.action === "dismiss") {
      Object.assign(state, { state: "idle", effectiveState: "idle", wakePending: false, wakingUntil: 0 });
    } else if (name === "acknowledge_wake" && args.action === "play") {
      Object.assign(state, { state: "idle", effectiveState: "waking", wakePending: false, wakingUntil: Date.now() + 5000 });
    }
    return { structuredContent: { ...state } };
  });
  t.after(async () => { await app?.onteardown?.(); });
  await import("../ui/client.js?wake-test");
  await flush();

  // 6 mode buttons in 3x2 grid.
  const modeButtons = byId("modes").children;
  assert.deepEqual(modeButtons.map(b => b.dataset.mode), ["auto", "idle", "working", "waiting", "celebrate", "waking"]);
  assert.deepEqual(modeButtons.map(b => b.querySelector("strong").textContent), [
    "자동 (Hooks)", "아이들", "작업 중", "대기", "축하", "깨어남",
  ]);

  // Waiting badge text reflects waitingReason.
  for (const [reason, expected] of [
    ["question", "답변 대기 중…"],
    ["task", "백그라운드 작업 대기 중…"],
    ["", "대기 중…"],
  ]) {
    Object.assign(state, { state: "waiting", effectiveState: "waiting", waitingReason: reason, previewOverride: "auto" });
    await poll();
    assert.equal(byId("badge").textContent, expected);
    assert.equal(byId("hero").dataset.wake, "false");
  }

  // Waking pending badge + click dismiss -> idle.
  Object.assign(state, { state: "idle", effectiveState: "waking", waitingReason: "", wakePending: true, wakingUntil: 0 });
  await poll();
  assert.equal(byId("badge").textContent, "깨어남 · 눌러서 아이들");
  assert.equal(byId("hero").dataset.wake, "true");
  byId("portrait").click();
  await flush();
  assert.deepEqual(calls.at(-1), { name: "acknowledge_wake", args: { action: "dismiss" } });
  assert.equal(byId("badge").textContent, "연결됨 · 아이들");
  assert.equal(byId("hero").dataset.wake, "false");

  // Throttled idle touch (at most once per 60_000 ms).
  const beforeTouch = calls.filter(c => c.name === "acknowledge_wake" && c.args.action === "touch").length;
  document.emit("pointerdown", {});
  await flush();
  document.emit("pointerdown", {});
  await flush();
  assert.equal(calls.filter(c => c.name === "acknowledge_wake" && c.args.action === "touch").length, beforeTouch + 1);
  t.mock.timers.tick(60_000);
  document.emit("keydown", { key: "a" });
  await flush();
  assert.equal(calls.filter(c => c.name === "acknowledge_wake" && c.args.action === "touch").length, beforeTouch + 2);

  // Visibility hidden -> visible while wakePending triggers play -> temporary stretch badge.
  Object.assign(state, { state: "idle", effectiveState: "waking", wakePending: true, wakingUntil: 0 });
  await poll();
  document.hidden = true;
  document.emit("visibilitychange");
  document.hidden = false;
  document.emit("visibilitychange");
  await flush();
  assert.deepEqual(calls.at(-1), { name: "acknowledge_wake", args: { action: "play" } });
  assert.equal(byId("badge").textContent, "기지개 켜는 중…");
  assert.equal(byId("hero").dataset.wake, "true");

  // Clicking during active wakingUntil dismisses early to idle.
  document.emit("keydown", { key: " " });
  await flush();
  assert.deepEqual(calls.at(-1), { name: "acknowledge_wake", args: { action: "dismiss" } });
  assert.equal(byId("badge").textContent, "연결됨 · 아이들");

  // Visibility hidden -> visible when wakePending arrives from the immediate refresh triggers play.
  Object.assign(state, { state: "idle", effectiveState: "idle", wakePending: false, wakingUntil: 0 });
  await poll();
  document.hidden = true;
  document.emit("visibilitychange");
  Object.assign(state, { state: "idle", effectiveState: "waking", wakePending: true, wakingUntil: 0 });
  document.hidden = false;
  document.emit("visibilitychange");
  await flush();
  await flush();
  assert.deepEqual(calls.at(-1), { name: "acknowledge_wake", args: { action: "play" } });

  // Preview-mode waking MUST NOT auto-dismiss on click or visibility return.
  Object.assign(state, { state: "idle", effectiveState: "waking", previewOverride: "waking", wakePending: false, wakingUntil: 0 });
  await poll();
  assert.equal(byId("badge").textContent, "깨어남 (미리보기)");
  assert.equal(byId("hero").dataset.wake, "false");
  const countBeforePreview = calls.length;
  byId("portrait").click();
  document.emit("pointerdown", {});
  document.emit("keydown", { key: "Enter" });
  window.emit("focus");
  await flush();
  assert.equal(calls.length, countBeforePreview);

  // Teardown removes wake listeners cleanly.
  await app.onteardown();
  assert.equal(document.listeners.has("pointerdown"), false);
  assert.equal(document.listeners.has("keydown"), false);
  assert.equal(window.listeners.has("focus"), false);
});

test("dynamic 5-chip layout, kind-based monthly/subLimits, caret hiding, usageMgr CRUD and 0-source fallback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const tick = ms => t.mock.timers.tick(ms);
  const elements = new Map();
  function byId(id) {
    if (!elements.has(id)) elements.set(id, Object.assign(new Element("div"), { id }));
    return elements.get(id);
  }
  byId("avatar-bootstrap").textContent = '{"avatarUri":"","customMotions":{}}';
  byId("avatar").hidden = true;
  byId("usagePopover").hidden = true;
  byId("usageDrawer").hidden = true;
  byId("usageMgr").hidden = true;
  byId("usageKindInput").value = "codex";
  globalThis.document = Object.assign(new Element("document"), {
    getElementById: byId, querySelectorAll: () => [],
    createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
  });
  globalThis.window = new Element("window");
  globalThis.matchMedia = () => new Element("media");

  const mkLimit = (label, usedPct) => ({ label, usedPct, remainingPct: 100 - usedPct, resetsAt: null });
  const sampleUsage = sources => ({
    checkedAt: Date.now(),
    refreshing: false,
    sources,
    detectedProfiles: [
      { kind: "codex", profile: ".codex-business", title: "Codex Business", label: "Biz" },
    ],
    providers: sources.filter(s => s.enabled !== false).map(s => ({
      ...s,
      status: "ok",
      stale: false,
      checkedAt: Date.now(),
      highestUsedPct: s.kind === "omp" ? 80 : 40,
      limits: s.kind === "omp"
        ? [mkLimit("5시간", 20), mkLimit("주간", 40), mkLimit("월간", 80)]
        : [mkLimit("5시간", 40), mkLimit("주간", 20)],
      ...(s.kind === "agy" && { subLimits: [mkLimit("5시간", 10)] }),
    })),
  });
  const initialSources = [
    { id: "my-agy", kind: "agy", label: "AGY", title: "My AGY", profile: "", enabled: true },
    { id: "codex", kind: "codex", label: "Codex", title: "Codex", profile: "", enabled: true },
    { id: "claude", kind: "claude", label: "Claude", title: "Claude", profile: "", enabled: true },
    { id: "my-oc", kind: "omp", label: "OC", title: "OpenCode Custom", profile: "", enabled: true },
  ];
  const state = {
    state: "idle", effectiveState: "idle", previewOverride: "auto", updatedAt: 0, lastEvent: "",
    motionsDir: "", customFiles: [], history: [], usage: sampleUsage(initialSources),
  };
  const savedCalls = [];
  let app;
  t.mock.method(globalThis, "setInterval", () => {});
  t.mock.method(App.prototype, "connect", async function () { app = this; });
  t.mock.method(App.prototype, "getHostContext", () => ({}));
  t.mock.method(App.prototype, "callServerTool", async ({ name, arguments: args }) => {
    if (name === "save_usage_sources") {
      savedCalls.push(args.sources);
      state.usage = sampleUsage(args.sources);
    }
    return { structuredContent: { ...state } };
  });
  t.after(async () => { await app?.onteardown?.(); });
  await import("../ui/client.js?flex-usage-test");
  await flush();

  // Renamed IDs still detect monthly (kind === "omp") and subLimits (kind === "agy").
  const chipsEl = byId("usageChips");
  const popover = byId("usagePopover");
  assert.equal(chipsEl.style["--usage-cols"], "4");
  chipsEl.children[0].onmouseenter();
  tick(420);
  assert.equal(popover.querySelector("h3")?.textContent, "AGY Claude/GPT");
  chipsEl.children[0].onmouseleave();
  chipsEl.children[3].onmouseenter();
  tick(80);
  assert.deepEqual(
    popover.children.filter(r => r.className === "quota-row").map(r => r.children[0].querySelector("b").textContent),
    ["5시간", "주간", "월간"],
  );
  chipsEl.children[3].onclick();
  assert.equal(byId("usageDrawer").hidden, false);

  // Open usageMgr and quick-add Codex Business -> 5 chips, 3 cols.
  byId("toggleUsageMgr").click();
  assert.equal(byId("usageMgr").hidden, false);
  const quickBtn = byId("usageQuickAdd").children.find(el => el.tag === "button");
  assert.match(quickBtn.textContent, /Codex Business \(\.codex-business\)/);
  quickBtn.click();
  await flush();
  assert.equal(chipsEl.children.length, 5);
  assert.equal(chipsEl.style["--usage-cols"], "3");
  assert.equal(chipsEl.children[4].querySelector("span").textContent, "Biz");
  assert.equal(byId("usageQuickAdd").hidden, true);

  // Multi-row popover caret hides on row 1 chips and shows on row 2 chips.
  byId("usageDrawer").hidden = true;
  byId("usageStrip").getBoundingClientRect = () => ({ left: 0, width: 300 });
  chipsEl.children.forEach((chip, i) => {
    chip.getBoundingClientRect = () => ({ left: (i % 3) * 100, width: 95, bottom: i < 3 ? 32 : 68 });
  });
  chipsEl.children[0].onmouseenter();
  tick(420);
  assert.equal(popover.dataset.caret, "hidden");
  chipsEl.children[0].onmouseleave();
  chipsEl.children[4].onmouseenter();
  tick(80);
  assert.equal(popover.dataset.caret, "shown");
  byId("usageDrawer").hidden = false;

  // Reorder via ↑/↓ buttons (boundaries disabled, persists via save_usage_sources, updates chips + cards).
  const rows = () => byId("usageSourceList").children;
  assert.equal(rows()[0].children[2].children[0].disabled, true);
  assert.equal(rows()[0].children[2].children[1].disabled, false);
  assert.equal(rows()[4].children[2].children[0].disabled, false);
  assert.equal(rows()[4].children[2].children[1].disabled, true);
  assert.equal(rows()[4].children[2].children[0].getAttribute("aria-label"), "Codex Business 위로 이동");
  assert.equal(rows()[4].children[2].children[1].getAttribute("aria-label"), "Codex Business 아래로 이동");
  rows()[4].children[2].children[0].click();
  await flush();
  assert.deepEqual(savedCalls.at(-1).map(s => s.id), ["my-agy", "codex", "claude", "codex-business", "my-oc"]);
  assert.equal(chipsEl.children[3].querySelector("span").textContent, "Biz");
  assert.equal(byId("usageCards").children[3].children[0].querySelector("strong").textContent, "Codex Business");
  assert.equal(chipsEl.children[4].querySelector("span").textContent, "OC");
  rows()[3].children[2].children[1].click();
  await flush();
  assert.deepEqual(savedCalls.at(-1).map(s => s.id), ["my-agy", "codex", "claude", "my-oc", "codex-business"]);
  assert.equal(chipsEl.children[4].querySelector("span").textContent, "Biz");

  // Toggle hide on Codex Business -> 4 chips, 4 cols.
  rows()[4].children[2].children[2].click();
  await flush();
  assert.equal(chipsEl.children.length, 4);
  assert.equal(chipsEl.style["--usage-cols"], "4");

  // Delete Codex Business via 2-step confirm -> quick-add returns.
  rows()[4].children[2].children[3].click();
  assert.equal(rows()[4].children[2].children[3].textContent, "확인");
  rows()[4].children[2].children[3].click();
  await flush();
  assert.equal(byId("usageQuickAdd").hidden, false);

  // Custom add via #addUsageForm (profile row hidden for non-codex).
  byId("usageKindInput").value = "claude";
  byId("usageKindInput").onchange();
  assert.equal(byId("usageProfileRow").hidden, true);
  byId("usageLabelInput").value = "Work";
  byId("usageTitleInput").value = "Claude Work";
  byId("usageProfileInput").value = ".codex-ignored";
  await byId("addUsageBtn").click();
  await flush();
  assert.equal(savedCalls.at(-1).at(-1).profile, "");
  assert.equal(chipsEl.children.length, 5);

  // Hide all -> 0-source "+ 사용량 추가" fallback button opens drawer + usageMgr.
  for (let i = 0; i < 5; i++) {
    rows()[0].children[2].children[3].click();
    rows()[0].children[2].children[3].click();
    await flush();
  }
  assert.equal(chipsEl.children.length, 1);
  assert.equal(chipsEl.style["--usage-cols"], "1");
  assert.equal(chipsEl.dataset.single, "true");
  assert.equal(chipsEl.children[0].textContent, "+ 사용량 추가");
  byId("usageDrawer").hidden = true;
  byId("usageMgr").hidden = true;
  chipsEl.children[0].click();
  assert.equal(byId("usageDrawer").hidden, false);
  assert.equal(byId("usageMgr").hidden, false);

  // Reset restores default 4 sources.
  byId("resetUsageBtn").click();
  await flush();
  assert.deepEqual(savedCalls.at(-1).map(s => s.id), ["agy", "codex", "claude", "omp"]);
  assert.equal(chipsEl.children.length, 4);
  assert.equal(chipsEl.style["--usage-cols"], "4");
});
