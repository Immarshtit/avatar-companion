import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readState, updateState } from "../../hooks/update-state.mjs";
import { createPresetStore, motionFiles, presetId, sanitizeFolderName } from "../presets.mjs";
import { decodePreview } from "../preview.mjs";

const local = name => fileURLToPath(new URL(name, import.meta.url));
const avatar = local("../../assets/logo.png");
function fixture(t) {
  const dir = fs.mkdtempSync(local("./.preset-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const motions = path.join(dir, "motions");
  fs.mkdirSync(motions);
  const store = createPresetStore(motions, avatar);
  return { dir, presets: motions, motions, store, now: store.activeDir };
}

test("read/write sanitization and actual hook events preserve name, active preset and override", async t => {
  const { dir, motions } = fixture(t);
  assert.equal(readState(dir).mascotName, "아바타");
  assert.equal(readState(dir).activePresetId, "");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ mascotName: "  ", activePresetId: 9 }));
  assert.equal(readState(dir).mascotName, "아바타");
  assert.equal(readState(dir).activePresetId, "");
  const saved = await updateState(dir, state => {
    state.mascotName = "  " + "나".repeat(26) + "  ";
    state.activePresetId = "abc";
    state.previewOverride = "celebrate";
  });
  assert.equal(saved.mascotName, "나".repeat(24));
  for (const hookEventName of ["SessionStart", "PreInvocation", "PostToolUse", "Stop"]) {
    const child = spawnSync(process.execPath, [local("../../hooks/update-state.mjs"),
      "--data_dir=" + dir, "--motions_dir=" + motions], {
      env: { ...process.env, PLUGIN_DATA: dir, AVATAR_NO_SHELL_OPEN: "1" }, windowsHide: true, encoding: "utf8",
      input: JSON.stringify({ hookEventName, invocationNum: 0, terminationReason: "NO_TOOL_CALL" }),
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.trim(), "{}");
    const data = readState(dir);
    assert.equal(data.lastEvent, hookEventName);
    assert.equal(data.previewOverride, "celebrate");
    assert.equal(data.mascotName, saved.mascotName);
    assert.equal(data.activePresetId, "abc");
  }
  assert.equal(readState(dir).history.length, 4);
});

test("seeds a missing directory once, even after the last preset is deleted", t => {
  const { store, presets, motions } = fixture(t);
  const preset = store.initialize();
  assert.equal(preset.id, "아바타");
  assert.deepEqual(preset.motions, {});
  assert.equal(preset.previewFile, "preview.png");
  store.remove(preset.id);
  assert.equal(createPresetStore(motions, avatar).initialize(), undefined);
  assert.deepEqual(fs.readdirSync(presets), ["NOW"]);
});

test("seeds alongside active slots, originals and README without replacing a manual 아바타", t => {
  const { store, motions } = fixture(t);
  fs.writeFileSync(path.join(motions, ".seeded"), "stale");
  fs.writeFileSync(path.join(motions, "README.txt"), "keep");
  fs.writeFileSync(path.join(motions, "idle.webp"), "active");
  fs.mkdirSync(path.join(motions, "source_mp4"));
  fs.writeFileSync(path.join(motions, "source_mp4", "idle.gif"), "raw");
  const state = {};
  const seeded = store.initialize(undefined, state);
  assert.equal(state.activePresetId, "아바타");
  assert.equal(seeded.name, "아바타");
  assert.equal(seeded.characterName, "아바타");
  assert.equal(fs.readFileSync(path.join(motions, "아바타", "source_mp4", "idle.gif"), "utf8"), "raw");
  assert.deepEqual(fs.readFileSync(path.join(motions, "아바타", "preview.png")), fs.readFileSync(avatar));
  const now = path.join(motions, "NOW");
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "아바타"]);
  assert.deepEqual(fs.readdirSync(now).sort(), [".seeded", "README.txt", "idle.webp", "source_mp4"]);
  assert.equal(fs.readFileSync(path.join(now, "README.txt"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(now, "idle.webp"), "utf8"), "active");
  assert.equal(fs.readFileSync(path.join(now, "source_mp4", "idle.gif"), "utf8"), "raw");
  assert.equal(store.list().presets.some(p => p.id === "NOW"), false);
  fs.unlinkSync(path.join(now, ".seeded"));
  assert.equal(store.initialize(), undefined);
  assert.equal(store.list().presets.length, 1);
});

