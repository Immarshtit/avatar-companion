import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { usageSnapshot } from "../usage-schema.js";

import { thumbnail, fileThumbnail, selectedPhoto } from "./thumbnail.js";

const byId = id => document.getElementById(id);
let { avatarUri, customMotions, presetPreviews = {} } = JSON.parse(byId("avatar-bootstrap").textContent);
const app = new App({ name: "avatar-companion", version: "1.0.0" });
const motion = z.enum(["idle", "working", "waiting", "celebrate", "waking"]);
const modes = ["auto", ...motion.options];
const labels = { auto: "자동 (Hooks)", idle: "아이들", working: "작업 중", waiting: "대기", celebrate: "축하", waking: "깨어남" };
const icons = { auto: "spark", idle: "leaf", working: "run", waiting: "wait", celebrate: "celebrate", waking: "wake" };
const snapshot = z.object({
  mascotName: z.string().default("아바타"), activePresetId: z.string().default(""),
  presets: z.array(z.object({
    id: z.string(), name: z.string(), characterName: z.string(), updatedAt: z.number(),
    slots: z.array(motion), sourceSlots: z.array(motion).default([]), previewHash: z.string(),
  })).default([]),
  usage: usageSnapshot.nullish(),
  effectiveState: motion, state: motion, previewOverride: z.enum(modes),
  wakePending: z.boolean().optional().default(false),
  waitingReason: z.enum(["", "question", "task"]).optional().default(""),
  wakingUntil: z.number().optional().default(0),
  lastEvent: z.string(), updatedAt: z.number(), motionsDir: z.string(), activeDir: z.string().optional(),
  history: z.array(z.object({
    ts: z.number(), timeStr: z.string(), icon: z.enum(["spark", "run", "check", "warn", "celebrate", "wait", "wake"]),
    title: z.string(), detail: z.string(),
  })),
  customFiles: z.array(z.object({
    state: motion, name: z.string(), modified: z.number().optional(),
    skipped: z.boolean(), reason: z.string().optional(),
  })),
});

function badgeText(data) {
  switch (data.effectiveState) {
    case "idle": return "연결됨 · 아이들";
    case "working": return "작업 / 생각 중…";
    case "waiting":
      return data.waitingReason === "question" ? "답변 대기 중…"
        : data.waitingReason === "task" ? "백그라운드 작업 대기 중…"
        : "대기 중…";
    case "celebrate": return "🎉 작업 완료!";
    case "waking":
      return data.previewOverride !== "auto" ? "깨어남 (미리보기)"
        : data.wakePending ? "깨어남 · 눌러서 아이들"
        : "기지개 켜는 중…";
  }
}

function isWakeDismissible(data = current) {
  if (!data || data.previewOverride !== "auto") return false;
  return Boolean(data.wakePending || (data.effectiveState === "waking" && data.wakingUntil > Date.now()));
}
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const failed = new Set();
let current;
let lastHistory = "";
let lastFiles = "";
let connected = false;
let disposed = false;
let timer;
let copyingTimer;
let inFlight = false;
let queuedMode;
let sendingMode;
let receivedState = false;
let wakeInFlight = "";
let lastTouchAt = 0;
let wasHidden = Boolean(document.hidden);
let playWakeOnNextState = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function medallion(name, running = false) {
  const span = element("span", "", "icon " + name + (running ? " running" : ""));
  span.append(icon(name));
  return span;
}

function notice(message = "") {
  byId("notice").textContent = message;
  byId("notice").hidden = !message;
}

function showMotion(state) {
  byId("hero").dataset.state = state;
  const portrait = byId("portrait");
  const source = !failed.has(state) && customMotions[state];
  const video = source?.kind === "video";
  const media = element(video ? "video" : "img");
  if (video) {
    media.loop = media.muted = media.playsInline = true;
    media.autoplay = !reduced.matches;
  } else {
    media.alt = current?.mascotName || "아바타";
  }
  if (source) {
    media.addEventListener("error", () => {
      if (!media.isConnected) return;
      failed.add(state);
      showMotion(state);
      if (current) showFiles(current);
    }, { once: true });
  } else {
    media.className = "base";
  }
  media.src = source?.uri || avatarUri;
  portrait.querySelector("video")?.pause();
  portrait.replaceChildren(media);
}

function syncPlayback() {
  const video = byId("portrait").querySelector("video");
  if (!video) return;
  if (disposed || reduced.matches || document.hidden) video.pause();
  else video.play().catch(() => {});
}

function showHistory(data) {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const key = JSON.stringify([midnight, data.state, data.history]);
  if (lastHistory === key) return;
  lastHistory = key;
  const today = [], past = [];
  data.history.forEach((entry, index) => {
    const row = element("li");
    const day = new Date(entry.ts);
    const isToday = entry.ts >= midnight;
    const time = element("time", (isToday ? "" : `${day.getMonth() + 1}/${day.getDate()} `) + entry.timeStr);
    time.dateTime = day.toISOString();
    const active = index === 0 && data.state === "working" && entry.icon === "run";
    row.append(medallion(entry.icon, active), element("strong", entry.title), time);
    if (entry.detail) row.append(element("p", entry.detail));
    (isToday ? today : past).push(row);
  });
  byId("today").replaceChildren(...today);
  byId("past").replaceChildren(...past);
  byId("todayCount").textContent = today.length;
  byId("pastCount").textContent = past.length;
  byId("empty").hidden = today.length > 0;
  byId("noPast").hidden = past.length > 0;
}

function showFiles(data) {
  const folder = data.activeDir ?? data.motionsDir;
  const key = JSON.stringify([folder, data.customFiles, ...failed]);
  if (lastFiles === key) return;
  lastFiles = key;
  changed = false;
  byId("path").value = folder;
  byId("slots").replaceChildren(...motion.options.map(state => {
    const row = element("div");
    const files = data.customFiles.filter(file => file.state === state);
    const selected = files.find(file => !file.skipped);
    const embedded = customMotions[state];
    const descriptions = [embedded && !failed.has(state) ? embedded.name : "기본 애니메이션"];
    if (failed.has(state)) descriptions.push("재생할 수 없는 파일");
    if (embedded?.name !== selected?.name || embedded?.modified !== selected?.modified) {
      changed = true;
      descriptions.push("변경됨");
    }
    for (const file of files) {
      if (file.skipped) descriptions.push(`${file.name} (${file.reason})`);
    }
    row.append(medallion(icons[state]), element("strong", `${labels[state]} · ${state}`), element("small", descriptions.join(" · ")));
    return row;
  }));
  byId("reloadMotions").hidden = byId("reloadFiles").hidden = !changed;
}

