"""Local OCR (Tesseract) turned into a PageText, so scans and photos go through
the same detectors as text PDFs.

Every image is read several times: as is and straightened (when it is tilted),
each with automatic page segmentation (forms, statements) and sparse-text
segmentation (photos, receipts, scattered boxes). Each read misses things the
others catch, and redaction uses the union of all of them.
"""

import hashlib
import io
import os
import re
import shutil
import subprocess
import tempfile
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pymupdf
from PIL import Image, ImageOps

from .pagetext import Line, PageText

PASSES = ("3", "11")  # tesseract --psm: automatic layout, sparse text
VISION = "vision"  # a read by macOS's Vision instead of Tesseract


def vision_on() -> bool:
    """Whether pages are also read by Vision: on a Mac that has it, unless
    TAXONYMOUS_OCR=tesseract. Two engines misread differently (Tesseract reads a receipt's
    "1111" as "4444" every time; Vision drops digits in a crowded table cell), so a value
    survives only if both miss it."""
    if os.environ.get("TAXONYMOUS_OCR") == "tesseract":
        return False
    from . import vision
    return vision.available()
RENDER_DPI = 300  # for pages with no embedded scan to take the resolution from
VERIFY_DPI = 200  # what verification reads each output page at
MIN_DPI, MAX_DPI = 150, 400
COLUMN_GAP = 1.5  # a gap wider than this many text heights splits an OCR line (form columns)
SIZE_JUMP = 1.8  # so does a jump in text height (an amount next to a big printed year)
CHAR_GAP = 1.5  # or a gap wider than 1.5 characters (word spacing is about 0.6)
# letters Tesseract reads in place of digits; folded back inside number-like tokens
DIGIT_FOLD = str.maketrans({"O": "0", "o": "0", "D": "0", "I": "1", "l": "1", "|": "1", "i": "1",
                            "Z": "2", "S": "5", "s": "5", "B": "8", "g": "9", "b": "6"})
NUMBERISH_RE = re.compile(r"\S{4,}")


@dataclass
class Word:
    text: str
    conf: float
    rect: tuple[int, int, int, int]  # pixels: x0, y0, x1, y1
    line: tuple[int, int, int]  # (block, paragraph, line)


def require() -> None:
    if shutil.which("tesseract") is None:
        raise RuntimeError("tesseract is not installed; cannot read scans (brew install tesseract)")


@dataclass(frozen=True)
class Picture:
    """An image for Tesseract, as a PNG with its resolution when it has one (Tesseract
    reads differently without it). Light compression: as fast to read as any format
    (PNM costs Tesseract about 12% more), several times faster to write than the default."""
    data: bytes


def picture(img: Image.Image) -> Picture:
    buf = io.BytesIO()
    dpi = img.info.get("dpi")
    img.convert("L").save(buf, "PNG", compress_level=1, **({"dpi": dpi} if dpi else {}))
    return Picture(buf.getvalue())


def pixmap_picture(pix: pymupdf.Pixmap) -> Picture:
    """A gray or RGB pixmap, with the resolution it was rendered at."""
    img = Image.frombytes("L" if pix.n == 1 else "RGB", (pix.width, pix.height), pix.samples)
    img.info["dpi"] = (pix.xres, pix.yres)
    return picture(img)


def workers() -> int:
    """OCR processes at a time: TAXONYMOUS_WORKERS, or one per core."""
    try:
        return max(1, int(os.environ["TAXONYMOUS_WORKERS"]))
    except (KeyError, ValueError):
        return os.cpu_count() or 4


_cpu: threading.BoundedSemaphore | None = None
_cpu_lock = threading.Lock()


def _slots() -> threading.BoundedSemaphore:
    """One OCR read per core at a time, whichever engine and whichever document asks."""
    global _cpu
    with _cpu_lock:
        if _cpu is None:
            _cpu = threading.BoundedSemaphore(workers())
        return _cpu


def read(pic: Picture, psm: str, tsv: bool = False) -> str:
    """One read of a picture: Tesseract with that --psm, or Vision (psm VISION)."""
    with _slots():
        if psm == VISION:
            return _vision(pic, tsv)
        return tesseract(pic, psm, tsv)


def _vision(pic: Picture, tsv: bool) -> str:
    from . import vision
    with tempfile.TemporaryDirectory() as tmp:
        img = Path(tmp) / "page.png"
        img.write_bytes(pic.data)
        return vision.read_file(str(img), tsv, workers())


