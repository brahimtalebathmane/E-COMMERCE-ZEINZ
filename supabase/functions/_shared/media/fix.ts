/**
 * 146: wa-send action "media_fix" — one stored video checked for WhatsApp, and,
 * with apply, a Fast Start copy (moov first, no re-encoding) saved next to it
 * under a new name (the original is kept; a new URL also skips every cache).
 * Only files in our public-assets bucket. Runtime-neutral (fetch + an upload fn).
 */
import { checkMp4ForWhatsApp, describeMp4, faststartMp4, inspectMp4 } from "./mp4.ts";

export const MEDIA_BUCKET_PUBLIC = "public-assets";
const MAX_FIX_BYTES = 200 * 1024 * 1024;

export type MediaFixDeps = {
  supabaseUrl: string;
  fetch?: typeof fetch;
  upload: (path: string, bytes: Uint8Array, contentType: string) => Promise<void>;
  now?: () => number;
};

export type MediaFixResult = {
  url: string;
  path: string;
  bytes: number;
  description: string | null;
  moovFirst: boolean | null;
  fragmented: boolean | null;
  profile: string | null;
  bFrames: boolean | null;
  audio: string | null;
  warnings: string[];
  error: string | null;
  needsFix: boolean;
  newUrl: string | null;
  newPath: string | null;
  newBytes: number | null;
};

export function storagePathOf(url: string, supabaseUrl: string): string | null {
  const base = `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${MEDIA_BUCKET_PUBLIC}/`;
  if (!url.startsWith(base)) return null;
  const path = decodeURIComponent(url.slice(base.length).split("?")[0]);
  if (!/^(campaign-videos|usage-videos)\/[A-Za-z0-9._\/-]+\.(mp4|3gp)$/i.test(path) || path.includes("..")) return null;
  return path;
}

export function publicUrlOf(path: string, supabaseUrl: string): string {
  return `${supabaseUrl.replace(/\/+$/, "")}/storage/v1/object/public/${MEDIA_BUCKET_PUBLIC}/${path}`;
}

/** usage-videos/<id>/<ts>.mp4 → usage-videos/<id>/<now>-fs.mp4 */
export function fixedPathOf(path: string, now: number): string {
  const dir = path.slice(0, path.lastIndexOf("/"));
  return `${dir}/${now}-fs.mp4`;
}

export async function mediaFix(url: string, apply: boolean, deps: MediaFixDeps): Promise<MediaFixResult> {
  const path = storagePathOf(url, deps.supabaseUrl);
  if (!path) throw new Error("url is not a campaign / usage video in public-assets");
  const res = await (deps.fetch ?? fetch)(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_FIX_BYTES) throw new Error("file too large");
  const out: MediaFixResult = {
    url, path, bytes: bytes.byteLength, description: null, moovFirst: null, fragmented: null, profile: null, bFrames: null, audio: null,
    warnings: [], error: null, needsFix: false, newUrl: null, newPath: null, newBytes: null,
  };
  const info = inspectMp4(bytes);
  if (!info.ok) {
    out.error = info.error;
    return out;
  }
  out.description = describeMp4(info);
  out.moovFirst = info.moovFirst;
  out.fragmented = info.fragmented;
  const v = info.tracks.find((t) => t.kind === "video");
  const a = info.tracks.find((t) => t.kind === "audio");
  out.profile = v ? `${v.format} ${v.profile ?? ""} ${v.level ?? ""}`.trim() : null;
  out.bFrames = v?.bFrames ?? null;
  out.audio = a ? `${a.audioCodec ?? a.format} ${a.sampleRate ?? ""}Hz ${a.channels ?? ""}ch` : "none";
  const check = checkMp4ForWhatsApp(bytes);
  if (!check.ok) out.error = check.error;
  else out.warnings = check.warnings;
  out.needsFix = !info.moovFirst && !info.fragmented;
  if (!out.needsFix || !apply) return out;
  const fixed = faststartMp4(bytes);
  if (!fixed.ok) {
    out.error = fixed.error;
    return out;
  }
  const verify = inspectMp4(fixed.bytes);
  if (!verify.ok || !verify.moovFirst) throw new Error("faststart verification failed");
  const newPath = fixedPathOf(path, (deps.now ?? Date.now)());
  await deps.upload(newPath, fixed.bytes, "video/mp4");
  out.newPath = newPath;
  out.newUrl = publicUrlOf(newPath, deps.supabaseUrl);
  out.newBytes = fixed.bytes.byteLength;
  return out;
}