const defaultServices = [
  { id: "agy", kind: "agy", title: "Antigravity", label: "AGY", profile: "", enabled: true },
  { id: "codex", kind: "codex", title: "Codex", label: "Codex", profile: "", enabled: true },
  { id: "claude", kind: "claude", title: "Claude", label: "Claude", profile: "", enabled: true },
  { id: "omp", kind: "omp", title: "OpenCode Go", label: "OC", profile: "", enabled: true },
];
const kindIcons = { agy: "agy", codex: "codex", claude: "claude", omp: "opencode" };
const kindDefaults = {
  agy: { title: "Antigravity", label: "AGY" },
  codex: { title: "Codex", label: "Codex" },
  claude: { title: "Claude", label: "Claude" },
  omp: { title: "OpenCode Go", label: "OC" },
};
const profilePattern = /^(?:\.(?:codex|claude|omp|agy)(?:-[a-z0-9_-]{1,32})?)?$/i;
const usageChips = byId("usageChips");
const usageCards = byId("usageCards");
const usageMgr = byId("usageMgr");
const toggleUsageMgr = byId("toggleUsageMgr");
const usageSourceList = byId("usageSourceList");
const usageQuickAdd = byId("usageQuickAdd");
const usageKindInput = byId("usageKindInput");
const usageLabelInput = byId("usageLabelInput");
const usageTitleInput = byId("usageTitleInput");
const usageProfileInput = byId("usageProfileInput");
const usageProfileRow = byId("usageProfileRow");
const usageMgrStatus = byId("usageMgrStatus");
const drawer = byId("usageDrawer");
const usageRefresh = byId("usageRefresh");
const usageStrip = byId("usageStrip");
const popover = byId("usagePopover");
let services = [];
let configuredSources = defaultServices.map(item => ({ ...item }));
let detectedProfiles = [];
let deletingSourceId = "";
let savingUsage = false;
let lastChipKey = "";
let lastUsageMgr = "";
let hoveredServiceId;
let hoverTimer;
let hideTimer;
let countdowns = [];
let manualRefresh = false;
let lastUsage = "";

function usageCols(count) {
  if (count <= 1) return 1;
  if (count <= 4) return count;
  if (count <= 6) return 3;
  return 4;
}

function inferServiceMeta(provider) {
  const byIdDefault = defaultServices.find(item => item.id === provider.id);
  const kind = provider.kind || (kindIcons[provider.id] ? provider.id : byIdDefault?.kind || "codex");
  const defaults = kindDefaults[kind] || kindDefaults.codex;
  return {
    id: provider.id,
    kind,
    label: provider.label || (byIdDefault && kind === byIdDefault.kind ? byIdDefault.label : defaults.label),
    title: provider.title || (byIdDefault && kind === byIdDefault.kind ? byIdDefault.title : defaults.title),
    profile: provider.profile ?? "",
    enabled: provider.enabled !== false,
  };
}

function serviceIcon(kind) {
  return kindIcons[kind] ?? "codex";
}

function severity(pct) {
  return pct == null ? "" : pct >= 90 ? "high" : pct >= 70 ? "warning" : "normal";
}

function usageTime(timestamp) {
  const date = new Date(timestamp);
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
  }
  const pad = n => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatResetCountdown(resetsAt, now) {
  if (resetsAt == null) return "초기화 시간 미정";
  const diffMs = resetsAt - now;
  if (diffMs <= 0) return "곧 초기화";
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours >= 24) {
    const rest = hours % 24;
    return `${Math.floor(hours / 24)}일${rest ? " " + rest + "시간" : ""} 후 초기화`;
  }
  if (hours) {
    const minutes = Math.floor(diffMs / 60_000) % 60;
    return `${hours}시간${minutes ? " " + minutes + "분" : ""} 후 초기화`;
  }
  return `${Math.max(1, Math.ceil(diffMs / 60_000))}분 후 초기화`;
}

function usageTitle(service) {
  const { data, caption } = service;
  const status = data?.status;
  const title = element("div", "", "usage-title");
  const badge = element("span", caption);
  badge.dataset.level = data?.stale || status === "login" ? "warning" : status === "ok" ? "normal" : status === "error" ? "high" : "";
  title.append(icon(serviceIcon(service.kind)), element("strong", service.title), badge);
  return title;
}

function quotaRing(row) {
  const svg = tag => document.createElementNS("http://www.w3.org/2000/svg", tag);
  const ring = svg("svg");
  ring.setAttribute("class", "quota-ring");
  ring.setAttribute("viewBox", "0 0 24 24");
  ring.setAttribute("aria-hidden", "true");
  const track = svg("circle");
  const fill = svg("circle");
  for (const circle of [track, fill]) {
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "8.5");
  }
  const circ = 53.41;
  fill.setAttribute("class", "ring-fill");
  fill.setAttribute("transform", "rotate(-90 12 12)");
  fill.setAttribute("stroke-dasharray", `${row.remainingPct / 100 * circ} ${circ}`);
  ring.append(track, fill);
  return ring;
}

function quotaRows(limits, monthly = false) {
  const rows = [];
  for (const label of monthly ? ["5시간", "주간", "월간"] : ["5시간", "주간"]) {
    const row = limits?.find(item => item.label === label);
    if (!row) continue;
    const line = element("div", "", "quota-row");
    line.dataset.level = severity(row.usedPct);
    const left = element("div");
    const reset = element("span");
    countdowns.push({ reset, resetsAt: row.resetsAt });
    left.append(element("b", label), reset);
    const remaining = element("div", `${row.remainingPct}% 남음`, "quota-remaining");
    remaining.append(quotaRing(row));
    line.append(left, remaining);
    rows.push(line);
  }
  return rows;
}

function updateCountdowns() {
  const now = Date.now();
  for (const { reset, resetsAt } of countdowns) {
    const text = formatResetCountdown(resetsAt, now);
    if (reset.textContent !== text) reset.textContent = text;
  }
}

