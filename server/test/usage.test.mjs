import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createUsageManager, parseAgy, parseClaude, parseCodex, parseOmp } from "../usage.mjs";
import { usageSnapshot } from "../usage-schema.js";
import { agy, claude, codex, omp, fakeChild, mockSpawn } from "./fixtures.mjs";

function temporaryDir(t) {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("./.tmp-", import.meta.url)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}
const percentages = rows => rows.map(row => row.usedPct);

test("AGY rounds remaining first and excludes the third-party pool from the peak", () => {
  const actual = parseAgy(JSON.stringify(agy));
  assert.deepEqual(percentages(actual.limits), [29, 51]);
  assert.deepEqual(percentages(actual.subLimits), [98, 0]);
  assert.equal(actual.highestUsedPct, 51);
  assert.equal(actual.limits[0].resetsAt, null);
  assert.equal(actual.limits[1].resetsAt, Date.parse("2026-12-27T11:25:00Z"));
  assert.throws(() => parseAgy(JSON.stringify({ ...agy, total_tokens: 1 })), /metered/);
});

test("Codex normalizes both rate limit envelopes and Unix seconds", () => {
  const result = parseCodex(codex);
  assert.deepEqual(result, parseCodex({ rateLimitsByLimitId: { codex: codex.rateLimits } }));
  assert.deepEqual(result.limits, [
    { label: "5시간", usedPct: 70, remainingPct: 30, resetsAt: 1798240000000 },
    { label: "주간", usedPct: 15, remainingPct: 85, resetsAt: null },
  ]);
  assert.throws(() => parseCodex({ rateLimits: {} }));
});

test("Claude checks zero turns and cost, parses UTC time, weekday and year rollover", () => {
  const now = Date.parse("2026-12-20T21:00:00Z");
  const data = parseClaude(JSON.stringify(claude), now);
  assert.deepEqual(percentages(data.limits), [18, 90]);
  assert.equal(data.limits[0].resetsAt, Date.parse("2026-12-21T01:08Z"));
  assert.equal(data.limits[1].resetsAt, Date.parse("2026-12-27T11:25Z"));
  const parse = result => parseClaude(JSON.stringify({ ...claude, result }), now).limits[0].resetsAt;
  assert.equal(parse("Current week: 0% used · Resets Mon 3pm (UTC)"), Date.parse("2026-12-21T15:00Z"));
  assert.equal(parse("Current week: 8% used · Resets Jan 1, 00:00 (UTC)"), Date.parse("2027-01-01T00:00Z"));
  for (const extra of [{ num_turns: 1 }, { total_cost_usd: 0.1 }, { num_turns: undefined }]) {
    assert.throws(() => parseClaude(JSON.stringify({ ...claude, ...extra })), /metered/);
  }
});

test("OpenCode Go selects the provider and parses JSON and multiline text", () => {
  const data = parseOmp(JSON.stringify(omp));
  assert.deepEqual(percentages(data.limits), [25, 70, 89]);
  assert.equal(data.limits[0].resetsAt, 1798240000000);
  const fallback = parseOmp("5-hour limit: 20% used · resets in 1h 8m\nWeekly limit\n0% used\nMonthly limit: 100% used · resets in 3 days", 1000);
  assert.deepEqual(percentages(fallback.limits), [20, 0, 100]);
  assert.deepEqual(fallback.limits.map(row => row.resetsAt), [1000 + 68 * 60000, null, 1000 + 3 * 86400000]);
  assert.throws(() => parseOmp("no reports"));
});

