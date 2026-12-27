// A fresh, paused video starts at time zero. drawImage uses the default
// (first) frame of an animated image, independent of portrait playback.
export async function thumbnail(uri, video = false) {
  if (!uri) throw new Error("사진을 선택해 주세요.");
  const media = document.createElement(video ? "video" : "img");
  if (video) {
    media.preload = "auto";
    media.muted = media.playsInline = true;
  }
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error("사진을 읽지 못했습니다."));
      timeout = setTimeout(fail, 8000);
      media[video ? "onloadeddata" : "onload"] = resolve;
      media.onerror = fail;
      media.src = uri;
    });
    const w = video ? media.videoWidth : media.naturalWidth;
    const h = video ? media.videoHeight : media.naturalHeight;
    const side = Math.min(w, h);
    if (!side) throw new Error("빈 이미지입니다.");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 192;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(media, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 192, 192);
    const webp = canvas.toDataURL("image/webp", 0.88);
    return webp.startsWith("data:image/webp;base64,") ? webp : canvas.toDataURL("image/png");
  } finally {
    clearTimeout(timeout);
    media.removeAttribute("src");
    if (video) media.load();
  }
}

export async function fileThumbnail(file) {
  const video = file.type?.startsWith("video/") || /\.(mp4|webm)$/i.test(file.name);
  if (typeof URL.createObjectURL === "function" && file instanceof Blob) {
    const url = URL.createObjectURL(file);
    try { return await thumbnail(url, video); }
    finally { URL.revokeObjectURL(url); }
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(thumbnail(reader.result, video));
    reader.onerror = () => reject(new Error("선택한 사진을 읽지 못했습니다."));
    reader.readAsDataURL(file);
  });
}

export const selectedPhoto = fileThumbnail;