function positionPopover() {
  if (!hoveredServiceId) return;
  const index = services.findIndex(service => service.id === hoveredServiceId);
  if (index < 0) return;
  const strip = usageStrip.getBoundingClientRect?.();
  const chip = services[index].chip.getBoundingClientRect?.();
  const cols = usageCols(services.length);
  const fraction = strip?.width && chip?.width
    ? (chip.left - strip.left + chip.width / 2) / strip.width
    : (index % cols + 0.5) / cols;
  popover.style.setProperty("--tip-x", fraction * 100 + "%");
  if (strip?.width && chip?.bottom != null) {
    const maxBottom = Math.max(...services.map(item => item.chip.getBoundingClientRect?.()?.bottom ?? 0));
    popover.dataset.caret = maxBottom - chip.bottom > 4 ? "hidden" : "shown";
  } else {
    delete popover.dataset.caret;
  }
}

function renderPopover() {
  const service = services.find(item => item.id === hoveredServiceId);
  if (!service) return;
  const { data } = service;
  countdowns = [];
  const rows = quotaRows(data?.limits, service.kind === "omp");
  const subRows = service.kind === "agy" ? quotaRows(data?.subLimits) : [];
  if (subRows.length) rows.push(element("h3", "AGY Claude/GPT"), ...subRows);
  if (!rows.length) {
    const fallback = data?.status === "login" ? "로그인이 필요합니다."
      : data?.status === "error" ? "사용량을 확인하지 못했습니다." : "확인 중입니다.";
    rows.push(element("p", data?.note || fallback));
  }
  updateCountdowns();
  popover.replaceChildren(usageTitle(service), ...rows);
  positionPopover();
  popover.hidden = false;
}

function closePopover() {
  clearTimeout(hoverTimer);
  clearTimeout(hideTimer);
  for (const service of services) service.chip.removeAttribute("aria-describedby");
  hoveredServiceId = undefined;
  countdowns = [];
  popover.hidden = true;
}

function enterChip(service) {
  clearTimeout(hideTimer);
  clearTimeout(hoverTimer);
  if (disposed || document.hidden || !drawer.hidden || hoveredServiceId === service.id) return;
  hoverTimer = setTimeout(() => {
    if (disposed || document.hidden || !drawer.hidden) return;
    for (const item of services) item.chip.removeAttribute("aria-describedby");
    hoveredServiceId = service.id;
    service.chip.setAttribute("aria-describedby", popover.id);
    renderPopover();
  }, hoveredServiceId ? 80 : 420);
}

function leaveUsage() {
  clearTimeout(hoverTimer);
  clearTimeout(hideTimer);
  if (hoveredServiceId) hideTimer = setTimeout(closePopover, 140);
}

function dismissPopover(event) {
  if (event.key === "Escape") closePopover();
}

function onDocumentKeydown(event) {
  dismissPopover(event);
  handleWakeInteract(event);
}

popover.onmouseenter = () => clearTimeout(hideTimer);
popover.onmouseleave = leaveUsage;
document.addEventListener("keydown", onDocumentKeydown);
window.addEventListener("resize", positionPopover);

function syncUsageProfileRow() {
  const kind = usageKindInput.value || "codex";
  usageProfileRow.hidden = kind !== "codex";
}

function setUsageMgrOpen(open) {
  usageMgr.hidden = !open;
  toggleUsageMgr.setAttribute("aria-expanded", String(open));
  if (open) syncUsageProfileRow();
}

function setDrawerOpen(open, openManager = false) {
  drawer.hidden = !open;
  for (const item of services) item.chip.setAttribute("aria-expanded", String(open));
  if (openManager) setUsageMgrOpen(true);
}

