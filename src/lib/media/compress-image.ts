/**
 * 146: campaign header images as compressed JPEG (target under 300 KB), and a
 * still taken from the campaign video. Browser only (canvas).
 */
export const CAMPAIGN_IMAGE_TARGET_BYTES = 300 * 1024;
const MAX_SIDE = 1280;

function canvasFor(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("المتصفح لا يدعم الرسم (canvas).");
  return { canvas, ctx };
}

function toJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("تعذّر تحويل الصورة إلى JPEG."))), "image/jpeg", quality),
  );
}

/** Draws the source at most MAX_SIDE on its long side, then lowers quality / size until ≤ target. */
async function encode(source: CanvasImageSource, width: number, height: number, name: string, targetBytes: number): Promise<File> {
  let scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  for (let round = 0; round < 4; round += 1) {
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const { canvas, ctx } = canvasFor(w, h);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, w, h);
    for (const q of [0.85, 0.75, 0.65, 0.55, 0.45]) {
      const blob = await toJpeg(canvas, q);
      if (blob.size <= targetBytes || (round === 3 && q === 0.45)) {
        return new File([blob], `${name.replace(/\.[^.]+$/, "") || "image"}.jpg`, { type: "image/jpeg" });
      }
    }
    scale *= 0.8;
  }
  throw new Error("تعذّر ضغط الصورة.");
}

export async function compressImageToJpeg(file: File, targetBytes = CAMPAIGN_IMAGE_TARGET_BYTES): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    return await encode(bitmap, bitmap.width, bitmap.height, file.name, targetBytes);
  } finally {
    bitmap.close();
  }
}

/** A still from the video (at 1 s, or 10 % of a shorter video), as a compressed JPEG. */
export async function snapshotFromVideo(source: File | string, targetBytes = CAMPAIGN_IMAGE_TARGET_BYTES): Promise<File> {
  const url = typeof source === "string" ? source : URL.createObjectURL(source);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  if (typeof source === "string") video.crossOrigin = "anonymous";
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("تعذّر فتح الفيديو لأخذ لقطة."));
      video.src = url;
    });
    const at = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(1, video.duration * 0.1) : 0;
    await new Promise<void>((resolve, reject) => {
      video.onseeked = () => resolve();
      video.onerror = () => reject(new Error("تعذّر قراءة الإطار من الفيديو."));
      video.currentTime = at;
    });
    if (!video.videoWidth || !video.videoHeight) throw new Error("الفيديو بلا صورة قابلة للالتقاط.");
    return await encode(video, video.videoWidth, video.videoHeight, "video-frame", targetBytes);
  } finally {
    if (typeof source !== "string") URL.revokeObjectURL(url);
    video.removeAttribute("src");
    video.load();
  }
}
