import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const filename = fileURLToPath(import.meta.url);
export const PLUGIN_ROOT = path.resolve(path.dirname(filename), "..");
export const defaultDataDir = process.env.PLUGIN_DATA || path.resolve(PLUGIN_ROOT, ".state");

const STATES = ["idle", "working", "waiting", "celebrate", "waking"];
const MODES = ["auto", ...STATES];
const WAITING_REASONS = ["", "question", "task"];
const timestamp = value => Number.isFinite(value) && value >= 0 ? value : 0;

function normalizeIdentity(data) {
  const name = typeof data.mascotName === "string" ? data.mascotName.trim() : "";
  data.mascotName = name.slice(0, 24).replace(/[\uD800-\uDBFF]$/, "").trimEnd() || "아바타";
  if (typeof data.activePresetId !== "string") data.activePresetId = "";
}

export function readState(dir) {
  const defaults = {
    mascotName: "아바타", activePresetId: "",
    state: "idle", previewOverride: "auto", celebrateUntil: 0,
    idleSince: 0, lastActiveAt: 0, wakingUntil: 0, waitingReason: "",
    lastEvent: "", updatedAt: 0, lastTool: "", history: [],
  };
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    const result = { ...defaults, ...data };
    normalizeIdentity(result);
    if (!Array.isArray(result.history)) result.history = [];
    if (!STATES.includes(result.state)) result.state = "idle";
    if (!MODES.includes(result.previewOverride)) result.previewOverride = "auto";
    if (!WAITING_REASONS.includes(result.waitingReason)) result.waitingReason = "";
    result.celebrateUntil = timestamp(result.celebrateUntil);
    result.idleSince = timestamp(result.idleSince);
    result.lastActiveAt = timestamp(result.lastActiveAt);
    result.wakingUntil = timestamp(result.wakingUntil);
    result.updatedAt = timestamp(result.updatedAt);
    return result;
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return defaults;
    throw err;
  }
}

// Both writers lock the whole read/modify/rename sequence. Readers only see complete files.
export async function updateState(dir, change) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "state.json");
  const lock = target + ".lock";
  const temp = target + "." + process.pid + ".tmp";
  const deadline = Date.now() + 3500;
  while (true) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if (err.code !== "EEXIST" || Date.now() >= deadline) throw err;
      const info = fs.statSync(lock, { throwIfNoEntry: false });
      if (info && Date.now() - info.mtimeMs > 5000) fs.rmSync(lock, { force: true });
      await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 25));
    }
  }
  try {
    const next = readState(dir);
    change(next);
    normalizeIdentity(next);
    next.history = next.history.slice(0, 40);
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temp, target);
    return next;
  } finally {
    try { fs.rmSync(temp, { force: true }); }
    finally { fs.rmSync(lock, { force: true }); }
  }
}

function summary(value, limit = 88) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  if (/passw(?:or)?d|비밀번호|비밀키|api[_ -]?key|secret|token|authorization|bearer\s|private key|(?:sk-|gh[pousr]_|AKIA)[\w-]{10,}|:\/\/[^/\s]+:[^/\s]+@/i.test(text)) {
    return "민감한 내용 숨김";
  }
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}

const titles = new Map(Object.entries({
  read_file: "파일 읽기", write_file: "파일 작성", edit_file: "파일 수정",
  run_command: "명령 실행", search_web: "웹 검색", invoke_subagent: "하위 에이전트 호출",
  send_message: "메시지 전송", call_mcp_tool: "MCP 도구 실행", ask_question: "질문하기",
  update_steps: "작업 단계 갱신", update_focus: "작업 초점 변경",
}));

function describeTool(tool = {}) {
  const name = summary(tool?.name, 60);
  let args = tool?.args ?? tool?.arguments ?? tool?.input ?? {};
  if (typeof args === "string") {
    try { args = JSON.parse(args) ?? {}; } catch { args = {}; }
  }
  const file = args.Path ?? args.path ?? args.TargetFile ?? args.file_path;
  const base = typeof file === "string" && path.win32.basename(file);
  const detail = base || tool?.toolSummary || args.toolSummary || args.CommandLine ||
    args.command || args.query || args.Query || args.toolName || args.ToolName ||
    args.description || args.question || args.focus || args.message || args.task || name;
  return { name, title: titles.get(name) || "도구 실행", detail: summary(detail) };
}