function makeSourceId(kind, profile, title, existing) {
  const taken = new Set(existing.map(item => item.id.toLowerCase()));
  const raw = (profile ? profile.replace(/^\./, "") : kind + "-" + title)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 32);
  const base = raw || kind;
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 99; n++) {
    const suffix = "-" + n;
    const candidate = base.slice(0, 32 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  return kind + "-" + Date.now().toString(36).slice(-6);
}

async function saveUsageSources(nextSources, successMessage) {
  if (savingUsage) return;
  savingUsage = true;
  revision++;
  usageMgrStatus.dataset.error = "false";
  usageMgrStatus.textContent = "저장 중…";
  try {
    const response = await call("save_usage_sources", { sources: nextSources }, 15_000);
    deletingSourceId = "";
    const updated = snapshot.parse(response.structuredContent);
    if (current) current.usage = updated.usage;
    lastUsage = "";
    showUsage(updated.usage);
    usageMgrStatus.textContent = successMessage;
    return true;
  } catch (error) {
    usageMgrStatus.dataset.error = "true";
    usageMgrStatus.textContent = error.message || "사용량 항목을 저장하지 못했습니다.";
    return false;
  } finally {
    savingUsage = false;
  }
}

function renderUsageManager() {
  const key = JSON.stringify([configuredSources, detectedProfiles, deletingSourceId]);
  if (lastUsageMgr === key) return;
  lastUsageMgr = key;
  const rows = configuredSources.map((source, index) => {
    const row = element("div", "", "usage-source-row");
    row.dataset.enabled = String(source.enabled !== false);
    const info = element("div", "", "usage-source-info");
    info.append(element("strong", source.title), element("span", source.label));
    if (source.profile) info.append(element("span", source.profile, "usage-profile-badge"));
    const actions = element("div", "", "usage-source-actions");
    const moveSource = delta => {
      const target = index + delta;
      if (target < 0 || target >= configuredSources.length) return;
      const next = configuredSources.map(item => ({ ...item }));
      [next[index], next[target]] = [next[target], next[index]];
      void saveUsageSources(next, `${source.title} 순서를 바꿨습니다.`);
    };
    const upBtn = action("↑", () => moveSource(-1));
    upBtn.type = "button";
    upBtn.className = "usage-move";
    upBtn.disabled = index === 0;
    upBtn.setAttribute("aria-label", `${source.title} 위로 이동`);
    upBtn.title = "위로 이동";
    const downBtn = action("↓", () => moveSource(1));
    downBtn.type = "button";
    downBtn.className = "usage-move";
    downBtn.disabled = index === configuredSources.length - 1;
    downBtn.setAttribute("aria-label", `${source.title} 아래로 이동`);
    downBtn.title = "아래로 이동";
    const toggleBtn = action(source.enabled === false ? "숨김" : "표시", () => {
      const next = configuredSources.map(item =>
        item.id === source.id ? { ...item, enabled: item.enabled === false } : item
      );
      void saveUsageSources(next, source.enabled === false ? `${source.title} 항목을 표시합니다.` : `${source.title} 항목을 숨겼습니다.`);
    });
    toggleBtn.type = "button";
    toggleBtn.setAttribute("aria-pressed", String(source.enabled !== false));
    toggleBtn.setAttribute("aria-label", `${source.title} 표시 전환`);
    if (deletingSourceId === source.id) {
      const confirmBtn = action("확인", () => {
        const next = configuredSources.filter(item => item.id !== source.id);
        void saveUsageSources(next, `${source.title} 항목을 삭제했습니다.`);
      }, true);
      confirmBtn.type = "button";
      confirmBtn.className = "usage-accent";
      const cancelBtn = action("취소", () => {
        deletingSourceId = "";
        renderUsageManager();
      });
      cancelBtn.type = "button";
      actions.append(upBtn, downBtn, toggleBtn, confirmBtn, cancelBtn);
    } else {
      const delBtn = action("삭제", () => {
        deletingSourceId = source.id;
        renderUsageManager();
      });
      delBtn.type = "button";
      actions.append(upBtn, downBtn, toggleBtn, delBtn);
    }
    row.append(icon(serviceIcon(source.kind)), info, actions);
    return row;
  });
  usageSourceList.replaceChildren(...(rows.length
    ? rows
    : [element("p", "표시할 사용량 항목이 없습니다. 항목을 추가하거나 기본 4개를 복원해 주세요.", "hint")]));

  const suggestions = detectedProfiles.filter(profile =>
    !configuredSources.some(source =>
      source.kind === profile.kind && (source.profile || "").toLowerCase() === profile.profile.toLowerCase()
    )
  );
  usageQuickAdd.hidden = !suggestions.length;
  if (suggestions.length) {
    const chips = suggestions.map(profile => {
      const btn = element("button", `+ ${profile.title} (${profile.profile})`);
      btn.type = "button";
      btn.onclick = () => {
        if (configuredSources.length >= 12) {
          usageMgrStatus.dataset.error = "true";
          usageMgrStatus.textContent = "최대 12개까지 추가할 수 있습니다.";
          return;
        }
        const id = makeSourceId(profile.kind, profile.profile, profile.title, configuredSources);
        const next = [...configuredSources, { id, kind: profile.kind, label: profile.label, title: profile.title, profile: profile.profile, enabled: true }];
        void saveUsageSources(next, `${profile.title} 항목을 추가했습니다.`);
      };
      return btn;
    });
    usageQuickAdd.replaceChildren(element("small", "감지된 프로필"), ...chips);
  } else {
    usageQuickAdd.replaceChildren();
  }
}

toggleUsageMgr.onclick = () => setUsageMgrOpen(usageMgr.hidden);
usageKindInput.onchange = syncUsageProfileRow;
byId("addUsageBtn").onclick = async () => {
  if (configuredSources.length >= 12) {
    usageMgrStatus.dataset.error = "true";
    usageMgrStatus.textContent = "최대 12개까지 추가할 수 있습니다.";
    return;
  }
  const kind = usageKindInput.value || "codex";
  const label = usageLabelInput.value.trim();
  const title = usageTitleInput.value.trim();
  const profile = kind === "codex" ? usageProfileInput.value.trim() : "";
  if (!label) {
    usageMgrStatus.dataset.error = "true";
    usageMgrStatus.textContent = "짧은 라벨을 입력해 주세요.";
    usageLabelInput.focus();
    return;
  }
  if (!title) {
    usageMgrStatus.dataset.error = "true";
    usageMgrStatus.textContent = "표시 이름을 입력해 주세요.";
    usageTitleInput.focus();
    return;
  }
  if (profile && !profilePattern.test(profile)) {
    usageMgrStatus.dataset.error = "true";
    usageMgrStatus.textContent = "프로필 폴더는 .codex-이름 형식이어야 합니다.";
    usageProfileInput.focus();
    return;
  }
  const id = makeSourceId(kind, profile, title, configuredSources);
  const next = [...configuredSources, { id, kind, label, title, profile, enabled: true }];
  if (await saveUsageSources(next, `${title} 항목을 추가했습니다.`)) {
    usageLabelInput.value = "";
    usageTitleInput.value = "";
    usageProfileInput.value = "";
  }
};
byId("resetUsageBtn").onclick = () =>
  void saveUsageSources(defaultServices.map(item => ({ ...item })), "기본 4개 항목을 복원했습니다.");

function syncUsageChips(activeList) {
  const key = JSON.stringify(activeList.map(item => [item.id, item.kind, item.label, item.title, item.profile]));
  if (lastChipKey === key) return;
  lastChipKey = key;
  if (hoveredServiceId && !activeList.some(item => item.id === hoveredServiceId)) closePopover();
  usageChips.style.setProperty("--usage-cols", String(usageCols(activeList.length)));
  usageChips.dataset.single = String(activeList.length <= 1);
  if (!activeList.length) {
    services = [];
    const addBtn = element("button", "+ 사용량 추가", "usage-chip usage-add");
    addBtn.type = "button";
    addBtn.setAttribute("aria-controls", drawer.id);
    addBtn.setAttribute("aria-expanded", String(!drawer.hidden));
    addBtn.onclick = () => {
      closePopover();
      setDrawerOpen(true, true);
    };
    usageChips.replaceChildren(addBtn);
    return;
  }
  services = activeList.map(item => {
    const service = { ...item };
    const chip = element("button", "", "usage-chip");
    chip.type = "button";
    chip.removeAttribute("title");
    chip.setAttribute("aria-controls", drawer.id);
    chip.setAttribute("aria-expanded", String(!drawer.hidden));
    chip.append(icon(serviceIcon(service.kind)), element("span", service.label), element("b", "--"));
    chip.onmouseenter = () => enterChip(service);
    chip.onmouseleave = leaveUsage;
    chip.onclick = () => {
      closePopover();
      setDrawerOpen(drawer.hidden);
    };
    service.chip = chip;
    return service;
  });
  usageChips.replaceChildren(...services.map(item => item.chip));
}

function appendLimits(card, limits) {
  for (const row of limits) {
    const line = element("div", "", "usage-line");
    const track = element("div", "", "usage-track");
    line.dataset.level = track.dataset.level = severity(row.usedPct);
    line.append(element("b", row.label), element("span", `사용 ${row.usedPct}% · 잔여 ${row.remainingPct}%`));
    line.append(element("span", row.resetsAt ? `${usageTime(row.resetsAt)} 초기화` : "초기화 시간 미정"));
    const fill = element("i");
    fill.style.width = row.usedPct + "%";
    track.append(fill);
    card.append(line, track);
  }
}

function showUsage(usage) {
  const busy = manualRefresh || Boolean(usage?.refreshing);
  usageRefresh.disabled = busy;
  usageRefresh.setAttribute("aria-busy", String(busy));
  const key = JSON.stringify([usage, new Date().toDateString()]);
  if (lastUsage === key) {
    if (hoveredServiceId) updateCountdowns();
    return;
  }
  lastUsage = key;
  const activeList = usage?.providers ? usage.providers.map(inferServiceMeta) : defaultServices.map(item => ({ ...item }));
  configuredSources = usage?.sources
    ? usage.sources.map(item => ({ ...item }))
    : activeList.map(item => ({ ...item, enabled: true }));
  detectedProfiles = usage?.detectedProfiles ? usage.detectedProfiles.map(item => ({ ...item })) : [];
  syncUsageChips(activeList);
  const cards = services.map(service => {
    const data = usage?.providers.find(item => item.id === service.id);
    const status = data?.status ?? "pending";
    const pct = data?.highestUsedPct;
    const value = pct != null ? pct + "%" : status === "login" ? "로그인" : status === "error" ? "오류" : "--";
    const caption = data?.stale ? "이전 값" : { ok: "정상", login: "로그인 필요", error: "확인 실패", pending: "확인 중" }[status];
    service.data = data;
    service.caption = caption;
    const chip = service.chip;
    chip.querySelector("b").textContent = value;
    chip.dataset.level = severity(pct) || (status === "error" ? "high" : status === "login" ? "warning" : "");
    chip.dataset.stale = String(Boolean(data?.stale));
    const label = [service.title, pct == null ? "" : `최대 사용률 ${value}`, caption, data?.note].filter(Boolean).join(" · ");
    chip.setAttribute("aria-label", label + " · 전체 사용량 상세");
    const card = element("div", "", "usage-card");
    const title = usageTitle(service);
    if (data?.checkedAt) {
      const time = element("time", usageTime(data.checkedAt) + " 확인");
      time.dateTime = new Date(data.checkedAt).toISOString();
      title.append(time);
    }
    card.append(title);
    if (data?.note) card.append(element("p", data.note));
    appendLimits(card, data?.limits ?? []);
    if (service.kind === "agy" && data?.subLimits?.length) {
      card.append(element("h3", "AGY Claude/GPT"));
      appendLimits(card, data.subLimits);
    }
    return card;
  });
  usageCards.replaceChildren(...cards);
  renderUsageManager();
  if (hoveredServiceId) renderPopover();
}

syncUsageProfileRow();
showUsage();

// A manual query may take 20 seconds. Keep polling activity and handling mode changes meanwhile.
usageRefresh.onclick = async () => {
  if (!connected || disposed || usageRefresh.disabled) return;
  manualRefresh = true;
  showUsage(current?.usage);
  try {
    const response = await app.callServerTool({ name: "refresh_usage", arguments: { force: true } }, { timeout: 25_000 });
    if (disposed) return;
    if (response.isError) throw new Error("Usage refresh failed");
    const updated = snapshot.parse(response.structuredContent);
    if (current) current.usage = updated.usage;
    else render(response);
  } catch {
    if (!disposed) notice("사용량을 다시 확인하지 못했습니다.");
  } finally {
    manualRefresh = false;
    if (!disposed) showUsage(current?.usage);
  }
};

let revision = 0;
let editing = false;
let charEdited = false;
let lastPresets = "";
let deleting = "";
let needsPreviews = false;
let catalogHash;
let loadingPreviews = false;
let photoJob;
let manualPhoto = false;
let changed = false;

async function call(name, args = {}, timeout = 15_000) {
  if (!connected || disposed) throw new Error("패널 연결을 확인해 주세요.");
  const response = await app.callServerTool({ name, arguments: args }, { timeout });
  if (response.isError || !response.structuredContent) {
    throw new Error(response.content?.[0]?.text || "요청을 처리하지 못했습니다.");
  }
  return response;
}

// An older poll must not undo a just-completed edit or media swap.
async function change(task, status) {
  if (editing) return;
  editing = true;
  revision++;
  status.textContent = "";
  byId("saveName").disabled = byId("cancelName").disabled = byId("savePresetBtn").disabled = true;
  try {
    await task();
  } catch (error) {
    status.textContent = error.message || "변경하지 못했습니다.";
  } finally {
    editing = false;
    byId("saveName").disabled = byId("cancelName").disabled = byId("savePresetBtn").disabled = false;
    if (queuedMode) void refresh();
    syncPresets();
  }
}

function nameEditor(open) {
  byId("nameRow").hidden = open;
  byId("nameEditor").hidden = !open;
  byId("nameStatus").textContent = "";
  if (!open) return byId("editName").focus();
  const field = byId("nameInput");
  field.value = current?.mascotName || "아바타";
  field.focus();
  field.select();
}
byId("editName").onclick = () => nameEditor(true);
byId("cancelName").onclick = () => nameEditor(false);
byId("saveName").onclick = () => change(async () => {
  const name = byId("nameInput").value.trim();
  if (!name || name.length > 24) throw new Error("이름을 1~24자로 입력해 주세요.");
  render(await call("set_mascot_name", { name }));
  nameEditor(false);
}, byId("nameStatus"));
byId("nameInput").onkeydown = event => {
  if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
  event.preventDefault();
  byId(event.key === "Enter" ? "saveName" : "cancelName").click();
};
byId("presetCharInput").oninput = () => { charEdited = Boolean(byId("presetCharInput").value.trim()); };

const slotSources = {};
let slotsEdited = false;
function setSlot(slot, source, capture = true) {
  slotSources[slot] = source;
  const label = byId(slot + "Source");
  label.textContent = label.title = source === "now" ? "현재 NOW" : source?.name || "미선택";
  label.dataset.filled = String(Boolean(source));
  byId(slot + "Clear").hidden = !source;
  byId(slot + "Input").value = "";
  if (capture && slot === "idle" && !manualPhoto) updatePhoto();
}
function setAllSlots(source) {
  slotsEdited = true;
  for (const slot of motion.options) setSlot(slot, source);
}
byId("fillNowSlots").onclick = () => setAllSlots("now");
byId("clearSlots").onclick = () => setAllSlots(null);
byId("autoConvertCheck").onchange = () => {
  byId("builderOptions").hidden = !byId("autoConvertCheck").checked;
};
for (const slot of motion.options) {
  const input = byId(slot + "Input");
  byId(slot + "Pick").onclick = () => input.click();
  byId(slot + "Clear").onclick = () => {
    slotsEdited = true;
    setSlot(slot, null);
  };
  input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    if (!/\.(mp4|webm|webp|gif|png|jpe?g)$/i.test(file.name) || !file.size || file.size > 40 * 1024 * 1024) {
      presetStatus.textContent = "40 MiB 이하의 MP4, WebM, WebP, GIF, PNG, JPG, JPEG 파일을 선택해 주세요.";
      return;
    }
    presetStatus.textContent = "";
    slotsEdited = true;
    setSlot(slot, file);
  };
}

