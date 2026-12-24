"use client";

import { useEffect } from "react";

const SETTLE_MS = 10_000;
const USER_MOVES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

// Keeps the section named in the address (/connections?brand=X#substack) in place while the page is still growing.
// The browser scrolls to it once, but cards above it get taller afterwards and push it off the screen.
// Stops after a few seconds, or as soon as the person scrolls, clicks or types.
export function HashAnchor() {
  useEffect(() => {
    const target = document.getElementById(window.location.hash.slice(1));
    if (!target) return;
    const settle = new ResizeObserver(() => target.scrollIntoView({ block: "start" }));
    const stop = () => {
      settle.disconnect();
      clearTimeout(timer);
      for (const name of USER_MOVES) window.removeEventListener(name, stop);
    };
    const timer = setTimeout(stop, SETTLE_MS);
    for (const name of USER_MOVES) window.addEventListener(name, stop, { passive: true });
    settle.observe(document.body);
    return stop;
  }, []);
  return null;
}
