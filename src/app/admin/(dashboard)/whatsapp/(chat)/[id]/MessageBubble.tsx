"use client";

import { memo, useRef, useState } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import { LocationIcon, PlayIcon, ReplyIcon, TemplateIcon } from "@/components/admin/AdminIcons";
import { formatDuration, waClock, type WaMessageView } from "@/lib/whatsapp-inbox/view";
import { StatusTicks, tickState } from "../chat-ui";
import { AudioPlayer } from "./AudioPlayer";

const t = a.whatsappChat;

/** A row of the chat, local (optimistic) state included. */
export type LocalState = {
  clientId: string;
  state: "sending" | "failed";
  /** Upload progress 0–1 (media only). */
  progress?: number | null;
  error?: string | null;
};

export type DisplayMessage = WaMessageView & { local?: LocalState | null };

export type QuoteInfo = { found: boolean; wamid: string; who: string; text: string };

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]»"'])/g;

/** Text with clickable links. */
function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="break-all text-info underline" dir="ltr">
            {part}
          </a>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

/** "lat,lng" → maps link. */
function locationHref(text: string | null): string | null {
  const m = /(-?\d{1,3}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/.exec(text ?? "");
  return m ? `https://www.google.com/maps?q=${m[1]},${m[2]}` : null;
}

/** Short label of a message, for quotes and menus. */
export function messageSummary(m: Pick<WaMessageView, "type" | "text">): string {
  const text = m.text?.trim();
  if (m.type === "audio") return t.voiceNote;
  if (m.type === "image") return text || t.photo;
  if (m.type === "video") return text || t.video;
  if (m.type === "sticker") return t.sticker;
  if (m.type === "location") return t.location;
  if (m.type === "document") return text || t.document;
  return text || `[${m.type}]`;
}

type BubbleProps = {
  m: DisplayMessage;
  tail: boolean;
  senderLabel: string | null;
  reactions: string[];
  deleted: boolean;
  editedText: string | null;
  quote: QuoteInfo | null;
  fresh: boolean;
  incomingAvatar: React.ReactNode;
  onOpenMedia: (id: string) => void;
  onReply: (m: DisplayMessage) => void;
  onMenu: (m: DisplayMessage, x: number, y: number) => void;
  onJump: (wamid: string) => void;
  onRetry: (clientId: string) => void;
};

const LONG_PRESS_MS = 450;
const SWIPE_REPLY_PX = 56;

export const MessageBubble = memo(function MessageBubble(p: BubbleProps) {
  const { m } = p;
  const dir = m.direction === "in" ? "in" : "out";
  const press = useRef<{ timer: number | null; x: number; y: number; moved: boolean; swipe: number; fired: boolean }>({
    timer: null,
    x: 0,
    y: 0,
    moved: false,
    swipe: 0,
    fired: false,
  });
  const [swipe, setSwipe] = useState(0);
  const local = m.local ?? null;
  const ticks = dir === "out" ? tickState(m.status, local?.state ?? null) : null;
  const isSticker = m.type === "sticker" && !p.deleted;

  const clearTimer = () => {
    if (press.current.timer) window.clearTimeout(press.current.timer);
    press.current.timer = null;
  };

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (target.closest("button:not([data-media]), a, input, [role=slider], audio")) return;
      press.current = { timer: null, x: e.clientX, y: e.clientY, moved: false, swipe: 0, fired: false };
      press.current.timer = window.setTimeout(() => {
        press.current.timer = null;
        if (!press.current.moved) {
          press.current.fired = true;
          p.onMenu(m, press.current.x, press.current.y);
        }
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const dx = e.clientX - press.current.x;
      const dy = e.clientY - press.current.y;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        press.current.moved = true;
        clearTimer();
      }
      // Touch only: drag the bubble to the right to reply (WhatsApp).
      if (e.pointerType === "touch" && dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.5 && !p.deleted) {
        press.current.swipe = Math.min(80, dx);
        setSwipe(press.current.swipe);
      }
    },
    onPointerUp: () => {
      clearTimer();
      if (press.current.swipe >= SWIPE_REPLY_PX) p.onReply(m);
      press.current.swipe = 0;
      setSwipe(0);
    },
    onPointerCancel: () => {
      clearTimer();
      press.current.swipe = 0;
      setSwipe(0);
    },
    // The click that ends a long press must not also open the photo.
    onClickCapture: (e: React.MouseEvent) => {
      if (press.current.fired) {
        press.current.fired = false;
        e.preventDefault();
        e.stopPropagation();
      }
    },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      p.onMenu(m, e.clientX, e.clientY);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        p.onMenu(m, r.left + r.width / 2, r.top + 20);
      }
    },
  };

  const meta = (
    <span className="ms-2 inline-flex translate-y-[3px] items-center gap-1 whitespace-nowrap align-bottom text-[11px] text-[var(--bubble-meta)] [float:left]">
      {p.editedText != null ? <span>{t.edited}</span> : null}
      <span dir="ltr">{waClock(m.sent_at)}</span>
      {ticks ? <StatusTicks state={ticks} size={16} /> : null}
    </span>
  );

  let body: React.ReactNode;
  const caption = (m.text ?? "").trim();
  if (p.deleted || m.type === "revoke") {
    body = (
      <p className="text-[14.5px] italic text-[var(--bubble-meta)]">
        {t.deleted}
        {meta}
      </p>
    );
  } else if (m.type === "image" || m.type === "video" || m.type === "sticker") {
    const url = m.media_url;
    const pending = !url;
    body = (
      <div className="space-y-1">
        <button
          type="button"
          data-media=""
          onClick={() => url && p.onOpenMedia(m.id)}
          disabled={!url}
          aria-label={m.type === "video" ? t.video : t.photo}
          className={`relative block overflow-hidden ${isSticker ? "" : "rounded-md"} bg-black/5`}
        >
          {url ? (
            m.type === "video" ? (
              <VideoThumb url={url} />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL, not optimisable
              <img
                src={url}
                alt={caption || ""}
                loading="lazy"
                decoding="async"
                width={isSticker ? 144 : 300}
                height={isSticker ? 144 : 240}
                className={isSticker ? "h-36 w-36 object-contain" : "h-[240px] w-[min(70vw,300px)] object-cover"}
              />
            )
          ) : (
            <span
              className={`flex ${isSticker ? "h-36 w-36" : m.type === "video" ? "h-[200px] w-[min(70vw,300px)]" : "h-[240px] w-[min(70vw,300px)]"} items-center justify-center text-[13px] text-[var(--bubble-meta)]`}
            >
              {m.media_status === "pending" ? t.mediaPending : pending ? t.mediaUnavailable : null}
            </span>
          )}
          {local?.state === "sending" && local.progress != null && local.progress < 1 ? (
            <span className="absolute inset-x-2 bottom-2 h-1.5 overflow-hidden rounded-full bg-black/30">
              <span className="block h-full bg-[var(--chat-brand)] transition-[width]" style={{ width: `${Math.round(local.progress * 100)}%` }} />
            </span>
          ) : null}
        </button>
        {caption && !isSticker ? (
          <p className="whitespace-pre-wrap break-words px-1 text-[14.5px] leading-[1.4]" dir="auto">
            <Linkified text={caption} />
            {meta}
          </p>
        ) : (
          <div className="flex justify-end px-1">{meta}</div>
        )}
      </div>
    );
  } else if (m.type === "audio") {
    body = m.media_url ? (
      <div>
        <AudioPlayer src={m.media_url} waveKey={m.media_path ?? m.id} knownDuration={m.raw_duration ?? null} avatar={p.incomingAvatar} />
        <div className="flex justify-end">{meta}</div>
      </div>
    ) : (
      <p className="text-[14px] text-[var(--bubble-meta)]">
        {t.voiceNote}
        {m.raw_duration ? ` · ${formatDuration(m.raw_duration)}` : ""} — {m.media_status === "pending" ? t.mediaPending : t.mediaUnavailable}
        {local?.state === "sending" && local.progress != null ? ` ${Math.round(local.progress * 100)}%` : ""}
        {meta}
      </p>
    );
  } else if (m.type === "location") {
    const href = locationHref(m.text);
    body = (
      <div className="space-y-1">
        <a
          href={href ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="flex min-h-[56px] items-center gap-3 rounded-md bg-[var(--bubble-quote)] px-3 py-2"
        >
          <LocationIcon size={26} className="shrink-0 text-[var(--chat-brand)]" />
          <span className="min-w-0">
            <span className="block text-[14.5px] font-semibold">{t.location}</span>
            <span className="block text-[12px] text-info underline">{t.openMap}</span>
          </span>
        </a>
        <div className="flex justify-end">{meta}</div>
      </div>
    );
  } else if (m.type === "template") {
    body = (
      <div>
        <span className="mb-1 inline-flex items-center gap-1 rounded bg-[var(--bubble-quote)] px-1.5 py-px text-[10.5px] font-semibold text-[var(--bubble-meta)]">
          <TemplateIcon size={12} />
          {t.template}
        </span>
        <p className="whitespace-pre-wrap break-words text-[14.5px] leading-[1.4]" dir="auto">
          <Linkified text={m.text ?? `[${m.raw_template ?? t.template}]`} />
          {meta}
        </p>
      </div>
    );
  } else if (m.type === "text" || m.type === "interactive" || m.type === "button" || m.type === "edit" || m.type === "contacts" || m.type === "document" || m.type === "reaction") {
    const text = p.editedText ?? (m.type === "edit" ? m.raw_edit?.message?.text?.body ?? m.text : m.text) ?? "";
    const label = m.type === "contacts" ? t.contact : m.type === "document" ? t.document : null;
    body = (
      <div>
        {label ? <span className="mb-0.5 block text-[11px] font-semibold text-[var(--bubble-meta)]">{label}</span> : null}
        {m.type === "document" && m.media_url ? (
          <a href={m.media_url} target="_blank" rel="noreferrer" className="block text-[14.5px] font-semibold underline">
            {text || t.document}
          </a>
        ) : (
          <p className="whitespace-pre-wrap break-words text-[14.5px] leading-[1.4]" dir="auto">
            {m.type === "interactive" || m.type === "button" ? (
              <span className={m.direction === "in" ? "inline-block rounded-full border border-[var(--chat-brand)] px-2.5 py-0.5 text-[var(--chat-brand)]" : ""}>
                <Linkified text={text} />
              </span>
            ) : (
              <Linkified text={text} />
            )}
            {meta}
          </p>
        )}
      </div>
    );
  } else {
    body = (
      <p className="text-[14px] italic text-[var(--bubble-meta)]">
        {t.unsupported}
        {meta}
      </p>
    );
  }

  const quote = p.quote ? (
    <button
      type="button"
      onClick={() => p.quote?.found && p.onJump(p.quote.wamid)}
      className="mb-1 block w-full overflow-hidden rounded-md border-s-4 border-[var(--chat-brand)] bg-[var(--bubble-quote)] px-2 py-1 text-start"
    >
      <span className="block text-[12px] font-semibold text-[var(--chat-brand)]">{p.quote.who}</span>
      <span className="line-clamp-2 block text-[12.5px] text-[var(--bubble-meta)]" dir="auto">
        {p.quote.text}
      </span>
    </button>
  ) : null;

  return (
    <div
      className={`wa-row flex px-[4%] lg:px-[6%] ${dir === "in" ? "justify-start" : "justify-end"} ${p.tail ? "mt-2" : "mt-[2px]"}`}
      data-wamid={m.wamid ?? undefined}
      data-msg-id={m.id}
    >
      <div className={`flex max-w-[85%] flex-col lg:max-w-[65%] ${dir === "in" ? "items-start" : "items-end"} ${p.fresh ? "wa-pop" : ""}`}>
        {p.senderLabel ? <span className="mb-0.5 px-2 text-[11px] font-semibold text-muted">{p.senderLabel}</span> : null}
        <div className="relative" style={swipe ? { transform: `translateX(${swipe}px)` } : undefined}>
          {swipe > 12 ? (
            <span className="absolute -start-9 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full bg-[var(--chat-bar)] text-muted" aria-hidden>
              <ReplyIcon size={16} />
            </span>
          ) : null}
          <div
            className={isSticker ? "relative outline-none focus-visible:ring-2 focus-visible:ring-[var(--chat-brand)]" : "wa-bubble rounded-lg px-2 pb-1.5 pt-1.5 outline-none focus-visible:ring-2 focus-visible:ring-[var(--chat-brand)]"}
            data-dir={dir}
            data-tail={isSticker ? undefined : p.tail}
            tabIndex={0}
            aria-label={`${dir === "in" ? t.customer : p.senderLabel ?? t.you} ${waClock(m.sent_at)}`}
            style={{ touchAction: "pan-y" }}
            {...handlers}
          >
            {quote}
            {body}
          </div>
          {p.reactions.length ? (
            <span className={`absolute -bottom-3 ${dir === "in" ? "start-2" : "end-2"} rounded-full bg-[var(--chat-panel)] px-1.5 text-[13px] leading-5 shadow`}>
              {p.reactions.join("")}
            </span>
          ) : null}
        </div>
        {local?.state === "failed" ? (
          <div className="mt-1 flex items-center gap-2 px-1 text-[12px] text-danger">
            <span>{local.error || t.sendFailed}</span>
            <button type="button" onClick={() => p.onRetry(local.clientId)} className="min-h-[32px] rounded-full bg-[var(--chat-bar)] px-3 font-semibold text-ink">
              {t.retry}
            </button>
          </div>
        ) : null}
        {p.reactions.length ? <span className="h-3" /> : null}
      </div>
    </div>
  );
});

/**
 * A video tile with a play button: nothing is downloaded until it is opened
 * (preload="none"; the viewer plays it). Fixed size, so the chat never jumps.
 */
function VideoThumb({ url }: { url: string }) {
  const [duration, setDuration] = useState<number | null>(null);
  return (
    <span className="relative block">
      <video
        src={url}
        preload="none"
        muted
        playsInline
        className="h-[200px] w-[min(70vw,300px)] bg-black object-cover"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d)) setDuration(d);
        }}
      />
      <span className="absolute inset-0 flex items-center justify-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white">
          <PlayIcon size={22} />
        </span>
      </span>
      {duration != null ? (
        <span className="absolute bottom-1.5 start-2 rounded bg-black/50 px-1 text-[11px] text-white" dir="ltr">
          {formatDuration(duration)}
        </span>
      ) : null}
    </span>
  );
}