async function captureIdle() {
  const file = slotSources.idle;
  if (file && file !== "now") {
    try { return await fileThumbnail(file); }
    catch { /* The host may lack a decoder for the uploaded movie. */ }
  }
  const idle = customMotions.idle;
  if (idle) {
    try { return await thumbnail(idle.uri, idle.kind === "video"); }
    catch { /* Fall through to the original portrait. */ }
  }
  return thumbnail(avatarUri);
}

function updatePhoto(file) {
  manualPhoto = Boolean(file);
  const job = file ? selectedPhoto(file) : captureIdle();
  photoJob = job;
  byId("presetPhoto").removeAttribute("src");
  job.then(uri => {
    if (photoJob === job) byId("presetPhoto").src = uri;
  }, () => {
    if (photoJob === job) byId("presetStatus").textContent = "사진을 읽지 못했습니다. 다른 사진을 선택해 주세요.";
  });
  return job;
}
byId("choosePhoto").onclick = () => byId("photoInput").click();
byId("photoInput").onchange = event => {
  const file = event.target.files[0];
  if (file) {
    byId("presetStatus").textContent = "";
    updatePhoto(file);
  }
  event.target.value = "";
};
byId("autoPhoto").onclick = () => {
  byId("presetStatus").textContent = "";
  updatePhoto();
};

