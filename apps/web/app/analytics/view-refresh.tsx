"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

type Counts = Record<string, number>;
const Views = createContext<Counts>({});

export function CurrentViews({ id }: { id: string }) {
  return <strong>{useContext(Views)[id]?.toLocaleString("en-US") ?? "—"}</strong>;
}

export function ViewRefresh({ enabled, refresh, children }: {
  enabled: boolean; refresh: () => Promise<Counts>; children: ReactNode;
}) {
  const [views, setViews] = useState<Counts>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [last, setLast] = useState("");
  const running = useRef(false);

  async function update() {
    if (running.current || document.hidden) return;
    running.current = true;
    setBusy(true);
    try {
      const counts = await refresh();
      setViews(counts);
      setLast(new Date().toLocaleTimeString());
      setStatus("Missing counts appear as —.");
    } catch {
      setStatus("Refresh failed. Try again.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    function sync() {
      window.clearInterval(timer);
      if (document.hidden) return;
      void update();
      timer = window.setInterval(update, 300000);
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled, refresh]);

  if (!enabled) return children;
  return <Views.Provider value={views}>
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginBottom: 12 }}>
      <button type="button" disabled={busy} onClick={update} style={{
        background: "#61e4dc", color: "#071725", padding: "10px 16px", fontWeight: 700,
        border: 0, borderRadius: 8, cursor: busy ? "wait" : "pointer"
      }}>{busy ? "Refreshing…" : "Refresh YouTube views"}</button>
      <span className="muted" role="status">{last && "Last checked " + last + ". "}{status}</span>
    </div>
    {children}
  </Views.Provider>;
}