test("partial migration preserves both sides of collisions and an existing preset", t => {
  const { store, motions, now } = fixture(t);
  for (const dir of [motions, now, path.join(motions, "아바타")]) {
    fs.mkdirSync(path.join(dir, "source_mp4"), { recursive: true });
    fs.writeFileSync(path.join(dir, "idle.webp"), dir);
    fs.writeFileSync(path.join(dir, "source_mp4", "idle.gif"), dir);
  }
  fs.writeFileSync(path.join(motions, "source_mp4", "working.mp4"), "move");
  const state = { activePresetId: "아바타" };
  assert.equal(store.initialize(undefined, state), undefined);
  assert.equal(state.activePresetId, "아바타");
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "아바타"]);
  const backup = path.join(now, fs.readdirSync(now).find(name => name.startsWith("legacy-")));
  assert.equal(fs.readFileSync(path.join(backup, "idle.webp"), "utf8"), motions);
  assert.equal(fs.readFileSync(path.join(backup, "source_mp4", "idle.gif"), "utf8"), motions);
  for (const dir of [now, store.directory("아바타")]) {
    assert.equal(fs.readFileSync(path.join(dir, "idle.webp"), "utf8"), dir);
    assert.equal(fs.readFileSync(path.join(dir, "source_mp4", "idle.gif"), "utf8"), dir);
  }
  assert.equal(fs.readFileSync(path.join(now, "source_mp4", "working.mp4"), "utf8"), "move");
  assert.deepEqual(store.list().presets.map(p => p.id), ["아바타"]);
});

test("chunk order, sizes, replacing an extension, stale purge and failed save cleanup", t => {
  const { store, motions } = fixture(t);
  store.initialize();
  const token = "a".repeat(16);
  const stale = path.join(motions, ".upload-" + "b".repeat(16));
  fs.mkdirSync(stale);
  fs.utimesSync(stale, 1, 1);
  const dir = path.join(motions, ".upload-" + token);
  const chunk = { token, slot: "idle", ext: "mp4", totalChunks: 2, chunkIndex: 0, dataBase64: "YQ==" };
  const send = values => store.stageUpload({ ...chunk, ...values });
  assert.throws(() => send({ chunkIndex: 1 }), /순서/);
  assert.throws(() => send({ dataBase64: "??" }));
  assert.throws(() => send({ dataBase64: Buffer.alloc(768 * 1024 + 1).toString("base64") }));
  assert.equal(send({}).expectedIndex, 1);
  assert.equal(fs.existsSync(stale), false);
  assert.throws(() => send({}), /순서/);
  assert.throws(() => send({ chunkIndex: 1, totalChunks: 3 }), /순서/);
  assert.throws(() => send({ chunkIndex: 1, ext: "gif" }), /순서/);
  assert.equal(send({ chunkIndex: 1 }).complete, true);
  assert.equal(fs.readFileSync(path.join(dir, "idle.mp4"), "utf8"), "aa");
  send({ ext: "gif" });
  assert.deepEqual(fs.readdirSync(dir), ["idle.gif"]);
  const input = { name: "새 별", characterName: "별", uploadToken: token };
  assert.throws(() => store.prepare(input), /완료/);
  assert.throws(() => store.prepare(input), /만료/);
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "아바타"]);
});

test("upload size is capped at 40 MiB per file, not per chunk", t => {
  const { store, now } = fixture(t);
  store.initialize();
  const token = "1".repeat(32);
  const chunk = { token, slot: "celebrate", ext: "webm", totalChunks: 55,
    dataBase64: Buffer.alloc(768 * 1024).toString("base64") };
  for (let chunkIndex = 0; chunkIndex < 53; chunkIndex++) store.stageUpload({ ...chunk, chunkIndex });
  store.stageUpload({ ...chunk, chunkIndex: 53, dataBase64: Buffer.alloc(256 * 1024).toString("base64") });
  assert.throws(() => store.stageUpload({ ...chunk, chunkIndex: 54, dataBase64: "YQ==" }), /40 MiB/);
  assert.throws(() => store.prepare({ name: "별", characterName: "별", uploadToken: token }), /완료/);
  assert.deepEqual(motionFiles(now), []);
});

test("failed activation rolls back new and overwritten presets, including metadata", t => {
  const { store, motions, now } = fixture(t);
  fs.writeFileSync(path.join(motions, "idle.webp"), "original");
  store.initialize();
  fs.mkdirSync(path.join(now, "working.png"));
  const json = path.join(store.directory("아바타"), "preset.json");
  const before = fs.readFileSync(json);
  for (const id of [undefined, "아바타"]) {
    const token = "a".repeat(16);
    store.stageUpload({ token, slot: "working", ext: "png", chunkIndex: 0, totalChunks: 1, dataBase64: "YQ==" });
    const staged = store.prepare({ id, name: "달", characterName: "달", uploadToken: token });
    try {
      assert.throws(() => staged.install(preset => store.apply(preset.id)), /이미 사용/);
    } finally { staged.cleanup(); }
    assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "아바타"]);
    assert.deepEqual(fs.readFileSync(json), before);
    for (const dir of [now, store.directory("아바타")]) {
      assert.equal(fs.readFileSync(path.join(dir, "idle.webp"), "utf8"), "original");
    }
  }
});

