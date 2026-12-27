import fs from "node:fs";
import { createHash } from "node:crypto";

export const maxPreview = 256 * 1024;
const types = { png: "png", jpg: "jpeg", webp: "webp" };

// Inspect chunk boundaries. Compressed pixels can contain arbitrary byte sequences.
function staticPng(data) {
  if (data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
  let pixels = false;
  for (let i = 8; i + 12 <= data.length;) {
    const size = data.readUInt32BE(i);
    const type = data.toString("latin1", i + 4, i + 8);
    if (i === 8 && (type !== "IHDR" || size !== 13)) return false;
    if (["acTL", "fcTL", "fdAT"].includes(type)) return false;
    if (type === "IDAT" && size) pixels = true;
    i += size + 12;
    if (type === "IEND") return pixels && !size && i === data.length;
  }
  return false;
}

function staticWebp(data) {
  if (data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WEBP"
    || data.readUInt32LE(4) + 8 !== data.length) return false;
  let images = 0;
  for (let i = 12; i < data.length;) {
    if (i + 8 > data.length) return false;
    const type = data.toString("latin1", i, i + 4);
    const size = data.readUInt32LE(i + 4);
    if (type === "ANIM" || type === "ANMF" || i + 8 + size > data.length) return false;
    if (type === "VP8X" && (size !== 10 || (data[i + 8] & 2))) return false;
    if (type === "VP8 " || type === "VP8L") {
      if (size < 5) return false;
      images++;
    }
    i += 8 + size + (size & 1);
  }
  return images === 1;
}

function staticJpeg(data) {
  if (data[0] !== 255 || data[1] !== 216 || data.at(-2) !== 255 || data.at(-1) !== 217) return false;
  let frame = false;
  for (let i = 2; i + 4 < data.length;) {
    if (data[i++] !== 255) return false;
    while (data[i] === 255) i++;
    if (i + 3 > data.length) return false;
    const type = data[i++];
    const size = data.readUInt16BE(i);
    if (size < 2 || i + size > data.length) return false;
    if (type >= 0xc0 && type <= 0xc3) frame = true;
    if (type === 0xda) return frame && i + size < data.length - 2;
    i += size;
  }
  return false;
}

function validate(data, ext) {
  if (!data.length || data.length > maxPreview) throw new Error("사진은 256 KiB 이하여야 합니다.");
  if (!({ png: staticPng, jpg: staticJpeg, webp: staticWebp })[ext](data)) {
    throw new Error("정지된 PNG, JPEG, WebP 사진만 저장할 수 있습니다.");
  }
  return { data, file: "preview." + ext, hash: createHash("sha256").update(data).digest("hex"),
    uri: "data:image/" + types[ext] + ";base64," + data.toString("base64") };
}

export function decodePreview(url) {
  if (url.length > 32 + 4 * Math.ceil(maxPreview / 3)) throw new Error("사진은 256 KiB 이하여야 합니다.");
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url);
  if (!match) throw new Error("지원하지 않는 사진 형식입니다.");
  const data = Buffer.from(match[2], "base64");
  if (data.toString("base64") !== match[2]) throw new Error("사진을 읽을 수 없습니다.");
  return validate(data, match[1] === "jpeg" ? "jpg" : match[1]);
}

export function readPreview(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxPreview) return;
  try {
    return validate(fs.readFileSync(file), file.split(".").at(-1));
  } catch {
    // An externally edited preview must never make an animated thumbnail reach the panel.
    return undefined;
  }
}
