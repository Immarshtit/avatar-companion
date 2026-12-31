import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { usageProfile, usageSnapshot, usageSource } from "./usage-schema.js";

export const defaultUsageSources = [
  { id: "agy", kind: "agy", label: "AGY", title: "Antigravity", profile: "", enabled: true },
  { id: "codex", kind: "codex", label: "Codex", title: "Codex", profile: "", enabled: true },
  { id: "claude", kind: "claude", label: "Claude", title: "Claude", profile: "", enabled: true },
  { id: "omp", kind: "omp", label: "OC", title: "OpenCode Go", profile: "", enabled: true },
];
const defaultById = new Map(defaultUsageSources.map(source => [source.id, source]));
const usageSourcesSchema = z.array(usageSource).max(12);
const codexProfileDirPattern = /^\.codex-([a-z0-9_-]{1,32})$/i;
const ttl = 15 * 60_000;
const maxBytes = 256 * 1024;
const loginPattern = /log[ _-]?in|sign[ _-]?in|not (?:logged|signed) in|not[ _-]?authenticated|unauthenticated|unauthorized|auth(?:entication)?[ _-]?required|expired (?:credentials|token)|\b401\b|로그인/i;
const notes = {
  login: "CLI에 로그인한 뒤 다시 확인해 주세요.",
  missing: "CLI 설치 경로와 PATH를 확인해 주세요.",
  profileMissing: "프로필 폴더를 찾을 수 없습니다.",
  timeout: "조회 시간이 20초를 넘었습니다.",
  overflow: "CLI 응답이 너무 큽니다.",
  metered: "무료 사용량 조회 조건을 확인할 수 없어 결과를 제외했습니다.",
  invalid: "사용량을 읽지 못했습니다. CLI 버전과 연결을 확인해 주세요.",
};

// Never retain raw CLI messages, account names, or unparsed reset strings.
function failure(text) {
  return new Error(loginPattern.test(text) ? "login" : "invalid");
}

function limit(label, used, reset) {
  if (!label || !Number.isFinite(used)) return null;
  const usedPct = Math.max(0, Math.min(100, Math.round(used)));
  const time = typeof reset === "string" ? Date.parse(reset) : reset;
  const resetsAt = Number.isFinite(time) && time > 0 && time <= 8.64e15 ? time : null;
  return { label, usedPct, remainingPct: 100 - usedPct, resetsAt };
}

function quotas(limits, subLimits = []) {
  const order = ["5시간", "주간", "월간"];
  const sorted = rows => order.map(label => rows.find(row => row?.label === label)).filter(Boolean);
  limits = sorted(limits);
  if (!limits.length) throw new Error("invalid");
  return { limits, subLimits: sorted(subLimits), highestUsedPct: Math.max(...limits.map(row => row.usedPct)) };
}

export function parseAgy(stdout) {
  const data = JSON.parse(stdout);
  if ((data.num_turns ?? 0) !== 0 || (data.total_tokens ?? data.usage?.total_tokens ?? 0) !== 0) throw new Error("metered");
  const groups = data.command?.data?.groups;
  function pool(name) {
    const group = groups?.find(g => (g.name ?? g.display_name ?? g.label ?? g.title)?.toLowerCase() === name);
    return (group?.buckets ?? []).map(bucket => {
      const label = bucket.window === "5h" ? "5시간" : bucket.window === "weekly" ? "주간" : null;
      if (!Number.isFinite(bucket.remaining_fraction)) return null;
      return limit(label, 100 - Math.round(bucket.remaining_fraction * 100), bucket.reset_time);
    });
  }
  return quotas(pool("gemini models"), pool("claude and gpt models"));
}

export function parseCodex(result) {
  const rates = result.rateLimits ?? result.rateLimitsByLimitId?.codex;
  return quotas([rates?.primary, rates?.secondary].map(row => {
    if (!row) return null;
    const minutes = row.windowDurationMins;
    const label = minutes === 300 ? "5시간" : minutes === 10080 ? "주간" : null;
    return limit(label, row.usedPercent ?? row.usedPct, row.resetsAt * 1000);
  }));
}

