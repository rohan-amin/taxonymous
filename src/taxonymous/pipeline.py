"""Workspace pipeline: inbox/ -> work/ -> verify -> ready-to-upload/.

<workspace>/
  inbox/              originals (never modified): PDFs, scans, photos, in folders if you like
                      (inbox/2024/w2.pdf); work/ and ready-to-upload/ get the same folders
  work/               redacted outputs, box lists and verification reports, including failures
  ready-to-upload/    only files whose verification passed
  vault/              profile.json (your identifiers), placeholders.json, and overrides/
                      (the reviewer's per-document decisions)
"""

import json
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

from . import barcode
from . import ocr as ocr_mod
from .detect import ProfileMatcher, pattern_hits
from .files import write_json
from .pagetext import PageText
from .profile import Profile
from .progress import NONE, Progress
from .redact import SUFFIXES, Overrides, Result, output_stem, redact_file
from .vault import Vault
from .verify import Issue, Known, Report, Shown, verify


@dataclass
class Outcome:
    source: Path
    report: Report
    released: list[Path]
    result: Result | None = None


class Workspace:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.inbox = self.root / "inbox"
        self.work = self.root / "work"
        self.ready = self.root / "ready-to-upload"
        self.vault_dir = self.root / "vault"
        self.profile_path = self.vault_dir / "profile.json"

    def init(self) -> None:
        for d in (self.inbox, self.work, self.ready, self.vault_dir):
            d.mkdir(parents=True, exist_ok=True)

    def pending(self) -> list[Path]:
        """Every PDF and image in inbox/ and its folders, except hidden ones (an upload
        still being written is `.name.part`)."""
        if not self.inbox.is_dir():
            return []
        found = [p for p in self.inbox.rglob("*") if p.suffix.lower() in SUFFIXES and p.is_file()
                 and not any(part.startswith(".") for part in p.relative_to(self.inbox).parts)]
        return sorted(found, key=lambda p: [part.lower() for part in p.relative_to(self.inbox).parts])

    def stem(self, src: Path) -> str:
        """A document's id, and where its outputs go: inbox/2024/w2.pdf -> "2024/w2"
        (a file from elsewhere: its name, "w2")."""
        src = Path(src)
        if not src.is_relative_to(self.inbox):
            return output_stem(src)
        rel = src.relative_to(self.inbox)
        return (rel.parent / output_stem(rel)).as_posix()

    def source(self, stem: str) -> Path | None:
        return next((p for p in self.pending() if self.stem(p) == stem), None)

    def upgrade(self) -> bool:
        """The vault and profile brought up to date: a profile from before entries had ids
        given them (each its position, as the vault knew it); phones and emails, known by
        place until then, rekeyed by value; and every person's labels as their role says
        now (role labels, or a role changed). Returns whether any label changed: then every
        cleaned document is out of date."""
        from .profile import email_key, phone_key, with_ids
        from .profile import save as save_profile
        from .vault import Vault
        if not self.profile_path.exists():
            return False
        d = json.loads(self.profile_path.read_text())
        d, changed = with_ids(d)
        if changed:
            save_profile(d, self.profile_path)
        keys = {**{f"phone:{i}": phone_key(v) for i, v in enumerate(d.get("phones") or [])},
                **{f"email:{i}": email_key(v) for i, v in enumerate(d.get("emails") or [])}}
        path = self.vault_dir / "placeholders.json"
        if not path.exists():
            return False
        vault = Vault(path)
        if keys:
            vault.rekey(keys)
        from .detect import ProfileMatcher
        from .profile import Profile
        matcher = ProfileMatcher(Profile.from_dict(d))  # what each person, account and address is
        vault.roles, vault.entities = matcher.roles, matcher.entities
        return vault.relabel()

    def overrides_path(self, stem: str) -> Path:
        return self.vault_dir / "overrides" / f"{stem}.json"

    def outputs(self, stem: str) -> dict[str, Path]:
        return {"pdf": self.work / f"{stem}.redacted.pdf", "txt": self.work / f"{stem}.redacted.txt",
                "report": self.work / f"{stem}.report.json", "regions": self.work / f"{stem}.regions.json",
                "shown": self.work / f"{stem}.shown.json"}

    def released(self, stem: str) -> list[Path]:
        """What export puts in ready-to-upload/: the redacted PDF only (the .txt stays in work/),
        under a name with your details taken out, as the pages have them: Claude sees it too."""
        public = "/".join(self.public_name(part) for part in stem.split("/"))  # a folder may be a name
        return [self.ready / f"{public}.redacted.pdf"]

    def stale(self, stem: str) -> list[Path]:
        """Everything an export of this document may have left in ready-to-upload/, by any name."""
        return [*self.released(stem), *(self.ready / f"{stem}.redacted.{ext}" for ext in ("pdf", "txt"))]

    def public_name(self, stem: str) -> str:
        """The file name with each of your details and anything shaped like an identifier
        replaced by its kind: "30 - Fidelity Rohan Trust 1099" -> "30 - Fidelity NAME Trust 1099"."""
        if not self.profile_path.exists():
            return stem
        matcher = _matcher(self.profile_path)
        spots = [(f.start, f.end, f.kind) for f in matcher.find(PageText(0, stem))]
        spots += [(m.start(), m.end(), kind) for m, kind in pattern_hits(stem)]
        merged: list[list] = []
        for start, stop, kind in sorted(spots):
            # overlapping, or one name in pieces with an initial between ("Avery F Abernathy")
            between = stem[merged[-1][1]:start] if merged else ""
            if merged and (start < merged[-1][1]
                           or merged[-1][2] == kind and re.fullmatch(r"\s*(?:\w\.?\s+)?", between)):
                merged[-1][1] = max(merged[-1][1], stop)
            else:
                merged.append([start, stop, kind])
        for start, stop, kind in reversed(merged):
            stem = stem[:start] + kind + stem[stop:]
        return stem


