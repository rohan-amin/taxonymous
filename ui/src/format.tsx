// Numbers formatted as you type: an SSN gets its dashes (###-##-####), an EIN its one (##-#######),
// a phone (555) 555-0188, a date its slashes (03/14/1952). Shared by guided setup, Your details
// and "Add to my details". Only how it looks: the app matches a number by its digits, however
// it's written. A separator appears when the next digit comes, so backspace never stops at one;
// slashes you type in a date are kept (3/14/52), and a month from 2 to 9 or a day from 4 to 9
// can't take a second digit (3141952).
import type { InputHTMLAttributes, KeyboardEvent } from "react";

export type FormatKind = "ssn" | "ein" | "phone" | "date";

const SEP = /[-/() ]/;
export function ssnFormat(s: string): string {
  const d = s.replace(/\D/g, "").slice(0, 9);
  return d.length <= 3 ? d : d.length <= 5 ? `${d.slice(0, 3)}-${d.slice(3)}` : `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`;
}
export function einFormat(s: string): string {
  const d = s.replace(/\D/g, "").slice(0, 9);
  return d.length <= 2 ? d : `${d.slice(0, 2)}-${d.slice(2)}`;
}
// (555) 555-0188, or 1 (555) 555-0188: an area code never starts with 1, so a leading 1 is the country's
export function phoneFormat(s: string): string {
  let d = s.replace(/\D/g, "");
  const one = d.startsWith("1") ? "1 " : "";
  d = d.slice(one ? 1 : 0, (one ? 1 : 0) + 10);
  const body = d.length <= 3 ? d : d.length <= 6 ? `(${d.slice(0, 3)}) ${d.slice(3)}` : `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return (one + body).trimEnd();
}
export function dateFormat(s: string): string {
  const parts = [""];
  for (const ch of s.replace(/[-.\s]/g, "/")) {
    const i = parts.length - 1;
    if (ch === "/") { if (parts[i] && i < 2) parts.push(""); continue; }
    if (!/\d/.test(ch)) continue;
    if (i < 2 && parts[i].length === 2) parts.push(ch);
    else if (i === 2 && parts[i].length === 4) continue;
    else parts[i] += ch;
    const j = parts.length - 1;
    if (j < 2 && parts[j].length === 1 && Number(ch) > (j === 0 ? 1 : 3)) parts.push("");
  }
  return parts.join("/");
}
export const FORMATS: Record<FormatKind, (s: string) => string> = {
  ssn: ssnFormat, ein: einFormat, phone: phoneFormat, date: dateFormat,
};

const count = (s: string) => s.replace(/\D/g, "").length;
function caretAfter(s: string, n: number): number {  // just past the nth digit, and any separator after it
  let i = 0;
  for (let seen = 0; n > 0 && i < s.length; i++) if (/\d/.test(s[i]) && ++seen === n) { i++; break; }
  while (n > 0 && i < s.length && SEP.test(s[i])) i++;
  return i;
}

// an input that formats as you type, keeping the caret after the same digit; without `format`,
// a plain input
export function FormattedInput({ format, value, onValue, ...rest }: {
  format?: FormatKind | ((s: string) => string); value: string; onValue: (v: string) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const fmt = typeof format === "string" ? FORMATS[format] : format;
  const put = (el: HTMLInputElement, raw: string, n: number) => {
    const v = fmt!(raw), c = caretAfter(v, n);
    el.value = v;  // set here first, so React finds it already right and leaves the caret alone
    el.setSelectionRange(c, c);
    onValue(v);
  };
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {  // a separator goes with the digit next to it
    const el = e.currentTarget, v = el.value, p = el.selectionStart ?? 0;
    if (p !== el.selectionEnd) return;
    let q = -1;
    if (e.key === "Backspace" && p > 0 && SEP.test(v[p - 1])) for (q = p - 2; q >= 0 && !/\d/.test(v[q]); q--);
    else if (e.key === "Delete" && p < v.length && SEP.test(v[p])) for (q = p + 1; q < v.length && !/\d/.test(v[q]); q++);
    else return;
    e.preventDefault();
    if (q >= 0 && q < v.length) put(el, v.slice(0, q) + v.slice(q + 1), count(v.slice(0, Math.min(p, q))));
  };
  return (
    <input value={value} inputMode={fmt ? "numeric" : rest.inputMode} {...rest}
           onChange={(e) => fmt ? put(e.target, e.target.value, count(e.target.value.slice(0, e.target.selectionStart ?? undefined)))
                                : onValue(e.target.value)}
           onKeyDown={(e) => { rest.onKeyDown?.(e); if (fmt && !e.defaultPrevented) keys(e); }} />
  );
}