function relativeReset(text, now) {
  const units = { w: 7 * 86400, d: 86400, h: 3600, m: 60, s: 1 };
  let seconds = 0;
  for (const part of text.matchAll(/(\d+)\s*(weeks?|days?|hours?|minutes?|mins?|seconds?|secs?|[wdhms])(?=\b|\d)/gi)) {
    seconds += Number(part[1]) * units[part[2][0].toLowerCase()];
  }
  return seconds ? now + seconds * 1000 : null;
}

// Claude omits the year, or even the date, for the next reset.
function claudeReset(text, now) {
  const value = text.match(/\bresets?\s+(?:at\s+|on\s+)?([^\n]+)/i)?.[1];
  if (!value) return null;
  if (/^in /i.test(value)) return relativeReset(value, now);
  const utc = /\bUTC\b/i.test(value);
  const clock = value.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b/i);
  if (!clock) return null;
  const hour = clock[3] ? Number(clock[1]) % 12 + (/pm/i.test(clock[3]) ? 12 : 0) : Number(clock[4]);
  const minute = Number(clock[2] ?? clock[5] ?? 0);
  if (hour > 23 || minute > 59) return null;
  const date = new Date(now);
  const get = part => date["get" + (utc ? "UTC" : "") + part]();
  const make = utc ? Date.UTC : (...args) => new Date(...args).getTime();
  const year = get("FullYear");
  const monthDay = value.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})\b/i);
  if (monthDay) {
    const month = "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(monthDay[1].toLowerCase()) / 3;
    const at = y => make(y, month, Number(monthDay[2]), hour, minute);
    return at(year) < now ? at(year + 1) : at(year);
  }
  const weekday = value.match(/\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i);
  const day = weekday ? "sunmontuewedthufrisat".indexOf(weekday[1].toLowerCase()) / 3 : get("Day");
  const at = offset => make(year, get("Month"), get("Date") + day - get("Day") + offset, hour, minute);
  return at(0) < now ? at(weekday ? 7 : 1) : at(0);
}

export function parseClaude(stdout, now = Date.now()) {
  const data = JSON.parse(stdout);
  if (data.is_error) throw failure(data.result);
  if (data.num_turns !== 0 || data.total_cost_usd !== 0) throw new Error("metered");
  const text = stripVTControlCharacters(data.result);
  const limits = [];
  for (const section of text.split(/(?=\b(?:current session|5[- ]hour|current week|extra usage)\b)/i)) {
    const heading = section.match(/^(current session|5[- ]hour|current week)\b/i);
    const used = section.match(/(\d+(?:\.\d+)?)\s*%\s*used/i);
    if (!heading || !used || /^current week\s*\((?:sonnet|opus)/i.test(section)) continue;
    limits.push(limit(/week/i.test(heading[1]) ? "주간" : "5시간", Number(used[1]), claudeReset(section, now)));
  }
  return quotas(limits);
}

export function parseOmp(stdout, now = Date.now()) {
  const text = stripVTControlCharacters(stdout);
  const labels = new Map([["rolling-5h", "5시간"], ["5-hour", "5시간"], ["weekly", "주간"], ["monthly", "월간"]]);
  let data;
  try { data = JSON.parse(text); } catch { /* Some versions print the text report. */ }
  if (data) {
    const report = data.reports?.find(r => r.provider === "opencode-go");
    return quotas((report?.limits ?? []).map(row => {
      const label = [row.window?.id, row.scope?.windowId, row.id?.split(":").pop()]
        .map(id => labels.get(id)).find(Boolean);
      const amount = row.amount ?? row;
      const used = Number.isFinite(amount.usedFraction) ? 100 * amount.usedFraction
        : amount.limit > 0 && Number.isFinite(amount.used) ? 100 * amount.used / amount.limit
        : amount.usedPercent ?? amount.usedPct;
      return limit(label, used, row.window?.resetsAt ?? row.resetsAt);
    }));
  }
  const limits = [];
  for (const section of text.split(/(?=(?:5-hour|weekly|monthly)\s+limit)/i)) {
    const match = section.match(/^(5-hour|weekly|monthly)\s+limit[\s\S]*?(\d+(?:\.\d+)?)\s*%\s*used/i);
    if (!match) continue;
    const relative = section.match(/resets?\s+in\s+([^\n]+)/i)?.[1];
    limits.push(limit(labels.get(match[1].toLowerCase()), Number(match[2]), relativeReset(relative ?? "", now)));
  }
  return quotas(limits);
}

function executable(id) {
  if (process.platform !== "win32") return id;
  const { LOCALAPPDATA, APPDATA, PATH } = process.env;
  const exe = id + ".exe";
  if (id === "claude") return exe;
  if (id !== "codex") {
    const file = LOCALAPPDATA && (id === "agy" ? path.join(LOCALAPPDATA, id, "bin", exe) : path.join(LOCALAPPDATA, id, exe));
    return file && fs.existsSync(file) ? file : exe;
  }
  const dirs = (PATH ?? "").split(path.delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(dir => path.isAbsolute(dir));
  if (APPDATA) dirs.push(path.join(APPDATA, "npm"));
  const target = (process.arch === "arm64" ? "aarch64" : "x86_64") + "-pc-windows-msvc";
  for (const dir of new Set(dirs)) {
    const direct = path.join(dir, exe);
    if (fs.existsSync(direct)) return direct;
    const scope = path.join(dir, "node_modules", "@openai");
    for (const root of [path.join(scope, "codex", "node_modules", "@openai"), scope]) {
      const vendor = path.join(root, "codex-win32-" + process.arch, "vendor", target);
      if (!fs.existsSync(vendor)) continue;
      for (const folder of fs.readdirSync(vendor, { withFileTypes: true })) {
        const file = path.join(vendor, folder.name, exe);
        if (folder.isDirectory() && fs.existsSync(file)) return file;
      }
    }
  }
  return exe;
}

function codexProtocol(child, finish) {
  let initialized = false;
  let pending = "";
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  send({ id: 0, method: "initialize", params: { clientInfo: { name: "avatar-companion", version: "1.0.0" } } });
  return chunk => {
    pending += chunk;
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== (initialized ? 1 : 0) || message.method) continue;
      if (message.error || !message.result) throw failure(line);
      if (initialized) return finish(null, parseCodex(message.result));
      initialized = true;
      send({ method: "initialized" });
      send({ id: 1, method: "account/rateLimits/read" });
    }
  };
}

