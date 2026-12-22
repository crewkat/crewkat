import { useEffect, useRef } from "react";
import type { BgEffect } from "../utils";

/** Subtle animated background effects (Decision 3d). Canvas, capped
 *  particles, paused when the tab is hidden, and never rendered when
 *  the user prefers reduced motion. OFF by default (effect "none"). */
export function BackgroundFx({ effect }: { effect: BgEffect }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (effect === "none") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let running = true;
    const resize = () => { canvas.width = window.innerWidth; canvas.height = window.innerHeight; };
    resize();
    window.addEventListener("resize", resize);
    const COUNT = effect === "rain" ? 60 : effect === "snow" ? 50 : 14;
    const parts = Array.from({ length: COUNT }, () => ({
      x: Math.random(), y: Math.random(),
      r: effect === "clouds" ? 40 + Math.random() * 90 : 1 + Math.random() * 2,
      s: effect === "rain" ? 0.012 + Math.random() * 0.012 : effect === "snow" ? 0.0012 + Math.random() * 0.0016 : 0.00035 + Math.random() * 0.0004,
      drift: Math.random() * Math.PI * 2,
    }));
    const dark = document.documentElement.dataset.theme === "dark";
    const tick = () => {
      if (running) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (const p of parts) {
          p.y += p.s; p.drift += 0.008;
          if (effect !== "clouds") p.x += Math.sin(p.drift) * 0.0006;
          else p.x += p.s * 0.4;
          if (p.y > 1.05) { p.y = -0.05; p.x = Math.random(); }
          if (p.x > 1.1) p.x = -0.1;
          const x = p.x * canvas.width, y = p.y * canvas.height;
          if (effect === "rain") {
            ctx.strokeStyle = dark ? "rgba(170,200,230,0.35)" : "rgba(70,110,160,0.30)";
            ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 3, y + 13); ctx.stroke();
          } else if (effect === "snow") {
            ctx.fillStyle = dark ? "rgba(255,255,255,0.55)" : "rgba(120,150,185,0.45)";
            ctx.beginPath(); ctx.arc(x, y, p.r, 0, Math.PI * 2); ctx.fill();
          } else {
            ctx.fillStyle = dark ? "rgba(200,220,240,0.05)" : "rgba(90,120,160,0.06)";
            ctx.beginPath(); ctx.ellipse(x, y, p.r * 1.9, p.r * 0.55, 0, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const onVis = () => { running = document.visibilityState === "visible"; };
    document.addEventListener("visibilitychange", onVis);
    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize", resize); document.removeEventListener("visibilitychange", onVis); };
  }, [effect]);
  if (effect === "none") return null;
  return <canvas ref={ref} className="bg-fx-canvas" aria-hidden="true" />;
}