_matchers: dict[tuple[Path, int], ProfileMatcher] = {}


def _matcher(profile: Path) -> ProfileMatcher:
    key = (profile, profile.stat().st_mtime_ns)  # asked for every document on every listing
    if key not in _matchers:
        _matchers.clear()
        _matchers[key] = ProfileMatcher(Profile.load(profile))
    return _matchers[key]


def placeholders_of(ws: Workspace, stem: str) -> set[str]:
    """The placeholders a document's last redaction uses."""
    regions = ws.outputs(stem)["regions"]
    return {r["placeholder"] for r in json.loads(regions.read_text())} if regions.exists() else set()


def allowed_values(vault: Vault, overrides: Overrides) -> set[str]:
    """The real values behind the placeholders a reviewer kept in the clear."""
    return {v for ph in overrides.keep for v in vault.entries.get(ph, {}).get("values", [])}


def reads_of(ws: Workspace, stem: str) -> str:
    """The name a document's kept OCR reads go by (ocr.remember): its workspace and its id."""
    return f"{ws.root}\0{stem}"


def process(src: Path, ws: Workspace, matcher: ProfileMatcher, vault: Vault, ocr: bool = True,
            release: bool = True, progress: Progress = NONE) -> Outcome:
    """Redact and verify one file. `release` copies it to ready-to-upload/ when it passes;
    the review UI releases separately, on export."""
    # a second look, or the next cleaning (a box drawn, a detail added), reads again only what changed
    with ocr_mod.remember(reads_of(ws, ws.stem(Path(src)))):
        try:
            return _process(src, ws, matcher, vault, ocr, release, progress)
        finally:
            barcode.drop()  # reads started for a cleaning that stopped