function syncPresets() {
  if (byId("avatar").hidden || disposed || !connected) return;
  if (!photoJob) updatePhoto();
  if (!needsPreviews || loadingPreviews || editing) return;
  loadingPreviews = true;
  const version = revision;
  call("list_avatar_presets").then(response => {
    if (version === revision && !disposed) render(response);
  }).catch(() => {
    byId("presetStatus").textContent = "사진을 불러오지 못했습니다.";
  }).finally(() => { loadingPreviews = false; });
}

function action(label, handler, accent = false) {
  const button = element("button", label, accent ? "accent" : "");
  button.onclick = handler;
  return button;
}

function showPresets(data) {
  const key = JSON.stringify([data.presets, data.activePresetId, deleting]);
  if (key === lastPresets) return;
  lastPresets = key;
  const selected = convertTarget.value;
  const options = data.presets.map(({ id, name }) => {
    const option = element("option", name === id ? name : name + " · " + id);
    option.value = id;
    return option;
  });
  convertTarget.replaceChildren(Object.assign(element("option", "현재 모션 폴더 (NOW)"), { value: "" }), ...options);
  convertTarget.value = options.some(item => item.value === selected) ? selected : "";
  const cards = data.presets.map(preset => {
    const { id, name, characterName, slots } = preset;
    const active = id === data.activePresetId;
    const card = element("div", "", "preset-card" + (active ? " active" : ""));
    const uri = Object.hasOwn(presetPreviews, id) && presetPreviews[id];
    const photo = uri ? element("img", "", "thumb") : element("span", Array.from(name)[0], "thumb initial");
    if (uri) {
      photo.alt = "";
      photo.width = photo.height = 48;
      photo.src = uri;
    } else photo.setAttribute("aria-hidden", "true");
    const info = element("div", "", "preset-info");
    const title = element("div", "", "preset-title");
    title.append(element("strong", name), element("span", characterName));
    if (active) title.append(element("b", "적용 중"));
    info.append(title, element("small", slots.join(" · ") || "기본 아바타"));
    if (preset.sourceSlots.length) info.append(element("small", "원본 있음 · " + preset.sourceSlots.join(" · ")));
    const actions = element("div", "", "actions");
    const confirmDelete = value => { deleting = value; showPresets(current); };
    if (deleting === id) {
      actions.append(action("확인", () => presetAction("delete_avatar_preset", id), true),
        action("취소", () => confirmDelete("")));
    } else {
      actions.append(action("적용", () => presetAction("apply_avatar_preset", id), true),
        action("덮어쓰기", () => savePreset(preset)), action("삭제", () => confirmDelete(id)));
    }
    card.append(photo, info, actions);
    return card;
  });
  byId("presetList").replaceChildren(...(cards.length ? cards : [element("p", "저장한 프리셋이 없습니다.", "hint")]));
}

const convertTarget = byId("convertTarget");
const convertBtn = byId("convertBtn");
const convertStatus = byId("convertStatus");
const conversionOptions = { aspectMode: "cover", sizePreset: "standard" };
const choices = { aspectMode: ["cover", "contain", "stretch"], sizePreset: ["light", "standard", "high"] };
for (const [key, ids] of Object.entries(choices)) {
  for (const id of ids) byId(id).onclick = () => {
    conversionOptions[key] = id;
    for (const other of ids) byId(other).setAttribute("aria-pressed", String(id === other));
  };
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return bytes >= 1024 ? Math.round(bytes / 1024) + " KB" : bytes + " B";
}

convertBtn.onclick = () => change(async () => {
  const target = convertTarget.value;
  const args = { ...conversionOptions };
  if (target) args[["active", "__active__"].includes(target) ? "targetPresetId" : "target"] = target;
  const controls = [convertBtn, convertTarget, ...Object.values(choices).flat().map(byId)];
  for (const control of controls) control.disabled = true;
  convertBtn.setAttribute("aria-busy", "true");
  convertBtn.textContent = "변환 중…";
  convertStatus.dataset.error = "false";
  try {
    const response = await call("convert_motions_webp", args, 120_000);
    render(response);
    const { converted, skipped } = response.structuredContent.conversion;
    convertStatus.textContent = converted.length ? [
      ...converted.map(row => row.slot + ": " + formatBytes(row.beforeBytes) + " → " + formatBytes(row.afterBytes)),
      ...skipped.map(row => row.slot + ": " + row.reason),
    ].join("\n") : "변환할 MP4 또는 GIF 원본이 없습니다.";
  } catch (error) {
    convertStatus.dataset.error = "true";
    throw error;
  } finally {
    for (const control of controls) control.disabled = false;
    convertBtn.setAttribute("aria-busy", "false");
    convertBtn.textContent = "WebP 자동 변환";
  }
}, convertStatus);

