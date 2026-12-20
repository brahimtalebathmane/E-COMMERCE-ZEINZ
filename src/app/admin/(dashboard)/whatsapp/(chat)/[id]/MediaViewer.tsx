"use client";

import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { ArrowIcon, CloseIcon, DownloadIcon } from "@/components/admin/AdminIcons";

const t = a.whatsappChat;

export type ViewerItem = { id: string; type: "image" | "video"; url: string; caption: string | null };

/**
 * Full-screen viewer on black: swipe sideways between the chat's photos and
 * videos, pinch or double-tap to zoom, drag down to close, download button.
 */
export function MediaViewer({ items, index, onClose }: { items: ViewerItem[]; index: number; onClose: () => void }) {
  const [i, setI] = useState(index);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const gesture = useRef<{
    startX: number;
    startY: number;
    pinchDist: number;
    pinchScale: number;
    panStart: { x: number; y: number };
    mode: "none" | "swipe" | "pinch" | "pan";
    lastTap: number;
  }>({ startX: 0, startY: 0, pinchDist: 0, pinchScale: 1, panStart: { x: 0, y: 0 }, mode: "none", lastTap: 0 });
  const closeRef = useRef<HTMLButtonElement>(null);
  const item = items[i];

  const go = (delta: number) => {
    setI((v) => Math.min(items.length - 1, Math.max(0, v + delta)));
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      // RTL: the next item is on the left.
      if (e.key === "ArrowLeft") go(1);
      if (e.key === "ArrowRight") go(-1);
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!item || typeof document === "undefined") return null;

  const dist = (tl: React.TouchList) => Math.hypot(tl[0].clientX - tl[1].clientX, tl[0].clientY - tl[1].clientY);

  const onTouchStart = (e: React.TouchEvent) => {
    const g = gesture.current;
    if (e.touches.length === 2) {
      g.mode = "pinch";
      g.pinchDist = dist(e.touches);
      g.pinchScale = scale;
      return;
    }
    const p = e.touches[0];
    g.startX = p.clientX;
    g.startY = p.clientY;
    g.panStart = pan;
    g.mode = scale > 1 ? "pan" : "swipe";
    const now = Date.now();
    if (now - g.lastTap < 300 && item.type === "image") {
      setScale((s) => (s > 1 ? 1 : 2.5));
      setPan({ x: 0, y: 0 });
      g.mode = "none";
    }
    g.lastTap = now;
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const g = gesture.current;
    if (g.mode === "pinch" && e.touches.length === 2) {
      setScale(Math.min(5, Math.max(1, (g.pinchScale * dist(e.touches)) / g.pinchDist)));
      return;
    }
    const p = e.touches[0];
    if (!p) return;
    const dx = p.clientX - g.startX;
    const dy = p.clientY - g.startY;
    if (g.mode === "pan") setPan({ x: g.panStart.x + dx, y: g.panStart.y + dy });
    else if (g.mode === "swipe") setDrag({ x: dx, y: Math.abs(dy) > Math.abs(dx) ? Math.max(0, dy) : 0 });
  };

  const onTouchEnd = () => {
    const g = gesture.current;
    if (g.mode === "swipe") {
      if (drag.y > 110) {
        onClose();
        return;
      }
      // RTL: swiping right shows the previous item, left the next one.
      if (drag.x < -70) go(1);
      else if (drag.x > 70) go(-1);
    }
    if (scale <= 1) setPan({ x: 0, y: 0 });
    setDrag({ x: 0, y: 0 });
    g.mode = "none";
  };

  const fade = Math.max(0.3, 1 - drag.y / 400);
  const ext = item.type === "video" ? "mp4" : "jpg";

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col bg-black text-white"
      style={{ backgroundColor: `rgba(0,0,0,${fade})` }}
      role="dialog"
      aria-modal="true"
      aria-label={item.type === "video" ? t.video : t.photo}
      dir="rtl"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-2 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)]">
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label={t.viewerClose}
          className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/10"
        >
          <CloseIcon size={24} />
        </button>
        <span className="text-sm text-white/70" dir="ltr">
          {i + 1} / {items.length}
        </span>
        <a
          href={item.url}
          download={`zeina-${item.id}.${ext}`}
          target="_blank"
          rel="noreferrer"
          aria-label={t.download}
          className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/10"
        >
          <DownloadIcon size={22} />
        </a>
      </div>
      <div
        className="relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onDoubleClick={() => {
          if (item.type !== "image") return;
          setScale((s) => (s > 1 ? 1 : 2.5));
          setPan({ x: 0, y: 0 });
        }}
      >
        <div
          className="flex h-full w-full items-center justify-center"
          style={{
            transform: `translate(${drag.x + pan.x}px, ${drag.y + pan.y}px) scale(${scale})`,
            transition: gesture.current.mode === "none" ? "transform 150ms ease-out" : "none",
          }}
        >
          {item.type === "image" ? (
            // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
            <img src={item.url} alt={item.caption ?? ""} className="max-h-full max-w-full select-none object-contain" draggable={false} />
          ) : (
            <video key={item.url} src={item.url} controls autoPlay playsInline className="max-h-full max-w-full" />
          )}
        </div>
        {i > 0 ? (
          <button
            type="button"
            onClick={() => go(-1)}
            aria-label={t.viewerPrev}
            className="absolute end-auto start-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 lg:flex"
          >
            <ArrowIcon size={22} className="-scale-x-100" />
          </button>
        ) : null}
        {i < items.length - 1 ? (
          <button
            type="button"
            onClick={() => go(1)}
            aria-label={t.viewerNext}
            className="absolute end-2 top-1/2 hidden h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 lg:flex"
          >
            <ArrowIcon size={22} />
          </button>
        ) : null}
      </div>
      {item.caption ? (
        <p className="shrink-0 px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-2 text-center text-[15px] text-white/90" dir="auto">
          {item.caption}
        </p>
      ) : (
        <div className="shrink-0 pb-[env(safe-area-inset-bottom)]" />
      )}
    </div>,
    document.body,
  );
}
