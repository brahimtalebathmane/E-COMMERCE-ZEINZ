/**
 * MP4 / 3GP structure for WhatsApp videos, with no dependency (runs in Deno and
 * in Node / the browser). Used by the Next.js upload actions (src/lib/automation/
 * usage-video.ts re-exports it) and by wa-send's media actions.
 *
 *   inspectMp4(bytes)   the top-level box order (moov before / after mdat,
 *                       fragmented or not) and, per track, the codec: H.264
 *                       profile / level / bit depth / chroma, B-frames (ctts),
 *                       audio codec (AAC object type), size, duration.
 *   checkMp4ForWhatsApp WhatsApp-safe: H.264 8-bit 4:2:0, AAC audio or none,
 *                       not fragmented. Errors and warnings in Arabic.
 *   faststartMp4(bytes) moov moved in front of mdat, every stco / co64 chunk
 *                       offset moved by where its data now sits (64-bit box
 *                       sizes supported). Unchanged when moov is already first.
 *                       No re-encoding.
 *
 * Why it matters: a phone that streams the file reads it from the start; with
 * moov at the end it has to download everything before it can play, and some
 * WhatsApp clients show the file as broken.
 */

export type Mp4Box = { type: string; start: number; size: number; header: number };

export type Mp4Track = {
  kind: "video" | "audio" | "other";
  handler: string;
  format: string;
  width?: number;
  height?: number;
  /** H.264 */
  profileIdc?: number;
  profile?: string;
  level?: number;
  bitDepth?: number;
  /** 0 = monochrome, 1 = 4:2:0, 2 = 4:2:2, 3 = 4:4:4 */
  chromaFormat?: number;
  /** a ctts box: frames shown in another order than decoded (B-frames). */
  bFrames?: boolean;
  /** audio */
  audioCodec?: string;
  audioObjectType?: number;
  sampleRate?: number;
  channels?: number;
  durationSec?: number;
  samples?: number;
};

export type Mp4Info = {
  ok: true;
  /** top-level box types, in file order */
  order: string[];
  moovFirst: boolean;
  fragmented: boolean;
  moovBytes: number;
  durationSec: number | null;
  tracks: Mp4Track[];
};

export type Mp4Error = { ok: false; error: string };

const BAD_FILE = "تعذّر قراءة ملف الفيديو (ليس MP4 سليماً). صدّره من جديد بصيغة MP4 ثم أعد الرفع.";

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

/** The boxes between start and end; null when a size does not fit (damaged file). */
export function readBoxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Mp4Box[] = [];
  let at = start;
  while (at < end) {
    if (at + 8 > end) return end - at < 8 && out.length > 0 && bytes.subarray(at, end).every((b) => b === 0) ? out : null;
    let size = view.getUint32(at);
    const type = fourcc(bytes, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return null;
      const big = view.getBigUint64(at + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return null;
    out.push({ type, start: at, size, header });
    at += size;
  }
  return out;
}

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex"]);

function child(bytes: Uint8Array, box: Mp4Box, type: string): Mp4Box | null {
  const kids = readBoxes(bytes, box.start + box.header, box.start + box.size);
  return kids?.find((k) => k.type === type) ?? null;
}

function path(bytes: Uint8Array, box: Mp4Box, types: string[]): Mp4Box | null {
  let cur: Mp4Box | null = box;
  for (const t of types) {
    if (!cur) return null;
    cur = child(bytes, cur, t);
  }
  return cur;
}

const PROFILE_NAMES: Record<number, string> = {
  66: "Baseline",
  77: "Main",
  88: "Extended",
  100: "High",
  110: "High 10",
  122: "High 4:2:2",
  244: "High 4:4:4",
};
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** Exp-Golomb reader over an SPS (emulation-prevention bytes removed). */
class Bits {
  private pos = 0;
  constructor(private readonly data: Uint8Array) {}
  bit(): number {
    const byte = this.data[this.pos >> 3];
    if (byte === undefined) throw new Error("end of SPS");
    const b = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return b;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = (v << 1) | this.bit();
    return v;
  }
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0) {
      zeros += 1;
      if (zeros > 31) throw new Error("bad ue");
    }
    return (1 << zeros) - 1 + this.bits(zeros);
  }
}

