"use client";

import { adminAr as a } from "@/locales/admin-ar";
import type { MediaKind } from "./send-actions";

/**
 * 122: browser-side media handling for staff replies. Images are re-encoded to
 * JPEG (≤ 1600 px, quality 0.8) — this also turns iPhone HEIC photos into
 * something WhatsApp accepts. Videos are checked, never transcoded.
 */

const t = a.whatsappChat;
const MB = 1024 * 1024;
export const IMAGE_MAX_BYTES = 5 * MB;
export const VIDEO_MAX_BYTES = 16 * MB;
export const MAX_FILES = 10;
const IMAGE_MAX_SIDE = 1600;

export type PreparedFile = {
  key: string;
  kind: Exclude<MediaKind, "audio">;
  blob: Blob;
  mime: string;
  /** Object URL for previews (revoked by the owner). */
  url: string;
  width?: number;
  height?: number;
  caption: string;
};

export type PrepareResult = { ok: true; file: PreparedFile } | { ok: false; error: string };

async function decodeImage(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      // Fall back to <img> (Safari decodes HEIC there).
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function compressImage(file: File): Promise<PrepareResult> {
  let decoded;
  try {
    decoded = await decodeImage(file);
  } catch {
    return { ok: false, error: t.imageUnreadable };
  }
  try {
    const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(decoded.width, decoded.height));
    const w = Math.max(1, Math.round(decoded.width * scale));
    const h = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { ok: false, error: t.imageUnreadable };
    ctx.fillStyle = "#ffffff"; // transparent PNGs become white, not black
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(decoded.source, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
    if (!blob) return { ok: false, error: t.imageUnreadable };
    if (blob.size > IMAGE_MAX_BYTES) return { ok: false, error: t.imageTooBig };
    return {
      ok: true,
      file: { key: crypto.randomUUID(), kind: "image", blob, mime: "image/jpeg", url: URL.createObjectURL(blob), width: w, height: h, caption: "" },
    };
  } finally {
    decoded.close();
  }
}

function videoMime(file: File): string | null {
  const type = (file.type || "").toLowerCase();
  if (type === "video/mp4" || type === "video/3gpp") return type;
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  if (!type || type === "application/octet-stream") {
    if (ext === "mp4" || ext === "m4v") return "video/mp4";
    if (ext === "3gp") return "video/3gpp";
  }
  return null;
}

export async function prepareFile(file: File): Promise<PrepareResult> {
  const type = (file.type || "").toLowerCase();
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase() ?? "";
  if (type.startsWith("image/") || ["heic", "heif", "jpg", "jpeg", "png", "webp"].includes(ext)) return compressImage(file);
  if (type.startsWith("video/") || ["mp4", "3gp", "mov", "m4v", "webm", "mkv"].includes(ext)) {
    const mime = videoMime(file);
    if (!mime) return { ok: false, error: t.videoFormat };
    if (file.size > VIDEO_MAX_BYTES) return { ok: false, error: t.videoTooBig };
    return { ok: true, file: { key: crypto.randomUUID(), kind: "video", blob: file, mime, url: URL.createObjectURL(file), caption: "" } };
  }
  return { ok: false, error: t.fileType };
}

/** PUT to a Supabase signed upload URL with progress (0–1). Resolves on 2xx. */
export function uploadWithProgress(signedUrl: string, blob: Blob, mime: string, onProgress: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", signedUrl);
    xhr.setRequestHeader("Content-Type", mime);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.setRequestHeader("cache-control", "max-age=3600");
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (anon) xhr.setRequestHeader("apikey", anon);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`upload ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("upload network"));
    xhr.send(blob);
  });
}

/** Cached waveform peaks (0–1) per media key, computed once with Web Audio. */
const waveCache = new Map<string, number[]>();
let decodeChain: Promise<unknown> = Promise.resolve();

export function cachedWave(key: string): number[] | undefined {
  return waveCache.get(key);
}

/** Decodes one file at a time (weak phones) and keeps BARS peaks. Null when the browser cannot decode it. */
export function computeWave(key: string, url: string, bars: number): Promise<number[] | null> {
  const hit = waveCache.get(key);
  if (hit) return Promise.resolve(hit);
  const job = decodeChain.then(async () => {
    const again = waveCache.get(key);
    if (again) return again;
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      const ctx = new Ctx();
      try {
        const audio = await ctx.decodeAudioData(buf);
        const data = audio.getChannelData(0);
        const step = Math.max(1, Math.floor(data.length / bars));
        const peaks: number[] = [];
        for (let i = 0; i < bars; i++) {
          let max = 0;
          for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 16) max = Math.max(max, Math.abs(data[j]));
          peaks.push(max);
        }
        const top = Math.max(0.05, ...peaks);
        const out = peaks.map((p) => Math.max(0.08, p / top));
        waveCache.set(key, out);
        return out;
      } finally {
        void ctx.close().catch(() => undefined);
      }
    } catch {
      return null;
    }
  });
  decodeChain = job.catch(() => null);
  return job;
}

/** A fixed, natural-looking shape when the file cannot be decoded. */
export function staticWave(seed: string, bars: number): number[] {
  let h = 7;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return Array.from({ length: bars }, (_, i) => {
    h = (h * 1103515245 + 12345) >>> 0;
    const base = 0.3 + 0.5 * Math.abs(Math.sin(i / 3.1));
    return Math.min(1, Math.max(0.12, base * (0.55 + ((h >>> 16) % 100) / 220)));
  });
}
