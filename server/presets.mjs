import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { decodePreview, readPreview } from "./preview.mjs";

export const formats = {
  mp4: "video/mp4", webp: "image/webp", webm: "video/webm", gif: "image/gif",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
};
export const slots = ["idle", "working", "waiting", "celebrate", "waking"];
const invalid = /[\x00-\x1f<>:"/\\|?*]/;
const reserved = /^(?:now|source_mp4|source)$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
export const uploadToken = z.string().regex(/^[a-f0-9]{16,32}$/);
export const chunkSchema = z.object({
  token: uploadToken, slot: z.enum(slots), ext: z.enum(Object.keys(formats)),
  chunkIndex: z.number().int().min(0).max(200), totalChunks: z.number().int().min(1).max(200),
  dataBase64: z.string().max(1_100_000),
}).strict();
export const presetId = z.string().min(1).refine(id => Array.from(id).length <= 48 &&
  !invalid.test(id) && !reserved.test(id) && !/^\.|[. ]$/.test(id), "잘못된 프리셋 폴더 이름입니다.");
export const nameSchema = z.string().trim().min(1).refine(name => Array.from(name).length <= 48);
export const characterSchema = z.string().trim().min(1).max(24);

export function sanitizeFolderName(name) {
  const cleaned = name.replace(new RegExp(invalid, "g"), "_").replace(/^[. ]+/, "");
  const base = Array.from(cleaned).slice(0, 48).join("").replace(/[. ]+$/, "");
  return presetId.safeParse(base).success ? base : "프리셋";
}

const slotMap = z.object(Object.fromEntries(slots.map(slot => [slot,
  z.string().regex(new RegExp("^" + slot + "\\.(" + Object.keys(formats).join("|") + ")$", "i")).optional(),
]))).strict();
const photos = ["preview.png", "preview.jpg", "preview.webp"];
const manifest = z.object({
  id: presetId, name: nameSchema, characterName: characterSchema,
  createdAt: z.number(), updatedAt: z.number(), motions: slotMap, sourceMotions: slotMap.optional(),
  previewFile: z.enum(photos).optional(),
});

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function motionFiles(dir) {
  const root = stat(dir);
  if (!root) return [];
  if (!root.isDirectory()) throw new Error("모션 폴더를 확인해 주세요.");
  const names = new Map(fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => [entry.name.toLowerCase(), entry.name]));
  const files = [];
  for (const state of slots) {
    for (const [ext, mime] of Object.entries(formats)) {
      const name = names.get(state + "." + ext);
      if (name) files.push({ state, name, mime });
    }
  }
  return files;
}

function selected(files) {
  const result = {};
  for (const slot of slots) {
    const candidates = files.filter(file => file.state === slot);
    const file = candidates.find(file => !file.skipped) ?? candidates[0];
    if (file) result[slot] = file.name;
  }
  return slotMap.parse(result);
}

// When a new GIF replaces an older MP4 (or vice versa), re-encode the latest import.
export function archivedFiles(dir) {
  return motionFiles(dir).map(file => ({ ...file, modified: stat(path.join(dir, file.name)).mtimeMs }))
    .sort((a, b) => b.modified - a.modified);
}

