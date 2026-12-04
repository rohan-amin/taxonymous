// The workspace: files on the left, the document in the middle, My profile on the right.
// Talks to the same local API as the classic review screen (../App.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, DragEvent, KeyboardEvent, ReactNode, PointerEvent as RPointerEvent } from "react";
import { api, pageImage } from "../api";
import type { Box, DetailKind, DocDetail, DocSummary, FoundEntries, Profile } from "../api";
import { Details } from "../Details";
import { ACCOUNT_TYPES, ADDRESS_TYPES, DETAIL_FORMS, ROLE_NAME } from "../fields";
import { SpeedCheck } from "./Speed";
import { AddForm, WordLayer, around, popoverPlace, usePageWords } from "./ClickToAdd";
import { FileControls } from "./FileControls";
import { HOST } from "./host";
import type { Pending, Picked } from "./ClickToAdd";
import { DOT, checked, plain, readable, removedList, timeLeft } from "./messages";
import type { Tone } from "./messages";
import "./workspace.css";

const ACCEPT = ".pdf,.jpg,.jpeg,.png,.tif,.tiff,.heic,.heif,.webp";
// zoom: a scale, or fit the page's width or the whole page to the window
export type Zoom = number | "width" | "page";
const STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const clampScale = (k: number) => Math.max(0.25, Math.min(4, k));
export const zoomStep = (k: number, up: boolean) =>
  up ? STEPS.find((s) => s > k * 1.01) ?? 4 : [...STEPS].reverse().find((s) => s < k * 0.99) ?? 0.25;
const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(`tx-${k}`);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(`tx-${k}`, JSON.stringify(v));
    } catch {
      /* not kept: fine */
    }
  },
};

const GROUPS: { tone: Tone[]; title: string; accepted?: boolean }[] = [
  { tone: ["look", "stop"], title: "Needs review" },
  { tone: ["work"], title: "Working" },
  { tone: ["new"], title: "Not cleaned yet" },
  { tone: ["ok"], title: "Checked" },
  // didn't pass, and you chose to save it as it is: ready to save, but never called checked
  { tone: ["ok"], title: "Saving as it is", accepted: true },
];
const inGroup = (g: (typeof GROUPS)[number], d: DocSummary, tone: Tone | undefined) =>
  !!tone && g.tone.includes(tone) && !!g.accepted === !!d.accepted;
// what can be saved: checked, or saved as it is
const saveable = (d: DocSummary) => d.status === "passed" || !!d.accepted;

// in the Mac app's window (tools/native_window.py): its toolbar has the buttons and drags
// the window, so the page's top band holds nothing clickable. Kept for this tab, like the token.
// in the browser app (web/static/boot.js, ./host.ts): your Taxonymous file is in the top bar,
// and saving safe copies goes through the page, which writes them to a folder you choose
// (Chrome, Edge) or downloads them (Safari, Firefox)

const NATIVE = (() => {
  const asked = new URL(window.location.href).searchParams.get("native") === "1";
  try {
    if (asked) sessionStorage.setItem("taxonymous-native", "1");
    return asked || sessionStorage.getItem("taxonymous-native") === "1";
  } catch {
    return asked;
  }
})();

const same = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
const mask = (v: string) => v.replace(/[A-Za-z0-9](?=(?:[^A-Za-z0-9]*[A-Za-z0-9]){4})/g, "•");

// a drawer edge you drag (or move with the arrow keys) to set its width
function Grip({ label, width, setWidth, side }: { label: string; width: number; setWidth: (w: number) => void;
                                                   side: "left" | "right" }) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [active, setActive] = useState(false);
  const clamp = (w: number) => Math.max(200, Math.min(560, Math.round(w)));
  const down = (e: RPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: width };
    setActive(true);
  };
  const move = (e: RPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const dx = e.clientX - start.current.x;
    setWidth(clamp(start.current.w + (side === "left" ? dx : -dx)));
  };
  const up = () => {
    start.current = null;
    setActive(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (step) {
      e.preventDefault();
      setWidth(clamp(width + (side === "left" ? step : -step)));
    }
  };
  return <div className={`ws-grip${active ? " active" : ""}`} role="separator" aria-orientation="vertical"
              aria-label={label} aria-valuenow={width} aria-valuemin={200} aria-valuemax={560} tabIndex={0}
              onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key} />;
}

export const WELCOME_STEPS: [string, string][] = [
  ["Tell it what to protect, once", "Add a document and click your name, SSN and account numbers on it. Or type them into My profile."],
  ["Removed from every document", "Each document you add is cleaned of them automatically, however they're printed, scans and photos included."],
  ["Review", "Spot something else of yours? Click to remove it everywhere, or draw a box to remove it from that document only."],
  ["Checked again", "Every copy is read again from scratch, the way a person or an AI would. It's only ready when none of your details turn up."],
  ["Share the safe copies", "Save them and drag them into your AI assistant. Your originals never change."],
];

export function LocalBanner() {
  return (
    <div className="ws-local-banner">
      <span className="ws-lock" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 16 16">
          <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </span>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <strong>Everything stays on your computer</strong>
        <p>Your documents and details are never uploaded. You can even turn off your Wi-Fi and Taxonymous will still work.</p>
        <p className="strong">You're always in control of your sensitive information: only the safe copies you choose to share ever leave your computer.</p>
      </div>
    </div>
  );
}

function Welcome({ onClose }: { onClose: (hide: boolean) => void }) {
  const [hide, setHide] = useState(store.get("welcome-hidden", false));
  const steps = WELCOME_STEPS;
  return (
    <div className={`ws-welcome${NATIVE ? " native" : ""}`} role="dialog" aria-label="Welcome to Taxonymous">
      <div className="ws-welcome-inner">
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <h1>Share your tax documents with AI, without sharing who you are.</h1>
          <p style={{ fontSize: 15, color: "var(--w-muted)" }}>
            Remove your identity. Preserve your financial context.
          </p>
        </div>
        <LocalBanner />
        <ol className="ws-steps">
          {steps.map(([t, b], i) => (
            <li key={t}><span className="n">{i + 1}</span><strong>{t}</strong><p>{b}</p></li>
          ))}
        </ol>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 16 }}>
          <button type="button" className="wbtn primary" style={{ height: 34, padding: "0 20px", fontSize: 14 }}
                  onClick={() => onClose(hide)}>Get started</button>
          {HOST ? null : (  // the browser app opens on its start screen, not this
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} />
              Don't show this when Taxonymous opens
            </label>
          )}
        </div>
        <p style={{ color: "var(--w-muted)", fontSize: 12 }}>You can see this again from How it works, at the top of the window.</p>
      </div>
    </div>
  );
}

// where one profile entry was removed: chosen in My profile, outlined in the document
export interface Highlight {
  entry: string;
  label: string;
  placeholders: string[];
}

type Entry = [string, string, string];
const ACCOUNT_NAME: Record<string, string> = Object.fromEntries(ACCOUNT_TYPES.filter(([v]) => v).map(([v, l]) => [v, l]));
const ADDRESS_NAME: Record<string, string> = Object.fromEntries(ADDRESS_TYPES.filter(([v]) => v).map(([v, l]) => [v, l]));
const ROLE_TITLE: Record<string, string> = {
  taxpayer: "You", spouse: "Spouse", dependent: "Dependent", grantor: "Grantor", trustee: "Trustee",
  successor_trustee: "Successor trustee", beneficiary: "Beneficiary", executor: "Executor", decedent: "Decedent",
};
// what a group's entries are called, for "10 EINs"
const NOUN: Record<string, string> = {
  Addresses: "addresses", Accounts: "accounts", Phones: "phones", Emails: "emails", Cards: "cards",
  "Your EINs": "EINs", "Other numbers": "numbers", "Tax preparer": "preparers",
}; // label, value (masked), entry id ("person:0", "acct:1")