test("mixed-case slots, malformed manifests and rollback preserve previous root contents", t => {
  const { store, motions, presets, now } = fixture(t);
  fs.writeFileSync(path.join(motions, "IDLE.WeBp"), "first");
  fs.writeFileSync(path.join(motions, "working.png"), "second");
  const saved = store.initialize();
  assert.equal(saved.motions.idle, "IDLE.WeBp");
  const root = path.join(presets, saved.id);
  const json = path.join(root, "preset.json");
  const input = { name: "테스트", characterName: "구름" };
  assert.equal(store.save(input, motionFiles(now)).preset.id, "테스트");
  assert.equal(store.save(input, motionFiles(now)).preset.id, "테스트 (2)");
  fs.writeFileSync(json, JSON.stringify({ ...saved, motions: { idle: "../idle.webp" } }));
  assert.throws(() => store.apply(saved.id));
  assert.throws(() => store.remove("../motions"));
  fs.writeFileSync(json, JSON.stringify(saved));
  fs.writeFileSync(path.join(now, "IDLE.WeBp"), "current");
  fs.unlinkSync(path.join(now, "working.png"));
  fs.mkdirSync(path.join(now, "working.png"));
  assert.throws(() => store.apply(saved.id));
  assert.deepEqual(motionFiles(now).map(f => f.name), ["IDLE.WeBp"]);
  assert.equal(fs.readFileSync(path.join(now, "IDLE.WeBp"), "utf8"), "current");
  fs.unlinkSync(path.join(root, "working.png"));
  assert.deepEqual(store.apply(saved.id).motions, { idle: "IDLE.WeBp" });
  assert.equal(fs.readFileSync(path.join(now, "IDLE.WeBp"), "utf8"), "first");
});

test("static preview validation rejects animations, bad encodings and oversized binaries", t => {
  const { store, presets } = fixture(t);
  const data = fs.readFileSync(avatar);
  const url = (type, bytes) => "data:image/" + type + ";base64," + bytes.toString("base64");
  const apng = Buffer.concat([data.subarray(0, 33), Buffer.from("000000086163544c000000020000000000000000", "hex"), data.subarray(33)]);
  assert.throws(() => decodePreview(url("png", apng)));
  const animated = Buffer.from("524946461600000057454250565038580a00000002000000000000000000", "hex");
  assert.throws(() => decodePreview(url("webp", animated)));
  assert.throws(() => decodePreview(url("png", Buffer.alloc(262145))), /256/);
  assert.throws(() => decodePreview("data:image/png;base64,%%%"));
  const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
  assert.equal(decodePreview(url("webp", webp)).file, "preview.webp");
  const { id } = store.initialize();
  const input = { id, name: "new", characterName: "별" };
  const first = store.save({ ...input, previewDataUrl: url("webp", webp) }, []);
  const second = store.save(input, []);
  assert.equal(first.previewUri, second.previewUri);
  assert.equal(fs.existsSync(path.join(presets, id, "preview.png")), false);
  fs.writeFileSync(path.join(presets, id, "preview.webp"), animated);
  assert.equal(store.list(true).presetPreviews[id], undefined);
  assert.equal(store.list().presets[0].previewHash, "");
});

test("safe direct folder names support Korean, spaces, reserved devices and collision suffixes", t => {
  const { store, motions } = fixture(t);
  store.initialize();
  for (const id of ["", "..", "../외부", "a/b", "a\\b", ".seeded", ".save-x", ".apply-x", "source_mp4",
    "NOW", "now", "NoW", "SOURCE", "CON", "nul.txt", "com1", "lpt9", "PRN", "aux", "a.", "a ", "a\x1f", "a\0", "a?", "a*",
    "a<", "a>", "a:", 'a"', "a|", "a".repeat(49)]) {
    assert.equal(presetId.safeParse(id).success, false, id);
    assert.throws(() => store.directory(id));
    assert.throws(() => store.remove(id));
  }
  assert.throws(() => store.save({ name: "NoW", characterName: "별" }), /NOW/);
  assert.ok(presetId.safeParse(sanitizeFolderName("..a?b: .")).success);
  const name = "봄 날-소풍_🌸";
  for (const id of [name, name + " (2)", name + " (3)"]) {
    assert.equal(store.save({ name, characterName: "봄" }).preset.id, id);
    assert.equal(store.directory(id), path.join(motions, id));
  }
});