function unescapeNal(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < nal.length; i += 1) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return new Uint8Array(out);
}

/** profile / level / chroma format / bit depth from the avcC box. */
function readAvcC(bytes: Uint8Array, avcC: Mp4Box): Pick<Mp4Track, "profileIdc" | "profile" | "level" | "bitDepth" | "chromaFormat"> {
  const p = avcC.start + avcC.header;
  const end = avcC.start + avcC.size;
  if (p + 7 > end) return {};
  const profileIdc = bytes[p + 1];
  const level = bytes[p + 3] / 10;
  let chromaFormat = 1;
  let bitDepth = 8;
  const spsCount = bytes[p + 5] & 0x1f;
  if (spsCount > 0 && p + 8 <= end) {
    const spsLen = (bytes[p + 6] << 8) | bytes[p + 7];
    const sps = bytes.subarray(p + 8, Math.min(p + 8 + spsLen, end));
    if (HIGH_PROFILES.has(profileIdc) && sps.length > 4) {
      try {
        const r = new Bits(unescapeNal(sps.subarray(1))); // skip the NAL header byte
        r.bits(8); // profile_idc
        r.bits(8); // constraint flags
        r.bits(8); // level_idc
        r.ue(); // seq_parameter_set_id
        chromaFormat = r.ue();
        if (chromaFormat === 3) r.bit();
        bitDepth = r.ue() + 8;
      } catch {
        // keep the defaults: the profile alone still tells the story
      }
    }
  }
  return { profileIdc, profile: PROFILE_NAMES[profileIdc] ?? `profile ${profileIdc}`, level, bitDepth, chromaFormat };
}