function describeQuestion(tool = {}) {
  let args = tool?.args ?? tool?.arguments ?? tool?.input ?? {};
  if (typeof args === "string") {
    try { args = JSON.parse(args) ?? {}; } catch { args = {}; }
  }
  const first = Array.isArray(args.questions) ? args.questions[0] : undefined;
  const raw = args.question ?? (typeof first === "string" ? first : first?.question) ??
    args.prompt ?? args.message ?? tool?.toolSummary ?? args.toolSummary;
  return summary(raw) || "사용자 답변을 기다리고 있어요.";
}

function applyHook(data, event) {
  if (event.hookEventName === "PreToolUse" && event.toolCall?.name !== "ask_question") return;
  const now = Date.now();
  const date = new Date(now);
  const hour = date.getHours();
  const timeStr = `${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")}`;
  const add = (icon, title, detail) => data.history.unshift({
    id: `${now}-${process.pid}`, ts: now, timeStr, icon, title, detail,
  });

  data.lastEvent = event.hookEventName;
  data.updatedAt = now;
  data.celebrateUntil = 0;
  data.wakingUntil = 0;
  data.lastActiveAt = now;
  if (typeof event.conversationId === "string") data.conversationId = event.conversationId;
  switch (event.hookEventName) {
    case "SessionStart": {
      data.state = "idle";
      data.waitingReason = "";
      data.idleSince = now;
      data.lastTool = "";
      const root = event.workspacePaths?.[0];
      add("spark", "새 대화 연결됨", (typeof root === "string" && summary(path.win32.basename(root))) || "새 세션을 시작했습니다.");
      break;
    }
    case "PreToolUse": {
      data.state = "waiting";
      data.waitingReason = "question";
      data.idleSince = 0;
      add("wait", "답변 대기 중", describeQuestion(event.toolCall));
      break;
    }
    case "PreInvocation":
      data.state = "working";
      data.waitingReason = "";
      data.idleSince = 0;
      if (event.invocationNum === 0) add("run", "응답 준비 및 생각 중", summary(event.lastUserInput));
      break;
    case "PostToolUse": {
      data.state = "working";
      data.waitingReason = "";
      data.idleSince = 0;
      const tool = describeTool(event.toolCall);
      data.lastTool = tool.name;
      add(event.error ? "warn" : "check", tool.title, tool.detail);
      break;
    }
    case "Stop": {
      if (event.fullyIdle === false) {
        data.state = "waiting";
        data.waitingReason = "task";
        data.idleSince = 0;
        add("wait", "백그라운드 작업 대기 중", "백그라운드 작업이 끝날 때까지 기다리고 있어요.");
      } else {
        const reason = event.terminationReason;
        data.waitingReason = "";
        if (reason === "NO_TOOL_CALL") {
          data.state = "celebrate";
          data.celebrateUntil = now + 5500;
          data.idleSince = now + 5500;
          add("celebrate", "작업 완료!", "이번 턴의 작업을 깔끔하게 마쳤습니다.");
        } else {
          data.state = "idle";
          data.idleSince = now;
          const canceled = reason === "USER_CANCELED";
          add(reason === "ERROR" ? "warn" : "check", canceled ? "작업 중단됨" : "응답 종료",
            canceled ? "사용자 요청으로 중단했습니다." : reason === "ERROR" ? "오류로 응답을 종료했습니다." : summary(reason) || "응답이 종료되었습니다.");
        }
      }
      break;
    }
    default: throw new Error("Unknown event");
  }
}

// The server imports the same store without consuming its JSON-RPC stdin.
if (import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === filename)) {
  try {
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
    const event = JSON.parse(input);
    if (event?.hookEventName !== "PreToolUse" || event?.toolCall?.name === "ask_question") {
      await updateState(defaultDataDir, state => applyHook(state, event));
    }
  } catch {
    // A broken payload or unavailable store must never interrupt the host.
  }
  process.stdout.write("{}\n");
  process.exitCode = 0;
}