test("single flight, exact CLI arguments, bounded cache lifetime, safe persistence and cleanup", async t => {
  const dir = temporaryDir(t);
  const calls = [];
  let settings;
  const spawn = mockSpawn(call => {
    calls.push(call);
    if (call.id === "claude") settings = JSON.parse(fs.readFileSync(call.args.at(-1), "utf8"));
  });
  const manager = createUsageManager(dir, spawn);
  assert.equal(manager.getCachedSnapshot().refreshing, true);
  assert.equal(calls.length, 0);
  const first = manager.refresh();
  assert.equal(first, manager.refresh(true));
  const snapshot = await first;
  usageSnapshot.parse(snapshot);
  assert.deepEqual(snapshot.providers.map(p => p.highestUsedPct), [51, 70, 90, 89]);
  assert.equal(snapshot.refreshing, false);
  assert.equal(calls.length, 4);
  for (const { options } of calls) assert.deepEqual(options, { shell: false, windowsHide: true, stdio: "pipe" });
  assert.deepEqual(calls[0].args, ["usage", "--json"]);
  assert.deepEqual(calls[1].args, ["app-server"]);
  assert.deepEqual(calls[1].messages, [
    { id: 0, method: "initialize", params: { clientInfo: { name: "avatar-companion", version: "1.0.0" } } },
    { method: "initialized" }, { id: 1, method: "account/rateLimits/read" },
  ]);
  assert.equal(calls[1].child.killed, true);
  assert.deepEqual(calls[2].args.slice(0, -1), ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--settings"]);
  assert.deepEqual(settings, { disableAllHooks: true });
  assert.deepEqual(calls[3].args, ["usage", "--provider", "opencode-go", "--json", "--redact", "--no-extensions"]);
  assert.deepEqual(fs.readdirSync(dir), ["usage-cache.json"]);
  const file = path.join(dir, "usage-cache.json");
  const content = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(content, /@/);
  assert.deepEqual(JSON.parse(content), snapshot);
  assert.deepEqual(createUsageManager(dir, spawn).getCachedSnapshot(), snapshot);
  await manager.refresh();
  assert.equal(calls.length, 4);
  await manager.refresh(true);
  assert.equal(calls.length, 8);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16_000 });
  assert.equal(manager.getCachedSnapshot().refreshing, false);
  await manager.refresh();
  assert.equal(calls.length, 12);
  t.mock.timers.tick(900_001);
  assert.equal(manager.getCachedSnapshot().refreshing, true);
  await manager.refresh();
  assert.equal(calls.length, 16);
});

test("login and error responses never leak emails and retain last good readings across failures", async t => {
  const dir = temporaryDir(t);
  const initial = await createUsageManager(dir, mockSpawn()).refresh();
  const manager = createUsageManager(dir, file => {
    const child = fakeChild();
    queueMicrotask(() => {
      if (file.includes("codex")) {
        child.stdout.write('{"id":0,"error":{"message":"unauthorized user@test.invalid"}}\n');
      } else {
        child.stderr.write((file.includes("agy") ? "Please log in " : "failed ") + "user+id@test.invalid");
        child.emit("close", 1);
      }
    });
    return child;
  });
  await manager.refresh(true);
  const failed = await manager.refresh(true);
  assert.deepEqual(failed.providers.map(p => p.status), ["login", "login", "error", "error"]);
  failed.providers.forEach((p, i) => {
    assert.ok(p.stale && p.note);
    assert.equal(p.checkedAt, initial.providers[i].checkedAt);
    assert.deepEqual(p.limits, initial.providers[i].limits);
  });
  const serialized = fs.readFileSync(path.join(dir, "usage-cache.json"), "utf8");
  assert.doesNotMatch(serialized, /@|test.invalid/);
  assert.deepEqual(JSON.parse(serialized), failed);
  const recovered = await createUsageManager(dir, mockSpawn()).refresh(true);
  assert.ok(recovered.providers.every(p => !p.stale && p.status === "ok"));
});

test("malformed cache, missing CLI, output cap, parallel deadline and temporary settings cleanup", async t => {
  const dir = temporaryDir(t);
  fs.writeFileSync(path.join(dir, "usage-cache.json"), "{");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children = [];
  const manager = createUsageManager(dir, () => {
    const child = fakeChild();
    children.push(child);
    return child;
  });
  const promise = manager.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(children.length, 4);
  children[0].emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
  children[1].stdout.write("x".repeat(256 * 1024 + 1));
  children[3].stderr.write("x".repeat(256 * 1024 + 1));
  t.mock.timers.tick(19_999);
  assert.equal(manager.getCachedSnapshot().refreshing, true);
  assert.equal(children[2].killed, undefined);
  t.mock.timers.tick(1);
  const { providers } = await promise;
  assert.match(providers[0].note, /PATH/);
  assert.match(providers[1].note, /너무 큽니다/);
  assert.match(providers[2].note, /20초/);
  assert.match(providers[3].note, /너무 큽니다/);
  assert.ok(providers.every(p => !p.stale && p.status === "error" && p.highestUsedPct === null));
  assert.ok(children.every(child => child.signal === "SIGKILL"));
  assert.deepEqual(fs.readdirSync(dir), ["usage-cache.json"]);
});
