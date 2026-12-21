"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 122: voice notes as OGG/OPUS mono — the only format WhatsApp shows as a
 * voice note (MediaRecorder gives webm in Chrome and mp4 in Safari). The
 * encoder (opus-recorder, WASM in a worker) loads on the first press only.
 *
 * 125: every start() is an "attempt"; a cancel during the permission prompt
 * invalidates it so the late getUserMedia result is released silently. Errors
 * carry a code so the composer can say why the microphone did not start.
 */

export const MAX_RECORD_SEC = 15 * 60;
export const MIN_RECORD_SEC = 1;
const ENCODER_PATH = "/vendor/opus-recorder/encoderWorker.min.js";
/** The scriptProcessor fallback waits on a Worker that never answers when its script fails to load. */
const RECORDER_LOAD_TIMEOUT_MS = 20_000;
const RESUME_TIMEOUT_MS = 1_500;
/** OpusHead + OpusTags pages only: nothing was encoded. */
const EMPTY_OGG_BYTES = 600;

type OpusRecorder = {
  start(): Promise<void>;
  stop(): Promise<void>;
  pause(flush?: boolean): Promise<void>;
  resume(): void;
  close?(): void;
  ondataavailable: (data: Uint8Array) => void;
  onstop: () => void;
};

type RecorderCtor = new (config: Record<string, unknown>) => OpusRecorder;

export type RecorderPhase = "idle" | "starting" | "recording" | "paused" | "stopped";
export type RecordedVoice = { blob: Blob; url: string; durationSec: number };
/** ok: a recording to send or preview · empty: stopped with no audio · cancelled: discarded on purpose. */
export type StopResult = { kind: "ok"; voice: RecordedVoice } | { kind: "empty" } | { kind: "cancelled" };

export type MicErrorCode = "denied" | "notfound" | "busy" | "loader" | "audio" | "unavailable";

export class MicError extends Error {
  readonly code: MicErrorCode;
  constructor(code: MicErrorCode, cause?: unknown) {
    super(code);
    this.name = "MicError";
    this.code = code;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export type VoiceSupport = { ok: true } | { ok: false; reason: "insecure" | "policy" | "unsupported" };

type PolicyDoc = Document & {
  permissionsPolicy?: { allowsFeature(feature: string): boolean };
  featurePolicy?: { allowsFeature(feature: string): boolean };
};

export function voiceRecordingSupport(): VoiceSupport {
  if (typeof window === "undefined") return { ok: false, reason: "unsupported" };
  if (!window.isSecureContext) return { ok: false, reason: "insecure" };
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext;
  if (!(typeof navigator.mediaDevices?.getUserMedia === "function" && Ctx && typeof WebAssembly === "object" && typeof Worker !== "undefined")) {
    return { ok: false, reason: "unsupported" };
  }
  // A page opened before the header fix keeps the old policy until it is reloaded.
  const policy = (document as PolicyDoc).permissionsPolicy ?? (document as PolicyDoc).featurePolicy;
  try {
    if (policy && !policy.allowsFeature("microphone")) return { ok: false, reason: "policy" };
  } catch {
    /* unknown feature name in this browser: let getUserMedia decide */
  }
  return { ok: true };
}

/** Kept for older imports; prefer voiceRecordingSupport(), which also says why. */
export function voiceRecordingSupported(): boolean {
  return voiceRecordingSupport().ok;
}

function micErrorCode(error: unknown): MicErrorCode {
  const name = (error as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return "notfound";
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "busy";
  return "unavailable";
}

function logMicError(step: string, error: unknown) {
  const e = error as { name?: string; message?: string } | null;
  console.error(`[voice] ${step}:`, e?.name ?? "Error", e?.message ?? String(error), error);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = window.setTimeout(() => reject(Object.assign(new Error(`timeout after ${ms}ms`), { name: "TimeoutError" })), ms);
    p.then(
      (v) => {
        window.clearTimeout(id);
        resolve(v);
      },
      (err) => {
        window.clearTimeout(id);
        reject(err);
      },
    );
  });
}

export function useVoiceRecorder(opts: { onMaxReached?: () => void; onInterrupted?: () => void } = {}) {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState<number[]>([]);
  const refs = useRef<{
    attempt: number;
    ctx: AudioContext | null;
    stream: MediaStream | null;
    rec: OpusRecorder | null;
    analyser: AnalyserNode | null;
    raf: number | null;
    startedAt: number;
    accumulated: number;
    resolveStop: ((v: StopResult) => void) | null;
    discard: boolean;
    recording: boolean;
  }>({ attempt: 0, ctx: null, stream: null, rec: null, analyser: null, raf: null, startedAt: 0, accumulated: 0, resolveStop: null, discard: false, recording: false });
  const onMaxRef = useRef(opts.onMaxReached);
  onMaxRef.current = opts.onMaxReached;
  const onInterruptedRef = useRef(opts.onInterrupted);
  onInterruptedRef.current = opts.onInterrupted;

  const seconds = useCallback(() => {
    const r = refs.current;
    return r.accumulated + (r.startedAt ? (performance.now() - r.startedAt) / 1000 : 0);
  }, []);

  const teardown = useCallback(() => {
    const r = refs.current;
    if (r.raf) cancelAnimationFrame(r.raf);
    r.raf = null;
    r.stream?.getTracks().forEach((tr) => {
      tr.onended = null;
      tr.stop();
    });
    r.stream = null;
    if (r.ctx) {
      r.ctx.onstatechange = null;
      void r.ctx.close().catch(() => undefined);
    }
    r.ctx = null;
    r.analyser = null;
    r.rec = null;
    r.startedAt = 0;
    r.recording = false;
  }, []);

  useEffect(() => {
    const r = refs.current;
    return () => {
      r.attempt += 1;
      teardown();
    };
  }, [teardown]);

  const tick = useCallback(() => {
    const r = refs.current;
    if (!r.analyser) return;
    const data = new Uint8Array(r.analyser.fftSize);
    r.analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i += 4) peak = Math.max(peak, Math.abs(data[i] - 128) / 128);
    setLevel((prev) => [...prev.slice(-39), Math.min(1, peak * 2.2)]);
    const s = seconds();
    setElapsed(s);
    if (s >= MAX_RECORD_SEC) {
      onMaxRef.current?.();
      return;
    }
    r.raf = requestAnimationFrame(() => window.setTimeout(tick, 80));
  }, [seconds]);

