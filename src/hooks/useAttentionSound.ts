"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_KEY = "admin-wa-attention-sound";

/**
 * A short two-tone alert generated with Web Audio (no audio file). Browsers
 * only allow sound after a user gesture, so it is switched on by a click and
 * the choice is remembered on this device.
 */
export function useAttentionSound() {
  const [enabled, setEnabled] = useState(false);
  const ctxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    try {
      setEnabled(window.localStorage.getItem(STORAGE_KEY) === "on");
    } catch {
      // storage unavailable: stays off
    }
  }, []);

  const ensureContext = useCallback((): AudioContext | null => {
    if (typeof window === "undefined") return null;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!ctxRef.current) ctxRef.current = new Ctor();
    if (ctxRef.current.state === "suspended") void ctxRef.current.resume();
    return ctxRef.current;
  }, []);

  const play = useCallback(() => {
    if (!enabled) return;
    const ctx = ensureContext();
    if (!ctx) return;
    const start = ctx.currentTime;
    [880, 1175].forEach((freq, i) => {
      const t = start + i * 0.18;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.17);
    });
  }, [enabled, ensureContext]);

  const toggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(STORAGE_KEY, next ? "on" : "off");
      } catch {
        // ignore
      }
      // The click itself is the gesture that unlocks audio.
      if (next) ensureContext();
      return next;
    });
  }, [ensureContext]);

  return { enabled, toggle, play };
}