def tesseract(pic: Picture, psm: str, tsv: bool = False) -> str:
    # from a file: Tesseract reads stdin through a slow path (about 0.4 s more a page)
    with tempfile.TemporaryDirectory() as tmp:
        img = Path(tmp) / "page.png"
        img.write_bytes(pic.data)
        cmd = ["tesseract", str(img), "stdout", "--psm", psm] + (["tsv"] if tsv else [])
        proc = subprocess.run(cmd, capture_output=True, timeout=300)
    if proc.returncode != 0:
        raise RuntimeError(f"tesseract failed: {proc.stderr.decode(errors='replace').strip()[:200]}")
    return proc.stdout.decode("utf-8", errors="replace")


_local = threading.local()

# each document's reads, kept after its cleaning for the next one (a box drawn, a detail
# added, Clean again): only what's new on the page is read again. In memory only, never
# written: they hold what the original pages say. The documents worked on last are kept,
# up to KEEP_BYTES in all; a document removed is forgotten (`forget`).
KEEP_BYTES = 96 * 2**20  # about 160 KB a scanned page: a 500-page scan
_kept: OrderedDict[str, tuple[dict, int]] = OrderedDict()  # document -> (reads, bytes)
_kept_lock = threading.Lock()


@contextmanager
def remember(document: str | None = None) -> Iterator[None]:
    """Within it (one document's cleaning, on this thread): a picture is read once by each
    engine. A second look cleans and checks the whole document again, and most of its pages
    are the same pixels as the first time: their reads are taken from the first. With
    `document`, the reads of its last cleaning (here, in this process) are taken up too, and
    kept for its next. A read is found by its picture's exact pixels and the engine that
    made it, so one taken up is the read the picture would get again."""
    if getattr(_local, "memo", None) is not None:
        yield
        return
    with _kept_lock:
        taken = _kept.pop(document, None) if document else None
    _local.memo = taken[0] if taken else {}
    try:
        yield
    finally:
        seen, _local.memo = _local.memo, None
        if document:
            _keep(document, seen)


def _size(seen: dict) -> int:
    return sum(len(v) if isinstance(v, str) else 48 * (len(v) + 1) for v in seen.values()) + 120 * len(seen)


def _keep(document: str, seen: dict) -> None:
    """A document's reads, kept as the latest; the oldest let go past KEEP_BYTES (the latest
    too, when it's more than that alone)."""
    size = _size(seen)
    with _kept_lock:
        if size > KEEP_BYTES:
            return
        _kept[document] = (seen, size)
        total = sum(n for _, n in _kept.values())
        while total > KEEP_BYTES:
            _, (_, n) = _kept.popitem(last=False)
            total -= n


def forget(document: str) -> None:
    """A document's kept reads, let go (it was removed)."""
    with _kept_lock:
        _kept.pop(document, None)


def kept() -> dict[str, int]:
    """The documents whose reads are kept, oldest first, with their size in bytes (tests)."""
    with _kept_lock:
        return {d: n for d, (_, n) in _kept.items()}


def memo() -> dict | None:
    """This thread's remembered reads (`remember`), or None."""
    return getattr(_local, "memo", None)


def run_all(jobs: Iterable[tuple[Picture, str]], tsv: bool = False,
            done: Callable[[int], None] | None = None) -> list[str]:
    """OCR (picture, psm) jobs in parallel, in order; `done(i)` is called as job i finishes.
    `jobs` is pulled as workers free up, so a long document's pages are never all in
    memory at once (rendering stays on the calling thread). Inside `remember`, a read made
    before is given back without reading again."""
    seen = memo()
    if seen is None:
        return _run_all(jobs, tsv, done)
    got: dict[int, str] = {}
    sent: list[tuple[int, tuple]] = []  # the reads not made before: (job number, key)

    def new() -> Iterator[tuple[Picture, str]]:
        for i, (pic, psm) in enumerate(jobs):
            key = ("ocr", hashlib.sha1(pic.data).digest(), psm, tsv)
            if key in seen:
                got[i] = seen[key]
                if done is not None:
                    done(i)
            else:
                sent.append((i, key))
                yield pic, psm

    out = _run_all(new(), tsv, (lambda j: done(sent[j][0])) if done is not None else None)
    for (i, key), text in zip(sent, out, strict=True):
        got[i] = seen[key] = text
    return [got[i] for i in range(len(got))]


