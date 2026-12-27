import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildFilter, convertMotionsToWebp, findFfmpeg } from "../convert.mjs";
import { createPresetStore } from "../presets.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(fileURLToPath(new URL("./.convert-test-", import.meta.url)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const motions = path.join(dir, "motions", "NOW");
  fs.mkdirSync(motions, { recursive: true });
  return motions;
}

function mock(sizes, calls = []) {
  return (file, args, options, callback) => {
    calls.push({ file, args, options });
    fs.writeFileSync(args.at(-1), Buffer.alloc(sizes.shift(), 7));
    callback(null);
  };
}

test("exact square WebP filters preserve alpha and the requested aspect mode", () => {
  const filter = aspectMode => buildFilter({ aspectMode, size: 320, fps: 16 });
  const prefix = "fps=16,format=rgba,scale=320:320:";
  assert.equal(filter("cover"), prefix + "force_original_aspect_ratio=increase:flags=lanczos,crop=320:320");
  assert.equal(filter("contain"), prefix + "force_original_aspect_ratio=decrease:flags=lanczos,pad=320:320:(ow-iw)/2:(oh-ih)/2:color=black@0");
  assert.equal(filter("stretch"), prefix + "flags=lanczos");
  assert.throws(() => filter("invalid"));
});

test("three capacity fallbacks, root-first archive and re-conversion from originals", async t => {
  const dir = fixture(t);
  const archive = path.join(dir, "source_mp4");
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive, "idle.mp4"), "previous");
  for (const name of ["idle.mp4", "idle.gif", "working.gif"]) fs.writeFileSync(path.join(dir, name), name);
  const calls = [];
  const report = await convertMotionsToWebp(dir, {}, mock([2e6, 2e6, 2e6, 100, 200], calls));
  assert.deepEqual(report.converted[0], { slot: "idle", sourceFile: "idle.mp4", beforeBytes: 8,
    afterBytes: 100, size: 192, fps: 10, aspectMode: "cover" });
  assert.deepEqual(report.skipped.map(row => row.slot), ["waiting", "celebrate", "waking"]);
  assert.deepEqual(calls.map(({ args }) => args[args.indexOf("-q:v") + 1]), ["78", "68", "62", "55", "78"]);
  assert.deepEqual(calls.map(({ args }) => args[args.indexOf("-vf") + 1].split(",")[0]), ["fps=16", "fps=14", "fps=12", "fps=10", "fps=16"]);
  assert.deepEqual(calls[0].options, { timeout: 60000, windowsHide: true, shell: false });
  assert.deepEqual(calls[0].args.slice(9, -1), ["-c:v", "libwebp", "-lossless", "0", "-q:v", "78", "-loop", "0", "-preset", "default", "-an"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["idle.webp", "source_mp4", "working.webp"]);
  for (const name of ["idle.mp4", "idle.gif", "working.gif"]) {
    assert.equal(fs.readFileSync(path.join(archive, name), "utf8"), name);
  }
  const again = await convertMotionsToWebp(dir, { aspectMode: "contain", sizePreset: "light" }, mock([80, 90]));
  assert.equal(again.converted[1].sourceFile, path.join("source_mp4", "working.gif"));
  assert.equal(again.converted[0].size, 256);
  assert.equal(again.converted[0].fps, 12);
  assert.equal(again.converted[0].aspectMode, "contain");
  assert.equal(fs.statSync(path.join(dir, "idle.webp")).size, 80);
});

test("staged conversion and failed encodes leave NOW and sibling presets alone until apply", async t => {
  const now = fixture(t);
  const root = path.dirname(now);
  const store = createPresetStore(root, path.join(root, "missing.png"));
  fs.writeFileSync(path.join(now, "idle.gif"), "current");
  store.initialize();
  const input = { name: "별", characterName: "별", copyNowSlots: ["idle"] };
  const staged = store.prepare(input);
  try {
    await assert.rejects(convertMotionsToWebp(staged.dir, {}, async () => { throw Error(); }), /실패/);
    assert.deepEqual(fs.readdirSync(root).filter(name => !name.startsWith(".")).sort(), ["NOW", "아바타"]);
    const calls = [];
    await convertMotionsToWebp(staged.dir, { isPreset: false }, mock([64], calls));
    assert.equal(calls[0].args[4], "gif");
    assert.deepEqual(staged.install().preset.motions, { idle: "idle.webp" });
    assert.equal(fs.existsSync(path.join(now, "idle.webp")), false);
    store.apply("별");
    assert.equal(fs.statSync(path.join(now, "idle.webp")).size, 64);
    assert.equal(fs.readFileSync(path.join(now, "source_mp4", "idle.gif"), "utf8"), "current");
    assert.equal(fs.readFileSync(path.join(root, "아바타", "idle.gif"), "utf8"), "current");
  } finally { staged.cleanup(); }
  assert.ok(fs.readdirSync(root).every(name => !name.startsWith(".")));
});

