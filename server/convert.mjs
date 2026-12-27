import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { archivedFiles, commitFiles, motionFiles, slots, stageConvertedManifest } from "./presets.mjs";

const MiB = 1024 * 1024;
const sizes = {
  light: { size: 256, fps: 12, q: 70, limit: 700 * 1024 },
  standard: { size: 320, fps: 16, q: 78, limit: 1.5 * MiB },
  high: { size: 360, fps: 18, q: 82, limit: 2.2 * MiB },
};
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function findFfmpeg(env = process.env) {
  const windows = process.platform === "win32";
  const dirs = (env.PATH || "").split(path.delimiter).map(dir => dir.replace(/^"|"$/g, ""));
  if (windows && env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, windows ? "ffmpeg.exe" : "ffmpeg");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* Try the next PATH entry. */ }
  }
  throw new Error("FFmpeg를 찾을 수 없습니다. FFmpeg를 설치하고 PATH를 확인해 주세요.");
}

export function buildFilter({ aspectMode, size, fps }) {
  const base = "fps=" + fps + ",format=rgba,scale=" + size + ":" + size;
  if (aspectMode === "cover") return base + ":force_original_aspect_ratio=increase:flags=lanczos,crop=" + size + ":" + size;
  if (aspectMode === "contain") return base + ":force_original_aspect_ratio=decrease:flags=lanczos,pad=" +
    size + ":" + size + ":(ow-iw)/2:(oh-ih)/2:color=black@0";
  if (aspectMode === "stretch") return base + ":flags=lanczos";
  throw new Error("지원하지 않는 비율입니다.");
}

function attempts({ size, fps, q }) {
  return [
    { size, fps, q },
    { size, fps: fps - 2, q: q - 10 },
    { size: Math.round(size * 0.78), fps: 12, q: q - 16 },
    { size: 192, fps: 10, q: 55 },
  ];
}

function run(runner, binary, args) {
  return new Promise((resolve, reject) => {
    const child = runner(binary, args, { timeout: 60_000, windowsHide: true, shell: false },
      error => error ? reject(error) : resolve());
    // Accept a promisified execFile in tests as well as the Node callback API.
    if (child?.then) child.then(resolve, reject);
  });
}

function scan(dir, files = motionFiles(dir)) {
  return files.map(({ state, name }) => {
    const file = path.join(dir, name);
    const { size, mtimeMs, ino } = stat(file);
    return { slot: state, name, file, size, mtimeMs, ino };
  });
}

const isOriginal = file => /\.(mp4|gif)$/i.test(file.name);

export async function convertMotionsToWebp(targetDir, options = {}, execRunner = execFile) {
  if (typeof targetDir !== "string" || !path.isAbsolute(targetDir) || targetDir.split(/[\\/]/).includes("..") ||
      path.dirname(path.resolve(targetDir)) === path.resolve(targetDir) || !stat(targetDir)?.isDirectory()) {
    throw new Error("변환할 모션 폴더를 확인해 주세요.");
  }
  const { aspectMode = "cover", sizePreset = "standard" } = options;
  if (!Object.hasOwn(sizes, sizePreset)) throw new Error("지원하지 않는 용량입니다.");
  const preset = sizes[sizePreset];
  const levels = attempts(preset).map(level => ({ ...level, filter: buildFilter({ aspectMode, ...level }) }));
  const archive = path.join(targetDir, "source_mp4");
  const snapshot = () => [scan(targetDir), scan(archive, archivedFiles(archive))];
  const [root, originals] = snapshot();
  const jobs = [], skipped = [];
  let available = Math.floor(5.6 * MiB);
  for (const slot of slots) {
    const files = root.filter(f => f.slot === slot);
    const direct = files.filter(isOriginal);
    const source = direct[0] ?? originals.find(f => f.slot === slot && isOriginal(f));
    if (!source) {
      available -= files[0]?.size || 0;
      skipped.push({ slot, reason: "MP4/GIF 원본 없음" });
      continue;
    }
    jobs.push({ slot, source, direct, level: -1, bytes: 0,
      previous: files.find(f => /\.webp$/i.test(f.name)) });
  }
  if (!jobs.length) return { converted: [], skipped };
  const binary = execRunner === execFile ? findFfmpeg() : "ffmpeg";
  const temp = fs.mkdtempSync(path.join(targetDir, ".convert-"));
  async function encode(job) {
    do {
      const level = levels[++job.level];
      if (!level) throw new Error(job.slot + " 모션이 용량 제한을 넘습니다. 원본 길이를 줄여 주세요.");
      job.output = path.join(temp, job.slot + ".webp");
      try {
        // Never auto-detect an uploaded playlist or other indirect input as a movie.
        const format = /\.gif$/i.test(job.source.name) ? "gif" : "mov";
        await run(execRunner, binary, ["-y", "-v", "error", "-f", format, "-i", job.source.file, "-vf", level.filter,
          "-c:v", "libwebp", "-lossless", "0", "-q:v", String(level.q), "-loop", "0", "-preset", "default", "-an", job.output]);
      } catch (error) {
        throw new Error(job.slot + (error.killed ? " 변환 시간이 초과되었습니다." : " 변환 실패. 원본과 FFmpeg를 확인해 주세요."));
      }
      const output = stat(job.output);
      if (!output?.isFile() || !output.size) throw new Error(job.slot + " 변환 결과가 비어 있습니다.");
      job.bytes = output.size;
    } while (job.bytes > preset.limit);
  }

  try {
    for (const job of jobs) await encode(job);
    // Reduce only the largest remaining candidate when the individual limits fit but the panel would not.
    while (jobs.reduce((sum, job) => sum + job.bytes, 0) > available) {
      const largest = jobs.filter(job => job.level < levels.length - 1).sort((a, b) => b.bytes - a.bytes)[0];
      if (!largest) throw new Error("모션 전체 용량이 5.6 MiB를 넘습니다. 원본 길이를 줄여 주세요.");
      await encode(largest);
    }
    if (JSON.stringify(snapshot()) !== JSON.stringify([root, originals])) {
      throw new Error("변환 중 파일이 변경되었습니다. 다시 시도해 주세요.");
    }
    const changes = new Map();
    const importedAt = new Date();
    const converted = jobs.map(({ slot, direct, previous, source, output, level, bytes }) => {
      for (const file of direct) {
        const staged = path.join(temp, file.name);
        fs.copyFileSync(file.file, staged);
        fs.utimesSync(staged, importedAt, importedAt);
        changes.set(file.file, null);
        changes.set(path.join(archive, file.name), staged);
      }
      if (previous) changes.set(previous.file, null);
      changes.set(path.join(targetDir, slot + ".webp"), output);
      const { size, fps } = levels[level];
      return { slot, sourceFile: path.relative(targetDir, source.file), beforeBytes: source.size,
        afterBytes: bytes, size, fps, aspectMode };
    });
    if (options.isPreset) stageConvertedManifest(targetDir, temp, converted, changes);
    commitFiles(targetDir, changes);
    return { converted, skipped };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