function Where({ entry, label, found, onShow }: {
  entry: string; label: string; found: FoundEntries | null; onShow: (h: Highlight, doc: string) => void;
}) {
  const f = found?.[entry];
  if (!found) return <div className="ws-where">Looking…</div>;
  if (!f || !f.total) return <div className="ws-where">Not removed from any document yet.</div>;
  const docs = f.documents.length;
  return (
    <div className="ws-where" data-testid="where">
      <span>Removed from {docs} document{docs === 1 ? "" : "s"} · {f.total} place{f.total === 1 ? "" : "s"}</span>
      {f.documents.map((d) => (
        <button type="button" key={d.id} className="ws-where-doc"
                onClick={() => onShow({ entry, label, placeholders: f.placeholders }, d.id)}>
          <span className="name">{d.name}</span>
          <small>{d.places} · page{d.pages.length === 1 ? "" : "s"} {pageList(d.pages)}</small>
        </button>
      ))}
    </div>
  );
}

const pageList = (ps: number[]) => {
  const out: string[] = [];
  for (let i = 0; i < ps.length; i++) {
    let j = i;
    while (j + 1 < ps.length && ps[j + 1] === ps[j] + 1) j++;
    out.push(j > i ? `${ps[i]}–${ps[j]}` : `${ps[i]}`);
    i = j;
  }
  return out.join(", ");
};

function ProfileDrawer({ profile, found, onShow }: {
  profile: Profile | null; found: FoundEntries | null; onShow: (h: Highlight, doc: string) => void;
}) {
  const groups: { title: string; items: Entry[]; person?: boolean }[] = [];
  if (profile) {
    profile.people.forEach((p, i) => {
      const e = `person:${p.id ?? i}`;
      const items: Entry[] = [["Name", p.name, e]];
      if (p.ssn) items.push(["SSN", mask(p.ssn), e]);
      if (p.dob) items.push(["Born", mask(p.dob), e]);
      if (p.employer) items.push(["Employer", p.employer, e]);
      groups.push({ title: ROLE_TITLE[p.role] ?? "Person", items, person: true });
    });
    if (profile.addresses.length) {
      groups.push({ title: "Addresses", items: profile.addresses.map((a, i) => [ADDRESS_NAME[a.type ?? ""] ?? "Address", [a.street, a.city, a.state, a.zip].filter(Boolean).join(", "), `addr:${a.id ?? i}`]) });
    }
    if (profile.accounts.length) {
      groups.push({ title: "Accounts", items: profile.accounts.map((a, i) => [ACCOUNT_NAME[a.type ?? ""] ?? (a.institution || "Account"), mask(a.number), `acct:${a.id ?? i}`]) });
    }
    if (profile.phones.length) groups.push({ title: "Phones", items: profile.phones.map((x) => ["Phone", x, `phone:${x.replace(/\D/g, "").slice(-10)}`]) });
    if (profile.emails.length) groups.push({ title: "Emails", items: profile.emails.map((x) => ["Email", x, `email:${x.trim().toLowerCase()}`]) });
    if (profile.cards.length) groups.push({ title: "Cards", items: profile.cards.map((c, i) => [c.description || "Card", mask(c.number), `card:${c.id ?? i}`]) });
    if (profile.eins.length) groups.push({ title: "Your EINs", items: profile.eins.map((e, i) => [e.description || "EIN", mask(e.ein), `ein:${e.id ?? i}`]) });
    if (profile.numbers.length) groups.push({ title: "Other numbers", items: profile.numbers.map((x, i) => [x.description || "Number", mask(x.number), `id:${x.id ?? i}`]) });
    if (profile.preparers.length) groups.push({ title: "Tax preparer", items: profile.preparers.map((x, i) => ["Preparer", x.name || x.firm, `preparer:${x.id ?? i}`]) });
  }
  const n = groups.reduce((a, g) => a + g.items.length, 0);
  const [open, setOpen] = useState<string | null>(null); // the entry whose "where" is showing
  const [groupsOpen, setGroupsOpen] = useState<Set<string>>(new Set()); // "5 accounts", opened in place
  const places = (entry: string) => found?.[entry]?.total ?? 0;
  const toggle = (entry: string) => setOpen(open === entry ? null : entry);
  const row = ([label, value, entry]: Entry, title: string, sub = false) => (
    <div key={entry}>
      <button type="button" className={`ws-prow${sub ? " sub" : ""}${open === entry ? " on" : ""}`}
              onClick={() => toggle(entry)} aria-expanded={open === entry}>
        <span>{!sub && <i className="ws-disclose" aria-hidden="true" />}{sub ? label : title}</span>
        <strong>{value}</strong>
        {found && <em>{places(entry)}</em>}
      </button>
      {open === entry && <Where entry={entry} label={value} found={found} onShow={onShow} />}
    </div>
  );
  return (
    <div className="ws-drawer-scroll" style={{ padding: "4px 8px 16px" }}>
      <p className="ws-note">Removed from <strong>all documents</strong>, in any format it's printed. The number is how many
        places it was removed; click one to see where.</p>
      {!n && <p className="ws-note" style={{ border: "1px dashed var(--w-line-strong)", borderRadius: 8, padding: 12, margin: "8px 6px" }}>
        Nothing yet. Choose Click a value and click your name on a document, or choose Edit to type it.</p>}
      {n > 0 && (
        <div className="ws-psummary" data-testid="profile-summary">
          {groups.map((g, i) => {
            if (g.person || g.items.length === 1) return row(g.items[0], g.title);
            const shown = groupsOpen.has(g.title);
            return (
              <div key={`${g.title}${i}`}>
                <button type="button" className="ws-prow" aria-expanded={shown} onClick={() => {
                  const next = new Set(groupsOpen);
                  if (shown) next.delete(g.title); else next.add(g.title);
                  setGroupsOpen(next);
                }}>
                  <span><i className="ws-disclose" aria-hidden="true">{shown ? "▾" : "▸"}</i>{g.title}</span>
                  <strong>{g.items.length} {NOUN[g.title] ?? "entries"}</strong>
                  {found && <em>{g.items.reduce((a, [, , e]) => a + places(e), 0)}</em>}
                </button>
                {shown && g.items.map((item) => row(item, g.title, true))}
              </div>
            );
          })}
        </div>
      )}
      <p className="ws-note" style={{ marginTop: 8 }}>Boxes you draw aren't listed here. They stay on their own document.</p>
    </div>
  );
}

