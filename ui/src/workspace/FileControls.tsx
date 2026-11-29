import { type FormEvent, useEffect, useRef, useState } from "react";
import { HOST, useHost } from "./host";

// Your Taxonymous file, in the browser app's top bar: its name (a menu: Save as…, Close) and
// whether it's saved. In Chrome and Edge it saves itself once it has a place on disk: "Saved".
// Otherwise (a new file, Safari, Firefox) Save, also ⌘S / Ctrl+S, with when it was last saved.

const ago = (t: number, now: number) => {
  const min = Math.floor((now - t) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 60 * 24 ? `${Math.floor(min / 60)} h ago`
    : new Date(t).toLocaleDateString();
};
export function FileControls({ say }: { say: (text: string) => void }) {
  const s = useHost();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [closing, setClosing] = useState(false);
  const [changing, setChanging] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const file = s?.file;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const save = async (as = false) => {
    setMenu(null);
    try {
      const wasAuto = HOST!.state.file?.auto;
      const r = await HOST!.save(as);
      if (r?.downloaded) say(`Downloaded ${r.name}. Keep it in place of your old copy.`);
      else if (r && (as || !wasAuto)) say(`Saved ${r.name}. From now on, changes are saved as you go.`);
    } catch (e) {
      if ((e as Error).name !== "AbortError") say(`Your file wasn't saved: ${(e as Error).message}`);
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setMenu(null); setClosing(false); return; }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveRef.current(e.shiftKey);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => { if (closing) keepRef.current?.focus(); }, [closing]);

  if (!file) return null;
  const close = async () => {
    setMenu(null);
    if (file.dirty && file.auto) await save();  // about to save itself anyway: save, then close
    if (HOST!.state.file?.dirty) setClosing(true);
    else HOST!.close();
  };
  return (
    <>
      <span className="ws-keyfile">
        <button type="button" className="wbtn quiet ws-keyfile-name" aria-haspopup="menu" title="Your Taxonymous file"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left, y: r.bottom + 4 });
                }}>
          {file.name}{file.protected ? "" : " (no passphrase)"} <span aria-hidden="true">▾</span>
        </button>
        {(() => {
          const when = file.savedAt ? new Date(file.savedAt).toLocaleString() : "";
          if (file.saving || (file.auto && file.dirty)) return <span className="ws-keyfile-dirty">Saving…</span>;
          if (file.auto) {
            return <span className="ws-keyfile-dirty" title={`Saved at ${when}. Changes are saved as you go.`}>Saved</span>;
          }
          const status = file.error ? "Couldn't save"
            : !file.savedAt ? "Not saved yet"
            : file.dirty ? `Last saved ${ago(file.savedAt, now)}` : "Saved";
          return (
            <>
              <span className="ws-keyfile-dirty" title={file.error || (when && `Saved at ${when}`)}>{status}</span>
              {(file.dirty || file.error) && (
                <button type="button" className="wbtn primary" onClick={() => save()}
                        title={file.inPlace ? "Save your Taxonymous file (⌘S)" : "Downloads your Taxonymous file (⌘S)"}>
                  {HOST!.folder && !file.inPlace ? "Save…" : "Save"}
                </button>
              )}
            </>
          );
        })()}
      </span>
      {menu && (
        <div className="ws-menu-scrim" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="ws-menu" role="menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
            <button type="button" role="menuitem" onClick={() => save(true)}>Save as…</button>
            <button type="button" role="menuitem" onClick={() => { setMenu(null); setChanging(true); }}>
              {file.protected ? "Change passphrase…" : "Add a passphrase…"}</button>
            <button type="button" role="menuitem" onClick={close}>Close file</button>
          </div>
        </div>
      )}
      {changing && <ChangePass name={file.name} protectedNow={file.protected} onClose={() => setChanging(false)}
                               say={say} />}
      {closing && (
        <div className="ws-scrim center" onClick={(e) => e.currentTarget === e.target && setClosing(false)}>
          <div className="ws-confirm" role="alertdialog" aria-label="Close without saving">
            <strong>Close {file.name} without saving?</strong>
            <p>Changes since you last saved it will be lost: details you added, boxes you drew. The documents
              close with it; your original files aren't touched.</p>
            <div className="ws-confirm-foot">
              <button type="button" className="wbtn" onClick={() => HOST!.close()}>Close without saving</button>
              <button ref={keepRef} type="button" className="wbtn primary"
                      onClick={async () => { setClosing(false); await save(); if (!HOST!.state.file?.dirty) HOST!.close(); }}>
                Save and close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// a new passphrase for the open file (or a first one): the one it has now, then the new one
// twice; saved with it at once
function ChangePass({ name, protectedNow, onClose, say }: { name: string; protectedNow: boolean;
                                                             onClose: () => void; say: (text: string) => void }) {
  const [current, setCurrent] = useState("");
  const [p1, setP1] = useState("");
  const [p2, setP2] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (protectedNow && !current) return setProblem("Enter the passphrase it has now.");
    if (p1.length < 8) return setProblem("Use at least 8 characters for the new one.");
    if (p1 !== p2) return setProblem("The two new ones don't match.");
    setBusy(true);
    try {
      const r = await HOST!.changePassphrase(current, p1);
      if (r && "wrong" in r) return setProblem("That isn't the passphrase this file has now.");
      if (r === null) return setProblem("It wasn't saved, so the passphrase is unchanged.");
      onClose();
      say(r.downloaded ? `Downloaded ${r.name} with the new passphrase. Keep it in place of your old copy.`
        : `${r.name} now opens with the new passphrase.`);
    } catch (err) {
      setProblem(`The passphrase is unchanged: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ws-scrim center" onClick={(e) => e.currentTarget === e.target && onClose()}
         onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}>
      <form className="ws-confirm ws-pass" role="dialog" aria-label={protectedNow ? "Change passphrase" : "Add a passphrase"}
            onSubmit={submit}>
        <input type="text" autoComplete="username" value="Taxonymous file" readOnly hidden aria-hidden="true" />
        <strong>{protectedNow ? `Change the passphrase for ${name}` : `Add a passphrase to ${name}`}</strong>
        <p>It's saved with the new one right away. Write it down: if you forget it, the file can't be opened.
          {protectedNow ? " Copies you saved before, like a backup, still open with the old one." : ""}</p>
        {protectedNow && (
          <label>Passphrase it has now
            <input ref={first} type="password" autoComplete="current-password" value={current}
                   onChange={(e) => { setCurrent(e.target.value); setProblem(""); }} />
          </label>
        )}
        <label>New passphrase
          <input ref={protectedNow ? undefined : first} type="password" autoComplete="new-password" value={p1}
                 onChange={(e) => { setP1(e.target.value); setProblem(""); }} />
        </label>
        <label>New passphrase again
          <input type="password" autoComplete="new-password" value={p2}
                 onChange={(e) => { setP2(e.target.value); setProblem(""); }} />
        </label>
        {problem && <p className="ws-start-error" role="alert">{problem}</p>}
        <div className="ws-confirm-foot">
          <button type="button" className="wbtn" onClick={onClose}>Cancel</button>
          <button type="submit" className="wbtn primary" disabled={busy}>
            {protectedNow ? "Change passphrase" : "Add passphrase"}</button>
        </div>
      </form>
    </div>
  );
}
