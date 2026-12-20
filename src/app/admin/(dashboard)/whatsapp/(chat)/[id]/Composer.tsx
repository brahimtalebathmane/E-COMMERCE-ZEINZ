"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { adminAr as a } from "@/locales/admin-ar";
import {
  CameraIcon,
  CloseIcon,
  ImageIcon,
  LockIcon,
  MicIcon,
  PaperclipIcon,
  PauseIcon,
  SendIcon,
  StopIcon,
  TemplateIcon,
  TrashIcon,
} from "@/components/admin/AdminIcons";
import { formatDuration } from "@/lib/whatsapp-inbox/view";
import { MAX_FILES, prepareFile, type PreparedFile } from "./chat-media";
import { MIN_RECORD_SEC, useVoiceRecorder, voiceRecordingSupported, type RecordedVoice } from "./useVoiceRecorder";

const t = a.whatsappChat;
const MAX_LINES = 5;
const TAP_MS = 300;
const CANCEL_PX = 90;
const LOCK_PX = 70;

export type ReplyTarget = { wamid: string; who: string; text: string };

type Props = {
  canReply: boolean;
  windowOpen: boolean;
  replyTo: ReplyTarget | null;
  onCancelReply: () => void;
  onSendText: (text: string) => void;
  onSendFiles: (files: PreparedFile[]) => void;
  onSendVoice: (voice: RecordedVoice) => void;
  onOpenTemplates: () => void;
};

const iconBtn =
  "flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--muted)] transition hover:bg-[var(--fill)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--chat-brand)]";

export function Composer(props: Props) {
  const { canReply, windowOpen } = props;
  if (!canReply) {
    return (
      <div className="shrink-0 bg-[var(--chat-bar)] px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] text-center text-[13px] text-[var(--muted)]">
        {t.noReplyPermission}
      </div>
    );
  }
  if (!windowOpen) {
    return (
      <div className="flex shrink-0 flex-col items-center gap-2 bg-[var(--chat-bar)] px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] text-center">
        <p className="text-[13px] text-[var(--muted)]">{t.windowClosedBar}</p>
        <button
          type="button"
          onClick={props.onOpenTemplates}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-full bg-[var(--chat-brand)] px-5 text-[15px] font-semibold text-white"
        >
          <TemplateIcon size={18} />
          {t.sendTemplate}
        </button>
      </div>
    );
  }
  return <OpenComposer {...props} />;
}

