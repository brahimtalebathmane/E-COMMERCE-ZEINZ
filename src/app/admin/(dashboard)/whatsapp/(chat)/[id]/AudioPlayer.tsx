"use client";

import { memo, useEffect, useRef, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { PauseIcon, PlayIcon } from "@/components/admin/AdminIcons";
import { formatDuration } from "@/lib/whatsapp-inbox/view";
import { cachedWave, computeWave, staticWave } from "./chat-media";

const t = a.whatsappChat;
const BARS = 36;
const SPEEDS = [1, 1.5, 2] as const;

/** Only one voice note plays at a time, as in WhatsApp. */
let current: HTMLAudioElement | null = null;

/**
 * WhatsApp-like voice note player: play/pause, a waveform that doubles as the
 * progress bar (tap or drag to seek), the duration and a 1× / 1.5× / 2× button.
 * Nothing is downloaded until play (preload="none"): the waveform is decoded
 * once per file (Web Audio) after the first play, a placeholder until then.
 */
export const AudioPlayer = memo(function AudioPlayer({
  src,
  waveKey,
  knownDuration,
  avatar,
}: {
  src: string;
  waveKey: string;
  knownDuration?: number | null;
  /** Shown beside incoming voice notes. */
  avatar?: React.ReactNode;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const barsRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number>(knownDuration && knownDuration > 0 ? knownDuration : 0);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [wave, setWave] = useState<number[]>(() => cachedWave(waveKey) ?? staticWave(waveKey, BARS));

  const [started, setStarted] = useState(false);

  // Real waveform after the first play (the file is being downloaded then anyway).
  useEffect(() => {
    if (!started || cachedWave(waveKey)) return;
    let cancelled = false;
    void computeWave(waveKey, src, BARS).then((peaks) => {
      if (!cancelled && peaks) setWave(peaks);
    });
    return () => {
      cancelled = true;
    };
  }, [started, waveKey, src]);

  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      if (audio && current === audio) current = null;
      audio?.pause();
    };
  }, []);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      if (current && current !== audio) current.pause();
      current = audio;
      audio.playbackRate = SPEEDS[speedIdx];
      setStarted(true);
      void audio.play().catch(() => setPlaying(false));
    } else {
      audio.pause();
    }
  };

  const cycleSpeed = () => {
    const next = (speedIdx + 1) % SPEEDS.length;
    setSpeedIdx(next);
    if (audioRef.current) audioRef.current.playbackRate = SPEEDS[next];
  };

  const seekFromPointer = (clientX: number) => {
    const audio = audioRef.current;
    const bars = barsRef.current;
    if (!audio || !bars || !duration) return;
    const rect = bars.getBoundingClientRect();
    // RTL: the waveform runs right → left like the text.
    const rtl = getComputedStyle(bars).direction === "rtl";
    let ratio = (clientX - rect.left) / rect.width;
    if (rtl) ratio = 1 - ratio;
    ratio = Math.min(1, Math.max(0, ratio));
    audio.currentTime = ratio * duration;
    setTime(audio.currentTime);
  };

  const progress = duration ? Math.min(1, time / duration) : 0;
  const shown = playing || time > 0 ? time : duration;

  return (
    <div ref={rootRef} className="flex w-[min(78vw,290px)] items-center gap-2 py-1">
      {avatar}
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? t.pause : t.play}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[var(--bubble-meta)] hover:bg-[var(--bubble-quote)]"
      >
        {playing ? <PauseIcon size={22} /> : <PlayIcon size={22} />}
      </button>
      <div className="min-w-0 flex-1">
        <div
          ref={barsRef}
          role="slider"
          tabIndex={0}
          aria-label={t.voiceNote}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(time)}
          className="flex h-8 cursor-pointer touch-none items-center gap-[2px]"
          onPointerDown={(e) => {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            seekFromPointer(e.clientX);
          }}
          onPointerMove={(e) => {
            if (e.buttons) seekFromPointer(e.clientX);
          }}
          onKeyDown={(e) => {
            const audio = audioRef.current;
            if (!audio || !duration) return;
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              const dir = (e.key === "ArrowLeft") === (getComputedStyle(e.currentTarget).direction === "rtl") ? 1 : -1;
              audio.currentTime = Math.min(duration, Math.max(0, audio.currentTime + dir * 5));
              setTime(audio.currentTime);
            }
          }}
        >
          {wave.map((h, i) => (
            <span
              key={i}
              className="w-[3px] flex-1 rounded-full"
              style={{
                height: `${Math.round(6 + h * 22)}px`,
                background: (i + 0.5) / wave.length <= progress ? "var(--chat-brand)" : "var(--bubble-meta)",
                opacity: (i + 0.5) / wave.length <= progress ? 1 : 0.45,
              }}
            />
          ))}
        </div>
        <div className="flex items-center justify-between text-[11px] text-[var(--bubble-meta)]">
          <span dir="ltr">{shown > 0 || playing ? formatDuration(shown) : "\u00a0"}</span>
        </div>
      </div>
      <button
        type="button"
        onClick={cycleSpeed}
        aria-label={t.speed}
        className="min-h-[28px] shrink-0 rounded-full bg-[var(--bubble-quote)] px-2 text-[12px] font-bold text-[var(--bubble-meta)]"
        dir="ltr"
      >
        {SPEEDS[speedIdx]}×
      </button>
      <audio
        ref={audioRef}
        src={src}
        preload="none"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={(e) => {
          setPlaying(false);
          e.currentTarget.currentTime = 0;
          setTime(0);
        }}
      />
    </div>
  );
});
