"use client";
// Elettro MultiCam join page (2026-12-11): os.elettro.com/mc. A phone types the host's 6-digit code and lands on the
// band page /mc/<code>, which checks it. No login. The QR on the host's screen opens /mc/<code> directly.
import { useState } from "react";
import { useRouter } from "next/navigation";

export default function MultiCamJoin() {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const digits = typed.replace(/\D/g, "").slice(0, 6);
  const ready = digits.length === 6;

  return (
    <main className="mcj">
      <style>{`
        .mcj{min-height:100vh;background:#141a23;color:#f3f6f9;font-family:Manrope,system-ui,sans-serif;padding:16px 16px 40px;max-width:520px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
        .mcj .top{border:2px solid #6fd8e8;border-radius:18px;padding:10px 14px;font-family:'Space Grotesk',sans-serif;font-weight:700;color:#6fd8e8;font-size:18px}
        .mcj form{background:#1b2430;border-radius:16px;padding:18px 14px;display:flex;flex-direction:column;gap:14px;text-align:center}
        .mcj h1{margin:0;font-size:22px}
        .mcj p{margin:0;color:#a9b6c4}
        .mcj input{width:100%;box-sizing:border-box;border-radius:14px;border:1px solid #3a4757;background:#0e131a;color:#f3f6f9;padding:14px;font-size:40px;font-weight:700;letter-spacing:.3em;text-align:center;font-variant-numeric:tabular-nums}
        .mcj button{border:0;border-radius:16px;padding:16px;font-size:20px;font-weight:800;color:#fff;background:linear-gradient(135deg,#ee4b9b,#ff7a5a)}
        .mcj button:disabled{opacity:.4}
      `}</style>
      <div className="top">Elettro MultiCam</div>
      <form onSubmit={(e) => { e.preventDefault(); if (ready) router.push(`/mc/${digits}`); }}>
        <h1>Join a session</h1>
        <p>Type the 6-digit code on the host&rsquo;s screen.</p>
        <input
          value={digits} onChange={(e) => setTyped(e.target.value)} inputMode="numeric" pattern="[0-9]*" autoComplete="one-time-code"
          maxLength={7} placeholder="000000" aria-label="Join code" autoFocus
        />
        <button disabled={!ready}>Join</button>
      </form>
    </main>
  );
}
