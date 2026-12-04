// Plain-language status for a document: what happened, whose problem it is, what to do.
// The wording lives here, in one place, instead of the server's check names
// ("SSN on page 2 (ocr)", "xmp-metadata (structure)").
import type { DocSummary, Issue, Report } from "../api";

export type Tone = "ok" | "look" | "stop" | "work" | "new";
export interface Plain {
  tone: Tone;
  title: string;
  body: string;
}

const WHAT: Record<string, string> = {
  NAME: "your name",
  SSN: "your SSN",
  TIN: "a tax ID",
  ADDR: "your address",
  DOB: "your date of birth",
  ACCT: "an account number",
  ROUTING: "a routing number",
  CARD: "a card number",
  PHONE: "your phone number",
  EMAIL: "your email address",
  EIN: "your EIN",
  ID: "one of your ID numbers",
  OCCUPATION: "your occupation",
  ORG: "your employer",
};

// what was removed, counted: "2 names, 1 address and 2 account numbers"
const NOUNS: Record<string, [string, string]> = {
  NAME: ["name", "names"], SSN: ["SSN", "SSNs"], TIN: ["tax ID", "tax IDs"], ADDR: ["address", "addresses"],
  DOB: ["date of birth", "dates of birth"], ACCT: ["account number", "account numbers"],
  ROUTING: ["routing number", "routing numbers"], CARD: ["card number", "card numbers"],
  PHONE: ["phone number", "phone numbers"], EMAIL: ["email address", "email addresses"], EIN: ["EIN", "EINs"],
  ID: ["ID number", "ID numbers"], OCCUPATION: ["occupation", "occupations"], ORG: ["employer", "employers"],
  BARCODE: ["barcode", "barcodes"], REDACTED: ["box you drew", "boxes you drew"],
};
export function removedList(counts: Record<string, number>): string {
  const parts = Object.entries(counts).filter(([, n]) => n > 0)
    .sort(([a], [b]) => Object.keys(NOUNS).indexOf(a) - Object.keys(NOUNS).indexOf(b))
    .map(([k, n]) => `${n} ${(NOUNS[k] ?? ["other detail", "other details"])[n === 1 ? 0 : 1]}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] ?? "";
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const what = (kind: string) => WHAT[kind] ?? "one of your details";
const onPage = (i: Issue) => (i.page ? ` on page ${i.page}` : "");

const LEAKS = new Set(["text", "txt", "ocr", "raw"]);
const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}` : xs[0] ?? "");

// what the check could still read, by kind and page: "your address on page 3 and your name on pages 1 and 2"
export function readable(issues: Issue[]): string {
  const pages = new Map<string, Set<number>>();
  for (const i of issues) {
    if (!LEAKS.has(i.check)) continue;
    const at = pages.get(i.kind) ?? new Set<number>();
    if (i.page) at.add(i.page);
    pages.set(i.kind, at);
  }
  return and([...pages].map(([kind, at]) => {
    const ns = [...at].sort((a, b) => a - b);
    return what(kind) + (ns.length ? ` on page${ns.length > 1 ? "s" : ""} ${and(ns.map(String))}` : "");
  })) || "one of your details";
}

function failed(issues: Issue[], acceptable = false): Plain {
  const leak = issues.find((i) => LEAKS.has(i.check));
  if (leak) {
    const how = leak.check === "ocr"
      ? `This page is a scan, so after cleaning we read it again the way a person would, and could still make out ${what(leak.kind)}.`
      : leak.check === "text"
        ? "It's in the text behind the page, which an AI reads even where you can't see it."
        : "It's still in the document's text.";
    return { tone: "look", title: `${cap(what(leak.kind))} may still be readable${onPage(leak)}`,
             body: `${how} Choose Show me to see where.${acceptable ? " If it's fine to share, you can save it as it is." : ""}` };
  }
  const barcode = issues.find((i) => i.kind === "barcode");
  if (barcode) {
    return { tone: "look", title: `A barcode${onPage(barcode)} can still be scanned`,
             body: "State returns often store the whole return in a barcode, your SSN included. Draw a box over the barcode and it's checked again." };
  }
  return { tone: "stop", title: "We couldn't finish cleaning this file",
           body: "Some hidden information inside the PDF couldn't be removed. That's a problem in Taxonymous, not something you did, and nothing has been shared." };
}

function broken(error: string): Plain {
  const e = error.toLowerCase();
  if (e.includes("password")) {
    return { tone: "stop", title: "This PDF is locked with a password",
             body: "Open it in Preview with its password, choose File › Export as PDF, and add the new copy. Your original isn't changed." };
  }
  if (e.includes("tesseract")) {
    return { tone: "stop", title: "Part of Taxonymous is missing, so scans can't be checked",
             body: "Reinstall Taxonymous to fix it. PDFs with a text layer still work in the meantime." };
  }
  return { tone: "stop", title: "This file couldn't be opened",
           body: "It may be damaged or only partly downloaded. Download it again from where it came from, then add the new copy." };
}

export function plain(d: DocSummary, hasProfile: boolean): Plain {
  const removed = Object.values(d.redactions ?? {}).reduce((a, n) => a + n, 0);
  switch (d.status) {
    case "passed":
      // what was done first, then how it was verified
      return removed
        ? { tone: "ok", title: `Cleaned: ${removed} detail${removed === 1 ? "" : "s"} removed`, body: "Checked again: none left" }
        : { tone: "ok", title: "Cleaned: nothing of yours on it", body: "Checked again: none found" };
    case "queued":
      return { tone: "work", title: "Waiting its turn…", body: "It's cleaned and checked as soon as the documents ahead of it are done." };
    case "running": {
      const left = timeLeft(d.progress?.eta);
      return { tone: "work", title: d.progress?.label ? `${d.progress.label}…` : "Cleaning and checking…",
               body: left ? `${left.charAt(0).toUpperCase()}${left.slice(1)}.` : "This takes a few seconds a page." };
    }
    case "failed":
      // you looked at what the check could still read and chose to save it as it is: said plainly,
      // never "checked"
      return d.accepted
        ? { tone: "ok", title: removed ? `Cleaned: ${removed} detail${removed === 1 ? "" : "s"} removed` : "Cleaned",
            body: `Saving as it is: you chose to keep it, though the check could still read ${readable(d.issues ?? [])}` }
        : failed(d.issues ?? [], !!d.acceptable);
    case "error":
      return broken(d.error ?? "");
    default:
      return hasProfile
        ? { tone: "new", title: "Not cleaned yet", body: "Choose Clean this document, or it's cleaned when you add your details." }
        : { tone: "new", title: "Not cleaned yet", body: "Choose Click a value and click your name on the page, or open My profile to type your details. Then every document is cleaned and checked." };
  }
}

const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

// what checking a passed document did, for "What was checked": short, plain, and only what
// the report backs (which engines read a page stays in the report, not in the words)
export function checked(r: Report, redactions: Record<string, number> = {}): [string, string][] {
  const removed = removedList(redactions);
  const out: [string, string][] = [["Removed:", removed ? `${removed}.` : "nothing; none of your details were on it."]];
  const read = (r.engines ?? []).filter((e) => e.length > 0);
  if (r.ocr === false || !read.length) {
    out.push([`All ${pages(r.pages)} read again as text:`,
      "none of your details found. Not read as images (turned off), so text drawn as a picture wasn't checked."]);
  } else {
    const twice = read.some((e) => e.length > 1) && !read.every((e) => e.length > 1);
    out.push([`All ${pages(r.pages)} read again, as text and as images:`,
      `none of your details found.${twice ? " Pages with pictures were read twice, two different ways."
        : read.every((e) => e.length > 1) ? " Each was read twice, two different ways." : ""}`]);
  }
  out.push(["No barcodes", "can be scanned."]);
  out.push(["Hidden data removed:", "file details, form fields, comments and attachments."]);
  for (const note of r.notes ?? []) out.push(["", note]);
  if (r.cleared?.length) {
    out.push(["You cleared spots", `on page${r.cleared.length === 1 ? "" : "s"} ${r.cleared.join(", ")}: you said none of your details
      are there, so the check skipped them. Everything else on those pages was checked.`]);
  }
  return out;
}

// "about 2 minutes left": rounded, so it doesn't flicker as it counts down
export function timeLeft(seconds: number | null | undefined): string {
  if (seconds == null) return "";
  if (seconds < 10) return "a few seconds left";
  if (seconds < 60) return `about ${Math.ceil(seconds / 10) * 10} seconds left`;
  const m = Math.round(seconds / 60);
  return m <= 1 ? "about a minute left" : `about ${m} minutes left`;
}

export const DOT: Record<Tone, string> = { ok: "ok", look: "look", stop: "stop", work: "work", new: "new" };