const parsers = { agy: parseAgy, claude: parseClaude, omp: parseOmp };

function runCli(kind, args, spawnCli, env) {
  return new Promise((resolve, reject) => {
    const options = env
      ? { shell: false, windowsHide: true, stdio: "pipe", env }
      : { shell: false, windowsHide: true, stdio: "pipe" };
    const child = spawnCli(executable(kind), args, options);
    let stdout = "", stderr = "", bytes = 0, done = false;
    const timer = setTimeout(() => finish(new Error("timeout")), 20_000);
    function finish(err, result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode == null && !child.killed) child.kill("SIGKILL");
      if (err) reject(err);
      else resolve(result);
    }
    const fail = err => {
      if (err.code === "ENOENT") return finish(new Error("missing"));
      if (err.message === "metered" || err.message === "login") return finish(err);
      finish(failure(stdout + "\n" + stderr));
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    let receive;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", chunk => {
        if (done) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) return finish(new Error("overflow"));
        if (stream === child.stderr) stderr += chunk;
        else {
          stdout += chunk;
          try { receive?.(chunk); } catch (err) { fail(err); }
        }
      });
    }
    child.on("close", code => {
      if (done) return;
      if (code !== 0 || kind === "codex") return finish(failure(stdout + "\n" + stderr));
      try { finish(null, parsers[kind](stdout)); } catch (err) { fail(err); }
    });
    try {
      if (kind === "codex") receive = codexProtocol(child, finish);
      else child.stdin.end();
    } catch (err) { fail(err); }
  });
}

function resolveCodexProfileEnv(profile, homeDir) {
  if (!profile) return undefined;
  if (!usageProfile.safeParse(profile).success || !/^\.codex(?:-[a-z0-9_-]{1,32})?$/i.test(profile)) {
    throw new Error("profileMissing");
  }
  const base = path.resolve(homeDir);
  const profileDir = path.resolve(base, profile);
  if (path.dirname(profileDir) !== base) throw new Error("profileMissing");
  try {
    if (!fs.statSync(profileDir).isDirectory()) throw new Error("profileMissing");
  } catch {
    throw new Error("profileMissing");
  }
  return { ...process.env, CODEX_HOME: profileDir };
}

