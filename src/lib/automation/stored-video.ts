/**
 * 146: the last step of a WhatsApp video upload, on the server (campaign video
 * and usage video). The stored file is downloaded (a failed download stops the
 * save), checked (H.264 8-bit 4:2:0, AAC or no sound, not fragmented) and, when
 * moov is after mdat, rewritten with moov first (no re-encoding) to a NEW path
 * as video/mp4, so no cache keeps the old bytes. The un-fixed upload is removed.
 */
import "server-only";
import { checkMp4ForWhatsApp, faststartMp4 } from "../../../supabase/functions/_shared/media/mp4";
import { USAGE_VIDEO_MAX_BYTES } from "./usage-video";

type Bucket = {
  download(path: string): Promise<{ data: Blob | null; error: { message: string } | null }>;
  upload(path: string, body: Uint8Array, opts: { contentType: string; upsert: boolean; cacheControl?: string }): Promise<{ error: { message: string } | null }>;
  remove(paths: string[]): Promise<unknown>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
};

export type StoredVideo =
  | { ok: true; path: string; url: string; bytes: number; changed: boolean; warnings: string[] }
  | { ok: false; error: string };

/** "<dir>/<ts>.mp4" → "<dir>/<now>-fs.mp4" */
export function fastStartPath(path: string, now = Date.now()): string {
  return `${path.slice(0, path.lastIndexOf("/"))}/${now}-fs.mp4`;
}

export async function finalizeStoredVideo(bucket: Bucket, path: string): Promise<StoredVideo> {
  const { data: blob, error: dlErr } = await bucket.download(path);
  if (dlErr || !blob) {
    return { ok: false, error: `تعذّر تنزيل الفيديو المرفوع للتحقق منه${dlErr?.message ? ` (${dlErr.message})` : ""}. أعد المحاولة.` };
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const refuse = async (error: string): Promise<StoredVideo> => {
    await bucket.remove([path]);
    return { ok: false, error };
  };
  if (bytes.byteLength === 0) return refuse("ملف فارغ.");
  if (bytes.byteLength > USAGE_VIDEO_MAX_BYTES) return refuse(`الفيديو ${(bytes.byteLength / 1024 / 1024).toFixed(1)} ميغابايت، والحد 16 ميغابايت.`);
  const check = checkMp4ForWhatsApp(bytes);
  if (!check.ok) return refuse(check.error);
  const fixed = faststartMp4(bytes);
  if (!fixed.ok) return refuse(fixed.error);
  if (!fixed.changed) {
    return { ok: true, path, url: bucket.getPublicUrl(path).data.publicUrl, bytes: bytes.byteLength, changed: false, warnings: check.warnings };
  }
  const newPath = fastStartPath(path);
  const { error: upErr } = await bucket.upload(newPath, fixed.bytes, { contentType: "video/mp4", upsert: false, cacheControl: "31536000" });
  if (upErr) return { ok: false, error: `تعذّر حفظ نسخة الفيديو المصلحة: ${upErr.message}` };
  await bucket.remove([path]);
  return { ok: true, path: newPath, url: bucket.getPublicUrl(newPath).data.publicUrl, bytes: fixed.bytes.byteLength, changed: true, warnings: check.warnings };
}