function OpenComposer({ replyTo, onCancelReply, onSendText, onSendFiles, onSendVoice }: Props) {
  const [text, setText] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [files, setFiles] = useState<PreparedFile[]>([]);
  const [micSupported, setMicSupported] = useState(false);
  const [recMode, setRecMode] = useState<"none" | "hold" | "locked">("none");
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const [voice, setVoice] = useState<RecordedVoice | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const press = useRef({ x: 0, y: 0, at: 0, active: false });
  const desktopRef = useRef(false);

  const finishRecording = useRef<(send: boolean) => Promise<void>>(async () => undefined);
  const recorder = useVoiceRecorder({ onMaxReached: () => void finishRecording.current(false).then(() => toast(t.recordMax)) });

  useEffect(() => {
    setMicSupported(voiceRecordingSupported());
    desktopRef.current = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  }, []);

  // Auto-grow up to 5 lines.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const line = parseFloat(getComputedStyle(el).lineHeight) || 22;
    el.style.height = `${Math.min(el.scrollHeight, line * MAX_LINES + 16)}px`;
  }, [text]);

  useEffect(() => {
    if (replyTo) textareaRef.current?.focus();
  }, [replyTo]);

  const send = () => {
    const value = text.trim();
    if (!value) return;
    onSendText(value);
    setText("");
    textareaRef.current?.focus();
  };

  const pickFiles = async (list: FileList | null) => {
    setMenuOpen(false);
    if (!list || list.length === 0) return;
    const picked = Array.from(list);
    if (picked.length + files.length > MAX_FILES) toast.error(t.tooManyFiles);
    setPreparing(true);
    const ready: PreparedFile[] = [];
    for (const f of picked.slice(0, Math.max(0, MAX_FILES - files.length))) {
      const res = await prepareFile(f);
      if (res.ok) ready.push(res.file);
      else toast.error(res.error);
    }
    setPreparing(false);
    if (ready.length) setFiles((prev) => [...prev, ...ready]);
    if (cameraRef.current) cameraRef.current.value = "";
    if (galleryRef.current) galleryRef.current.value = "";
  };

  // ---- voice ---------------------------------------------------------------

  finishRecording.current = async (sendNow: boolean) => {
    setRecMode("none");
    setDrag({ x: 0, y: 0 });
    const rec = await recorder.stop();
    if (!rec) return;
    if (rec.durationSec < MIN_RECORD_SEC) {
      URL.revokeObjectURL(rec.url);
      recorder.reset();
      toast(t.recordTooShort);
      return;
    }
    if (sendNow) {
      recorder.reset();
      onSendVoice(rec);
    } else {
      setVoice(rec);
    }
  };

  const cancelRecording = useCallback(async () => {
    setRecMode("none");
    setDrag({ x: 0, y: 0 });
    await recorder.cancel();
  }, [recorder]);

  const recModeRef = useRef(recMode);
  recModeRef.current = recMode;

  const onMicDown = async (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    press.current = { x: e.clientX, y: e.clientY, at: Date.now(), active: true };
    // The button is replaced by the recording bar: follow the finger on the window.
    const move = (ev: PointerEvent) => moveRef.current(ev.clientX, ev.clientY);
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
    };
    const up = () => {
      cleanup();
      upRef.current();
    };
    const cancel = () => {
      cleanup();
      if (press.current.active) {
        press.current.active = false;
        void cancelRecording();
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    setRecMode("hold");
    try {
      await recorder.start();
    } catch (error) {
      press.current.active = false;
      setRecMode("none");
      toast.error((error as Error).message === "denied" ? t.micDenied : t.micUnavailable);
    }
  };

  const onMicMove = (clientX: number, clientY: number) => {
    if (!press.current.active || recModeRef.current !== "hold") return;
    const dx = clientX - press.current.x;
    const dy = clientY - press.current.y;
    setDrag({ x: Math.max(0, dx), y: Math.min(0, dy) });
    if (dx > CANCEL_PX) {
      press.current.active = false;
      void cancelRecording();
    } else if (dy < -LOCK_PX) {
      press.current.active = false;
      setDrag({ x: 0, y: 0 });
      setRecMode("locked");
    }
  };

  const onMicUp = () => {
    if (!press.current.active) return;
    press.current.active = false;
    setDrag({ x: 0, y: 0 });
    // A tap (or a press while the permission prompt was open) keeps recording, hands-free.
    if (Date.now() - press.current.at < TAP_MS || recorder.phase === "starting") {
      setRecMode("locked");
      return;
    }
    void finishRecording.current(true);
  };

  const moveRef = useRef(onMicMove);
  moveRef.current = onMicMove;
  const upRef = useRef(onMicUp);
  upRef.current = onMicUp;

  const recording = recMode !== "none" && (recorder.phase === "recording" || recorder.phase === "paused" || recorder.phase === "starting");

  // ---- render ------------------------------------------------------------------

  return (
    <div className="relative shrink-0 bg-[var(--chat-bar)] pb-[env(safe-area-inset-bottom)]">
      {replyTo && !recording && !voice ? (
        <div className="flex items-center gap-2 px-3 pt-2">
          <div className="min-w-0 flex-1 rounded-lg border-s-4 border-[var(--chat-brand)] bg-[var(--chat-panel)] px-3 py-1.5">
            <p className="text-[12px] font-semibold text-[var(--chat-brand)]">
              {t.replyingTo} {replyTo.who}
            </p>
            <p className="truncate text-[13px] text-[var(--muted)]" dir="auto">{replyTo.text}</p>
          </div>
          <button type="button" onClick={onCancelReply} aria-label={t.cancelReply} className={iconBtn}>
            <CloseIcon size={20} />
          </button>
        </div>
      ) : null}

      {voice ? (
        <VoicePreview
          voice={voice}
          onDelete={() => {
            URL.revokeObjectURL(voice.url);
            setVoice(null);
            recorder.reset();
          }}
          onSend={() => {
            onSendVoice(voice);
            setVoice(null);
            recorder.reset();
          }}
        />
      ) : recording ? (
        <div className="flex min-h-[60px] items-center gap-2 px-2 py-2">
          {recMode === "locked" ? (
            <button type="button" onClick={() => void cancelRecording()} aria-label={t.recordCancel} className={`${iconBtn} text-[var(--danger)]`}>
              <TrashIcon size={22} />
            </button>
          ) : null}
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--danger)] ${recorder.phase === "recording" ? "wa-rec-dot" : ""}`} aria-hidden />
          <span className="w-12 shrink-0 text-[15px] tabular-nums text-[var(--foreground)]" dir="ltr" aria-live="off">
            {formatDuration(recorder.elapsed)}
          </span>
          {recMode === "hold" ? (
            <span className="min-w-0 flex-1 truncate text-center text-[13px] text-[var(--muted)]" style={{ transform: `translateX(${drag.x}px)`, opacity: 1 - drag.x / (CANCEL_PX * 1.4) }}>
              {t.slideCancel}
            </span>
          ) : (
            <LiveWave level={recorder.level} paused={recorder.phase === "paused"} />
          )}
          {recMode === "locked" ? (
            <>
              <button
                type="button"
                onClick={() => (recorder.phase === "paused" ? recorder.resume() : void recorder.pause())}
                aria-label={recorder.phase === "paused" ? t.recordResume : t.recordPause}
                className={iconBtn}
              >
                {recorder.phase === "paused" ? <MicIcon size={22} className="text-[var(--danger)]" /> : <PauseIcon size={20} />}
              </button>
              <button type="button" onClick={() => void finishRecording.current(false)} aria-label={t.recordStop} className={iconBtn}>
                <StopIcon size={18} />
              </button>
              <button
                type="button"
                onClick={() => void finishRecording.current(true)}
                aria-label={t.recordSend}
                className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--chat-brand)] text-white"
              >
                <SendIcon size={22} className="-scale-x-100" />
              </button>
            </>
          ) : (
            <>
              <span className="flex flex-col items-center text-[var(--muted)]" style={{ transform: `translateY(${drag.y}px)` }} aria-hidden>
                <LockIcon size={18} />
              </span>
              <button
                type="button"
                aria-label={t.record}
                className="flex h-14 w-14 shrink-0 scale-110 touch-none items-center justify-center rounded-full bg-[var(--chat-brand)] text-white"
                style={{ transform: `translate(${drag.x}px, ${drag.y}px) scale(1.15)` }}
                tabIndex={-1}
              >
                <MicIcon size={24} />
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="flex items-end gap-1 px-2 py-2">
          <div className="relative">
            <button type="button" onClick={() => setMenuOpen((v) => !v)} aria-label={t.attach} aria-expanded={menuOpen} className={iconBtn} disabled={preparing}>
              <PaperclipIcon size={22} />
            </button>
            {menuOpen ? (
              <>
                <button type="button" className="fixed inset-0 z-10 cursor-default" aria-hidden tabIndex={-1} onClick={() => setMenuOpen(false)} />
                <div role="menu" className="absolute bottom-12 start-0 z-20 w-52 overflow-hidden rounded-2xl bg-[var(--chat-panel)] py-1 shadow-xl ring-1 ring-[var(--chat-divider)]">
                  <button type="button" role="menuitem" onClick={() => cameraRef.current?.click()} className="flex min-h-[48px] w-full items-center gap-3 px-4 text-[15px] hover:bg-[var(--chat-row-hover)]">
                    <CameraIcon size={20} className="text-[var(--chat-brand)]" />
                    {t.camera}
                  </button>
                  <button type="button" role="menuitem" onClick={() => galleryRef.current?.click()} className="flex min-h-[48px] w-full items-center gap-3 px-4 text-[15px] hover:bg-[var(--chat-row-hover)]">
                    <ImageIcon size={20} className="text-[var(--chat-brand)]" />
                    {t.gallery}
                  </button>
                </div>
              </>
            ) : null}
            <input ref={cameraRef} type="file" accept="image/*,video/*" capture="environment" className="hidden" onChange={(e) => void pickFiles(e.target.files)} />
            <input ref={galleryRef} type="file" accept="image/*,video/*" multiple className="hidden" onChange={(e) => void pickFiles(e.target.files)} />
          </div>
          <textarea
            ref={textareaRef}
            rows={1}
            dir="auto"
            value={text}
            placeholder={t.typeMessage}
            aria-label={t.typeMessage}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && desktopRef.current && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            className="min-h-[44px] min-w-0 flex-1 resize-none rounded-[22px] bg-[var(--chat-panel)] px-4 py-[10px] text-[16px] leading-[22px] text-[var(--foreground)] outline-none placeholder:text-[var(--muted)]"
          />
          {text.trim() || !micSupported ? (
            <button
              type="button"
              onClick={send}
              disabled={!text.trim()}
              aria-label={t.send}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--chat-brand)] text-white disabled:opacity-50"
            >
              <SendIcon size={22} className="-scale-x-100" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={t.record}
              className="flex h-11 w-11 shrink-0 touch-none items-center justify-center rounded-full bg-[var(--chat-brand)] text-white"
              onPointerDown={(e) => void onMicDown(e)}
              onContextMenu={(e) => e.preventDefault()}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setRecMode("locked");
                  void recorder.start().catch((error: Error) => {
                    setRecMode("none");
                    toast.error(error.message === "denied" ? t.micDenied : t.micUnavailable);
                  });
                }
              }}
            >
              <MicIcon size={22} />
            </button>
          )}
        </div>
      )}

      {files.length ? (
        <MediaPreview
          files={files}
          onChange={setFiles}
          onClose={() => {
            files.forEach((f) => URL.revokeObjectURL(f.url));
            setFiles([]);
          }}
          onSend={() => {
            onSendFiles(files);
            setFiles([]);
          }}
        />
      ) : null}
    </div>
  );
}

/** Live waveform while recording (newest bar first in RTL). */
function LiveWave({ level, paused }: { level: number[]; paused: boolean }) {
  const bars = [...Array(Math.max(0, 40 - level.length)).fill(0.05), ...level];
  return (
    <div className={`flex h-8 min-w-0 flex-1 items-center gap-[2px] overflow-hidden ${paused ? "opacity-50" : ""}`} aria-hidden>
      {bars.map((v, i) => (
        <span key={i} className="w-[3px] flex-1 rounded-full bg-[var(--muted)]" style={{ height: `${Math.round(4 + v * 26)}px` }} />
      ))}
    </div>
  );
}

function VoicePreview({ voice, onDelete, onSend }: { voice: RecordedVoice; onDelete: () => void; onSend: () => void }) {
  return (
    <div className="flex min-h-[60px] items-center gap-2 px-2 py-2">
      <button type="button" onClick={onDelete} aria-label={t.recordCancel} className={`${iconBtn} text-[var(--danger)]`}>
        <TrashIcon size={22} />
      </button>
      <audio src={voice.url} controls preload="metadata" className="h-10 min-w-0 flex-1" />
      <span className="shrink-0 text-[13px] tabular-nums text-[var(--muted)]" dir="ltr">{formatDuration(voice.durationSec)}</span>
      <button type="button" onClick={onSend} aria-label={t.recordSend} className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--chat-brand)] text-white">
        <SendIcon size={22} className="-scale-x-100" />
      </button>
    </div>
  );
}

/** Full-screen preview before sending photos / videos: one caption per file, thumbnails when several. */
function MediaPreview({
  files,
  onChange,
  onClose,
  onSend,
}: {
  files: PreparedFile[];
  onChange: (f: PreparedFile[]) => void;
  onClose: () => void;
  onSend: () => void;
}) {
  const [idx, setIdx] = useState(0);
  const current = files[Math.min(idx, files.length - 1)];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (!current || typeof document === "undefined") return null;
  const setCaption = (value: string) => onChange(files.map((f) => (f.key === current.key ? { ...f, caption: value } : f)));
  const remove = (key: string) => {
    const f = files.find((x) => x.key === key);
    if (f) URL.revokeObjectURL(f.url);
    const next = files.filter((x) => x.key !== key);
    if (!next.length) onClose();
    else {
      onChange(next);
      setIdx((i) => Math.min(i, next.length - 1));
    }
  };
  return createPortal(
    <div className="admin-shell fixed inset-0 z-[160] flex flex-col bg-black text-white" dir="rtl" lang="ar" role="dialog" aria-modal="true">
      <div className="flex shrink-0 items-center justify-between px-2 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)]">
        <button type="button" onClick={onClose} aria-label={t.close} className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/10">
          <CloseIcon size={24} />
        </button>
        <button type="button" onClick={() => remove(current.key)} aria-label={t.removeFile} className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/10">
          <TrashIcon size={22} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-2">
        {current.kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element -- local object URL
          <img src={current.url} alt="" className="max-h-full max-w-full object-contain" />
        ) : (
          <video key={current.url} src={current.url} controls playsInline className="max-h-full max-w-full" />
        )}
      </div>
      {files.length > 1 ? (
        <div className="flex shrink-0 gap-2 overflow-x-auto px-3 py-2">
          {files.map((f, i) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setIdx(i)}
              aria-label={`${i + 1}`}
              className={`relative h-14 w-14 shrink-0 overflow-hidden rounded-md ${f.key === current.key ? "ring-2 ring-[var(--chat-brand)]" : "opacity-70"}`}
            >
              {f.kind === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element -- local object URL
                <img src={f.url} alt="" className="h-full w-full object-cover" />
              ) : (
                <video src={`${f.url}#t=0.1`} muted playsInline preload="metadata" className="h-full w-full object-cover" />
              )}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex shrink-0 items-end gap-2 px-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-2">
        <input
          value={current.caption}
          onChange={(e) => setCaption(e.target.value)}
          placeholder={t.captionPlaceholder}
          aria-label={t.captionPlaceholder}
          dir="auto"
          maxLength={1024}
          className="min-h-[48px] min-w-0 flex-1 rounded-full bg-white/10 px-4 text-[16px] text-white outline-none placeholder:text-white/60"
        />
        <button type="button" onClick={onSend} aria-label={t.send} className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--chat-brand)] text-white">
          <SendIcon size={22} className="-scale-x-100" />
        </button>
      </div>
    </div>,
    document.body,
  );
}