test("save, overwrite and apply swap recognized originals together, including multiple formats", t => {
  const { store, now: motions } = fixture(t);
  store.initialize();
  const archive = path.join(motions, "source_mp4");
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(motions, "idle.webp"), "first");
  for (const name of ["idle.mp4", "idle.gif", "working.webm"]) fs.writeFileSync(path.join(archive, name), name);
  const input = { name: "밤 하늘", characterName: "별" };
  const { preset } = store.save(input);
  const dir = store.directory(preset.id);
  fs.writeFileSync(path.join(dir, "README.txt"), "keep");
  store.save({ ...input, id: preset.id });
  assert.equal(fs.readFileSync(path.join(dir, "README.txt"), "utf8"), "keep");
  fs.writeFileSync(path.join(archive, "README.txt"), "keep");
  fs.writeFileSync(path.join(archive, "celebrate.gif"), "other");
  fs.unlinkSync(path.join(archive, "idle.gif"));
  fs.writeFileSync(path.join(motions, "idle.webp"), "next");
  fs.unlinkSync(path.join(archive, "working.webm"));
  fs.mkdirSync(path.join(archive, "working.webm"));
  assert.throws(() => store.apply(preset.id));
  assert.equal(fs.readFileSync(path.join(motions, "idle.webp"), "utf8"), "next");
  assert.equal(fs.readFileSync(path.join(archive, "celebrate.gif"), "utf8"), "other");
  fs.rmdirSync(path.join(archive, "working.webm"));
  store.apply(preset.id);
  assert.equal(fs.readFileSync(path.join(motions, "idle.webp"), "utf8"), "first");
  assert.deepEqual(fs.readdirSync(archive).sort(), ["README.txt", "idle.gif", "idle.mp4", "working.webm"]);
  assert.equal(fs.readFileSync(path.join(archive, "idle.gif"), "utf8"), "idle.gif");
  assert.deepEqual(store.list().presets.find(p => p.id === preset.id).sourceSlots, ["idle", "working"]);
  assert.throws(() => store.remove(preset.id), /다른 파일/);
});

test("manual preset, static preview and Explorer edits override stale slot metadata", t => {
  const { store, motions } = fixture(t);
  const id = "새 캐릭터";
  const dir = path.join(motions, id);
  fs.mkdirSync(path.join(dir, "source_mp4"), { recursive: true });
  fs.writeFileSync(path.join(dir, "source_mp4", "working.gif"), "raw");
  fs.writeFileSync(path.join(dir, "idle.png"), "png");
  fs.mkdirSync(path.join(motions, ".apply-test"));
  fs.mkdirSync(path.join(motions, "source"));
  assert.deepEqual(store.list().presets, [{ id, name: id, characterName: id, updatedAt: fs.statSync(dir).mtimeMs,
    slots: ["idle"], sourceSlots: ["working"], previewHash: "" }]);
  fs.copyFileSync(avatar, path.join(dir, "preview.png"));
  assert.match(store.list(true).presetPreviews[id], /^data:image\/png/);
  store.apply(id);
  store.save({ id, name: id, characterName: id });
  fs.renameSync(path.join(dir, "idle.png"), path.join(dir, "celebrate.png"));
  fs.unlinkSync(path.join(dir, "source_mp4", "working.gif"));
  assert.deepEqual(store.list().presets[0].slots, ["celebrate"]);
  assert.deepEqual(store.list().presets[0].sourceSlots, []);
  assert.deepEqual(store.apply(id).motions, { celebrate: "celebrate.png" });
  assert.equal(fs.existsSync(path.join(store.activeDir, "source_mp4", "working.gif")), false);
});

test("legacy migration runs once, remaps the selected id and keeps both same-name presets", t => {
  const { store, dir, motions } = fixture(t);
  const legacy = path.join(dir, "legacy");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, ".seeded"), "");
  for (const id of ["preset-a", "preset-b"]) {
    fs.mkdirSync(path.join(legacy, id));
    fs.writeFileSync(path.join(legacy, id, "preset.json"), JSON.stringify({
      id, name: "아바타", characterName: "별", createdAt: 1, updatedAt: 2, motions: { idle: "idle.webp" },
    }));
    fs.writeFileSync(path.join(legacy, id, "idle.webp"), "legacy");
  }
  const current = { activePresetId: "preset-b" };
  store.initialize(legacy, current);
  assert.match(current.activePresetId, /^아바타 \([23]\)$/);
  assert.equal(store.list().presets.length, 3);
  assert.equal(fs.existsSync(legacy), false);
  const file = path.join(motions, current.activePresetId, "preset.json");
  assert.equal(JSON.parse(fs.readFileSync(file)).id, current.activePresetId);
  store.apply(current.activePresetId);
  assert.equal(fs.readFileSync(path.join(store.activeDir, "idle.webp"), "utf8"), "legacy");
  assert.equal(store.initialize(legacy, current), undefined);
});