  /**
   * Starts recording. Must be called from the press handler: the AudioContext
   * is created (and resumed) before any await so iOS Safari lets it run.
   * Resolves true once recording, false when this attempt was cancelled
   * meanwhile (nothing to report). Rejects with a MicError.
   */
  const start = useCallback(async (): Promise<boolean> => {
    const r = refs.current;
    if (r.rec || r.ctx) return false;
    const id = ++r.attempt;
    const current = () => r.attempt === id;
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    let ctx: AudioContext;
    try {
      ctx = new Ctx(); // the encoder resamples to 48 kHz itself
    } catch (error) {
      logMicError("AudioContext", error);
      throw new MicError("audio", error);
    }
    void ctx.resume().catch(() => undefined); // still inside the gesture
    r.ctx = ctx;
    r.discard = false;
    setPhase("starting");
    setElapsed(0);
    setLevel([]);

    // Releases what this attempt holds once a cancel (or a newer attempt) took over.
    const abandon = (stream?: MediaStream) => {
      stream?.getTracks().forEach((tr) => tr.stop());
      if (r.ctx !== ctx) void ctx.close().catch(() => undefined);
      return false;
    };
    const fail = (code: MicErrorCode, error: unknown, step: string): never => {
      logMicError(step, error);
      teardown();
      setPhase("idle");
      throw new MicError(code, error);
    };

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (error) {
      if (!current()) return abandon();
      return fail(micErrorCode(error), error, "getUserMedia");
    }
    if (!current()) return abandon(stream);
    r.stream = stream;

    // The AudioContext must be running before the recorder starts (iPhone).
    if (ctx.state !== "running") {
      try {
        await withTimeout(ctx.resume(), RESUME_TIMEOUT_MS);
      } catch (error) {
        if (!current()) return abandon(stream);
        logMicError("AudioContext.resume", error);
      }
      if (!current()) return abandon(stream);
      if ((ctx.state as string) !== "running") return fail("audio", new Error(`AudioContext state ${ctx.state}`), "AudioContext");
    }

    let source: MediaStreamAudioSourceNode;
    try {
      source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      r.analyser = analyser;
    } catch (error) {
      return fail("unavailable", error, "audio graph");
    }

    let mod: { default: RecorderCtor };
    try {
      mod = (await import("opus-recorder")) as unknown as { default: RecorderCtor };
    } catch (error) {
      if (!current()) return abandon(stream);
      return fail("loader", error, "load opus-recorder");
    }
    if (!current()) return abandon(stream);

    let rec: OpusRecorder;
    const chunks: Uint8Array[] = [];
    try {
      rec = new mod.default({
        sourceNode: source,
        encoderPath: ENCODER_PATH,
        numberOfChannels: 1,
        encoderSampleRate: 48000,
        encoderBitRate: 32000,
        encoderApplication: 2048, // VOIP
        encoderComplexity: 5,
        streamPages: false,
        maxFramesPerPage: 40,
        monitorGain: 0,
        recordingGain: 1,
      });
    } catch (error) {
      return fail("loader", error, "create recorder");
    }
    rec.ondataavailable = (data) => chunks.push(data);
    rec.onstop = () => {
      const durationSec = seconds();
      const resolve = r.resolveStop;
      r.resolveStop = null;
      teardown();
      if (r.discard) {
        resolve?.({ kind: "cancelled" });
        return;
      }
      const bytes = chunks.reduce((n, c) => n + c.length, 0);
      if (bytes < EMPTY_OGG_BYTES) {
        console.error("[voice] empty recording:", bytes, "bytes,", durationSec.toFixed(1), "s");
        resolve?.({ kind: "empty" });
        return;
      }
      const blob = new Blob(chunks as BlobPart[], { type: "audio/ogg" });
      resolve?.({ kind: "ok", voice: { blob, url: URL.createObjectURL(blob), durationSec } });
    };
    r.rec = rec;
    try {
      await withTimeout(rec.start(), RECORDER_LOAD_TIMEOUT_MS);
    } catch (error) {
      if (!current()) return abandon(stream);
      return fail("loader", error, "start recorder (encoderWorker)");
    }
    if (!current()) return abandon(stream);

    // Microphone lost while recording (incoming call, unplugged, OS took it): keep what was recorded.
    const interrupted = () => {
      if (!current() || !r.recording) return;
      console.error("[voice] microphone interrupted:", ctx.state, stream.getAudioTracks()[0]?.readyState);
      onInterruptedRef.current?.();
    };
    stream.getAudioTracks().forEach((tr) => {
      tr.onended = interrupted;
    });
    ctx.onstatechange = () => {
      if ((ctx.state as string) === "interrupted") interrupted();
    };

    r.accumulated = 0;
    r.startedAt = performance.now();
    r.recording = true;
    setPhase("recording");
    tick();
    return true;
  }, [seconds, teardown, tick]);