def _run_all(jobs: Iterable[tuple[Picture, str]], tsv: bool = False,
             done: Callable[[int], None] | None = None) -> list[str]:
    """The reads themselves (in the browser, the page's: web/engine/bridge.py)."""
    require()
    n = workers()
    slots = threading.BoundedSemaphore(2 * n)

    def one(i: int, pic: Picture, psm: str) -> str:
        try:
            out = read(pic, psm, tsv)
        finally:
            slots.release()
        if done is not None:
            done(i)
        return out
    with ThreadPoolExecutor(max_workers=n) as pool:
        futures = []
        for i, (pic, psm) in enumerate(jobs):
            slots.acquire()
            futures.append(pool.submit(one, i, pic, psm))
        return [f.result() for f in futures]


def parse_tsv(tsv: str) -> list[Word]:
    words = []
    for row in tsv.splitlines()[1:]:
        cols = row.split("\t")
        if len(cols) < 12 or cols[0] != "5" or not cols[11].strip():
            continue
        left, top, width, height = map(int, cols[6:10])
        words.append(Word(cols[11].strip(), float(cols[10]), (left, top, left + width, top + height),
                          (int(cols[2]), int(cols[3]), int(cols[4]))))
    return words


def _fold(token: str) -> str:
    """Digits misread as letters, put back: '634619IOO8' -> '6346191008'. Only for
    tokens that are mostly digits already, so words are left alone."""
    n = sum(c.isdigit() for c in token)
    if n >= 3 and n >= 0.6 * sum(c.isalnum() for c in token):
        return token.translate(DIGIT_FOLD)
    return token


def _lines(words: list[Word]) -> list[list[Word]]:
    """Tesseract's lines, split where a wide gap shows they run across columns."""
    grouped: dict[tuple[int, int, int], list[Word]] = {}
    for w in words:
        grouped.setdefault(w.line, []).append(w)
    out = []
    for group in grouped.values():
        current = [group[0]]
        for prev, w in zip(group, group[1:], strict=False):
            gap = w.rect[0] - prev.rect[2]
            heights = sorted((prev.rect[3] - prev.rect[1], w.rect[3] - w.rect[1]))
            widths = [(x.rect[2] - x.rect[0]) / len(x.text) for x in (prev, w) if len(x.text) >= 3]
            # a wide gap, or text of a very different size, is the next field
            if (gap > COLUMN_GAP * heights[0] or heights[1] > SIZE_JUMP * heights[0]
                    or (widths and gap > CHAR_GAP * min(widths))):
                out.append(current)
                current = []
            current.append(w)
        out.append(current)
    return out


def page_text(words: list[Word], number: int, scale: float, matrix: pymupdf.Matrix | None = None,
              fold: bool = True) -> PageText:
    """A PageText in page points: pixels mapped through `matrix` (from a straightened
    copy back to the original image), then times `scale`. Character boxes are the
    word box split evenly, close enough to cover a match inside a word. `fold`: digits
    misread as letters put back (one character for one, so either text has the same boxes)."""
    pt = PageText(number=number)
    chunks: list[str] = []
    boxes: list[pymupdf.Rect | None] = []
    pos = 0
    for group in _lines(words):
        start = pos
        rect = pymupdf.Rect()
        for j, w in enumerate(group):
            if j:
                chunks.append(" ")
                boxes.append(None)
                pos += 1
            r = pymupdf.Rect(w.rect)
            if matrix is not None:
                r = r * matrix
            x0, y0, x1, y1 = r.x0 * scale, r.y0 * scale, r.x1 * scale, r.y1 * scale
            text = NUMBERISH_RE.sub(lambda m: _fold(m.group()), w.text) if fold else w.text
            step = (x1 - x0) / len(text)
            for k, c in enumerate(text):
                chunks.append(c)
                boxes.append(pymupdf.Rect(x0 + k * step, y0, x0 + (k + 1) * step, y1))
                pos += 1
            rect |= pymupdf.Rect(x0, y0, x1, y1)
        pt.lines.append(Line(start, pos, rect))
        chunks.append("\n")
        boxes.append(None)
        pos += 1
    pt.text = "".join(chunks)
    pt.boxes = boxes
    return pt