// Only swap known files. Unrelated files and directories stay in place, including on overwrite.
// Keep backups outside the staging directory if rollback itself is interrupted.
export function commitFiles(root, changes, afterInstall) {
  const backup = fs.mkdtempSync(path.join(root, ".backup-"));
  const moved = [], installed = [], created = [];
  try {
    for (const dest of changes.keys()) {
      const parent = path.dirname(dest);
      if (!stat(parent)) {
        fs.mkdirSync(parent);
        created.push(parent);
      }
      if (!stat(parent).isDirectory()) throw new Error("모션 폴더를 확인해 주세요.");
      const info = stat(dest);
      if (!info) continue;
      if (!info.isFile()) throw new Error("모션 파일 이름이 이미 사용 중입니다.");
      const previous = path.join(backup, String(moved.length));
      fs.renameSync(dest, previous);
      moved.push([dest, previous]);
    }
    for (const [dest, file] of changes) {
      if (!file) continue;
      fs.renameSync(file, dest);
      installed.push(dest);
    }
    afterInstall?.();
  } catch (error) {
    for (const file of installed) fs.unlinkSync(file);
    for (const [dest, previous] of moved.reverse()) fs.renameSync(previous, dest);
    for (const dir of created.reverse()) fs.rmdirSync(dir);
    fs.rmdirSync(backup);
    throw error;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}

function stageSlots(from, staged, motions, copySlots = slots) {
  const originals = path.join(from, "source_mp4");
  const archive = path.join(staged, "source_mp4");
  fs.mkdirSync(archive);
  for (const [slot, name] of Object.entries(motions)) {
    if (!copySlots.includes(slot)) continue;
    const file = path.join(from, name);
    if (!stat(file)?.isFile()) throw new Error("모션 파일을 확인해 주세요.");
    fs.copyFileSync(file, path.join(staged, name));
  }
  for (const { state, name, modified } of archivedFiles(originals)) {
    if (!copySlots.includes(state)) continue;
    const copy = path.join(archive, name);
    fs.copyFileSync(path.join(originals, name), copy);
    fs.utimesSync(copy, modified / 1000, modified / 1000);
  }
}

function replaceSlots(root, staged, target, metadata = false, afterInstall) {
  const changes = new Map();
  for (const sub of ["", "source_mp4"]) {
    const dest = path.join(target, sub);
    const source = path.join(staged, sub);
    for (const { name } of motionFiles(dest)) changes.set(path.join(dest, name), null);
    for (const { name } of motionFiles(source)) changes.set(path.join(dest, name), path.join(source, name));
  }
  if (metadata) {
    for (const name of [...photos, "preset.json"]) {
      const file = path.join(staged, name);
      changes.set(path.join(target, name), stat(file) ? file : null);
    }
  }
  commitFiles(root, changes, afterInstall);
}

function readManifest(dir) {
  const file = path.join(dir, "preset.json");
  const info = stat(file);
  if (!info) return;
  if (!info.isFile() || info.size > 16384) throw new Error("프리셋 정보를 확인해 주세요.");
  return manifest.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

// A converted preset and its manifest must be installed in the same transaction.
// Explorer-only folders stay manifest-free.
export function stageConvertedManifest(dir, temp, converted, changes) {
  const saved = readManifest(dir);
  if (!saved) return;
  const motions = selected(motionFiles(dir));
  const sourceMotions = selected(archivedFiles(path.join(dir, "source_mp4")));
  for (const { slot, sourceFile } of converted) {
    motions[slot] = slot + ".webp";
    sourceMotions[slot] = path.basename(sourceFile);
  }
  const next = manifest.parse({ ...saved, id: path.basename(dir), updatedAt: Date.now(), motions, sourceMotions });
  const staged = path.join(temp, "preset.json");
  fs.writeFileSync(staged, JSON.stringify(next, null, 2));
  changes.set(path.join(dir, "preset.json"), staged);
}

export function createPresetStore(motionsDir, avatarPath) {
  const root = path.resolve(motionsDir);
  const activeDir = path.join(root, "NOW");
  const hashes = new Map();
  const uploads = new Map();

  function purgeUploads() {
    const cutoff = Date.now() - 3600_000;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\.upload-[a-f0-9]{16,32}$/.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      if (stat(dir)?.mtimeMs < cutoff) {
        fs.rmSync(dir, { recursive: true, force: true });
        uploads.delete(entry.name.slice(8));
      }
    }
  }

  function stageUpload(input) {
    const { token, slot, ext, chunkIndex, totalChunks, dataBase64 } = chunkSchema.parse(input);
    if (!stat(root)?.isDirectory()) throw new Error("프리셋 폴더를 확인해 주세요.");
    if (!chunkIndex) purgeUploads();
    const bytes = Buffer.from(dataBase64, "base64");
    if (!bytes.length || bytes.length > 768 * 1024 || bytes.toString("base64") !== dataBase64) {
      throw new Error("업로드 데이터나 조각 크기를 확인해 주세요.");
    }
    const batch = uploads.get(token);
    const previous = batch?.get(slot);
    const name = slot + "." + ext;
    const replacing = chunkIndex === 0 && previous && previous.name !== name;
    const next = replacing ? undefined : previous;
    if (chunkIndex >= totalChunks || chunkIndex !== (next?.expected ?? 0) ||
        (next && (next.name !== name || next.totalChunks !== totalChunks))) {
      throw new Error("업로드 순서를 확인해 주세요.");
    }
    const size = (next?.size ?? 0) + bytes.length;
    if (size > 40 * 1024 * 1024) throw new Error("모션 파일은 40 MiB 이하여야 합니다.");
    const dir = path.join(root, ".upload-" + token);
    const file = path.join(dir, name);
    if (!batch) fs.mkdirSync(dir);
    if (!stat(dir)?.isDirectory()) throw new Error("업로드 폴더를 확인해 주세요.");
    try {
      if (next) {
        const info = stat(file);
        if (!info?.isFile() || info.nlink !== 1 || info.size !== next.size) throw new Error("업로드 파일이 변경되었습니다.");
      }
      fs.writeFileSync(file, bytes, { flag: next ? "a" : "wx" });
      if (replacing) fs.unlinkSync(path.join(dir, previous.name));
      const now = new Date();
      fs.utimesSync(dir, now, now);
      const expected = chunkIndex + 1;
      uploads.set(token, (batch ?? new Map()).set(slot, { name, size, totalChunks, expected }));
      return { slot, expectedIndex: expected, complete: expected === totalChunks };
    } catch (error) {
      uploads.delete(token);
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  function location(id) {
    presetId.parse(id);
    const dir = path.resolve(root, id);
    if (path.dirname(dir) !== root || !stat(root)?.isDirectory()) throw new Error("잘못된 프리셋 경로입니다.");
    return dir;
  }

  function directory(id) {
    const dir = location(id);
    // Exact directory entries also exclude Windows short-name aliases and junctions.
    if (!stat(dir)?.isDirectory() || !fs.readdirSync(root).includes(id)) throw new Error("프리셋을 찾을 수 없습니다.");
    return dir;
  }

  function generateId(name) {
    const base = sanitizeFolderName(name);
    let id = base;
    for (let n = 2; stat(location(id)); n++) {
      const suffix = " (" + n + ")";
      id = Array.from(base).slice(0, 48 - suffix.length).join("") + suffix;
    }
    return id;
  }

  function read(id, dir = directory(id)) {
    const saved = readManifest(dir);
    const updatedAt = stat(dir).mtimeMs;
    const previewFile = [saved?.previewFile, ...photos].find(name => name && stat(path.join(dir, name))?.isFile());
    return { name: id, characterName: id, createdAt: updatedAt, updatedAt, ...saved, id,
      motions: selected(motionFiles(dir)), sourceMotions: selected(archivedFiles(path.join(dir, "source_mp4"))),
      previewFile };
  }

  function preview(preset) {
    if (preset.previewFile) return readPreview(path.join(location(preset.id), preset.previewFile));
  }

  function previewHash(preset) {
    if (!preset.previewFile) return "";
    const info = stat(path.join(location(preset.id), preset.previewFile));
    if (!info?.isFile()) return "";
    const key = [preset.previewFile, info.size, info.mtimeMs, info.ctimeMs].join("/");
    const cached = hashes.get(preset.id);
    if (cached?.key === key) return cached.hash;
    const hash = preview(preset)?.hash || "";
    hashes.set(preset.id, { key, hash });
    return hash;
  }

  function list(withPreviews = false, budget = Infinity) {
    const presets = [], presetPreviews = Object.create(null);
    let comma = 0;
    if (!stat(root)?.isDirectory()) throw new Error("프리셋 폴더를 확인해 주세요.");
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !presetId.safeParse(entry.name).success) continue;
      try {
        const preset = read(entry.name, location(entry.name));
        const { id, name, characterName, updatedAt, motions } = preset;
        const image = withPreviews && preview(preset);
        if (image) {
          // The bootstrap already accounts for the two braces of the empty map.
          const extra = Buffer.byteLength(JSON.stringify({ [id]: image.uri })) - 2 + comma;
          if (extra <= budget) {
            presetPreviews[id] = image.uri;
            budget -= extra;
            comma = 1;
          }
        }
        presets.push({ id, name, characterName, updatedAt, slots: Object.keys(motions),
          sourceSlots: Object.keys(preset.sourceMotions),
          previewHash: withPreviews ? image?.hash || "" : previewHash(preset) });
      } catch { /* Ignore incomplete or invalid folders. */ }
    }
    presets.sort((a, b) => b.updatedAt - a.updatedAt);
    return { presets, presetPreviews };
  }

  // Consume the upload once. No caller can append to a batch being encoded.
  function prepare(input, files) {
    const token = input.uploadToken;
    const batch = uploads.get(token);
    const uploadDir = batch && path.join(root, ".upload-" + token);
    if (token && !batch) throw new Error("업로드가 만료되었습니다. 다시 선택해 주세요.");
    let temp;
    try {
      if (/^now$/i.test(input.name.trim())) throw new Error("NOW는 현재 모션 폴더 이름입니다.");
      const old = input.id !== undefined ? read(input.id) : null;
      const photo = input.previewDataUrl !== undefined ? decodePreview(input.previewDataUrl)
        : old ? preview(old) : readPreview(avatarPath);
      if (old?.previewFile && !photo) throw new Error("기존 사진을 읽지 못했습니다. 사진을 다시 선택해 주세요.");
      temp = fs.mkdtempSync(path.join(root, ".save-"));
      const requested = input.copyNowSlots ?? (token ? [] : slots);
      const copySlots = requested.filter(slot => !batch?.has(slot));
      stageSlots(activeDir, temp, selected(files ?? motionFiles(activeDir)), copySlots);
      if (batch) {
        if (!stat(uploadDir)?.isDirectory()) throw new Error("업로드 폴더를 확인해 주세요.");
        for (const { name, expected, totalChunks, size } of batch.values()) {
          const source = path.join(uploadDir, name);
          const info = stat(source);
          if (expected !== totalChunks || !info?.isFile() || info.nlink !== 1 || info.size !== size) {
            throw new Error("모션 업로드가 완료되지 않았습니다.");
          }
          fs.copyFileSync(source, path.join(temp, name));
        }
      }
      if (photo) fs.writeFileSync(path.join(temp, photo.file), photo.data);
      // Choose the final folder under the state lock, after any slow conversion.
      function install(afterInstall) {
        const id = old?.id ?? generateId(input.name);
        const dir = old ? directory(id) : location(id);
        const now = Date.now();
        const preset = manifest.parse({ id, name: input.name, characterName: input.characterName,
          createdAt: old?.createdAt ?? now, updatedAt: now, motions: selected(motionFiles(temp)),
          sourceMotions: selected(archivedFiles(path.join(temp, "source_mp4"))), previewFile: photo?.file });
        fs.writeFileSync(path.join(temp, "preset.json"), JSON.stringify(preset, null, 2), { flag: "wx" });
        // Keep the previous preset available for rollback until NOW also succeeds.
        if (old) replaceSlots(root, temp, dir, true, () => afterInstall?.(preset));
        else {
          fs.renameSync(temp, dir);
          try { afterInstall?.(preset); }
          catch (error) {
            fs.renameSync(dir, temp);
            throw error;
          }
        }
        hashes.delete(id);
        return { preset, previewUri: photo?.uri || "" };
      }
      return { dir: temp, install, cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
    } catch (error) {
      if (temp) fs.rmSync(temp, { recursive: true, force: true });
      throw error;
    } finally {
      if (batch) {
        uploads.delete(token);
        fs.rmSync(uploadDir, { recursive: true, force: true });
      }
    }
  }

  function save(input, files) {
    const staged = prepare(input, files);
    try { return staged.install(); }
    finally { staged.cleanup(); }
  }

  function migrate(legacy, current) {
    if (!legacy || !stat(legacy)?.isDirectory()) return;
    const active = current.activePresetId;
    for (const entry of fs.readdirSync(legacy, { withFileTypes: true })) {
      if (!entry.isDirectory() || !presetId.safeParse(entry.name).success) continue;
      const from = path.join(legacy, entry.name);
      let saved;
      try { saved = readManifest(from); } catch { continue; }
      if (!saved) continue;
      const id = generateId(saved.name);
      const dest = location(id);
      const temp = fs.mkdtempSync(path.join(root, ".save-"));
      try {
        const file = path.join(temp, "preset.json");
        fs.writeFileSync(file, JSON.stringify({ ...saved, id }, null, 2));
        fs.renameSync(from, dest);
        try {
          fs.renameSync(file, path.join(dest, "preset.json"));
        } catch (error) {
          fs.renameSync(dest, from);
          throw error;
        }
        if (active === entry.name) current.activePresetId = id;
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
    // Never remove unrecognized files from the old tree.
    const entries = fs.readdirSync(legacy, { withFileTypes: true });
    if (!entries.every(e => e.name === ".seeded" && e.isFile())) return;
    fs.rmSync(legacy, { recursive: true });
  }

  function initialize(legacy, current = {}) {
    fs.mkdirSync(root, { recursive: true });
    if (!stat(root).isDirectory()) throw new Error("프리셋 폴더를 확인해 주세요.");
    purgeUploads();
    fs.mkdirSync(activeDir, { recursive: true });
    if (!stat(activeDir).isDirectory()) throw new Error("현재 모션 폴더를 확인해 주세요.");
    const marker = path.join(activeDir, ".seeded");
    if (stat(marker)) return;
    let recovered;
    function moveLegacy(name) {
      const from = path.join(root, name);
      if (!stat(from)?.isFile()) return;
      let to = path.join(activeDir, name);
      if (stat(to)) {
        // A partial migration can leave two different copies. Keep both, outside the slot scan.
        recovered ??= fs.mkdtempSync(path.join(activeDir, "legacy-"));
        to = path.join(recovered, name);
        fs.mkdirSync(path.dirname(to), { recursive: true });
      }
      fs.renameSync(from, to);
    }
    for (const { name } of motionFiles(root)) moveLegacy(name);
    moveLegacy("README.txt");
    const archive = path.join(root, "source_mp4");
    const dest = path.join(activeDir, "source_mp4");
    if (stat(archive)?.isDirectory()) {
      if (!stat(dest)) fs.renameSync(archive, dest);
      else if (stat(dest).isDirectory()) {
        for (const { name } of motionFiles(archive)) moveLegacy(path.join("source_mp4", name));
        if (!fs.readdirSync(archive).length) fs.rmdirSync(archive);
        else {
          const extra = fs.mkdtempSync(path.join(activeDir, "legacy-"));
          fs.renameSync(archive, path.join(extra, "source_mp4"));
        }
      }
    }
    const stale = path.join(root, ".seeded");
    if (stat(stale)?.isFile()) fs.unlinkSync(stale);
    let seeded;
    if (!stat(location("아바타"))) {
      seeded = save({ name: "아바타", characterName: "아바타" }).preset;
    }
    if (seeded && !current.activePresetId) {
      current.activePresetId = "아바타";
    }
    migrate(legacy, current);
    fs.writeFileSync(marker, "", { flag: "wx" });
    return seeded;
  }

  function apply(id) {
    const dir = directory(id);
    const preset = read(id, dir);
    const temp = fs.mkdtempSync(path.join(root, ".apply-"));
    try {
      stageSlots(dir, temp, preset.motions);
      fs.mkdirSync(activeDir, { recursive: true });
      replaceSlots(root, temp, activeDir);
      return preset;
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  function remove(id) {
    const dir = directory(id);
    read(id, dir);
    const archive = path.join(dir, "source_mp4");
    const managed = new Set(["preset.json", ...photos, ...motionFiles(dir).map(f => f.name)]);
    const others = fs.readdirSync(dir, { withFileTypes: true }).some(entry =>
      entry.name === "source_mp4" && entry.isDirectory()
        ? fs.readdirSync(archive).length !== motionFiles(archive).length
        : !entry.isFile() || !managed.has(entry.name));
    if (others) throw new Error("다른 파일이 들어 있는 폴더입니다. 모션 폴더에서 직접 확인해 주세요.");
    fs.rmSync(dir, { recursive: true });
    hashes.delete(id);
  }

  return { activeDir, initialize, list, stageUpload, prepare, save, apply, remove, directory };
}