test("a newly imported GIF stays preferred over an older archived MP4", async t => {
  const dir = fixture(t);
  const archive = path.join(dir, "source_mp4");
  fs.mkdirSync(archive);
  const old = path.join(archive, "idle.mp4");
  fs.writeFileSync(old, "old");
  fs.utimesSync(old, 100, 100);
  fs.writeFileSync(path.join(dir, "idle.gif"), "new");
  await convertMotionsToWebp(dir, {}, mock([100]));
  const again = await convertMotionsToWebp(dir, {}, mock([100]));
  assert.equal(again.converted[0].sourceFile, path.join("source_mp4", "idle.gif"));
  assert.equal(fs.readFileSync(old, "utf8"), "old");
});

test("total capacity includes unconverted slots and retries the largest WebP", async t => {
  const dir = fixture(t);
  for (const slot of ["idle", "working"]) fs.writeFileSync(path.join(dir, slot + ".mp4"), slot);
  fs.writeFileSync(path.join(dir, "celebrate.png"), Buffer.alloc(2e6));
  const report = await convertMotionsToWebp(dir, { sizePreset: "high" }, mock([2.2e6, 2e6, 1.5e6]));
  assert.deepEqual(report.converted.map(row => [row.size, row.fps]), [[360, 16], [360, 18]]);
});

test("oversize, encoder failure and archive conflicts leave all active files intact", async t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, "idle.gif"), "raw");
  fs.writeFileSync(path.join(dir, "idle.webp"), "before");
  await assert.rejects(convertMotionsToWebp(dir, {}, mock(Array(4).fill(2e6))), /용량/);
  await assert.rejects(convertMotionsToWebp(dir, {}, async () => { throw Error("failed"); }), /변환 실패/);
  fs.mkdirSync(path.join(dir, "source_mp4", "idle.gif"), { recursive: true });
  await assert.rejects(convertMotionsToWebp(dir, {}, mock([120])), /이미 사용/);
  assert.equal(fs.readFileSync(path.join(dir, "idle.gif"), "utf8"), "raw");
  assert.equal(fs.readFileSync(path.join(dir, "idle.webp"), "utf8"), "before");
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith(".")), false);
});

test("Explorer edits during encoding cancel the swap and keep the new source", async t => {
  const dir = fixture(t);
  const source = path.join(dir, "idle.mp4");
  fs.writeFileSync(source, "old");
  await assert.rejects(convertMotionsToWebp(dir, {}, async (_, args) => {
    fs.writeFileSync(args.at(-1), "encoded");
    fs.writeFileSync(source, "new source");
  }), /파일이 변경/);
  assert.deepEqual(fs.readdirSync(dir), ["idle.mp4"]);
  assert.equal(fs.readFileSync(source, "utf8"), "new source");
});

test("rejects invalid paths, unsupported options and unavailable FFmpeg", async t => {
  const dir = fixture(t);
  for (const file of ["", "../", dir + "/../motions", path.join(dir, "missing")]) {
    await assert.rejects(convertMotionsToWebp(file), /폴더/);
  }
  assert.throws(() => findFfmpeg({ PATH: dir, LOCALAPPDATA: dir }), /FFmpeg/);
  const binary = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  fs.writeFileSync(binary, "", { mode: 0o755 });
  assert.equal(findFfmpeg({ PATH: dir }), binary);
  await assert.rejects(convertMotionsToWebp(dir, { sizePreset: "bad" }), /용량/);
  assert.equal((await convertMotionsToWebp(dir, {})).skipped.length, 5);
});