async function query(source, dataDir, spawnCli, homeDir) {
  switch (source.kind) {
    case "agy": return runCli(source.kind, ["usage", "--json"], spawnCli);
    case "codex": {
      const env = resolveCodexProfileEnv(source.profile, homeDir);
      return runCli(source.kind, ["app-server"], spawnCli, env);
    }
    case "omp": return runCli(source.kind, ["usage", "--provider", "opencode-go", "--json", "--redact", "--no-extensions"], spawnCli);
    case "claude": {
      fs.mkdirSync(dataDir, { recursive: true });
      const temp = fs.mkdtempSync(path.join(dataDir, ".usage-"));
      try {
        const settings = path.resolve(temp, "settings.json");
        fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }), { mode: 0o600 });
        return await runCli(source.kind, ["-p", "/usage", "--output-format", "json", "--no-session-persistence",
          "--strict-mcp-config", "--settings", settings], spawnCli);
      } finally {
        await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

function validateSources(raw) {
  const parsed = usageSourcesSchema.parse(raw);
  const seen = new Set();
  for (const item of parsed) {
    const key = item.id.toLowerCase();
    if (seen.has(key)) throw new Error("중복된 사용량 항목 ID가 있습니다: " + item.id);
    seen.add(key);
  }
  return parsed.map(item => ({ ...item }));
}

function inferMeta(provider) {
  const fallback = defaultById.get(provider.id);
  return {
    kind: provider.kind ?? fallback?.kind,
    profile: provider.profile ?? "",
  };
}

function pendingProvider(source) {
  return {
    id: source.id,
    kind: source.kind,
    label: source.label,
    title: source.title,
    profile: source.profile,
    status: "pending",
    checkedAt: null,
    highestUsedPct: null,
    limits: [],
  };
}

function matchProvider(source, previous) {
  if (!previous || previous.id !== source.id) return false;
  const meta = inferMeta(previous);
  return meta.kind === source.kind && meta.profile === source.profile;
}

export function detectProfiles(homeDir = os.homedir()) {
  try {
    const entries = fs.readdirSync(homeDir, { withFileTypes: true });
    const detected = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = codexProfileDirPattern.exec(entry.name);
      if (!match) continue;
      const suffix = match[1];
      const words = suffix.split(/[-_]+/).filter(Boolean);
      const titleSuffix = words.map(w => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(" ") || suffix;
      const title = ("Codex " + titleSuffix).slice(0, 32).trim();
      const shortRaw = suffix.toLowerCase() === "business" ? "Biz"
        : (titleSuffix.length <= 10 ? titleSuffix : words[0] ? words[0][0].toUpperCase() + words[0].slice(1).toLowerCase() : suffix);
      const label = shortRaw.slice(0, 12).trim() || "Codex";
      detected.push({ kind: "codex", profile: entry.name, title, label });
    }
    detected.sort((a, b) => a.profile.toLowerCase().localeCompare(b.profile.toLowerCase()));
    return detected.slice(0, 12);
  } catch {
    return [];
  }
}

function readConfig(file) {
  try {
    if (fs.statSync(file).size > maxBytes) return defaultUsageSources.map(s => ({ ...s }));
    return validateSources(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return defaultUsageSources.map(s => ({ ...s }));
  }
}

function writeJsonAtomic(file, value) {
  const temp = file + "." + process.pid + ".tmp";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.rmSync(temp, { force: true }); } catch { /* Best effort. */ }
    throw err;
  }
}

function readCache(file, sources, homeDir) {
  try {
    if (fs.statSync(file).size > maxBytes) return;
    const snapshot = usageSnapshot.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (snapshot.checkedAt !== null && snapshot.checkedAt > Date.now()) return;
    const enabled = sources.filter(source => source.enabled !== false);
    const providers = enabled.map(source => {
      const previous = snapshot.providers.find(item => matchProvider(source, item));
      return previous
        ? { ...previous, kind: source.kind, label: source.label, title: source.title, profile: source.profile }
        : pendingProvider(source);
    });
    return {
      checkedAt: snapshot.checkedAt,
      refreshing: false,
      sources: sources.map(source => ({ ...source })),
      detectedProfiles: detectProfiles(homeDir),
      providers,
    };
  } catch { /* Missing or corrupt cache. */ }
}

