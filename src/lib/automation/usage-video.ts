/**
 * Section 12 (106): the product's usage video. WhatsApp refuses a video over
 * 16 MB, so an upload over it is refused before it starts, and the stored
 * object is measured again before it is saved on the product.
 * 146: the browser compresses first (src/lib/media/compress-video.ts); the
 * server checks the codec and moves moov in front (Fast Start) before saving.
 */
import { checkMp4ForWhatsApp } from "../../../supabase/functions/_shared/media/mp4";

export { checkMp4ForWhatsApp, describeMp4, faststartMp4, inspectMp4 } from "../../../supabase/functions/_shared/media/mp4";
export type { Mp4Info, Mp4Track } from "../../../supabase/functions/_shared/media/mp4";

export const USAGE_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
export const USAGE_VIDEO_TYPES = ["video/mp4", "video/3gpp"] as const;
export const USAGE_VIDEO_FOLDER = "usage-videos";

/** null = acceptable, else the error in Arabic. */
export function checkUsageVideoFile(file: { size: number; type: string }): string | null {
  if (!(USAGE_VIDEO_TYPES as readonly string[]).includes(file.type)) return "الفيديو يجب أن يكون MP4 (أو 3GP) حتى يقبله واتساب.";
  if (!Number.isFinite(file.size) || file.size <= 0) return "ملف فارغ.";
  if (file.size > USAGE_VIDEO_MAX_BYTES) return `الفيديو أكبر من 16 ميغابايت (${(file.size / 1024 / 1024).toFixed(1)} ميغابايت): واتساب لا يقبله. صغّر حجمه ثم أعد الرفع.`;
  return null;
}

/** WhatsApp refuses HEVC (error 131053, videoCodec=hevc): only H.264 MP4 is delivered. */
export const USAGE_VIDEO_HEVC_ERROR = "الفيديو بصيغة HEVC؛ صدّره بصيغة H.264 MP4 ثم أعد الرفع (واتساب يرفض HEVC).";

/**
 * 146: null = acceptable, else the error in Arabic with the reason and the fix.
 * H.264 8-bit 4:2:0 with AAC or no sound, not fragmented (stsd + avcC + esds).
 */
export function checkUsageVideoCodec(bytes: Uint8Array): string | null {
  const r = checkMp4ForWhatsApp(bytes);
  return r.ok ? null : r.error;
}

/** The storage path for a product's video; only paths of this shape are saved. */
export function usageVideoPath(productId: string, type: string, now = Date.now()): string {
  return `${USAGE_VIDEO_FOLDER}/${productId}/${now}.${type === "video/3gpp" ? "3gp" : "mp4"}`;
}

export function isUsageVideoPath(productId: string, path: string): boolean {
  return new RegExp(`^${USAGE_VIDEO_FOLDER}/${productId}/\\d+(-fs)?\\.(mp4|3gp)$`).test(path);
}
