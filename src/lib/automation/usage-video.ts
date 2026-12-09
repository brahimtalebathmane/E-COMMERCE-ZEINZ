/**
 * Section 12 (106): the product's usage video. WhatsApp refuses a video over
 * 16 MB, so an upload over it is refused before it starts, and the stored
 * object is measured again before it is saved on the product.
 */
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

const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const HEVC_FORMATS = new Set(["hvc1", "hev1", "dvh1", "dvhe"]);

/**
 * The sample formats of an MP4 / 3GP file (e.g. "avc1", "hvc1", "mp4a"), read from the
 * moov → trak → mdia → minf → stbl → stsd boxes. Empty when the file cannot be parsed.
 */
export function mp4SampleFormats(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourcc = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  const formats: string[] = [];
  const walk = (start: number, end: number, depth: number) => {
    let at = start;
    while (at + 8 <= end && depth < 8) {
      let size = view.getUint32(at);
      const type = fourcc(at + 4);
      let header = 8;
      if (size === 1) {
        if (at + 16 > end) return;
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (size < header || at + size > end) return;
      if (MP4_CONTAINERS.has(type)) {
        walk(at + header, at + size, depth + 1);
      } else if (type === "stsd" && at + header + 8 <= at + size) {
        const count = view.getUint32(at + header + 4);
        let entry = at + header + 8;
        for (let i = 0; i < count && entry + 8 <= at + size; i++) {
          const entrySize = view.getUint32(entry);
          formats.push(fourcc(entry + 4));
          if (entrySize < 8) break;
          entry += entrySize;
        }
      }
      at += size;
    }
  };
  walk(0, bytes.byteLength, 0);
  return formats;
}

/** null = acceptable codec, else the error in Arabic (HEVC video). */
export function checkUsageVideoCodec(bytes: Uint8Array): string | null {
  return mp4SampleFormats(bytes).some((f) => HEVC_FORMATS.has(f)) ? USAGE_VIDEO_HEVC_ERROR : null;
}

/** The storage path for a product's video; only paths of this shape are saved. */
export function usageVideoPath(productId: string, type: string, now = Date.now()): string {
  return `${USAGE_VIDEO_FOLDER}/${productId}/${now}.${type === "video/3gpp" ? "3gp" : "mp4"}`;
}

export function isUsageVideoPath(productId: string, path: string): boolean {
  return new RegExp(`^${USAGE_VIDEO_FOLDER}/${productId}/\\d+\\.(mp4|3gp)$`).test(path);
}
