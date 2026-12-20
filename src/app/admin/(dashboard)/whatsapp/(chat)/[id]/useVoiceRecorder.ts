"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 122: voice notes as OGG/OPUS mono — the only format WhatsApp shows as a
 * voice note (MediaRecorder gives webm in Chrome and mp4 in Safari). The
 * encoder (opus-recorder, WASM in a worker) loads on the first press only.
 */

export const MAX_RECORD_SEC = 15 * 60;
export const MIN_RECORD_SEC = 1;
const ENCODER_PATH = "/vendor/opus-recorder/encoderWorker.min.js";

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

export function voiceRecordingSupported(): boolean {
  if (typeof window === "undefined") return false;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext;
  return Boolean(
    window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === "function" && Ctx && typeof WebAssembly === "object" && typeof Worker !== "undefined",
  );
}

export function useVoiceRecorder(opts: { onMaxReached?: () => void } = {}) {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState<number[]>([]);
  const refs = useRef<{
    ctx: AudioContext | null;
    stream: MediaStream | null;
    rec: OpusRecorder | null;
    analyser: AnalyserNode | null;
    raf: number | null;
    startedAt: number;
    accumulated: number;
    resolveStop: ((v: RecordedVoice | null) => void) | null;
    discard: boolean;
  }>({ ctx: null, stream: null, rec: null, analyser: null, raf: null, startedAt: 0, accumulated: 0, resolveStop: null, discard: false });
  const onMaxRef = useRef(opts.onMaxReached);
  onMaxRef.current = opts.onMaxReached;

  const seconds = useCallback(() => {
    const r = refs.current;
    return r.accumulated + (r.startedAt ? (performance.now() - r.startedAt) / 1000 : 0);
  }, []);

  const teardown = useCallback(() => {
    const r = refs.current;
    if (r.raf) cancelAnimationFrame(r.raf);
    r.raf = null;
    r.stream?.getTracks().forEach((tr) => tr.stop());
    r.stream = null;
    void r.ctx?.close().catch(() => undefined);
    r.ctx = null;
    r.analyser = null;
    r.rec = null;
    r.startedAt = 0;
  }, []);

  useEffect(() => () => teardown(), [teardown]);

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
   * is created before any await so iOS Safari lets it run.
   * Rejects with "denied" (no permission) or "unavailable".
   */
  const start = useCallback(async () => {
    const r = refs.current;
    if (r.rec) return;
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx(); // the encoder resamples to 48 kHz itself
    r.ctx = ctx;
    r.discard = false;
    setPhase("starting");
    setElapsed(0);
    setLevel([]);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (error) {
      teardown();
      setPhase("idle");
      const name = (error as { name?: string })?.name ?? "";
      throw new Error(name === "NotAllowedError" || name === "SecurityError" ? "denied" : "unavailable");
    }
    try {
      r.stream = stream;
      if (ctx.state === "suspended") await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      r.analyser = analyser;
      const mod = (await import("opus-recorder")) as unknown as { default: RecorderCtor };
      const rec = new mod.default({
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
      const chunks: Uint8Array[] = [];
      rec.ondataavailable = (data) => chunks.push(data);
      rec.onstop = () => {
        const durationSec = seconds();
        const resolve = r.resolveStop;
        r.resolveStop = null;
        teardown();
        if (r.discard || !chunks.length) {
          resolve?.(null);
          return;
        }
        const blob = new Blob(chunks as BlobPart[], { type: "audio/ogg" });
        resolve?.({ blob, url: URL.createObjectURL(blob), durationSec });
      };
      r.rec = rec;
      await rec.start();
      r.accumulated = 0;
      r.startedAt = performance.now();
      setPhase("recording");
      tick();
    } catch {
      teardown();
      setPhase("idle");
      throw new Error("unavailable");
    }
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

  /** Stops and returns the recording (null when cancelled or empty). */
  const stop = useCallback((): Promise<RecordedVoice | null> => {
    const r = refs.current;
    if (!r.rec) return Promise.resolve(null);
    const total = seconds();
    r.accumulated = total;
    r.startedAt = 0;
    setElapsed(total);
    return new Promise((resolve) => {
      r.resolveStop = (v) => {
        setPhase(v ? "stopped" : "idle");
        resolve(v);
      };
      void r.rec?.stop().catch(() => {
        r.resolveStop = null;
        teardown();
        setPhase("idle");
        resolve(null);
      });
    });
  }, [seconds, teardown]);

  const cancel = useCallback(async () => {
    const r = refs.current;
    r.discard = true;
    if (r.rec) await stop();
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
