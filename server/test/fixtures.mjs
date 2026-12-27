import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import path from "node:path";

export const agy = {
  num_turns: 0, total_tokens: 0, account: "test+agy@example.invalid",
  command: { data: { groups: [
    { name: "Gemini Models", buckets: [
      { window: "weekly", remaining_fraction: 0.49, reset_time: "2026-12-27T11:25:00Z" },
      { window: "5h", remaining_fraction: 0.705, reset_time: "invalid" },
    ] },
    { name: "Claude and GPT models", buckets: [
      { window: "5h", remaining_fraction: 0.02 }, { window: "weekly", remaining_fraction: 1 },
    ] },
  ] } },
};
export const codex = {
  rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 70, resetsAt: 1798240000 },
    secondary: { windowDurationMins: 10080, usedPercent: 15, resetsAt: null },
  },
};
export const claude = {
  num_turns: 0, total_cost_usd: 0,
  result: "test@example.invalid\nCurrent session (5-hour): 18% used · Resets 1:08am (UTC)\nCurrent week (all models): 90% used · Resets Dec 27, 11:25am (UTC)\nCurrent week (Sonnet only): 99% used",
};
export const omp = { reports: [
  { provider: "other", limits: [] },
  { provider: "opencode-go", limits: [
    { window: { id: "rolling-5h", resetsAt: 1798240000000 }, amount: { usedFraction: 0.253 } },
    { id: "opencode-go:weekly", amount: { used: 21, limit: 30 } },
    { scope: { windowId: "monthly" }, amount: { usedFraction: 0.89 } },
  ] },
] };

export function fakeChild() {
  const child = new EventEmitter();
  Object.assign(child, {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal) { this.killed = true; this.signal = signal; },
  });
  return child;
}

export function mockSpawn(onSpawn = () => {}, delay = 0) {
  return (file, args, options) => {
    const id = path.basename(file, ".exe");
    const child = fakeChild();
    const messages = [];
    onSpawn({ id, args, options, child, messages });
    const reply = () => {
      if (child.killed) return;
      if (id === "codex") {
        child.stdout.write('{"method":"notification"}\n{"id":0,');
        child.stdout.write('"result":{}}\n');
      } else {
        child.stdout.write(JSON.stringify({ agy, claude, omp }[id]));
        child.exitCode = 0;
        child.emit("close", 0);
      }
    };
    child.stdin.on("data", data => {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.id === 1) queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ id: 1, result: codex }) + "\n");
      });
    });
    if (delay) setTimeout(reply, delay);
    else queueMicrotask(reply);
    return child;
  };
}