function DocView({ summary, hasProfile, zoom, setZoom, scaleNow, side, setSide, onChanged, pending, onPend, tray,
                   allDone, onFinish, onOpenSave, finishLabel, highlight, onClearHighlight, showName }: {
  summary: DocSummary; hasProfile: boolean; zoom: Zoom; setZoom: (z: Zoom) => void;
  scaleNow: { current: number };
  side: "redacted" | "original"; setSide: (s: "redacted" | "original") => void;
  onChanged: () => void | Promise<void>;
  // what's waiting to be removed (every document's), adding to it (a detail is checked first), and its bar
  pending: Pending[]; onPend: (p: Pending) => Promise<void>; tray: ReactNode;
  allDone: boolean; onFinish: () => void; finishLabel: string; // some checked: saving them is the next step
  onOpenSave: () => void; // the safe copies summary, with its Save button
  highlight: Highlight | null; onClearHighlight: () => void; // a profile entry's boxes, outlined
  showName: boolean; // the file name, only while the documents list (which shows it) is hidden
}) {
  const [detail, setDetail] = useState<DocDetail | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [picking, setPicking] = useState(false);
  const [labelsKnown, setLabelsKnown] = useState(() => store.get("labels-known", false));
  const [picked, setPicked] = useState<Picked | null>(null);
  const [drag, setDrag] = useState<{ page: number; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);  // asking: save it as it is?
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (accepting) keepRef.current?.focus(); }, [accepting]);
  const id = summary.id;

  useEffect(() => {
    let live = true;
    api.document(id).then((d) => live && setDetail(d)).catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
  }, [id, summary.version, summary.status]);
  useEffect(() => { setDrawing(false); setPicking(false); setPicked(null); }, [id]);
  const mine = pending.filter((p) => p.doc === id);
  const { words, reading, failed } = usePageWords(id, detail?.pages.length ?? 0, picking);
  useEffect(() => { if (failed) setError(failed); }, [failed]);

  // a click picks a word (the engine grows it to the whole value); shift-click adds the words up to it
  const pick = async (page: number, i: number, extend: boolean) => {
    let chosen = [i];
    if (extend && picked && picked.page === page) {
      const all = [...picked.words, i];
      const lo = Math.min(...all), hi = Math.max(...all);
      chosen = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
    }
    setPicked({ page, words: chosen, suggestion: null });
    try {
      const s = await api.suggest(id, page, chosen);
      setPicked((p) => (p && p.page === page && p.words.join() === chosen.join()
        ? { page, words: s.words, suggestion: s } : p));
    } catch (e) {
      setPicked(null);
      setError((e as Error).message);
    }
  };

  const msg = plain(summary, hasProfile);
  const processed = summary.version > 0;
  const showing = processed ? side : "original";
  // the scale pages are drawn at: fitted to the viewer's size, or as chosen
  const viewer = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<[number, number]>([0, 0]);
  useEffect(() => {
    const el = viewer.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom([el.clientWidth, el.clientHeight]));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const widest = Math.max(1, ...(detail?.pages ?? []).map(([w]) => w));
  const tallest = Math.max(1, ...(detail?.pages ?? []).map(([, h]) => h));
  const fitWidth = room[0] ? Math.min(2, (room[0] - 48) / widest) : 1;
  const fitPage = room[1] ? Math.min(fitWidth, (room[1] - 40) / tallest) : 1;
  const scale = clampScale(zoom === "width" ? fitWidth : zoom === "page" ? fitPage : zoom);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  scaleNow.current = scale;
  // page images follow the scale once it settles (a pinch changes it many times a second)
  const [settled, setSettled] = useState(scale);
  useEffect(() => {
    const t = setTimeout(() => setSettled(scale), 250);
    return () => clearTimeout(t);
  }, [scale]);
  const dpi = Math.min(288, Math.max(72, Math.round((72 * settled * (window.devicePixelRatio || 1)) / 24) * 24));

  // trackpad pinch (and ⌘ or ctrl with the scroll wheel) zooms the document, around the pointer
  useEffect(() => {
    const el = viewer.current;
    if (!el) return;
    const zoomAt = (k: number, x: number, y: number) => {
      const before = scaleRef.current, after = clampScale(k);
      const r = el.getBoundingClientRect();
      const px = x - r.left, py = y - r.top;
      const cx = (el.scrollLeft + px) / before, cy = (el.scrollTop + py) / before;
      scaleRef.current = after;
      setZoom(after);
      requestAnimationFrame(() => { el.scrollLeft = cx * after - px; el.scrollTop = cy * after - py; });
    };
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomAt(scaleRef.current * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
    };
    // Safari and the Mac app's web view report a pinch as gesture events
    let start = 1;
    type Gesture = Event & { scale: number; clientX: number; clientY: number };
    const gstart = (e: Event) => { e.preventDefault(); start = scaleRef.current; };
    const gchange = (e: Event) => {
      e.preventDefault();
      const g = e as Gesture;
      zoomAt(start * g.scale, g.clientX, g.clientY);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("gesturestart", gstart);
    el.addEventListener("gesturechange", gchange);
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("gesturestart", gstart);
      el.removeEventListener("gesturechange", gchange);
    };
  }, [setZoom]);

  // where the check could still read something (a failed document): each spot, or its page
  const [leaksOn, setLeaksOn] = useState(false);
  const leaks = useMemo(() => (detail?.report?.issues ?? [])
    .filter((i) => ["ocr", "text"].includes(i.check) && i.page)
    .flatMap((i) => (i.rects?.length ? i.rects : [[0, 0, 0, 0]]).map((rect) => ({ page: i.page! - 1, rect })))
    .sort((a, b) => a.page - b.page || a.rect[1] - b.rect[1]), [detail]);
  useEffect(() => { if (!leaks.length) setLeaksOn(false); }, [leaks]);
  useEffect(() => { if (highlight) setLeaksOn(false); }, [highlight]);
  // the highlighted entry's boxes in this document, or where the check still reads something,
  // and stepping through them
  const marks = useMemo(() => (leaksOn ? leaks : highlight && detail ? detail.regions.filter((r) => highlight.placeholders.includes(r.placeholder))
    .sort((a, b) => a.page - b.page || a.rect[1] - b.rect[1]) : []), [leaksOn, leaks, highlight, detail]);
  const at = useRef(-1);
  const [current, setCurrent] = useState(0);  // the mark in view (for clearing one)
  const [clearing, setClearing] = useState(false);  // asking: nothing of yours in this spot?
  const jump = useCallback((step: number) => {
    const el = viewer.current;
    if (!el || !marks.length) return;
    at.current = (at.current + step + marks.length) % marks.length;
    setCurrent(at.current);
    setClearing(false);
    const m = marks[at.current];
    const page = el.querySelector<HTMLElement>(`[data-page="${m.page}"]`);
    if (!page) return;
    // measured from the viewer itself (offsetTop counts from whatever ancestor is positioned)
    const top = el.scrollTop + page.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTo({ top: top + m.rect[1] * scaleRef.current - el.clientHeight / 3, behavior: "smooth" });
  }, [marks]);
  useEffect(() => { at.current = -1; if (marks.length) requestAnimationFrame(() => jump(1)); }, [marks, jump]);
  useEffect(() => { if (highlight) { setPicking(false); setDrawing(false); setPicked(null); } }, [highlight]);

  const toPoint = (e: RPointerEvent<HTMLDivElement>, w: number) => {
    const r = e.currentTarget.getBoundingClientRect();
    const k = r.width / w;
    return [(e.clientX - r.left) / k, (e.clientY - r.top) / k];
  };
  const clean = async () => {
    try {
      await api.run(id);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section className="ws-doc" aria-label="Document">
      <div className="ws-doc-head">
        <div className="ws-doc-title">
          <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
            {showName && <span className="file">{summary.folder ? `${summary.folder.replaceAll("/", " / ")} / ` : ""}{summary.name}</span>}
            <div className={`ws-banner compact ${msg.tone}`} role="status" data-testid="status">
              <span className={`ws-dot ${DOT[msg.tone]}`} aria-hidden="true" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong>{msg.title}</strong>
                <span className="sub">{msg.body}</span>
                {summary.status === "passed" && detail?.report && (
                  <details className="ws-checked" data-testid="checked">
                    <summary>What was checked</summary>
                    <ul>{checked(detail.report, detail.redactions).map(([b, rest]) =>
                      <li key={b + rest}>{b && <strong>{b}</strong>} {rest}</li>)}</ul>
                    {!!detail.fine?.length && <button type="button" className="wbtn quiet" onClick={async () => {
                      try {  // the last first: each removal renumbers what comes after it
                        for (let i = detail.fine!.length - 1; i >= 0; i--) await api.unclearSpot(id, i);
                        onChanged();
                      } catch (e) {
                        setError((e as Error).message);
                      }
                    }}>Check the spots you cleared again</button>}
                    <p>Only what's in My profile, and anything shaped like an SSN, is removed. Look the copy over
                      before you share it.</p>
                  </details>
                )}
                {summary.status === "running" && summary.progress?.fraction != null &&
                  <div className="ws-bar work" role="progressbar" aria-label="How far cleaning has got"
                       aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(summary.progress.fraction * 100)}>
                    <div style={{ width: `${summary.progress.fraction * 100}%` }} />
                  </div>}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 6, flex: "none" }}>
            {!processed && hasProfile && summary.status === "new" &&
              <button type="button" className="wbtn" onClick={clean}>Clean this document</button>}
            {summary.status === "failed" && leaks.length > 0 &&
              <button type="button" className={`wbtn${summary.accepted ? "" : " primary"}`}
                      onClick={() => { onClearHighlight(); setSide("redacted"); setLeaksOn(true); }}>
                Show me</button>}
            {summary.acceptable && !summary.accepted &&
              <button type="button" className="wbtn" onClick={() => setAccepting(true)}>Save as it is…</button>}
            {summary.accepted &&
              <button type="button" className="wbtn quiet" onClick={async () => {
                try {
                  await api.unaccept(id);
                  await onChanged();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}>Don't save as it is</button>}
            {allDone && <button type="button" className="wbtn primary" onClick={onFinish}>{finishLabel}</button>}
          </div>
        </div>
        <div className="ws-tools">
          <div className="ws-modes" role="group" aria-label="Remove more">
            <button type="button" className={`ws-mode${picking ? " on" : ""}`} aria-pressed={picking}
                    disabled={!detail?.pages.length}
                    onClick={() => { setPicking(!picking); setPicked(null); setDrawing(false); }}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l8 6-3.5.8L10.5 13l-1.8.8-2-4.2L4 12z" fill="currentColor" /></svg>
              <span><strong>Click a value</strong><small>From all documents</small></span>
            </button>
            <button type="button" className={`ws-mode${drawing ? " on" : ""}`}
                    onClick={() => { setDrawing(!drawing); setPicking(false); setPicked(null); }}
                    disabled={!processed} aria-pressed={drawing}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="4" width="11" height="8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.5 1.5" /></svg>
              <span><strong>Draw a box</strong><small>This document only</small></span>
            </button>
          </div>
          <span style={{ flex: 1 }} />
          <div className="seg" role="group" aria-label="Show">
            <button type="button" className={showing === "original" ? "on" : ""} onClick={() => setSide("original")}>Original</button>
            <button type="button" className={showing === "redacted" ? "on" : ""} onClick={() => setSide("redacted")} disabled={!processed}>Safe copy</button>
          </div>
          <div className="seg" role="group" aria-label="Fit">
            <button type="button" className={zoom === "width" ? "on" : ""} onClick={() => setZoom("width")}>Fit width</button>
            <button type="button" className={zoom === "page" ? "on" : ""} onClick={() => setZoom("page")}>Fit page</button>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <button type="button" className="wbtn icon" aria-label="Zoom out" onClick={() => setZoom(zoomStep(scale, false))}>−</button>
            <span style={{ minWidth: 40, textAlign: "center", fontSize: 12, fontWeight: 600 }} aria-label="Zoom">{Math.round(scale * 100)}%</span>
            <button type="button" className="wbtn icon" aria-label="Zoom in" onClick={() => setZoom(zoomStep(scale, true))}>+</button>
          </div>
        </div>
        {error && <div className="ws-banner stop" role="alert"><div><strong>That didn't work</strong><span>{error}</span></div>
          <button type="button" className="wbtn quiet" onClick={() => setError(null)} style={{ marginLeft: "auto" }}>OK</button></div>}
      </div>
      {accepting && (
        <div className="ws-scrim center" onClick={(e) => e.currentTarget === e.target && setAccepting(false)}>
          <div className="ws-confirm" role="alertdialog" aria-label="Save as it is" data-testid="accept"
               onKeyDown={(e) => { if (e.key === "Escape") setAccepting(false); }}>
            <strong>Save “{summary.name}” as it is?</strong>
            <p>The check could still read <b>{readable(summary.issues ?? [])}</b>. Choose Show me to look first.</p>
            <p>Save it only if what's there is fine to share: it isn't yours, or you don't mind it showing. Nothing
              else is changed, and the copy isn't cleaned again.</p>
            <div className="ws-confirm-foot">
              <button type="button" className="wbtn" ref={keepRef} onClick={() => setAccepting(false)}>Cancel</button>
              <button type="button" className="wbtn primary" onClick={async () => {
                setAccepting(false);
                try {
                  await api.accept(id);
                  await onChanged();
                  onOpenSave();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}>Save as it is</button>
            </div>
          </div>
        </div>
      )}
      {marks.length > 0 && leaksOn && (() => {
        const spot = leaks[current] ?? leaks[0];
        const located = spot.rect[2] > spot.rect[0];
        return clearing ? (
          <div className="ws-hintbar where" role="alertdialog" data-testid="leaks">
            <span>Skip this spot when checking? Only if none of your details are there: compare it in the Original
              and the Safe copy. Everything else on page {spot.page + 1} is still checked.</span>
            <button type="button" className="wbtn primary" onClick={async () => {
              setClearing(false);
              try {
                await api.clearSpot(id, spot.page, spot.rect);
                onChanged();
              } catch (e) {
                setError((e as Error).message);
              }
            }}>Skip this spot</button>
            <button type="button" className="wbtn quiet" onClick={() => setClearing(false)}>Cancel</button>
          </div>
        ) : (
          <div className="ws-hintbar where" role="status" data-testid="leaks">
            <span>Outlined: where the check could still read your details, on page {spot.page + 1}
              {leaks.length > 1 ? ` (${current + 1} of ${leaks.length})` : ""}. If it's yours, draw a box over it, then
              clean again.{located ? "" : " The check couldn't tell where on the page, so look it over."}</span>
            {located && <button type="button" className="wbtn quiet" onClick={() => setClearing(true)}>Nothing of mine here</button>}
            {leaks.length > 1 && <button type="button" className="wbtn quiet" onClick={() => jump(1)}>Next ›</button>}
            <button type="button" className="wbtn quiet" onClick={() => setLeaksOn(false)}>Done</button>
          </div>
        );
      })()}
      {marks.length > 0 && highlight && !leaksOn && (
        <div className="ws-hintbar where" role="status" data-testid="highlight">
          <span>Outlined: where <strong>{highlight.label}</strong> was removed in this document, {marks.length} box{marks.length === 1 ? "" : "es"}.</span>
          <button type="button" className="wbtn quiet" onClick={() => jump(1)}>Next ›</button>
          <button type="button" className="wbtn quiet" onClick={onClearHighlight}>Clear</button>
        </div>
      )}
      {tray}
      {(drawing || picking) && (
        <div className="ws-hintbar" role="status">
          <span>{drawing ? "Drag over anything to black it out on this document only. Draw as many as you like, then clean once."
            : reading !== null && !words.has(reading) ? `Reading page ${reading + 1}…`
              : "Click your name, an account number, or anything else of yours. Add as many as you like, then clean once."}</span>
          <button type="button" className="wbtn quiet" onClick={() => { setDrawing(false); setPicking(false); setPicked(null); }}>Done</button>
        </div>
      )}
      <div className="ws-viewer" ref={viewer}>
        {!detail && <div className="ws-empty">Loading…</div>}
        {detail?.pages.map(([w, h], n) => {
          // drawn boxes as saved, not as the last run drew them: they stay while it runs again
          const local = detail.added.filter((r) => r.page === n);
          const others = showing === "original" ? detail.regions.filter((r) => r.page === n && r.source !== "manual") : [];
          const box = (rect: number[]): CSSProperties => ({
            left: `${(rect[0] / w) * 100}%`, top: `${(rect[1] / h) * 100}%`,
            width: `${((rect[2] - rect[0]) / w) * 100}%`, height: `${((rect[3] - rect[1]) / h) * 100}%`,
          });
          return (
            <div key={n} data-page={n} className={`ws-page${drawing ? " drawing" : ""}${picking ? " picking" : ""}`}
                 style={{ width: w * scale, height: h * scale }}
                 onPointerDown={(e) => {
                   if (!drawing) return;
                   e.currentTarget.setPointerCapture(e.pointerId);
                   const [x, y] = toPoint(e, w);
                   setDrag({ page: n, x0: x, y0: y, x1: x, y1: y });
                 }}
                 onPointerMove={(e) => {
                   if (!drag || drag.page !== n) return;
                   const [x, y] = toPoint(e, w);
                   setDrag({ ...drag, x1: x, y1: y });
                 }}
                 onPointerUp={() => {
                   if (!drag) return;
                   const r: [number, number, number, number] = [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
                     Math.max(drag.x0, drag.x1), Math.max(drag.y0, drag.y1)];
                   if (r[2] - r[0] > 4 && r[3] - r[1] > 4) onPend({ type: "box", doc: id, page: n, rect: r });
                   setDrag(null);
                 }}>
              <img src={pageImage(id, n, showing, dpi, detail.version)} alt={`${showing === "original" ? "Original" : "Safe copy"}, page ${n + 1}`} draggable={false} />
              {others.map((r, i) => <div key={`o${i}`} className="ws-region mine" style={box(r.rect)} title={`Removed: ${r.kind}`} />)}
              {local.map((r, i) => <div key={`l${i}`} className="ws-local" style={box(r.rect)}>THIS DOC ONLY</div>)}
              <span className="ws-pageno" aria-hidden="true">Page {n + 1} of {detail.pages.length}</span>
              {marks.filter((r) => r.page === n && r.rect[2] > r.rect[0]).map((r, i) =>
                <div key={`h${i}`} className="ws-mark" style={box(r.rect)} />)}
              {mine.filter((p) => p.page === n).map((p, i) => p.type === "box"
                ? <div key={`p${i}`} className="ws-local pending" style={box(p.rect)}>THIS DOC ONLY</div>
                : <div key={`p${i}`} className="ws-pend" style={box(p.rect)} title="Waiting to be removed" />)}
              {drag && drag.page === n && <div className="ws-drag" style={box([Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1),
                Math.max(drag.x0, drag.x1), Math.max(drag.y0, drag.y1)])} />}
              {picking && words.has(n) && <WordLayer words={words.get(n)!} size={[w, h]}
                covered={[...detail.regions.filter((r) => r.page === n).map((r) => r.rect),
                  ...mine.filter((p) => p.type === "detail" && p.page === n).map((p) => p.rect)]}
                picked={picked?.page === n ? picked.words : []} onPick={(i, extend) => pick(n, i, extend)} />}
              {picking && picked?.page === n && words.has(n) &&
                <AddForm key={picked.words.join()} picked={picked}
                         already={!!picked.suggestion && pending.some((p) => p.type === "detail"
                           && same(p.text) === same(picked.suggestion!.text))}
                         style={popoverPlace(words.get(n)!, picked.words, [w, h])}
                         onCancel={() => setPicked(null)}
                         onAdd={async (kind, item) => {
                           const rect = around(picked.words.map((i) => words.get(n)![i].rect));
                           await onPend({ type: "detail", doc: id, page: n, rect, kind, item,
                                          text: picked.suggestion?.text ?? "" });
                           setPicked(null);
                         }} />}
            </div>
          );
        })}
        {detail && (
          <div className="ws-legend">
            <span><span className="ws-swatch" style={{ background: "#1d1d1b" }} />From My profile: removed from all documents</span>
            <span><span className="ws-swatch" style={{ background: "repeating-linear-gradient(135deg,#1f4f80 0 3px,#3a7bc0 3px 6px)" }} />Drawn: this document only</span>
            {mine.length > 0 && <span><span className="ws-swatch pend" />Dashed: waiting to be removed, when you clean again</span>}
            <span style={{ flexBasis: "100%" }}>In the safe copy both are solid black. The stripes are only here, so you can tell them apart.</span>
            {!labelsKnown && <span className="ws-labels-note" style={{ flexBasis: "100%" }}>
              Each box in the safe copy carries a label like &lt;TAXPAYER&gt; or &lt;SPOUSE_SSN&gt;. It tells your AI who
              each detail belongs to, across all your documents. Your real details aren't in it.
              <button type="button" className="wbtn quiet" onClick={() => { store.set("labels-known", true); setLabelsKnown(true); }}>Got it</button>
            </span>}
          </div>
        )}
      </div>
    </section>
  );
}

// what's waiting to be removed, from every document: each can be taken off the list, and one
// button cleans them all at once
const KIND_NAME: Record<string, string> = Object.fromEntries(DETAIL_FORMS.map(({ kind, label }) => [kind, label]));
const MASKED = new Set<DetailKind>(["account", "card", "ein", "number"]);
export const pendingName = (p: Pending, here: string, name: (id: string) => string) => p.type === "box"
  ? `Box on ${p.doc === here ? "this document" : name(p.doc)}, page ${p.page + 1}`
  : `${p.kind === "person" ? ROLE_NAME[p.item.role] ?? "Person" : KIND_NAME[p.kind]}: ${
    MASKED.has(p.kind) ? mask(p.text) : p.text}`;

function Tray({ pending, here, name, onRemove, onApply, applying, error }: {
  pending: Pending[]; here: string; name: (id: string) => string; onRemove: (i: number) => void;
  onApply: () => void; applying: boolean; error: string | null;
}) {
  const nDetails = pending.filter((p) => p.type === "detail").length;
  return (
    <div className="ws-tray" role="region" aria-label="Waiting to be removed" data-testid="pending">
      <div className="ws-tray-text">
        <strong>Waiting to be removed: {pending.length}</strong>
        <span>{nDetails ? "Details go into My profile and come out of every document. " : ""}
          Add everything you see, then clean once.</span>
        <ul>
          {pending.map((p, i) => {
            const label = pendingName(p, here, name);
            return (
              <li key={i} className="ws-chip">
                <span>{label}</span>
                <button type="button" aria-label={`Take “${label}” off the list`} onClick={() => onRemove(i)}>×</button>
              </li>
            );
          })}
        </ul>
        {error && <p className="ws-tray-error" role="alert">{error}</p>}
      </div>
      <button type="button" className="wbtn primary big" onClick={onApply} disabled={applying}>
        {applying ? "Starting…" : "Clean again"}
      </button>
    </div>
  );
}

export function Workspace() {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [hasProfile, setHasProfile] = useState(false);
  const [view, setView] = useState<"work" | "profile">("work");
  const [leftW, setLeftW] = useState(() => store.get("left-w", 280));
  const [rightW, setRightW] = useState(() => store.get("right-w", 260));
  const [leftOpen, setLeftOpen] = useState(() => store.get("left-open", true));
  // My profile starts hidden on a narrower window, so the document has the room; the edge shows its count
  const [rightOpen, setRightOpen] = useState(() => store.get("right-open", window.innerWidth >= 1280));
  const [zoom, setZoom] = useState<Zoom>(() => store.get<Zoom>("zoom-v2", "width"));
  const scaleNow = useRef(1); // the open document's scale, for the menu's zoom in and out
  const [side, setSide] = useState<"redacted" | "original">("redacted");
  const [q, setQ] = useState("");
  const [safeOpen, setSafeOpen] = useState(false);
  const [welcome, setWelcome] = useState(() => !HOST && !store.get("welcome-hidden", false));
  const [dropping, setDropping] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  // removing a document: the right-click menu, then the confirmation
  const [menu, setMenu] = useState<{ doc: DocSummary; x: number; y: number } | null>(null);
  const [removing, setRemoving] = useState<DocSummary | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (removing) cancelRef.current?.focus(); }, [removing]);  // once, as the question opens
  const [found, setFound] = useState<FoundEntries | null>(null);
  // values clicked and boxes drawn, not applied yet: cleaned all at once
  const [pending, setPending] = useState<Pending[]>([]);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => store.set("left-w", leftW), [leftW]);
  useEffect(() => store.set("right-w", rightW), [rightW]);
  useEffect(() => store.set("left-open", leftOpen), [leftOpen]);
  useEffect(() => store.set("right-open", rightOpen), [rightOpen]);
  useEffect(() => store.set("zoom-v2", zoom), [zoom]);

  const loadProfile = useCallback(() => api.profile().then((p) => {
    setProfile(p.profile);
    setHasProfile(p.exists);
  }).catch(() => undefined), []);
  const refresh = useCallback(async () => {
    try {
      const list = await api.documents();
      setDocs(list);
      setSel((s) => (s && list.some((d) => d.id === s) ? s : list[0]?.id ?? null));
    } catch (e) {
      setToast((e as Error).message);
    }
  }, []);
  useEffect(() => { loadProfile(); refresh(); }, [loadProfile, refresh]);
  const working = !!docs?.some((d) => d.status === "queued" || d.status === "running");
  // where each profile entry was removed: read again whenever a document's output changes
  const outputs = (docs ?? []).map((d) => `${d.id}:${d.version}:${d.status}`).join("|");
  useEffect(() => {
    api.found().then((f) => setFound(f.entries)).catch(() => undefined);
  }, [outputs, profile]);
  useEffect(() => {
    const t = setInterval(refresh, working ? 1000 : 4000);
    return () => clearInterval(t);
  }, [working, refresh]);

  const tones = useMemo(() => new Map((docs ?? []).map((d) => [d.id, plain(d, hasProfile).tone])), [docs, hasProfile]);
  const order = useMemo(() => GROUPS.flatMap((g) => (docs ?? []).filter((d) => inGroup(g, d, tones.get(d.id)))), [docs, tones]);
  const current = docs?.find((d) => d.id === sel) ?? null;
  // Delete (or Backspace) on the selected document asks to remove it; Escape closes the menu or question
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (e.key === "Escape") { setMenu(null); setRemoving(null); return; }
      if ((e.key === "Delete" || e.key === "Backspace") && !e.metaKey && current && view === "work"
          && !welcome && !safeOpen && !removing) {
        e.preventDefault();
        setRemoving(current);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [current, view, welcome, safeOpen, removing]);
  const next = useMemo(() => {
    if (!current) return null;
    const i = order.findIndex((d) => d.id === current.id);
    const rest = [...order.slice(i + 1), ...order.slice(0, i)];
    return rest.find((d) => tones.get(d.id) !== "ok") ?? rest[0] ?? null;
  }, [order, current, tones]);
  const prev = useMemo(() => {
    if (!current) return null;
    const i = order.findIndex((d) => d.id === current.id);
    return i > 0 ? order[i - 1] : null;
  }, [order, current]);
  const ready = (docs ?? []).filter(saveable);
  const asIs = ready.filter((d) => d.accepted).length;  // of them, saved as they are

  const detailsOf = (ps: Pending[]) => ps.flatMap((p) => (p.type === "detail" ? [{ kind: p.kind, item: p.item }] : []));
  const boxesOf = (ps: Pending[]) => {
    const out: Record<string, Box[]> = {};
    for (const p of ps) if (p.type === "box") (out[p.doc] ??= []).push({ page: p.page, rect: p.rect });
    return out;
  };
  // a detail is checked with the others already waiting (nothing saved), then waits with them
  const pend = async (p: Pending) => {
    if (p.type === "detail") {
      await api.changes({ details: [...detailsOf(pending), { kind: p.kind, item: p.item }], boxes: {}, check: true });
    }
    setPending((ps) => [...ps, p]);
    setApplyError(null);
  };
  const apply = async () => {
    setApplying(true);
    setApplyError(null);
    try {
      const details = detailsOf(pending);
      const r = await api.changes({ details, boxes: boxesOf(pending), first: sel });
      setPending([]);
      loadProfile();
      refresh();
      const n = r.queued.length;
      setToast([details.length ? `Added ${details.length} detail${details.length === 1 ? "" : "s"} to My profile.` : "",
        n ? `Cleaning ${n} document${n === 1 ? "" : "s"} again.` : ""].filter(Boolean).join(" "));
    } catch (e) {
      setApplyError((e as Error).message);
    } finally {
      setApplying(false);
    }
  };
  // closing the page with something waiting would lose it
  useEffect(() => {
    if (!pending.length) return;
    const stay = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", stay);
    return () => window.removeEventListener("beforeunload", stay);
  }, [pending.length]);

  const upload = useCallback(async (files: FileList | File[]) => {
    const failed: string[] = [];
    let added = 0;
    for (const f of Array.from(files)) {
      try {
        const d = await api.upload(f, "");
        added += 1;
        if (hasProfile) await api.run(d.id).catch(() => undefined);
      } catch (e) {
        const m = (e as Error).message;
        failed.push(m.includes("already in") ? `${f.name} is already in your documents. To add it fresh, right-click it there and remove it first.` : m.startsWith("only PDFs")
          ? `Taxonymous can't open ${f.name}. It works with PDFs and photos.` : `${f.name}: ${m}`);
      }
    }
    setToast([added ? `Added ${added} document${added === 1 ? "" : "s"}.` : "", ...failed].filter(Boolean).join(" "));
    refresh();
  }, [hasProfile, refresh]);

  // commands from the native menu bar (tools/native_window.py) and the keyboard
  const command = useCallback((c: string) => {
    switch (c) {
      case "add": fileInput.current?.click(); break;
      case "toggle-files": setLeftOpen((o) => !o); break;
      case "toggle-profile": setRightOpen((o) => !o); break;
      case "zoom-in": setZoom(zoomStep(scaleNow.current, true)); break;
      case "zoom-out": setZoom(zoomStep(scaleNow.current, false)); break;
      case "zoom-reset": setZoom("width"); break;
      case "next": if (next) setSel(next.id); break;
      case "prev": if (prev) setSel(prev.id); break;
      case "original": setSide("original"); break;
      case "safe": setSide("redacted"); break;
      case "safe-copies": setWelcome(false); setSafeOpen(true); break;
      // My Profile goes to the profile from wherever you are: over the welcome screen or a
      // sheet it would only change what's behind them
      case "profile": setWelcome(false); setSafeOpen(false); setView("profile"); loadProfile(); break;
      case "profile-toggle":
        setSafeOpen(false);
        setView((v) => (v === "profile" && !welcome ? "work" : "profile"));
        setWelcome(false);
        loadProfile();
        break;
      case "welcome": setSafeOpen(false); setWelcome(true); break;
      case "documents": setWelcome(false); setSafeOpen(false); setView("work"); break;
      case "added": // files the native File menu copied into the inbox: clean the new ones
        api.documents().then(async (list) => {
          setDocs(list);
          if (hasProfile) for (const d of list.filter((x) => x.status === "new")) await api.run(d.id).catch(() => undefined);
          refresh();
        }).catch(() => undefined);
        break;
    }
  }, [next, prev, hasProfile, refresh, loadProfile, welcome]);
  useEffect(() => {
    const onToast = (e: Event) => setToast((e as CustomEvent<string>).detail || null);
    window.addEventListener("tx-toast", onToast);
    return () => window.removeEventListener("tx-toast", onToast);
  }, []);
  useEffect(() => {
    const onCmd = (e: Event) => command((e as CustomEvent<string>).detail);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!e.metaKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const map: Record<string, string> = { "=": "zoom-in", "+": "zoom-in", "-": "zoom-out", "0": "zoom-reset",
        "]": "next", "[": "prev", "1": "toggle-files", "2": "toggle-profile", o: "add" };
      const c = map[e.key];
      if (c) { e.preventDefault(); command(c); }
    };
    window.addEventListener("tx-command", onCmd);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("tx-command", onCmd); window.removeEventListener("keydown", onKey); };
  }, [command]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDropping(false);
    if (e.dataTransfer.files.length) upload(e.dataTransfer.files);
  };
  const shown = (docs ?? []).filter((d) => !q.trim() || d.name.toLowerCase().includes(q.trim().toLowerCase()));
  const profileCount = profile ? profile.people.length + profile.addresses.length + profile.accounts.length
    + profile.phones.length + profile.emails.length + profile.cards.length + profile.eins.length
    + profile.numbers.length + profile.preparers.length : 0;
  const total = docs?.length ?? 0;
  const nChecked = ready.length;
  const allDone = total > 0 && nChecked === total && !pending.length;  // nothing waiting to be removed
  // saving needn't wait for every document: one still being cleaned, or that didn't pass, holds
  // back only itself (the summary lists it under Not ready yet)
  const canSave = nChecked > 0 && !pending.length;
  // the finish, in one place: save the checked copies (after a look at the summary), then find them
  const unsaved = ready.filter((d) => !d.exported).length;
  const copies = (n: number) => `${n} safe cop${n === 1 ? "y" : "ies"}`;
  const finishLabel = unsaved ? `Save ${copies(unsaved)}…` : HOST ? `${nChecked} saved` : `${nChecked} saved · Show in Finder`;
  const finish = () => (unsaved || HOST ? setSafeOpen(true)
    : api.reveal().catch(() => setToast("Choose File › Show Safe Copies in Finder.")));
  // the browser app: the page writes them where you choose (it exports each first)
  const saveThrough = async (ids: string[]) => {
    try {
      const where = await HOST!.saveCopies(ids);
      if (where !== null) setToast(`Saved ${copies(ids.length)} to ${where}.`);
    } catch (e) {
      setToast((e as Error).message);
    }
    refresh();
  };
  const removedAll = removedList(ready.reduce((acc, d) => {
    for (const [k, n] of Object.entries(d.redactions ?? {})) acc[k] = (acc[k] ?? 0) + n;
    return acc;
  }, {} as Record<string, number>));
  // a Run all in progress: the jobs in it, how far they have got together, and the time left
  const running = (docs ?? []).filter((d) => d.status === "running" && d.progress);
  const batch = running.length ? (() => {
    const jobs = Math.max(...running.map((d) => d.progress!.jobs));
    const queued = (docs ?? []).filter((d) => d.status === "queued").length;
    const finished = Math.max(0, jobs - queued - running.length);
    const sum = running.reduce((a, d) => a + (d.progress!.fraction ?? 0), 0);
    return { jobs, finished, fraction: (finished + sum) / jobs,
             left: timeLeft(running[0].progress!.batch_eta) };
  })() : null;

  return (
    <div className="ws" onDragOver={(e) => { e.preventDefault(); setDropping(true); }}
         onDragLeave={(e) => e.currentTarget === e.target && setDropping(false)} onDrop={onDrop}>
      {NATIVE ? null : (
        <header className="ws-top">
          <div className="ws-brand">
            <svg width="18" height="18" viewBox="0 0 28 28" aria-hidden="true"><rect x="3" y="2" width="22" height="24" rx="4" fill="none" stroke="currentColor" strokeWidth="2.4" /><rect x="8" y="9" width="12" height="4" rx="1" fill="currentColor" /></svg>
            Taxonymous
          </div>
          <nav aria-label="App">
            {HOST && <FileControls say={setToast} />}
            <button type="button" className="wbtn quiet" onClick={() => setWelcome(true)}>How it works</button>
            <button type="button" className={`wbtn${view === "profile" ? " on" : ""}`} onClick={() => setView(view === "profile" ? "work" : "profile")}>My profile</button>
          </nav>
        </header>
      )}
      <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { if (e.target.files) upload(e.target.files); e.target.value = ""; }} />

      {view === "profile" ? (
        <div className="ws-profile-view">
          <Details onSaved={loadProfile} onRunAll={() => { api.runAll().then(refresh); setView("work"); }}
                   back={<button type="button" className="wbtn quiet" onClick={() => { setView("work"); loadProfile(); }}>‹ Back to documents</button>} />
        </div>
      ) : (
        <div className="ws-body">
          {leftOpen ? (
            <>
              <nav className="ws-drawer left" style={{ width: leftW }} aria-label="Your documents">
                <div className="ws-drawer-head">
                  <strong>Documents</strong>
                  <button type="button" className="wbtn quiet" onClick={() => setLeftOpen(false)} aria-label="Hide the document list">‹ Hide</button>
                </div>
                <div className="ws-drawer-tools">
                  <button type="button" className="wbtn primary" onClick={() => fileInput.current?.click()}>Add documents…</button>
                  <input className="search" type="search" placeholder="Filter by file name" aria-label="Filter by file name" value={q} onChange={(e) => setQ(e.target.value)} />
                  {batch ? <div className="ws-progress" data-testid="batch">
                    <span>Cleaning · {batch.finished} of {batch.jobs} done{batch.left ? ` · ${batch.left}` : ""}</span>
                    <div className="ws-bar work" role="progressbar" aria-label="How far cleaning has got"
                         aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(batch.fraction * 100)}>
                      <div style={{ width: `${batch.fraction * 100}%` }} />
                    </div>
                  </div> : null}
                </div>
                <div className="ws-drawer-scroll">
                  {GROUPS.map((g) => {
                    const rows = shown.filter((d) => inGroup(g, d, tones.get(d.id)));
                    return rows.length > 0 && (
                      <div key={g.title}>
                        <span className="ws-group-title">{g.title} · {rows.length}</span>
                        {rows.map((d) => (
                          <button type="button" key={d.id} className={`ws-file${d.id === sel ? " sel" : ""}`} onClick={() => setSel(d.id)}
                                  onContextMenu={(e) => { e.preventDefault(); setSel(d.id); setMenu({ doc: d, x: e.clientX, y: e.clientY }); }}
                                  title={d.folder ? `${d.folder} / ${d.name}` : d.name} aria-current={d.id === sel}>
                            <span className={`ws-dot ${DOT[tones.get(d.id)!]}`} aria-hidden="true" />
                            <span className="name">{d.folder && <span className="folder">{d.folder} / </span>}{d.name}</span>
                            {d.exported && <span className="ws-tag">Saved</span>}
                          </button>
                        ))}
                      </div>
                    );
                  })}
                  {docs && !docs.length && <p className="ws-note" style={{ padding: 12 }}>No documents yet. Drop PDFs or photos anywhere in this window.</p>}
                </div>
              </nav>
              <Grip label="Resize the document list" width={leftW} setWidth={setLeftW} side="left" />
            </>
          ) : (
            <div className="ws-rail left">
              <button type="button" className="wbtn quiet icon" onClick={() => setLeftOpen(true)} aria-label="Show the document list">›</button>
              <span>{total}<br />docs</span>
            </div>
          )}

          {current ? (
            <DocView key={current.id} summary={current} hasProfile={hasProfile} zoom={zoom} setZoom={setZoom}
                     scaleNow={scaleNow}
                     side={side} setSide={setSide}
                     allDone={canSave} onFinish={finish} finishLabel={finishLabel} onOpenSave={() => setSafeOpen(true)}
                     highlight={highlight} onClearHighlight={() => setHighlight(null)} showName={!leftOpen}
                     onChanged={refresh}
                     pending={pending} onPend={pend}
                     tray={pending.length > 0 && (
                       <Tray pending={pending} here={current.id} applying={applying} error={applyError}
                             name={(id) => docs?.find((d) => d.id === id)?.name ?? id}
                             onRemove={(i) => { setPending(pending.filter((_, j) => j !== i)); setApplyError(null); }}
                             onApply={apply} />
                     )} />
          ) : (
            <section className="ws-doc" style={{ justifyContent: "center" }}>
              <div className={`ws-empty${docs ? " first" : ""}`}>
                <strong>{docs ? "Add your first document" : "Loading…"}</strong>
                {docs && <><span>Any document works. Your W-2 or 1040 is a good start: most of your details are at the top.</span>
                  <button type="button" className="wbtn primary" onClick={() => fileInput.current?.click()}>Add documents…</button>
                  <span className="small">Or drop PDFs and photos anywhere in this window.</span>
                  {HOST && <SpeedCheck />}</>}
              </div>
            </section>
          )}

          {rightOpen ? (
            <>
              <Grip label="Resize My profile" width={rightW} setWidth={setRightW} side="right" />
              <aside className="ws-drawer right" style={{ width: rightW }} aria-label="My profile">
                <div className="ws-drawer-head">
                  <strong>My profile <button type="button" className="ws-edit" onClick={() => setView("profile")}>Edit</button></strong>
                  <button type="button" className="wbtn quiet" onClick={() => setRightOpen(false)} aria-label="Hide My profile">Hide ›</button>
                </div>
                <ProfileDrawer profile={profile} found={found}
                               onShow={(h, doc) => { setHighlight(h); setSel(doc); setSide("original"); }} />
              </aside>
            </>
          ) : (
            <div className="ws-rail right">
              <button type="button" className="wbtn quiet icon" onClick={() => setRightOpen(true)} aria-label="Show My profile">‹</button>
              <span>My<br />profile{profileCount > 0 && <><br /><strong>{profileCount}</strong></>}</span>
            </div>
          )}
        </div>
      )}

      {safeOpen && (
        <div className={`ws-scrim${NATIVE ? " native" : ""}`} onClick={(e) => e.currentTarget === e.target && setSafeOpen(false)}>
          <div className="ws-sheet" role="dialog" aria-label="Safe copies">
            <div className="ws-drawer-head" style={{ padding: "14px 10px 10px 16px", borderBottom: "1px solid var(--w-line)" }}>
              <div><strong style={{ fontSize: 15 }}>{allDone ? `All ${total} documents ${asIs ? "ready" : "checked"}` : "Safe copies"}</strong>
                <div style={{ color: "var(--w-muted)", fontSize: 12 }}>{allDone && !asIs
                  ? "Every copy was read again from scratch: none of your details were found."
                  : `${ready.length - asIs} of ${total} documents checked: none of your details found${asIs
                    ? ` · ${asIs} saved as ${asIs === 1 ? "it is" : "they are"}` : ""}`}</div></div>
              <button type="button" className="wbtn quiet" onClick={() => setSafeOpen(false)}>Close</button>
            </div>
            <div className="ws-finish">
              {pending.length > 0 && <p className="ws-tray-error" role="alert">{pending.length} thing{pending.length === 1
                ? " is" : "s are"} waiting to be removed. Clean again first, or the safe copies will still show {pending.length
                === 1 ? "it" : "them"}.</p>}
              {removedAll && <p>Removed across them: {removedAll}.</p>}
              <p className="small">Only what's in My profile, and anything shaped like an SSN, is removed. Have a quick look
                at each copy before you share it.</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {unsaved ? (
                  <button type="button" className="wbtn primary" data-testid="save-all"
                          onClick={async () => {
                            const todo = ready.filter((x) => !x.exported);
                            if (HOST) return saveThrough(todo.map((d) => d.id));
                            let failed = 0;
                            for (const d of todo) await api.export(d.id).catch(() => { failed += 1; });
                            setToast(failed ? `${failed} couldn't be saved. Open them to see why.`
                              : `Saved ${todo.length} safe cop${todo.length === 1 ? "y" : "ies"}.`);
                            refresh();
                          }}>Save {ready.filter((d) => !d.exported).length} safe
                    cop{ready.filter((d) => !d.exported).length === 1 ? "y" : "ies"}{HOST?.folder ? "…" : ""}</button>
                ) : ready.length > 0 && <>
                  <span className="ws-saved"><span className="ws-dot ok" aria-hidden="true" /> All saved</span>
                  {HOST ? (
                    <button type="button" className="wbtn" onClick={() => saveThrough(ready.map((d) => d.id))}>
                      Save again…</button>
                  ) : (
                    <button type="button" className="wbtn primary"
                            onClick={() => api.reveal().catch(() => setToast("Choose File › Show Safe Copies in Finder."))}>
                      Show in Finder</button>
                  )}
                </>}
              </div>
              {HOST?.folder && (  // Chrome refuses Downloads, Desktop, Documents and the home folder themselves
                <p className="small">You'll choose a folder for them. Make a new one, such as "Safe copies": the
                  browser won't save straight into Downloads, Desktop or Documents.</p>
              )}
            </div>
            <div className="ws-drawer-scroll" style={{ padding: "4px 10px 20px" }}>
              <span className="ws-group-title">Checked · {ready.length - asIs}</span>
              {ready.filter((d) => !d.accepted).map((d) => (
                <button type="button" key={d.id} className="ws-file ws-ready" onClick={() => { setSel(d.id); setSafeOpen(false); }}>
                  <span className="ws-dot ok" aria-hidden="true" />
                  <span className="name">{d.name}<small>{removedList(d.redactions) ? `Removed ${removedList(d.redactions)}` : "Nothing of yours on it"}</small></span>
                  <span style={{ fontSize: 11, color: "var(--w-muted)" }}>{d.exported ? "Saved" : "Not saved yet"}</span>
                </button>
              ))}
              {asIs > 0 && <>
                <span className="ws-group-title">Saving as it is · {asIs}</span>
                {ready.filter((d) => d.accepted).map((d) => (
                  <button type="button" key={d.id} className="ws-file ws-ready" onClick={() => { setSel(d.id); setSafeOpen(false); }}>
                    <span className="ws-dot ok" aria-hidden="true" />
                    <span className="name">{d.name}<small>The check could still read {readable(d.issues ?? [])}</small></span>
                    <span style={{ fontSize: 11, color: "var(--w-muted)" }}>{d.exported ? "Saved" : "Not saved yet"}</span>
                  </button>
                ))}
              </>}
              {(docs ?? []).length > ready.length && <>
                <span className="ws-group-title">Not ready yet · {(docs ?? []).length - ready.length}</span>
                {(docs ?? []).filter((d) => !saveable(d)).map((d) => (
                  <button type="button" key={d.id} className="ws-file" onClick={() => { setSel(d.id); setSafeOpen(false); }}>
                    <span className={`ws-dot ${DOT[tones.get(d.id)!]}`} aria-hidden="true" /><span className="name">{d.name}</span>
                    <span style={{ fontSize: 11, color: "var(--w-muted)" }}>Open</span>
                  </button>
                ))}
                <p className="ws-note">Each document gets its safe copy as soon as it's checked. Nothing waits for the whole set.</p>
              </>}
            </div>
          </div>
        </div>
      )}
      {menu && (
        <div className="ws-menu-scrim" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="ws-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
            <button type="button" role="menuitem" onClick={() => { setRemoving(menu.doc); setMenu(null); }}>
              Remove from Taxonymous…</button>
          </div>
        </div>
      )}
      {removing && (
        <div className="ws-scrim center" onClick={(e) => e.currentTarget === e.target && setRemoving(null)}>
          <div className="ws-confirm" role="alertdialog" aria-label="Remove from Taxonymous" data-testid="remove"
               onKeyDown={(e) => {  // arrows (and Tab) move between the two buttons, as in a Mac alert
                const buttons = Array.from(e.currentTarget.querySelectorAll("button"));
                const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
                const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
                  ?? (e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0);
                if (step) {
                  e.preventDefault();
                  buttons[(at + step + buttons.length) % buttons.length]?.focus();
                }
              }}>
            <strong>Remove “{removing.name}” from Taxonymous?</strong>
            <p><b>Your original file isn't touched.</b> Only Taxonymous's copy is removed, with its safe copy and any boxes
              you drew on it.{["running", "queued"].includes(docs?.find((d) => d.id === removing.id)?.status ?? "") &&
                " Cleaning it stops now."}</p>
            <div className="ws-confirm-foot">
              <button type="button" className="wbtn primary" ref={cancelRef}
                      onClick={() => setRemoving(null)}>Cancel</button>
              <button type="button" className="wbtn danger" onClick={async () => {
                const doc = removing;
                setRemoving(null);
                try {
                  await api.remove(doc.id);
                  setPending((ps) => ps.filter((p) => p.type !== "box" || p.doc !== doc.id));  // its boxes go with it
                  setToast(`Removed ${doc.name} from Taxonymous. Your original file is unchanged.`);
                  if (sel === doc.id) setSel(null);
                } catch (e) {
                  setToast((e as Error).message);
                }
                refresh();
              }}>Remove from Taxonymous</button>
            </div>
          </div>
        </div>
      )}
      {welcome && <Welcome onClose={(hide) => { store.set("welcome-hidden", hide); setWelcome(false); setView("work"); }} />}
      {dropping && <div className="ws-dropping">Drop to add these documents</div>}
      {toast && <div className="ws-toast" role="status"><span>{toast}</span>
        <button type="button" className="wbtn quiet" style={{ color: "inherit" }} onClick={() => setToast(null)}>OK</button></div>}
    </div>
  );
}

// how long cleaning takes on this computer, from setup's timing of two sample pages (browser app)