def _process(src: Path, ws: Workspace, matcher: ProfileMatcher, vault: Vault, ocr: bool,
             release: bool, progress: Progress) -> Outcome:
    stem = ws.stem(Path(src))
    for old in ws.stale(stem):  # never leave a stale release behind if this run fails
        old.unlink(missing_ok=True)
    out = ws.outputs(stem)
    overrides = Overrides.load(ws.overrides_path(stem))
    out["pdf"].parent.mkdir(parents=True, exist_ok=True)

    try:
        result = redact_file(src, out["pdf"].parent, matcher, vault, overrides, progress=progress, stem=stem)
    except Exception as e:  # one unreadable file (locked, corrupt) is held back; the rest still run
        result = None
        report = Report(pdf=str(src), issues=[Issue("error", type(e).__name__, detail=str(e)[:300])])
        out["regions"].unlink(missing_ok=True)
        out["shown"].unlink(missing_ok=True)
    else:
        found = [Known(f.kind, f.text) for f in result.findings]
        report = _verify(ws, stem, matcher, vault, overrides, found, ocr, result, progress)
        notes = []
        retry = _text_layer_mismatch(report, result)
        if retry:
            # what OCR sees on these pages isn't what their text layer says (a broken font
            # encoding, text drawn as outlines): redact them from what they show instead
            result = redact_file(src, out["pdf"].parent, matcher, vault, overrides, as_images=retry,
                                 progress=progress, stem=stem)
            found = [Known(f.kind, f.text) for f in result.findings]
            report = _verify(ws, stem, matcher, vault, overrides, found, ocr, result, progress)
            pages = ", ".join(str(n + 1) for n in sorted(retry))
            notes.append(f"Page(s) {pages}: the text layer didn't match what the page shows, "
                         "so the page was rebuilt as an image from OCR.")
        missed = _missed_by_ocr(report, result)
        if missed:
            # verification's OCR read something the redactor's reads of the original didn't
            # (another resolution, the JPEG): read the built pages as verification does too
            result = redact_file(src, out["pdf"].parent, matcher, vault, overrides, as_images=retry,
                                 progress=progress, as_verified=missed, stem=stem)
            found = [Known(f.kind, f.text) for f in result.findings]
            report = _verify(ws, stem, matcher, vault, overrides, found, ocr, result, progress)
            pages = ", ".join(str(n + 1) for n in sorted(missed))
            notes.append(f"Page(s) {pages}: OCR of the output read something the first reading missed, "
                         "so the redacted page was read again the way verification reads it.")
        report.notes += notes
        if result.moved:
            pages = ", ".join(map(str, result.moved))
            report.notes.append(f"Page(s) {pages}: removing text moved the text around it (this file "
                                "draws text in a way the PDF library rewrites wrongly), so the page was "
                                "rebuilt as an image from OCR.")
        write_json(out["regions"], result.regions_json())
        write_json(out["shown"], result.shown_json())
    write_json(out["report"], report.to_json())
    outcome = Outcome(Path(src), report, [], result)
    if release:
        outcome.released = export(ws, stem)
    return outcome


def _text_layer_mismatch(report: Report, result: Result) -> frozenset[int]:
    """0-based text pages where OCR of the output found something their text layer doesn't
    have. When the text layer has it too, the value is plainly there, and rebuilding the
    page from OCR would find no more than the text layer did."""
    in_text = {(i.page, i.kind) for i in report.issues if i.check == "text"}
    return frozenset(i.page - 1 for i in report.issues
                     if i.check == "ocr" and i.page and i.page not in result.image_pages
                     and (i.page, i.kind) not in in_text)


def _missed_by_ocr(report: Report, result: Result) -> frozenset[int]:
    """0-based pages built from OCR where OCR of the output still found something."""
    return frozenset(i.page - 1 for i in report.issues
                     if i.check == "ocr" and i.page and i.page in result.image_pages)


