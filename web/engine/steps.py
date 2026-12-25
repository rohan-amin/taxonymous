"""With ?profile on the app's address: one job's time, by step.

Each step is a function of the engine (or a call to the page), timed where it's called:
its seconds are its own, without the steps it calls, so the table adds up to the job. A
step's time is the engine's, waiting included: "Wait for OCR reads" is how long the engine
had nothing to do but wait for the page's readers (the readers' own work is in the page's
line, BRIDGE.stats). Names, counts and seconds only: nothing of the document.
"""

import time
from collections.abc import Callable

import bridge
import pymupdf

from taxonymous import barcode, ocr, pipeline, redact, verify

CLEAN, CHECK = "Cleaning", "Checking"


def _of_call(kind: str, *_, **__) -> str:
    """The step a call to the page is."""
    if kind.startswith("ocr_"):
        return "Wait for OCR reads"
    return "Search for barcodes" if kind.startswith("barcodes") else "Borrow the vault (labels)"


# (where the function is looked up, its name, its step); a step may be several functions
STEPS: list[tuple[object, str, str | Callable]] = [
    (pymupdf.Document, "bake", "Flatten forms and notes into the pages"),
    (redact, "sanitize", "Cut away what the pages don't show (off the page, hidden layers)"),
    (redact, "_visible_text", "Tell text pages from scans"),
    (redact, "extract", "Read each page's text and where it is"),
    (redact, "detect", "Find your details in what was read"),
    (redact, "repeated", "Find your details in what was read"),
    (redact, "repeat_values", "Find your details in what was read"),
    (redact, "merge", "Find your details in what was read"),
    (redact, "continue_numbers", "Find your details in what was read"),
    (redact, "_repeat_ocr", "Find your details in what was read"),
    (redact, "_ocr_regions", "Find your details in what was read"),
    (redact, "_render", "Render pages as pictures"),
    (redact, "_image", "Render pages as pictures"),
    (verify, "_render", "Render pages as pictures"),
    (redact, "reads_of", "Measure a scan's tilt, straighten it"),
    (ocr, "picture", "Pack pictures for the OCR readers"),
    (ocr, "pixmap_picture", "Pack pictures for the OCR readers"),
    (verify, "_only_pictures", "Pack pictures for the OCR readers"),
    (ocr, "parse_tsv", "Turn OCR reads into text with positions"),
    (ocr, "tighten", "Turn OCR reads into text with positions"),
    (ocr, "page_texts", "Turn OCR reads into text with positions"),
    (barcode, "on_page_later", "Search for barcodes"),
    (barcode, "in_pixmap_later", "Search for barcodes"),
    (barcode, "find", "Search for barcodes"),
    (barcode.Later, "__init__", "Search for barcodes"),
    (barcode.Later, "__call__", "Search for barcodes"),
    (redact, "_redact_text_page", "Take your details out of text pages"),
    (redact, "glyphs", "Check that taking text out moved nothing"),
    (redact, "moved", "Check that taking text out moved nothing"),
    (redact, "_rebuild", "Rebuild scanned pages with your details blacked out"),
    (pymupdf.Document, "scrub", "Strip file details, hidden text, links"),
    (redact, "allow_list", "Strip file details, hidden text, links"),
    (pymupdf.Document, "save", "Save the safe copy"),
    (redact, "reading_text", "Write the text version"),
    (verify, "_structure", "Check the file holds nothing hidden"),
    (verify, "_raw", "Search the file's raw bytes for your details"),
    (verify.Scanner, "scan", "Search what was read for your details"),
    (verify, "_where", "Locate what failed, for Show me"),
    (bridge, "call", _of_call),
]
# the two halves of a job: what isn't a step of its own is the half's "everything else"
PHASES = [(pipeline, "redact_file", CLEAN), (pipeline, "_verify", CHECK)]


def timed(say: Callable[[str], None], func: Callable, *args) -> None:
    """Run `func(*args)` with every step timed, and `say` the table (also if it fails)."""
    totals: dict[tuple[str, str], list] = {}  # (half, step) -> [calls, seconds of its own]
    stack: list[list] = []  # the steps being run: [seconds spent in the steps it called]
    phase = [""]

    def wrap(owner: object, name: str, step: str | Callable, half: str | None = None) -> Callable:
        inner = getattr(owner, name)

        def outer(*a, **k):
            was = phase[0]
            if half:
                phase[0] = half
            frame = [0.0]
            stack.append(frame)
            started = time.perf_counter()
            try:
                return inner(*a, **k)
            finally:
                took = time.perf_counter() - started
                stack.pop()
                if stack:
                    stack[-1][0] += took
                label = step(*a, **k) if callable(step) else step
                total = totals.setdefault((phase[0], label), [0, 0.0])
                total[0] += 1
                total[1] += took - frame[0]
                phase[0] = was

        setattr(owner, name, outer)
        return inner

    kept = [(owner, name, wrap(owner, name, step)) for owner, name, step in STEPS]
    kept += [(owner, name, wrap(owner, name, "Everything else", half)) for owner, name, half in PHASES]
    started = time.perf_counter()
    try:
        func(*args)
    finally:
        whole = time.perf_counter() - started
        for owner, name, inner in kept:
            setattr(owner, name, inner)
        say(_table(totals, whole))


def _table(totals: dict[tuple[str, str], list], whole: float) -> str:
    lines = [f"step| job {whole:.1f} s"]
    listed = 0.0
    for half in (CLEAN, CHECK, ""):
        rows = sorted(((k, v) for k, v in totals.items() if k[0] == half), key=lambda kv: -kv[1][1])
        seconds = sum(v[1] for _, v in rows)
        listed += seconds
        if not rows:
            continue
        lines.append(f"step| {half or 'Around them'}: {seconds:.1f} s ({100 * seconds / whole:.0f}%)")
        lines += [f"step|   {v[1]:7.2f} s {100 * v[1] / whole:5.1f}%  {v[0]:6d} calls  {k[1]}"
                  for k, v in rows]
    lines.append(f"step| not in a step: {whole - listed:.1f} s")
    return "\n".join(lines)