/** AAC object type from mp4a → esds (DecoderConfigDescriptor + DecoderSpecificInfo). */
function readEsds(bytes: Uint8Array, esds: Mp4Box): { audioCodec: string; audioObjectType?: number } {
  const end = esds.start + esds.size;
  let at = esds.start + esds.header + 4; // full box version / flags
  const len = () => {
    let n = 0;
    for (let i = 0; i < 4 && at < end; i += 1) {
      const b = bytes[at++];
      n = (n << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return n;
  };
  let objectType = -1;
  let aot: number | undefined;
  while (at < end) {
    const tag = bytes[at++];
    const size = len();
    if (tag === 0x03) {
      const flags = bytes[at + 2];
      at += 3;
      if (flags & 0x80) at += 2;
      if (flags & 0x40) at += 1 + bytes[at];
      if (flags & 0x20) at += 2;
      continue; // descend into the ES descriptor
    }
    if (tag === 0x04) {
      objectType = bytes[at];
      at += 13;
      continue; // descend into the decoder config
    }
    if (tag === 0x05) {
      aot = bytes[at] >> 3;
      if (aot === 31 && at + 1 < end) aot = 32 + (((bytes[at] & 0x07) << 3) | (bytes[at + 1] >> 5));
      break;
    }
    at += size;
  }
  const aac = objectType === 0x40 || objectType === 0x66 || objectType === 0x67 || objectType === 0x68;
  return { audioCodec: aac ? "AAC" : objectType === 0x6b || objectType === 0x69 ? "MP3" : objectType >= 0 ? `0x${objectType.toString(16)}` : "unknown", audioObjectType: aac ? aot : undefined };
}

function readTrack(bytes: Uint8Array, trak: Mp4Box): Mp4Track {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdlr = path(bytes, trak, ["mdia", "hdlr"]);
  const handler = hdlr ? fourcc(bytes, hdlr.start + hdlr.header + 8) : "";
  const kind: Mp4Track["kind"] = handler === "vide" ? "video" : handler === "soun" ? "audio" : "other";
  const track: Mp4Track = { kind, handler, format: "" };

  const mdhd = path(bytes, trak, ["mdia", "mdhd"]);
  if (mdhd) {
    const p = mdhd.start + mdhd.header;
    const v = bytes[p];
    const timescale = v === 1 ? view.getUint32(p + 20) : view.getUint32(p + 12);
    const duration = v === 1 ? Number(view.getBigUint64(p + 24)) : view.getUint32(p + 16);
    if (timescale > 0) track.durationSec = Math.round((duration / timescale) * 100) / 100;
  }
  const tkhd = child(bytes, trak, "tkhd");
  if (tkhd && kind === "video") {
    const p = tkhd.start + tkhd.header;
    const off = bytes[p] === 1 ? 88 : 76;
    if (p + off + 8 <= tkhd.start + tkhd.size) {
      track.width = Math.round(view.getUint32(p + off) / 65536);
      track.height = Math.round(view.getUint32(p + off + 4) / 65536);
    }
  }
  const stbl = path(bytes, trak, ["mdia", "minf", "stbl"]);
  if (!stbl) return track;
  track.bFrames = child(bytes, stbl, "ctts") !== null;
  const stsz = child(bytes, stbl, "stsz");
  if (stsz) track.samples = view.getUint32(stsz.start + stsz.header + 8);
  const stsd = child(bytes, stbl, "stsd");
  if (!stsd) return track;
  const entry = stsd.start + stsd.header + 8;
  if (entry + 8 > stsd.start + stsd.size) return track;
  const entrySize = view.getUint32(entry);
  track.format = fourcc(bytes, entry + 4);
  const entryEnd = Math.min(entry + entrySize, stsd.start + stsd.size);
  if (kind === "video") {
    // VisualSampleEntry: 8-byte header + 78 bytes, then its child boxes (avcC …).
    const kids = readBoxes(bytes, entry + 86, entryEnd);
    const avcC = kids?.find((k) => k.type === "avcC");
    if (avcC) Object.assign(track, readAvcC(bytes, avcC));
    if (!track.width) {
      track.width = view.getUint16(entry + 32);
      track.height = view.getUint16(entry + 34);
    }
  } else if (kind === "audio") {
    // AudioSampleEntry (v0): 8-byte header + 28 bytes, then esds.
    track.channels = view.getUint16(entry + 24);
    track.sampleRate = view.getUint32(entry + 32) >>> 16;
    if (track.format === "mp4a") {
      const version = view.getUint16(entry + 16);
      const kidsAt = entry + 36 + (version === 1 ? 16 : version === 2 ? 36 : 0);
      const kids = readBoxes(bytes, kidsAt, entryEnd);
      const esds = kids?.find((k) => k.type === "esds");
      if (esds) Object.assign(track, readEsds(bytes, esds));
      else track.audioCodec = "unknown";
    } else {
      track.audioCodec = track.format;
    }
  }
  return track;
}

export function inspectMp4(bytes: Uint8Array): Mp4Info | Mp4Error {
  const top = readBoxes(bytes, 0, bytes.byteLength);
  if (!top || top.length === 0 || !top.some((b) => b.type === "ftyp")) return { ok: false, error: BAD_FILE };
  const order = top.map((b) => b.type);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) return { ok: false, error: "ملف الفيديو ناقص (لا يحتوي فهرس moov). صدّره من جديد ثم أعد الرفع." };
  const moovIndex = order.indexOf("moov");
  const mdatIndex = order.indexOf("mdat");
  const fragmented = order.includes("moof") || order.includes("mfra") || child(bytes, moov, "mvex") !== null;
  const kids = readBoxes(bytes, moov.start + moov.header, moov.start + moov.size);
  if (!kids) return { ok: false, error: BAD_FILE };
  const tracks = kids.filter((k) => k.type === "trak").map((t) => readTrack(bytes, t));
  let durationSec: number | null = null;
  const mvhd = kids.find((k) => k.type === "mvhd");
  if (mvhd) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const p = mvhd.start + mvhd.header;
    const v = bytes[p];
    const timescale = v === 1 ? view.getUint32(p + 20) : view.getUint32(p + 12);
    const duration = v === 1 ? Number(view.getBigUint64(p + 24)) : view.getUint32(p + 16);
    if (timescale > 0) durationSec = Math.round((duration / timescale) * 100) / 100;
  }
  return {
    ok: true,
    order,
    moovFirst: mdatIndex < 0 || moovIndex < mdatIndex,
    fragmented,
    moovBytes: moov.size,
    durationSec,
    tracks,
  };
}