def _verify(ws: Workspace, stem: str, matcher: ProfileMatcher, vault: Vault, overrides: Overrides,
            known: list[Known], ocr: bool, result: Result | None, progress: Progress = NONE) -> Report:
    """Everything this document's redaction (`result`, None to check its last one) found, and
    the vault's values for the placeholders it uses, except what the reviewer kept in the
    clear here: a whole placeholder, or single boxes. Other documents don't count: each is
    checked for your details, SSN shapes and its own redactions."""
    allowed, keys, shown = readable(ws, stem, vault, overrides, result)
    here = {r.placeholder for r in result.regions} if result else placeholders_of(ws, stem)
    known = known + [Known(vault.entries[ph]["kind"], v) for ph in here & vault.entries.keys()
                     for v in vault.entries[ph]["values"]]
    out = ws.outputs(stem)
    return verify(out["pdf"], matcher, [k for k in known if k.value not in allowed], out["txt"], ocr=ocr,
                  allowed=allowed, shown=shown, progress=progress, allowed_keys=keys, fine=overrides.fine)


def readable(ws: Workspace, stem: str, vault: Vault, overrides: Overrides, result: Result | None = None,
             ) -> tuple[set[str], list[str], list[Shown]]:
    """What the reviewer left readable in a document: values kept in the clear everywhere in
    it, the identities they belong to, and single boxes left in the clear."""
    allowed = allowed_values(vault, overrides)
    # a shown box, and the rest of the value it is part of (a name wrapped onto the next line)
    parts = result.shown_json() if result else _read(ws.outputs(stem)["shown"])
    shown = [Shown(n, r, e.get("values", []), e.get("key", ""),
                   [tuple(s["rect"]) for s in parts if s["page"] == n and _same(s["of"], r)])
             for n, r, ph in overrides.show for e in [vault.entries.get(ph, {})]]
    keys = [vault.entries[ph]["key"] for ph in overrides.keep if ph in vault.entries]
    return allowed, keys, shown


def _read(path: Path) -> list:
    return json.loads(path.read_text()) if path.exists() else []


def _same(a, b) -> bool:
    return all(abs(x - y) < 0.6 for x, y in zip(a, b, strict=True))


def reverify(ws: Workspace, stem: str, matcher: ProfileMatcher, vault: Vault, ocr: bool = True,
             progress: Progress = NONE) -> Report:
    """Verify a document's current output again, without redacting it again."""
    for old in ws.stale(stem):
        old.unlink(missing_ok=True)
    overrides = Overrides.load(ws.overrides_path(stem))
    with ocr_mod.remember(reads_of(ws, stem)):  # pages with no spot cleared are the pixels checked last time
        try:
            report = _verify(ws, stem, matcher, vault, overrides, [], ocr, None, progress)
        finally:
            barcode.drop()
    write_json(ws.outputs(stem)["report"], report.to_json())
    return report


def export(ws: Workspace, stem: str, accepted: bool = False) -> list[Path]:
    """Copy a document's redacted PDF to ready-to-upload/, only if its last verification passed
    (`accepted`: or the reviewer chose to save it as it is; the API decides that)."""
    out = ws.outputs(stem)
    if not out["report"].exists() or not (accepted or json.loads(out["report"].read_text()).get("passed")):
        return []
    for old in ws.stale(stem):  # a .txt (exports used to include it), or the file under its old name
        old.unlink(missing_ok=True)
    released = []
    for built, dest in zip((out["pdf"],), ws.released(stem), strict=True):
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(built, dest)
        released.append(dest)
    return released


def run(ws: Workspace, ocr: bool = True) -> list[Outcome]:
    if not ws.profile_path.exists():
        raise FileNotFoundError(f"no profile at {ws.profile_path}; create it first (see README)")
    ws.upgrade()
    matcher = ProfileMatcher(Profile.load(ws.profile_path))
    vault = Vault(ws.vault_dir / "placeholders.json")
    return [process(src, ws, matcher, vault, ocr) for src in ws.pending()]
