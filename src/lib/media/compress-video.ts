/**
 * 146: WhatsApp video compression in the browser, before the upload (WebCodecs
 * through mediabunny, loaded only when a video is picked).
 *
 * Output: MP4 with moov first, H.264 Main (Baseline when Main has no encoder),
 * no B-frames, width ≤ 720 (aspect kept, even sizes), ≤ 30 fps, AAC 96 kbps.
 * The video bitrate comes from the duration so the file lands near the target
 * (3 MB campaign video, 8 MB usage video), never under 700 kbps for the picture.
 *
 * The result is checked with the same MP4 reader as the server. Anything that
 * would drop the sound or cannot be encoded returns { ok: false } and the caller
 * decides (upload the original with a warning when it is valid and ≤ 16 MB).
 */
import { checkMp4ForWhatsApp, inspectMp4 } from "../../../supabase/functions/_shared/media/mp4";

export const VIDEO_SOURCE_MAX_BYTES = 200 * 1024 * 1024;
export const WHATSAPP_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
export const CAMPAIGN_VIDEO_TARGET_BYTES = 3 * 1024 * 1024;
export const USAGE_VIDEO_TARGET_BYTES = 8 * 1024 * 1024;

const MAX_WIDTH = 720;
const MAX_FPS = 30;
const AUDIO_BITRATE = 96_000;
const MIN_VIDEO_BITRATE = 700_000;
const MAX_VIDEO_BITRATE = 2_500_000;

export type CompressResult =
  | { ok: true; file: File; before: number; after: number; width: number; height: number; profile: string; warnings: string[] }
  | { ok: false; unsupported: boolean; error: string };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** H.264 level for the frame size (macroblocks per frame), 30 fps. */
function avcLevel(width: number, height: number): number {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  if (mbs <= 1620) return 0x1e; // 3.0
  if (mbs <= 3600) return 0x1f; // 3.1
  if (mbs <= 5120) return 0x20; // 3.2
  return 0x28; // 4.0
}

/** Bits per second for the picture so picture + sound ≈ 95 % of the target. */
export function videoBitrateFor(durationSec: number, targetBytes: number): number {
  const total = (targetBytes * 8 * 0.95) / Math.max(durationSec, 1);
  return Math.round(Math.min(MAX_VIDEO_BITRATE, Math.max(MIN_VIDEO_BITRATE, total - AUDIO_BITRATE)));
}