function writeCache(file, snapshot) {
  try {
    writeJsonAtomic(file, snapshot);
  } catch {
    // Keep the in-memory snapshot usable even when the data directory is read-only.
  }
}

export function createUsageManager(dataDir, spawnCli = spawn, options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const configFile = path.join(dataDir, "usage-config.json");
  const file = path.join(dataDir, "usage-cache.json");
  let sources = readConfig(configFile);
  let configVersion = 0;
  let queuedRefresh = false;
  let cached = readCache(file, sources, homeDir) ?? {
    checkedAt: null,
    sources: sources.map(source => ({ ...source })),
    detectedProfiles: detectProfiles(homeDir),
    providers: sources.filter(source => source.enabled !== false).map(pendingProvider),
  };
  let inFlight;
  async function collect() {
    const version = configVersion;
    const targetSources = sources.map(source => ({ ...source }));
    const enabled = targetSources.filter(source => source.enabled !== false);
    // Defer executable discovery and process startup until the state response has been sent.
    await new Promise(resolve => setImmediate(resolve));
    const results = await Promise.allSettled(enabled.map(source => query(source, dataDir, spawnCli, homeDir)));
    const checkedAt = Date.now();
    if (version !== configVersion) return { ...cached, refreshing: true };
    const prevById = new Map(cached.providers.map(item => [item.id, item]));
    const providers = results.map((result, i) => {
      const source = enabled[i];
      if (result.status === "fulfilled") {
        return {
          id: source.id,
          kind: source.kind,
          label: source.label,
          title: source.title,
          profile: source.profile,
          checkedAt,
          status: "ok",
          stale: false,
          ...result.value,
        };
      }
      const candidate = prevById.get(source.id);
      const previous = matchProvider(source, candidate) ? candidate : pendingProvider(source);
      const reason = result.reason?.message;
      const status = reason === "login" ? "login" : "error";
      const stale = previous.limits.length > 0;
      return {
        ...previous,
        id: source.id,
        kind: source.kind,
        label: source.label,
        title: source.title,
        profile: source.profile,
        status,
        stale,
        checkedAt: stale ? previous.checkedAt : checkedAt,
        note: Object.hasOwn(notes, reason) ? notes[reason] : notes.invalid,
      };
    });
    cached = {
      sources: targetSources,
      detectedProfiles: detectProfiles(homeDir),
      providers,
      checkedAt,
      refreshing: false,
    };
    writeCache(file, cached);
    return cached;
  }
  function refresh(force = false) {
    if (inFlight) return inFlight;
    if (!force && cached.checkedAt && Date.now() - cached.checkedAt < 15_000) {
      return Promise.resolve({ ...cached, refreshing: false });
    }
    inFlight = collect().finally(() => {
      inFlight = undefined;
      if (queuedRefresh) {
        queuedRefresh = false;
        void refresh(true);
      }
    });
    return inFlight;
  }
  function setSources(nextSources) {
    const validated = validateSources(nextSources);
    writeJsonAtomic(configFile, validated);
    configVersion++;
    const prevById = new Map(cached.providers.map(item => [item.id, item]));
    let addedNew = false;
    const providers = validated.filter(source => source.enabled !== false).map(source => {
      const previous = prevById.get(source.id);
      if (matchProvider(source, previous)) {
        return { ...previous, kind: source.kind, label: source.label, title: source.title, profile: source.profile };
      }
      addedNew = true;
      return pendingProvider(source);
    });
    sources = validated;
    cached = {
      checkedAt: cached.checkedAt,
      sources: validated.map(source => ({ ...source })),
      detectedProfiles: detectProfiles(homeDir),
      providers,
      refreshing: Boolean(inFlight) || addedNew,
    };
    writeCache(file, { ...cached, refreshing: false });
    if (addedNew) {
      if (inFlight) queuedRefresh = true;
      else void refresh(true);
    }
    return { ...cached, refreshing: Boolean(inFlight) || queuedRefresh };
  }
  function getCachedSnapshot(background = true) {
    if (background && (!cached.checkedAt || Date.now() - cached.checkedAt > ttl)) void refresh();
    return { ...cached, refreshing: Boolean(inFlight) || queuedRefresh };
  }
  return { getCachedSnapshot, refresh, setSources };
}