export type Mp4Check = { ok: true; info: Mp4Info; warnings: string[]; highProfile: boolean } | Mp4Error;

/**
 * WhatsApp-safe: H.264 8-bit 4:2:0 video, AAC audio or no audio, not fragmented.
 * High profile is accepted with a warning (the browser converts it to Main).
 */
export function checkMp4ForWhatsApp(bytes: Uint8Array): Mp4Check {
  const info = inspectMp4(bytes);
  if (!info.ok) return info;
  if (info.fragmented) {
    return { ok: false, error: "الفيديو بصيغة MP4 مجزأة (fragmented) لا يعرضها واتساب جيداً. صدّره من جديد كملف MP4 عادي ثم أعد الرفع." };
  }
  const video = info.tracks.find((t) => t.kind === "video");
  if (!video) return { ok: false, error: "الملف لا يحتوي مسار فيديو." };
  if (["hvc1", "hev1", "dvh1", "dvhe"].includes(video.format)) {
    return { ok: false, error: "الفيديو بصيغة HEVC (H.265) وواتساب لا يقبلها. صدّره بصيغة H.264 MP4 ثم أعد الرفع." };
  }
  if (video.format !== "avc1" && video.format !== "avc3") {
    return { ok: false, error: `ترميز الفيديو (${video.format || "غير معروف"}) غير مدعوم في واتساب. صدّره بصيغة H.264 MP4 ثم أعد الرفع.` };
  }
  if ((video.bitDepth ?? 8) !== 8) {
    return { ok: false, error: `الفيديو بعمق ${video.bitDepth}-bit (HDR أو High 10)، وواتساب يحتاج 8-bit. صدّره بصيغة H.264 عادية (SDR) ثم أعد الرفع.` };
  }
  if ((video.chromaFormat ?? 1) !== 1) {
    return { ok: false, error: "ألوان الفيديو بصيغة 4:2:2 أو 4:4:4، وواتساب يحتاج yuv420. صدّره بإعدادات H.264 العادية ثم أعد الرفع." };
  }
  for (const audio of info.tracks.filter((t) => t.kind === "audio")) {
    if (audio.audioCodec !== "AAC") {
      return { ok: false, error: `صوت الفيديو بصيغة ${audio.audioCodec ?? audio.format} وواتساب يحتاج AAC. صدّره بصوت AAC ثم أعد الرفع.` };
    }
  }
  const warnings: string[] = [];
  const highProfile = (video.profileIdc ?? 0) >= 100;
  if (highProfile) warnings.push("الفيديو ببروفايل H.264 High: بعض الهواتف القديمة لا تعرضه. الأفضل تحويله إلى Main قبل الرفع.");
  if (video.bFrames) warnings.push("الفيديو فيه إطارات B (B-frames): يعمل غالباً، لكن الأضمن تصديره دونها.");
  return { ok: true, info, warnings, highProfile };
}

export type FaststartResult = { ok: true; bytes: Uint8Array; changed: boolean } | Mp4Error;

const TOO_BIG_FOR_STCO = "الملف كبير جداً لنقل فهرسه (تجاوز حد 4 غيغابايت). صدّره من جديد بخيار Fast Start.";

/**
 * moov in front of the first mdat (Fast Start), every chunk offset moved with its
 * data. The file is returned as is when moov is already first.
 */