  const pause = useCallback(async () => {
    const r = refs.current;
    if (!r.rec || !r.startedAt) return;
    await r.rec.pause();
    r.accumulated += (performance.now() - r.startedAt) / 1000;
    r.startedAt = 0;
    if (r.raf) cancelAnimationFrame(r.raf);
    r.raf = null;
    setPhase("paused");
  }, []);

  const resume = useCallback(() => {
    const r = refs.current;
    if (!r.rec || r.startedAt) return;
    r.rec.resume();
    r.startedAt = performance.now();
    setPhase("recording");
    tick();
  }, [tick]);

  /** Stops and returns the recording. Before recording began there is nothing to return: cancelled. */
  const stop = useCallback((): Promise<StopResult> => {
    const r = refs.current;
    if (!r.rec || !r.recording) return Promise.resolve({ kind: "cancelled" });
    const total = seconds();
    r.accumulated = total;
    r.startedAt = 0;
    r.recording = false;
    setElapsed(total);
    return new Promise((resolve) => {
      r.resolveStop = (v) => {
        setPhase(v.kind === "ok" ? "stopped" : "idle");
        resolve(v);
      };
      void r.rec?.stop().catch((error) => {
        logMicError("stop recorder", error);
        r.resolveStop = null;
        const discarded = r.discard;
        teardown();
        setPhase("idle");
        resolve(discarded ? { kind: "cancelled" } : { kind: "empty" });
      });
    });
  }, [seconds, teardown]);

  const cancel = useCallback(async () => {
    const r = refs.current;
    r.discard = true;
    const wasRecording = Boolean(r.rec && r.recording);
    r.attempt += 1; // a start() still waiting on the permission prompt gives up silently
    if (wasRecording) await stop();
    teardown();
    setPhase("idle");
    setElapsed(0);
    setLevel([]);
  }, [stop, teardown]);

  const reset = useCallback(() => {
    setPhase("idle");
    setElapsed(0);
    setLevel([]);
  }, []);

  return { phase, elapsed, level, start, pause, resume, stop, cancel, reset };
}