def _skew_score(img: Image.Image) -> float:
    rows = img.resize((1, img.height), Image.Resampling.BOX).tobytes()
    return sum((a - b) ** 2 for a, b in zip(rows, rows[1:], strict=False))


def skew(img: Image.Image) -> float:
    """How far a scan/photo is tilted, in degrees (PIL's rotate() undoes it): text
    rows give the sharpest horizontal projection profile when level."""
    small = ImageOps.invert(img.convert("L").resize((800, max(1, int(img.height * 800 / img.width)))))
    small = small.point(lambda v: 255 if v > 110 else 0)

    def score(a: float) -> float:
        return _skew_score(small.rotate(a, resample=Image.Resampling.BILINEAR))

    angle = max((a / 2 for a in range(-20, 21)), key=score)
    return max((angle + d / 10 for d in range(-5, 6)), key=score)


def _long_runs(dark: np.ndarray, length: int) -> np.ndarray:
    """The pixels of each row that are in a run of at least `length` dark pixels."""
    padded = np.zeros((dark.shape[0], dark.shape[1] + 2), dtype=np.int8)
    padded[:, 1:-1] = dark
    edges = np.diff(padded, axis=1)
    out = np.zeros(dark.shape, dtype=bool)
    for y, x in zip(*np.nonzero(edges == 1), strict=True):
        end = x + np.argmax(edges[y, x:] == -1)
        if end - x >= length:
            out[y, x:end] = True
    return out


def _ink(dark: np.ndarray) -> tuple[int, int, int, int] | None:
    """The box of the band of rows holding the most ink (text, rather than a dashed rule
    or a scrap of the next row)."""
    rows = dark.sum(axis=1)
    bands, start = [], None
    for y, n in enumerate([*rows, 0]):
        if n and start is None:
            start = y
        elif not n and start is not None:
            bands.append((rows[start:y].sum(), start, y))
            start = None
    if not bands:
        return None
    _, y0, y1 = max(bands)
    cols = np.nonzero(dark[y0:y1].any(axis=0))[0]
    return int(cols[0]), y0, int(cols[-1]) + 1, y1


def tighten(words: list[Word], img: Image.Image, every: bool = False) -> list[Word]:
    """Shrink word boxes that took in a table rule. A character touching a ruled line is
    read as one word with the line, and that word's box (what gets blacked out) can span
    the table: rows, columns, the amounts in them. The text read stays as it was.
    `every`: shrink every box to its ink (Vision's boxes take in the line spacing)."""
    h = median_height(words)
    if not h:
        return words
    gray: np.ndarray | None = None
    out = []
    for w in words:
        x0, y0, x1, y1 = w.rect
        chars = max(1, len(w.text))
        if not every and y1 - y0 <= 1.5 * h and x1 - x0 <= 1.2 * h * chars + h:
            out.append(w)
            continue
        if gray is None:
            gray = np.asarray(img.convert("L"))
        dark = gray[y0:y1, x0:x1] < 128
        rules = _long_runs(dark, round(3 * h)) | _long_runs(dark.T, round(2 * h)).T
        box = _ink(dark & ~rules)
        if box is None:
            out.append(w)
            continue
        bx0, by0, bx1, by1 = box
        out.append(Word(w.text, w.conf, (x0 + bx0, y0 + by0, x0 + bx1, y0 + by1), w.line))
    return out


def variants(img: Image.Image) -> list[tuple[Image.Image, pymupdf.Matrix | None]]:
    """The image to read, plus a straightened copy if it is tilted, each with the
    matrix that maps its pixels back onto the original."""
    out: list[tuple[Image.Image, pymupdf.Matrix | None]] = [(img, None)]
    angle = skew(img)
    if abs(angle) >= 0.3:
        straight = img.rotate(angle, resample=Image.Resampling.BICUBIC, fillcolor=img.getpixel((0, 0)))
        cx, cy = img.width / 2, img.height / 2
        back = (pymupdf.Matrix(1, 0, 0, 1, -cx, -cy) * pymupdf.Matrix(angle)
                * pymupdf.Matrix(1, 0, 0, 1, cx, cy))
        out.append((straight, back))
    return out


def median_height(words: list[Word]) -> float | None:
    hs = sorted(w.rect[3] - w.rect[1] for w in words if w.conf > 50 and len(w.text) > 2)
    return hs[len(hs) // 2] if hs else None