const presetStatus = byId("presetStatus");
function presetAction(tool, id) {
  return change(async () => {
    const response = await call(tool, { id });
    const apply = tool === "apply_avatar_preset";
    if (apply) manualPhoto = charEdited = false;
    deleting = "";
    render(response);
    presetStatus.textContent = apply ? "프리셋을 적용했습니다." : "프리셋을 삭제했습니다.";
  }, presetStatus);
}

async function reloadMedia() {
  render(await call("get_active_motions"));
}
byId("reloadMotions").onclick = () => change(async () => {
  await reloadMedia();
  presetStatus.textContent = "모션을 다시 읽었습니다.";
}, presetStatus);
byId("reloadFiles").onclick = () => change(async () => {
  await reloadMedia();
  folderStatus("모션을 다시 불러왔습니다.");
}, byId("copyStatus"));

async function uploadMotions(entries) {
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
  // Leave room in a 1 MiB message for base64 expansion and the RPC envelope.
  const chunkSize = 720 * 1024;
  for (const [slot, file] of entries) {
    const ext = file.name.split(".").at(-1).toLowerCase();
    const totalChunks = Math.ceil(file.size / chunkSize);
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const start = chunkIndex * chunkSize;
      const bytes = new Uint8Array(await file.slice(start, start + chunkSize).arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      await call("stage_preset_upload", { token, slot, ext, chunkIndex, totalChunks, dataBase64: btoa(binary) });
    }
  }
  return token;
}

function savePreset(existing) {
  return change(async () => {
    const name = byId("presetNameInput").value.trim() || existing?.name;
    const characterName = byId("presetCharInput").value.trim() || current?.mascotName;
    if (!name) {
      byId("presetNameInput").focus();
      throw new Error("프리셋 이름을 입력해 주세요.");
    }
    if (/^now$/i.test(name)) throw new Error("NOW는 현재 모션 폴더 이름입니다.");
    const copyNowSlots = existing && !slotsEdited ? motion.options : motion.options.filter(slot => slotSources[slot] === "now");
    const files = Object.entries(slotSources).filter(([, source]) => source && source !== "now");
    const autoConvert = byId("autoConvertCheck").checked;
    const applyNow = byId("applyAfterSave").checked;
    const button = byId("savePresetBtn");
    const controls = Array.from(byId("presetForm").elements ?? []).filter(item => !item.disabled);
    for (const item of controls) item.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      render(await call("get_mascot_state"));
      if (changed) await reloadMedia();
      const previewDataUrl = await (photoJob || updatePhoto());
      const args = { ...(existing && { id: existing.id }), name, characterName, previewDataUrl,
        copyNowSlots, autoConvert, applyNow, aspectMode: byId("builderAspect").value,
        sizePreset: byId("builderSize").value };
      if (files.length) {
        button.textContent = "업로드 중…";
        args.uploadToken = await uploadMotions(files);
      }
      button.textContent = autoConvert ? "변환·저장 중…" : "저장 중…";
      const response = await call("save_avatar_preset", args, autoConvert ? 780_000 : 30_000);
      charEdited = manualPhoto = false;
      byId("presetNameInput").value = "";
      byId("photoInput").value = "";
      photoJob = null;
      for (const slot of motion.options) setSlot(slot, null, false);
      slotsEdited = false;
      render(response);
      presetStatus.textContent = existing ? "프리셋을 덮어썼습니다." : "프리셋을 저장했습니다.";
    } finally {
      for (const item of controls) item.disabled = false;
      button.setAttribute("aria-busy", "false");
      button.textContent = "새 프리셋 만들기";
    }
  }, presetStatus);
}
byId("presetForm").onsubmit = event => {
  event.preventDefault();
  return savePreset();
};

function syncIdentity(data) {
  const name = data.mascotName;
  byId("mascotName").textContent = document.title = name;
  const portrait = byId("portrait").querySelector("img");
  if (portrait) portrait.alt = name;
  const field = byId("presetCharInput");
  if (!charEdited || !field.value.trim()) field.value = name;
}

function syncMedia(payload, data) {
  if (payload.activeMedia) {
    ({ avatarUri, customMotions } = payload.activeMedia);
    failed.clear();
    lastFiles = "";
    showMotion(data.effectiveState);
    if (!manualPhoto) updatePhoto();
  }
  if (payload.presetPreviews) {
    presetPreviews = payload.presetPreviews;
    lastPresets = "";
  } else if (payload.preset) {
    presetPreviews[payload.preset.id] = payload.previewUri;
    lastPresets = "";
  } else if (current) {
    const hashes = new Map(current.presets.map(p => [p.id, p.previewHash]));
    for (const { id, previewHash } of data.presets) {
      if (hashes.get(id) !== previewHash) delete presetPreviews[id];
    }
  }
  needsPreviews = catalogHash !== payload.catalogHash ||
    data.presets.some(p => p.previewHash && !Object.hasOwn(presetPreviews, p.id));
}

function render(result) {
  const data = snapshot.parse(result.structuredContent);
  const hash = result.structuredContent.catalogHash;
  if (hash && !data.presets.length) data.presets = current?.presets || [];
  else catalogHash = hash;
  syncMedia(result.structuredContent, data);
  const nextBadge = badgeText(data);
  if (current?.effectiveState !== data.effectiveState || !current) {
    if (byId("hero").dataset.state !== data.effectiveState) showMotion(data.effectiveState);
  }
  if (byId("badge").textContent !== nextBadge) byId("badge").textContent = nextBadge;
  const dismissible = isWakeDismissible(data);
  byId("hero").dataset.wake = String(dismissible);
  if (dismissible) byId("portrait").title = "눌러서 아이들 상태로 돌아가기";
  else byId("portrait").removeAttribute("title");
  if (current?.previewOverride !== data.previewOverride) {
    for (const button of byId("modes").children) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === data.previewOverride));
    }
  }
  if (current?.updatedAt !== data.updatedAt) {
    byId("lastEvent").textContent = data.lastEvent || "대기 중";
    byId("lastTime").textContent = data.updatedAt ? new Date(data.updatedAt).toLocaleString("ko-KR", {
      month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
    }) : "";
  }
  current = data;
  syncIdentity(data);
  showPresets(data);
  syncPresets();
  showUsage(data.usage);
  showHistory(data);
  showFiles(data);
}

