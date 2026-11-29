import { useEffect, useState } from "react";
import { HOST, useHost } from "./host";

// How fast this computer cleans, timed when you ask (two made-up pages: one like a PDF you
// downloaded, one like a scan), and what a document of so many pages would take at that pace.
// On the start screen and the empty workspace. Nothing is timed by itself.

const perPage = (s: number) => {
  if (s < 1.5) return "a second";
  if (s < 60) return `${s < 10 ? Math.round(s) : Math.round(s / 5) * 5} seconds`;
  const m = Math.round(s / 60);
  return m === 1 ? "a minute" : `${m} minutes`;
};
export function about(seconds: number): string {
  if (seconds < 10) return "a few seconds";
  if (seconds < 60) return `about ${Math.round(seconds / 5) * 5} seconds`;
  const m = Math.round(seconds / 60);
  if (m < 90) return m === 1 ? "about a minute" : `about ${m} minutes`;
  const h = Math.round(seconds / 1800) / 2;
  return `about ${h} hours`;
}

function useOnBattery(): boolean {
  const [onBattery, setOnBattery] = useState(false);
  useEffect(() => {
    type Battery = EventTarget & { charging: boolean };
    const nav = navigator as Navigator & { getBattery?: () => Promise<Battery> };
    let battery: Battery | null = null;
    const check = () => setOnBattery(!!battery && !battery.charging);
    nav.getBattery?.().then((b) => { battery = b; check(); b.addEventListener("chargingchange", check); }).catch(() => {});
    return () => battery?.removeEventListener("chargingchange", check);
  }, []);
  return onBattery;
}

export function SpeedCheck({ ready = true }: { ready?: boolean }) {
  const h = useHost();
  const onBattery = useOnBattery();
  const [pages, setPages] = useState("20");
  if (!h) return null;
  const n = Math.max(1, Math.min(5000, Math.floor(Number(pages)) || 0));
  const plug = onBattery ? " Your laptop is on battery: it's faster plugged in." : "";
  return (
    <div className="ws-speed" data-testid="speed">
      <strong>How long will cleaning take on your computer?</strong>
      {h.timing ? (
        <p role="status">Testing: cleaning two made-up pages, one like a PDF you downloaded and one like a scan. This
          takes about a minute, longer on an older computer.</p>
      ) : h.speed ? (
        <>
          <p>About {perPage(h.speed.text)} a page for PDFs you downloaded, and about {perPage(h.speed.picture)} a page
            for scans and photos.{plug}</p>
          <label className="ws-speed-pages">
            For a document of
            <input type="number" min={1} max={5000} inputMode="numeric" value={pages}
                   onChange={(e) => setPages(e.target.value)} aria-label="Number of pages" />
            pages:
          </label>
          <ul>
            <li>a PDF you downloaded: <strong>{about(n * h.speed.text)}</strong></li>
            <li>a scan, or a PDF with no text you can select: <strong>{about(n * h.speed.picture)}</strong></li>
          </ul>
          <p className="small">Measured on sample pages. Pages crowded with small print take longer, and so does a
            document that needs a second look.</p>
          <button type="button" className="wbtn" disabled={!ready} onClick={() => HOST!.timeSpeed()}>Test again</button>
        </>
      ) : (
        <>
          <p>Test it once and Taxonymous can tell you how long a document of any length will take. It cleans two
            made-up pages, nothing of yours, and takes about a minute.{plug}</p>
          <button type="button" className="wbtn primary" disabled={!ready} onClick={() => HOST!.timeSpeed()}>
            Test my computer's speed</button>
        </>
      )}
      {h.timingError && !h.timing && <p className="ws-start-error" role="alert">{h.timingError}</p>}
    </div>
  );
}
