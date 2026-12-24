"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { keepChannelWhileVisible } from "@/lib/supabase/realtime-visible";
import type { MetaEventLogRow } from "@/app/admin/(dashboard)/meta/types";

const HIGHLIGHT_MS = 6000;
const PAGE_SIZE = 50;

type Options = {
  setRows: React.Dispatch<React.SetStateAction<MetaEventLogRow[]>>;
  setTotal: React.Dispatch<React.SetStateAction<number>>;
};

export function useMetaRealtime({ setRows, setTotal }: Options) {
  const [highlightedIds, setHighlightedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const setRowsRef = useRef(setRows);
  const setTotalRef = useRef(setTotal);
  const highlightTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );

  setRowsRef.current = setRows;
  setTotalRef.current = setTotal;

  const highlightRow = useCallback((id: string) => {
    setHighlightedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });

    const existing = highlightTimersRef.current.get(id);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      setHighlightedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      highlightTimersRef.current.delete(id);
    }, HIGHLIGHT_MS);

    highlightTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const supabase = createClient();
    // Inserts are not received while the tab is hidden (the channel is
    // closed): on return, the newest page fills the gap the same way.
    let hiddenAt: string | null = null;
    const onRow = (row: MetaEventLogRow) => {
      if (!row?.id) return;
      setRowsRef.current((prev) => {
        if (prev.some((r) => r.id === row.id)) return prev;
        return [row, ...prev].slice(0, PAGE_SIZE);
      });
      setTotalRef.current((t) => t + 1);
      highlightRow(row.id);
    };
    const catchUp = async (since: string) => {
      try {
        const res = await fetch(`/api/admin/meta-events?page=1&pageSize=${PAGE_SIZE}`);
        if (!res.ok) return;
        const json = (await res.json()) as { rows?: MetaEventLogRow[] };
        const missed = (json.rows ?? []).filter((r) => r.created_at >= since).reverse();
        for (const row of missed) onRow(row);
      } catch {
        // Keep current rows on transient errors.
      }
    };
    const stop = keepChannelWhileVisible(supabase, {
      build: (onStatus) =>
        supabase
          .channel("meta_event_log_admin")
          .on(
            "postgres_changes",
            { event: "INSERT", schema: "public", table: "meta_event_log" },
            (payload) => onRow(payload.new as MetaEventLogRow),
          )
          .subscribe(onStatus),
      onClose: () => {
        hiddenAt = new Date().toISOString();
      },
      onSubscribed: () => {
        if (hiddenAt) {
          const since = hiddenAt;
          hiddenAt = null;
          void catchUp(since);
        }
      },
    });
    // The Map itself never changes, only its contents: keep the same one for cleanup.
    const highlightTimers = highlightTimersRef.current;

    return () => {
      stop();
      for (const timer of highlightTimers.values()) {
        clearTimeout(timer);
      }
      highlightTimers.clear();
    };
  }, [highlightRow]);

  return { highlightedIds };
}