export function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} ميغابايت`;
}

export async function compressVideoForWhatsApp(
  file: File,
  opts: { targetBytes: number; onProgress?: (fraction: number) => void },
): Promise<CompressResult> {
  if (typeof window === "undefined" || typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined") {
    return { ok: false, unsupported: true, error: "المتصفح لا يدعم ضغط الفيديو (WebCodecs)." };
  }
  let mb: typeof import("mediabunny");
  try {
    mb = await import("mediabunny");
  } catch {
    return { ok: false, unsupported: true, error: "تعذّر تحميل أداة الضغط." };
  }
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) return { ok: false, unsupported: false, error: "الملف لا يحتوي مسار فيديو." };
    if (!(await video.canDecode())) return { ok: false, unsupported: true, error: "المتصفح لا يستطيع قراءة ترميز هذا الفيديو." };
    const audio = await input.getPrimaryAudioTrack();
    if (audio && !(await audio.canDecode())) return { ok: false, unsupported: true, error: "المتصفح لا يستطيع قراءة صوت هذا الفيديو، ولن نحذف الصوت." };

    const duration = await input.computeDuration();
    const dw = await video.getDisplayWidth();
    const dh = await video.getDisplayHeight();
    const width = even(Math.min(MAX_WIDTH, dw));
    const height = even((dh * width) / dw);
    const stats = await video.computePacketStats(120).catch(() => null);
    const fps = Math.min(MAX_FPS, stats?.averagePacketRate && Number.isFinite(stats.averagePacketRate) ? Math.round(stats.averagePacketRate) : MAX_FPS) || MAX_FPS;
    const bitrate = videoBitrateFor(duration, opts.targetBytes);
    const level = avcLevel(width, height).toString(16).padStart(2, "0");

    // Main first, Baseline when the browser has no Main encoder. Neither has B-frames in WebCodecs.
    const candidates = [
      { codec: `avc1.4d40${level}`, profile: "Main" },
      { codec: `avc1.42e0${level}`, profile: "Baseline" },
    ];
    let chosen: (typeof candidates)[number] | null = null;
    for (const c of candidates) {
      if (await mb.canEncodeVideo("avc", { width, height, bitrate, frameRate: fps, fullCodecString: c.codec })) {
        chosen = c;
        break;
      }
    }
    if (!chosen) return { ok: false, unsupported: true, error: "المتصفح لا يستطيع ترميز H.264 Main أو Baseline." };
    if (audio && !(await mb.canEncodeAudio("aac", { bitrate: AUDIO_BITRATE, numberOfChannels: Math.min(2, await audio.getNumberOfChannels()), sampleRate: await audio.getSampleRate() }))) {
      return { ok: false, unsupported: true, error: "المتصفح لا يستطيع ترميز الصوت بصيغة AAC، ولن نحذف الصوت." };
    }

    const target = new mb.BufferTarget();
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }), target });
    const videoSource = new mb.VideoSampleSource({
      codec: "avc",
      bitrate,
      fullCodecString: chosen.codec,
      keyFrameInterval: 2,
      latencyMode: "quality",
      transform: { width, height, fit: "fill", frameRate: fps },
    });
    output.addVideoTrack(videoSource, { frameRate: fps });
    const audioSource = audio
      ? new mb.AudioSampleSource({ codec: "aac", bitrate: AUDIO_BITRATE, transform: { numberOfChannels: Math.min(2, await audio.getNumberOfChannels()) } })
      : null;
    if (audioSource) output.addAudioTrack(audioSource);
    await output.start();

    const start = await video.getFirstTimestamp();
    const pumpVideo = async () => {
      for await (const sample of new mb.VideoSampleSink(video).samples()) {
        try {
          await videoSource.add(sample);
        } finally {
          sample.close();
        }
        if (duration > 0) opts.onProgress?.(Math.min(0.99, (sample.timestamp - start) / duration));
      }
      videoSource.close();
    };
    const pumpAudio = async () => {
      if (!audio || !audioSource) return;
      for await (const sample of new mb.AudioSampleSink(audio).samples()) {
        try {
          await audioSource.add(sample);
        } finally {
          sample.close();
        }
      }
      audioSource.close();
    };
    await Promise.all([pumpVideo(), pumpAudio()]);
    await output.finalize();
    const buffer = target.buffer;
    if (!buffer) return { ok: false, unsupported: false, error: "فشل الضغط (ملف فارغ)." };
    const bytes = new Uint8Array(buffer);

    // Same reader as the server: moov first, H.264 8-bit 4:2:0, AAC, no B-frames.
    const check = checkMp4ForWhatsApp(bytes);
    if (!check.ok) return { ok: false, unsupported: false, error: check.error };
    const info = inspectMp4(bytes);
    const warnings = [...check.warnings];
    if (info.ok && !info.moovFirst) return { ok: false, unsupported: false, error: "فشل الضغط (moov ليس في البداية)." };
    if (audio && info.ok && !info.tracks.some((t) => t.kind === "audio")) {
      return { ok: false, unsupported: false, error: "فشل الضغط: خرج الفيديو دون صوت، ولن نرفعه هكذا." };
    }
    opts.onProgress?.(1);
    const name = file.name.replace(/\.[^.]+$/, "") || "video";
    return {
      ok: true,
      file: new File([bytes], `${name}-whatsapp.mp4`, { type: "video/mp4" }),
      before: file.size,
      after: bytes.byteLength,
      width,
      height,
      profile: chosen.profile,
      warnings,
    };
  } catch (error) {
    return { ok: false, unsupported: false, error: `فشل الضغط: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
  } finally {
    input.dispose?.();
  }
}

/**
 * Picks what to upload: the compressed file, or the original when the browser
 * cannot compress (valid MP4 ≤ 16 MB only, with a warning). Never drops sound.
 */
export async function prepareWhatsAppVideo(
  file: File,
  opts: { targetBytes: number; onProgress?: (fraction: number) => void },
): Promise<{ ok: true; file: File; note: string; warning: string | null } | { ok: false; error: string }> {
  if (file.size > VIDEO_SOURCE_MAX_BYTES) return { ok: false, error: "الملف أكبر من 200 ميغابايت." };
  const r = await compressVideoForWhatsApp(file, opts);
  if (r.ok) {
    if (r.after > WHATSAPP_VIDEO_MAX_BYTES) return { ok: false, error: `الفيديو بعد الضغط ${formatMb(r.after)}، والحد 16 ميغابايت. اختصر الفيديو ثم أعد المحاولة.` };
    return {
      ok: true,
      file: r.file,
      note: `قبل الضغط ${formatMb(r.before)} ← بعده ${formatMb(r.after)} (${r.width}×${r.height}، H.264 ${r.profile}).`,
      warning: r.warnings.length ? r.warnings.join(" ") : null,
    };
  }
  // Fallback: the original, only when it is a valid WhatsApp MP4 under 16 MB.
  const why = r.error;
  if (file.size > WHATSAPP_VIDEO_MAX_BYTES) return { ok: false, error: `${why} والملف الأصلي ${formatMb(file.size)} أكبر من 16 ميغابايت، فلا يمكن رفعه كما هو.` };
  const check = checkMp4ForWhatsApp(new Uint8Array(await file.arrayBuffer()));
  if (!check.ok) return { ok: false, error: `${why} ${check.error}` };
  return {
    ok: true,
    file,
    note: `رُفع الملف الأصلي دون ضغط (${formatMb(file.size)}).`,
    warning: `تعذّر الضغط في هذا المتصفح: ${why} قد يظهر الفيديو مموهًا حتى يضغط العميل للتحميل. جرّب Chrome على الكمبيوتر للضغط.${check.warnings.length ? ` ${check.warnings.join(" ")}` : ""}`,
  };
}