test("waiting and waking hook transitions, PreToolUse filtering and sanitization", async t => {
  const { dir, motions, store } = fixture(t);
  const runHook = payload => {
    const child = spawnSync(process.execPath, [local("../../hooks/update-state.mjs")], {
      env: { ...process.env, PLUGIN_DATA: dir, AVATAR_NO_SHELL_OPEN: "1" }, windowsHide: true, encoding: "utf8",
      input: JSON.stringify(payload),
    });
    assert.equal(child.status, 0);
    assert.equal(child.stdout, "{}\n");
    return readState(dir);
  };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    idleSince: -10, lastActiveAt: "bad", wakingUntil: null, waitingReason: "bogus", celebrateUntil: -1, updatedAt: "x",
  }));
  const clean = readState(dir);
  assert.equal(clean.idleSince, 0);
  assert.equal(clean.lastActiveAt, 0);
  assert.equal(clean.wakingUntil, 0);
  assert.equal(clean.waitingReason, "");
  assert.equal(clean.celebrateUntil, 0);
  assert.equal(clean.updatedAt, 0);

  const started = runHook({ hookEventName: "SessionStart" });
  assert.equal(started.state, "idle");
  assert.ok(started.idleSince > 0);
  assert.ok(started.lastActiveAt > 0);

  const asked = runHook({
    hookEventName: "PreToolUse",
    toolCall: { name: "ask_question", args: { questions: [{ question: "계속 진행할까요?" }] } },
  });
  assert.equal(asked.state, "waiting");
  assert.equal(asked.waitingReason, "question");
  assert.equal(asked.idleSince, 0);
  assert.equal(asked.wakingUntil, 0);
  assert.equal(asked.history[0].icon, "wait");
  assert.equal(asked.history[0].title, "답변 대기 중");
  assert.equal(asked.history[0].detail, "계속 진행할까요?");

  const ignored = runHook({ hookEventName: "PreToolUse", toolCall: { name: "read_file", args: { path: "a.txt" } } });
  assert.equal(ignored.state, "waiting");
  assert.equal(ignored.waitingReason, "question");
  assert.equal(ignored.history.length, asked.history.length);

  const resumed = runHook({ hookEventName: "PostToolUse", toolCall: { name: "ask_question", args: {} } });
  assert.equal(resumed.state, "working");
  assert.equal(resumed.waitingReason, "");
  assert.equal(resumed.idleSince, 0);

  const taskWait = runHook({ hookEventName: "Stop", fullyIdle: false, terminationReason: "NO_TOOL_CALL" });
  assert.equal(taskWait.state, "waiting");
  assert.equal(taskWait.waitingReason, "task");
  assert.equal(taskWait.idleSince, 0);
  assert.equal(taskWait.celebrateUntil, 0);
  assert.equal(taskWait.history[0].icon, "wait");
  assert.equal(taskWait.history[0].title, "백그라운드 작업 대기 중");

  const done = runHook({ hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
  assert.equal(done.state, "celebrate");
  assert.equal(done.waitingReason, "");
  assert.ok(done.celebrateUntil > Date.now());
  assert.equal(done.idleSince, done.celebrateUntil);

  const canceled = runHook({ hookEventName: "Stop", fullyIdle: true, terminationReason: "USER_CANCELED" });
  assert.equal(canceled.state, "idle");
  assert.equal(canceled.waitingReason, "");
  assert.equal(canceled.celebrateUntil, 0);
  assert.ok(canceled.idleSince > 0);

  // Verify 3-slot presets remain seamlessly compatible alongside 5-slot support.
  store.initialize();
  for (const slot of ["idle", "working", "celebrate"]) {
    fs.writeFileSync(path.join(store.activeDir, slot + ".webp"), slot);
  }
  const threeSlot = store.save({ name: "세 칸", characterName: "별빛" }).preset;
  assert.deepEqual(Object.keys(threeSlot.motions), ["idle", "working", "celebrate"]);
  assert.deepEqual(Object.keys(store.apply(threeSlot.id).motions), ["idle", "working", "celebrate"]);
  assert.deepEqual(fs.readdirSync(motions).sort(), ["NOW", "세 칸", "아바타"]);
});