export function faststartMp4(bytes: Uint8Array): FaststartResult {
  const top = readBoxes(bytes, 0, bytes.byteLength);
  if (!top || !top.some((b) => b.type === "ftyp")) return { ok: false, error: BAD_FILE };
  const moovIdx = top.findIndex((b) => b.type === "moov");
  const mdatIdx = top.findIndex((b) => b.type === "mdat");
  if (moovIdx < 0) return { ok: false, error: "ملف الفيديو ناقص (لا يحتوي فهرس moov). صدّره من جديد ثم أعد الرفع." };
  if (top.some((b) => b.type === "moof" || b.type === "mfra")) {
    return { ok: false, error: "الفيديو بصيغة MP4 مجزأة (fragmented) لا يمكن إصلاحها هنا. صدّره من جديد كملف MP4 عادي." };
  }
  if (mdatIdx < 0 || moovIdx < mdatIdx) return { ok: true, bytes, changed: false };

  // New order: everything before the first mdat, then moov, then the rest (without moov).
  const moov = top[moovIdx];
  const newOrder = [...top.slice(0, mdatIdx), moov, ...top.slice(mdatIdx).filter((b) => b !== moov)];
  const newStart = new Map<Mp4Box, number>();
  let pos = 0;
  for (const b of newOrder) {
    newStart.set(b, pos);
    pos += b.size;
  }
  const relocate = (offset: number): number | null => {
    for (const b of top) {
      if (offset >= b.start && offset < b.start + b.size) return offset - b.start + (newStart.get(b) as number);
    }
    return null;
  };

  const out = new Uint8Array(pos);
  for (const b of newOrder) out.set(bytes.subarray(b.start, b.start + b.size), newStart.get(b) as number);

  // Patch stco / co64 inside the moov copy.
  const moovAt = newStart.get(moov) as number;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const moovCopy: Mp4Box = { type: "moov", start: moovAt, size: moov.size, header: moov.header };
  let failure: string | null = null;
  const walk = (box: Mp4Box) => {
    const kids = readBoxes(out, box.start + box.header, box.start + box.size);
    if (!kids) {
      failure = BAD_FILE;
      return;
    }
    for (const k of kids) {
      if (failure) return;
      if (CONTAINERS.has(k.type)) walk(k);
      else if (k.type === "stco" || k.type === "co64") {
        const p = k.start + k.header;
        const count = view.getUint32(p + 4);
        const width = k.type === "stco" ? 4 : 8;
        if (p + 8 + count * width > k.start + k.size) {
          failure = BAD_FILE;
          return;
        }
        for (let i = 0; i < count; i += 1) {
          const at = p + 8 + i * width;
          const old = k.type === "stco" ? view.getUint32(at) : Number(view.getBigUint64(at));
          const moved = relocate(old);
          if (moved === null) {
            failure = BAD_FILE;
            return;
          }
          if (k.type === "stco") {
            if (moved > 0xffffffff) {
              failure = TOO_BIG_FOR_STCO;
              return;
            }
            view.setUint32(at, moved);
          } else {
            view.setBigUint64(at, BigInt(moved));
          }
        }
      }
    }
  };
  walk(moovCopy);
  if (failure) return { ok: false, error: failure };
  return { ok: true, bytes: out, changed: true };
}

/** One line for logs / reports: "moov after mdat · H.264 High 4.0 8-bit 4:2:0 · B-frames · AAC LC 44100 Hz 2ch · 1080×1920 · 32.5 s". */
export function describeMp4(info: Mp4Info): string {
  const parts = [info.moovFirst ? "moov قبل mdat" : "moov بعد mdat", info.fragmented ? "مجزأ" : ""];
  const v = info.tracks.find((t) => t.kind === "video");
  if (v) {
    parts.push(
      `${v.format === "avc1" || v.format === "avc3" ? "H.264" : v.format} ${v.profile ?? ""} ${v.level ?? ""} ${v.bitDepth ?? 8}-bit ${v.chromaFormat === 1 || v.chromaFormat === undefined ? "4:2:0" : `chroma ${v.chromaFormat}`}`.replace(/\s+/g, " ").trim(),
      v.bFrames ? "B-frames" : "دون B-frames",
      v.width && v.height ? `${v.width}×${v.height}` : "",
    );
  }
  const a = info.tracks.find((t) => t.kind === "audio");
  parts.push(a ? `${a.audioCodec ?? a.format}${a.audioObjectType === 2 ? " LC" : a.audioObjectType === 5 ? " HE" : ""} ${a.sampleRate ?? ""} Hz ${a.channels ?? ""}ch`.replace(/\s+/g, " ") : "دون صوت");
  if (info.durationSec) parts.push(`${info.durationSec} ث`);
  return parts.filter(Boolean).join(" · ");
}