async function sendWake(action) {
  if (!connected || disposed || editing || sendingMode || queuedMode || current?.previewOverride !== "auto") return;
  if (wakeInFlight === action || (action === "touch" && wakeInFlight)) return;
  const version = ++revision;
  wakeInFlight = action;
  try {
    const result = await app.callServerTool({ name: "acknowledge_wake", arguments: { action } }, { timeout: 5000 });
    if (disposed || version !== revision || result.isError) return;
    render(result);
    receivedState = true;
    notice();
  } catch {
    // Keep normal polling active if wake acknowledgement fails transiently.
  } finally {
    if (wakeInFlight === action) wakeInFlight = "";
  }
}

function handleWakeInteract(event) {
  if (!connected || disposed || editing || sendingMode || queuedMode || !current || current.previewOverride !== "auto") return;
  if (event?.type === "keydown" && (event.repeat || event.isComposing)) return;
  if (isWakeDismissible(current)) {
    if (event?.target?.closest?.("#modes button")) return;
    void sendWake("dismiss");
    return;
  }
  if (current.effectiveState === "idle") {
    const now = Date.now();
    if (now - lastTouchAt >= 60_000) {
      lastTouchAt = now;
      void sendWake("touch");
    }
  }
}

function onWindowFocus() {
  if (disposed || !connected || document.hidden) return;
  if (current?.previewOverride === "auto" && current?.wakePending) {
    void sendWake("play");
  }
}

// Serialize reads and writes. Rapid clicks retain the last requested mode.
async function refresh() {
  if (!connected || disposed || document.hidden || inFlight || editing) return;
  const version = revision;
  inFlight = true;
  sendingMode = queuedMode;
  queuedMode = undefined;
  try {
    const result = await app.callServerTool(sendingMode
      ? { name: "set_preview_mode", arguments: { mode: sendingMode } }
      : { name: "get_mascot_state", arguments: {} }, { timeout: 5000 });
    if (disposed || version !== revision) return;
    if (result.isError) throw new Error("Tool failed");
    render(result);
    receivedState = true;
    notice();
    if (!sendingMode && playWakeOnNextState) {
      playWakeOnNextState = false;
      if (current?.previewOverride === "auto" && current?.wakePending) void sendWake("play");
    }
  } catch {
    if (!disposed) notice(sendingMode ? "모드를 변경하지 못했습니다." : "상태 연결을 다시 시도하고 있어요.");
  } finally {
    sendingMode = undefined;
    inFlight = false;
    if (queuedMode) void refresh();
  }
}

function setMode(mode) {
  playWakeOnNextState = false;
  queuedMode = mode;
  void refresh();
}

function watch() {
  const hidden = Boolean(document.hidden);
  const becameVisible = wasHidden && !hidden;
  wasHidden = hidden;
  clearInterval(timer);
  if (hidden) {
    playWakeOnNextState = false;
    closePopover();
  }
  syncPlayback();
  if (hidden || disposed || !connected) return;
  if (becameVisible && current?.previewOverride === "auto" && current?.wakePending) {
    playWakeOnNextState = false;
    void sendWake("play");
  } else {
    if (becameVisible) playWakeOnNextState = true;
    void refresh();
  }
  timer = setInterval(refresh, 600);
}

function cleanup() {
  disposed = true;
  closePopover();
  document.removeEventListener("keydown", onDocumentKeydown);
  document.removeEventListener("pointerdown", handleWakeInteract);
  window.removeEventListener("resize", positionPopover);
  window.removeEventListener("focus", onWindowFocus);
  byId("portrait").onclick = null;
  clearInterval(timer);
  clearTimeout(copyingTimer);
  syncPlayback();
  document.removeEventListener("visibilitychange", watch);
  reduced.removeEventListener("change", syncPlayback);
}

async function copyPath() {
  const field = byId("path");
  if (!field.value) return;
  let success = false;
  try {
    await navigator.clipboard.writeText(field.value);
    success = true;
  } catch {
    field.focus();
    field.select();
    try { success = document.execCommand("copy"); } catch { /* Keep the path selected. */ }
  }
  folderStatus(success ? "경로를 복사했습니다." : "선택된 경로를 Ctrl+C로 복사하세요.");
}

function folderStatus(message) {
  byId("copyStatus").textContent = message;
  clearTimeout(copyingTimer);
  copyingTimer = setTimeout(() => { byId("copyStatus").textContent = ""; }, 3500);
}

const tabs = [...document.querySelectorAll('[role="tab"]')];
tabs.forEach((tab, index) => {
  tab.onclick = () => {
    for (const other of tabs) {
      const active = tab === other;
      other.setAttribute("aria-selected", String(active));
      other.tabIndex = active ? 0 : -1;
      byId(other.getAttribute("aria-controls")).hidden = !active;
    }
    syncPresets();
  };
  tab.onkeydown = event => {
    const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  };
});
for (const mode of modes) {
  const button = element("button");
  button.dataset.mode = mode;
  button.append(icon(icons[mode]), element("strong", labels[mode]));
  button.onclick = () => setMode(mode);
  byId("modes").append(button);
}
byId("openFolder").onclick = async () => {
  try {
    await call("open_folder", { target: "now" });
    folderStatus("모션 폴더를 열었습니다.");
  } catch {
    folderStatus("모션 폴더를 열지 못했습니다.");
  }
};
byId("openPresetsFolder").onclick = async () => {
  try {
    await call("open_folder", { target: "motions" });
    presetStatus.textContent = "프리셋 폴더를 열었습니다.";
  } catch {
    presetStatus.textContent = "프리셋 폴더를 열지 못했습니다.";
  }
};
byId("copy").onclick = copyPath;
showMotion("idle");

function applyContext(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

async function start() {
  app.ontoolinput = () => { void refresh(); };
  app.ontoolresult = result => {
    if (!disposed && !receivedState && !result.isError && result.structuredContent) render(result);
  };
  app.onhostcontextchanged = applyContext;
  app.onteardown = async () => { cleanup(); return {}; };
  document.addEventListener("visibilitychange", watch);
  document.addEventListener("pointerdown", handleWakeInteract);
  window.addEventListener("focus", onWindowFocus);
  byId("portrait").onclick = () => {
    if (isWakeDismissible(current)) void sendWake("dismiss");
  };
  window.addEventListener("pagehide", event => { if (!event.persisted) cleanup(); });
  reduced.addEventListener("change", syncPlayback);
  await app.connect();
  if (disposed) return;
  connected = true;
  applyContext(app.getHostContext());
  watch();
}

start().catch(() => notice("패널에 연결하지 못했습니다. 패널을 다시 열어 주세요."));
