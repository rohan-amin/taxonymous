"""Verification gate. A redacted file is released only if every check passes.

Checks, all fail-closed:
  structure  no metadata, XMP, annotations, form fields, attachments, JavaScript, links;
             document and page dictionaries hold only allow-listed keys (no outline,
             page labels, layers, structure tree...); nothing drawn outside the page
  raw        no known value in any object or stream of the file, as text or UTF-16,
             wherever it is (catches hiding places the other checks don't render)
  text       the PDF text layer and the .txt contain no known value (anything redacted
             from this document, any profile value in any format) and no identifier-shaped
             pattern (SSN shapes);
             placeholders are ignored
  ocr        the same, on OCR of every rendered page, so text that was only covered (not
             removed) or that lives in image pixels is still caught; matching tolerates the
             digits and letters OCR confuses. A page that is a picture (a scan, a photo, a
             rebuilt page) is read by every engine, Tesseract in both its modes. A text
             page is read once, by whichever engine is free (its text layer is checked
             directly); the pictures on it are read by every engine as well

Values the reviewer chose to keep in the clear everywhere in the document
(`allowed`) are not leaks. A single box they left in the clear (`shown`) is not
checked at that spot only: it is blanked in a scratch copy before the text and
OCR checks, and the .txt may hold its value once on that page. The same value
anywhere else is still a leak.

Issues never contain real values: only the kind of value, the check, and the page.
"""

import re
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from pathlib import Path

import pymupdf
from PIL import Image, ImageDraw

from . import barcode
from . import ocr as ocr_mod
from .detect import (
    PROSE_KINDS,
    ProfileMatcher,
    digits,
    identifies,
    in_prose,
    incidental,
    is_number_value,
    number_regex,
    pattern_hits,
)
from .pagetext import PageText
from .progress import NONE, Progress
from .redact import PICTURE_MARGIN
from .sanitize import CATALOG_KEYS, PAGE_KEYS, outside

# a label: <TAXPAYER>, <ACCT_1>, <SUCCESSOR_TRUSTEE_1_SSN>
PLACEHOLDER_RE = re.compile(r"<[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*>")
MASK_RE = re.compile(r"[*Xx•#]{2,}")
# letters OCR swaps for each other in words ("Iyer" read as "lyer")
LETTER_FOLD = str.maketrans({"l": "i", "1": "i", "|": "i", "!": "i", "0": "o", "5": "s", "8": "b"})
OCR_DPI = ocr_mod.VERIFY_DPI
assert OCR_DPI == barcode.DPI  # one render per page serves both checks
DENSE_CHARS = 1500  # a text page with more text than this is dense: Tesseract reads it in one mode
# pictures covering more of a page than this: the page is read whole, as a scan is
PICTURE_PART = 0.5


@dataclass
class Issue:
    check: str  # structure | text | txt | ocr | error
    kind: str  # what leaked: SSN, NAME, metadata, ...
    page: int | None = None
    detail: str = ""
    # where on the page OCR read it (an OCR leak), in page points: for the reviewer to find it
    rects: list[list[float]] = field(default_factory=list)


@dataclass
class Report:
    pdf: str
    passed: bool = False
    issues: list[Issue] = field(default_factory=list)
    pages: int = 0
    ocr: bool = True
    notes: list[str] = field(default_factory=list)  # what was done to make it pass, for the reviewer
    # what was checked, for the reviewer: each page's OCR engines ("Vision", "Tesseract"; none
    # when OCR is off), and the pages that are pictures (a scan, a photo, a rebuilt page)
    engines: list[list[str]] = field(default_factory=list)
    pictures: list[int] = field(default_factory=list)
    # 1-based pages read with spots the reviewer cleared painted out
    cleared: list[int] = field(default_factory=list)

    def to_json(self) -> dict:
        return asdict(self)


@dataclass
class Known:
    kind: str
    value: str


@dataclass
class Shown:
    """A box the reviewer left in the clear: where, and the values it may hold."""
    page: int  # 0-based
    rect: tuple[float, float, float, float]
    values: list[str]
    key: str = ""  # the identity it is a box of
    # the rest of the value it is part of, left readable with it (a name wrapped onto the next line)
    more: list[tuple[float, float, float, float]] = field(default_factory=list)


def _squash(s: str, fuzzy: bool = False) -> str:
    s = s.lower()
    if fuzzy:
        s = s.translate(LETTER_FOLD).replace("rn", "m")
    return " " + re.sub(r"[^a-z0-9]+", " ", s).strip() + " "


def _digit_regex(ds: str, fuzzy: bool) -> re.Pattern:
    return re.compile(number_regex(ds, fuzzy))


class Scanner:
    """Finds known values and identifier patterns in a block of text."""

    def __init__(self, matcher: ProfileMatcher, known: list[Known], allowed: Iterable[str] = (),
                 keys: Iterable[str] = ()):
        self.matcher = matcher
        self.allowed = {_squash(a) for a in allowed}
        self.keys = matcher.related(keys)  # identities left readable: any form of them
        self.numbers: list[tuple[str, re.Pattern, re.Pattern]] = []
        self.words: list[tuple[str, str, str, re.Pattern | None]] = []
        for k in known:
            if MASK_RE.search(k.value) or _squash(k.value) in self.allowed:
                continue  # masked forms are caught by the pattern check
            if not identifies(k.kind, k.value):
                continue  # a detector once took a caption for a name, a date for an ID...
            ds = digits(k.value)
            if is_number_value(k.value):
                self.numbers.append((k.kind, _digit_regex(ds, False), _digit_regex(ds, True)))
            elif len(_squash(k.value).strip()) >= 4:
                self.words.append((k.kind, _squash(k.value), _squash(k.value, True), _prose_regex(k)))

    def _profile(self, text: str, raw: bool = False) -> list[str]:
        """Kinds of your details in the text, except what the reviewer left readable: an allowed
        value or identity, and the parts inside an allowed value (an allowed full name's
        first name and surname)."""
        finds = [f for f in self.matcher.find(PageText(0, text), raw) if f.key not in self.keys]
        ok = [(f.start, f.end) for f in finds if _squash(f.text) in self.allowed]
        return [f.kind for f in finds if not any(s <= f.start and f.end <= e for s, e in ok)]

    def known(self, text: str) -> list[str]:
        """Kinds of known values (not generic patterns) in raw file text: exact matches only."""
        text = PLACEHOLDER_RE.sub(" ", text)
        found = self._profile(text, raw=True)
        squashed = _squash(text)
        found += [kind for kind, exact, _, rx in self.words if _word_in(exact, squashed, rx, text)]
        found += [kind for kind, exact, _ in self.numbers if _number_in(kind, exact, text)]
        return found

    def scan(self, text: str, fuzzy: bool = False) -> list[str]:
        """Kinds of everything that should not be in this text."""
        text = PLACEHOLDER_RE.sub(" ", text)
        found = [kind for m, kind in pattern_hits(text)
                 if _squash(m.group()) not in self.allowed]
        found += self._profile(text)
        squashed = _squash(text, fuzzy)
        found += [kind for kind, exact, loose, rx in self.words
                  if _word_in(loose if fuzzy else exact, squashed, rx, text)]
        found += [kind for kind, exact, loose in self.numbers
                  if _number_in(kind, loose if fuzzy else exact, text)]
        return found


def _prose_regex(k: Known) -> re.Pattern | None:
    """For a name: finds it in the text as printed, to tell a name from a word in a sentence."""
    if k.kind not in PROSE_KINDS:
        return None
    words = re.findall(r"[A-Za-z0-9]+", k.value)
    return re.compile(r"(?<![A-Za-z0-9])" + r"[^A-Za-z0-9]+".join(map(re.escape, words)) + r"(?![A-Za-z0-9])",
                      re.I)


def _word_in(value: str, squashed: str, rx: re.Pattern | None, text: str) -> bool:
    """A known value in the text. A name only counts where it isn't a word in a sentence
    ("filing" in "for filing your return" isn't the name "Filing"); one found only loosely
    (an OCR misread) counts."""
    if value not in squashed:
        return False
    if rx is None:
        return True
    spots = list(rx.finditer(text))
    return not spots or any(not in_prose(text, m.start(), m.end()) for m in spots)


def _number_in(kind: str, rx: re.Pattern, text: str) -> bool:
    """A copy of a known number, other than as a form's OMB number or a date."""
    return any(not incidental(kind, text, m) for m in rx.finditer(text))


def _keys(doc: pymupdf.Document, xref: int) -> list[str]:
    """Keys that are set: a null value is the same as no key."""
    return [k for k in doc.xref_get_keys(xref) if doc.xref_get_key(xref, k)[0] != "null"]


def _structure(doc: pymupdf.Document) -> list[Issue]:
    issues = []
    if any(v for k, v in doc.metadata.items() if k not in ("format", "encryption")):
        issues.append(Issue("structure", "metadata"))
    if doc.get_xml_metadata().strip():
        issues.append(Issue("structure", "xmp-metadata"))
    if doc.embfile_count():
        issues.append(Issue("structure", "attachments"))
    if doc.is_encrypted or doc.needs_pass:
        issues.append(Issue("structure", "encrypted"))
    # a key set to null is gone, though MuPDF still writes it out ("/OpenAction null")
    catalog = re.sub(r"/\w+\s+null\b", "", doc.xref_object(doc.pdf_catalog()))
    if "/JavaScript" in catalog or "/OpenAction" in catalog or "/AA" in catalog:
        issues.append(Issue("structure", "javascript-or-actions"))
    if "/AcroForm" in catalog:
        issues.append(Issue("structure", "form"))
    for key in _keys(doc, doc.pdf_catalog()):
        if key not in CATALOG_KEYS:
            issues.append(Issue("structure", f"document-{key}"))
    for page in doc:
        for key in _keys(doc, page.xref):
            if key not in PAGE_KEYS and not (key == "Annots" and page.first_annot is None):
                issues.append(Issue("structure", f"page-{key}", page.number + 1))
        if outside(page):
            issues.append(Issue("structure", "outside-the-page", page.number + 1))
        if page.first_annot is not None:
            issues.append(Issue("structure", "annotations", page.number + 1))
        if page.first_widget is not None:
            issues.append(Issue("structure", "form-fields", page.number + 1))
        if page.get_links():
            issues.append(Issue("structure", "links", page.number + 1))
    return issues


HEX_RE = re.compile(rb"<([0-9A-Fa-f\s]+)>")
BINARY_SUBTYPES = {"/Image", "/Type1C", "/CIDFontType0C", "/OpenType"}


def _decode(raw: bytes) -> str:
    text = raw.decode("latin-1")
    for m in HEX_RE.finditer(raw):  # hex strings: <FEFF...> is UTF-16
        h = re.sub(rb"\s", b"", m.group(1))
        b = bytes.fromhex((h + b"0" * (len(h) % 2)).decode())
        text += " " + (b[2:].decode("utf-16-be", "replace") if b[:2] == b"\xfe\xff" else b.decode("latin-1"))
    if b"\xfe\xff" in raw:  # literal UTF-16 strings
        for chunk in raw.split(b"\xfe\xff")[1:]:
            text += " " + chunk[: len(chunk) // 2 * 2].decode("utf-16-be", "replace")
    return text


def _raw(doc: pymupdf.Document, scanner: Scanner) -> list[Issue]:
    """Every object and every non-binary stream, read as text."""
    found = set()
    for xref in range(1, doc.xref_length()):
        try:
            parts = [doc.xref_object(xref, compressed=False).encode("latin-1", "replace")]
            if doc.xref_is_stream(xref):
                keys = doc.xref_get_keys(xref)
                binary = doc.xref_get_key(xref, "Subtype")[1] in BINARY_SUBTYPES or "Length1" in keys
                if not binary:
                    parts.append(doc.xref_stream(xref) or b"")
        except Exception:  # a free or broken object: nothing to read
            continue
        for part in parts:
            found.update(scanner.known(_decode(part)))
    return [Issue("raw", k) for k in sorted(found)]


def _without_shown(doc: pymupdf.Document, shown: list[Shown]) -> pymupdf.Document:
    """A scratch copy with the shown boxes blanked (text removed, pixels whited out)."""
    copy = pymupdf.open("pdf", doc.tobytes())
    for n in {s.page for s in shown}:
        if 0 <= n < copy.page_count:
            page = copy[n]
            for s in shown:
                for r in [s.rect, *s.more] if s.page == n else []:
                    page.add_redact_annot(pymupdf.Rect(r), fill=(1, 1, 1))
            page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_PIXELS,
                                  graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                                  text=pymupdf.PDF_REDACT_TEXT_REMOVE)
    return copy


PAGE_HEADER_RE = re.compile(r"^=== Page (\d+) ===$", re.M)


def _txt_without_shown(text: str, shown: list[Shown]) -> str:
    """The .txt with one copy of each shown box's value taken out of its page. A value
    that isn't there as expected stays in, and is reported like any other."""
    parts = PAGE_HEADER_RE.split(text)  # [preamble, "1", page 1, "2", page 2, ...]
    for s in shown:
        i = 2 * s.page + 2
        if i >= len(parts):
            continue
        for v in sorted(s.values, key=len, reverse=True):
            words = v.split()
            if not words:
                continue
            m = re.search(r"\s+".join(map(re.escape, words)), parts[i], re.I)
            if m:
                parts[i] = parts[i][:m.start()] + " " + parts[i][m.end():]
                break
    out = parts[0]
    for n, body in zip(parts[1::2], parts[2::2], strict=True):
        out += f"=== Page {n} ===" + body
    return out


def every_engine() -> tuple[str, ...]:
    """A read by each engine: Tesseract in both layout modes, and Vision when it is on."""
    return ocr_mod.PASSES + ((ocr_mod.VISION,) if ocr_mod.vision_on() else ())


def _pictures(page: pymupdf.Page) -> list[pymupdf.Rect] | None:
    """Where the pictures are on a page that is otherwise text (none: []). None for a page
    to read whole as a picture: one that is mostly picture (a scan, a photo, a page rebuilt
    from OCR), one that is turned, or one with a picture that can't be placed."""
    placed = [pymupdf.Rect(i["bbox"]) & page.rect for i in page.get_image_info()]
    placed = [r for r in placed if not r.is_empty]
    if not placed:
        return None if page.get_images() else []
    if page.rotation or sum(abs(r) for r in placed) > PICTURE_PART * abs(page.rect):
        return None
    return placed


def _reads(page: pymupdf.Page, pictures: list[pymupdf.Rect] | None, text: str | None = None,
           ) -> list[tuple[str, bool]]:
    """The reads of one output page: each one's engine (psm), and whether it is of the
    page's pictures only. A page that is a picture is read whole by every engine. A text
    page's text was taken out of its text layer, which the text check reads; one OCR read
    checks what the page shows, by whichever engine is free (another reader than the text
    layer either way). What is in a picture on it has no text layer behind it: the pictures
    are read by every engine too, with the rest of the page painted out. `pictures`: the
    page's (`_pictures`)."""
    if pictures is None:
        return [(psm, False) for psm in every_engine()]
    dense = len(page.get_text() if text is None else text) > DENSE_CHARS
    return [(ocr_mod.either(dense), False)] + ([(psm, True) for psm in every_engine()] if pictures else [])


def _only_pictures(page: pymupdf.Page, pix: pymupdf.Pixmap, pictures: list[pymupdf.Rect]) -> ocr_mod.Picture:
    """The page as rendered, with all but its pictures (and a margin around each: a value
    printed half on one is still read whole) painted white."""
    img = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    keep = Image.new("L", img.size, 255)
    draw = ImageDraw.Draw(keep)
    scale = pix.width / page.rect.width
    for r in pictures:
        r = r + (-PICTURE_MARGIN, -PICTURE_MARGIN, PICTURE_MARGIN, PICTURE_MARGIN)
        draw.rectangle([r.x0 * scale, r.y0 * scale, r.x1 * scale, r.y1 * scale], fill=0)
    img.paste(255, mask=keep)
    img.info["dpi"] = (pix.xres, pix.yres)
    return ocr_mod.picture(img)


WHERE_WORDS = 8  # the most OCR words a value is looked for across (an SSN in a form's boxes: 3)


PAINT_MARGIN = 2.0  # points around a cleared spot: OCR's boxes sit tight on the letters


def _render(page: pymupdf.Page, fine: Iterable = ()) -> pymupdf.Pixmap:
    """The page as OCR reads it, with the spots the reviewer cleared (page points, unrotated)
    painted white: whatever else the page shows is still read."""
    pix = page.get_pixmap(dpi=OCR_DPI, colorspace=pymupdf.csGRAY, alpha=False)
    scale = pix.width / page.rect.width
    to_pixels = page.rotation_matrix * pymupdf.Matrix(scale, scale)  # (one number would be a rotation)
    for rect in fine:
        m = PAINT_MARGIN
        spot = ((pymupdf.Rect(rect) + (-m, -m, m, m)) * to_pixels).irect & pix.irect
        if not spot.is_empty:
            pix.set_rect(spot, (255,))
    return pix


def _where(page: pymupdf.Page, scanner: "Scanner", kinds: set[str], fine: Iterable = ()) -> dict[str, list]:
    """Where on the page OCR reads each kind that failed: the fewest words on one line that
    the check objects to, by kind, as rectangles in page points (unrotated, as boxes are).
    Every engine reads the whole page for it (whichever one objected, it's found)."""
    pix = _render(page, fine)
    pic = ocr_mod.pixmap_picture(pix)
    scale = page.rect.width / pix.width
    out: dict[str, list[pymupdf.Rect]] = {}
    for tsv in ocr_mod.run_all([(pic, psm) for psm in every_engine()], tsv=True):
        lines: dict = {}
        for w in ocr_mod.parse_tsv(tsv):
            lines.setdefault(w.line, []).append(w)
        for line in lines.values():
            spans = []  # (start, end, kind): each the shortest run of words that has it
            for i in range(len(line)):
                for j in range(i + 1, min(len(line), i + WHERE_WORDS) + 1):
                    hit = set(scanner.scan(" ".join(w.text for w in line[i:j]), fuzzy=True)) & kinds
                    if hit:
                        spans += [(i, j, k) for k in hit]
                        break
            for i, j, k in spans:
                if any(k == k2 and i <= i2 and j2 <= j and (i2, j2) != (i, j) for i2, j2, k2 in spans):
                    continue  # a shorter run inside it has it already
                xs = [c for w in line[i:j] for c in (w.rect[0], w.rect[2])]
                ys = [c for w in line[i:j] for c in (w.rect[1], w.rect[3])]
                rect = pymupdf.Rect(min(xs), min(ys), max(xs), max(ys)) * scale * page.derotation_matrix
                found = out.setdefault(k, [])
                same = [r for r in found if rect.intersects(r)]  # another engine's read of the same spot
                for r in same:
                    found.remove(r)
                    rect |= r  # both engines' boxes: painting it out must leave neither anything to read
                found.append(rect)
    return {k: [[round(c, 1) for c in r] for r in rects] for k, rects in out.items()}


def _engines(psms: Iterable[str]) -> list[str]:
    """The engines behind a page's reads, by name; a read by whichever was free names both."""
    psms = list(psms)
    names = []
    if any(p.startswith(ocr_mod.EITHER) for p in psms):
        names.append("Vision or Tesseract" if ocr_mod.vision_on() else "Tesseract")
    if ocr_mod.VISION in psms:
        names.append("Vision")
    tesseract = any(p != ocr_mod.VISION and not p.startswith(ocr_mod.EITHER) for p in psms)
    if tesseract and "Tesseract" not in names:
        names.append("Tesseract")
    return names


def verify(pdf: Path, matcher: ProfileMatcher, known: list[Known], txt: Path | None = None,
           ocr: bool = True, allowed: Iterable[str] = (), shown: list[Shown] = (),
           progress: Progress = NONE, allowed_keys: Iterable[str] = (),
           fine: Iterable[tuple[int, Iterable[float]]] = ()) -> Report:
    """`allowed`: values the reviewer left readable everywhere; `allowed_keys` their
    identities (a person, an account), so the same in any form is not a leak either.
    `fine`: (0-based page, rect) spots the reviewer cleared: OCR reads those pages with
    them painted out."""
    cleared: dict[int, list] = {}
    for n, rect in fine:
        cleared.setdefault(n, []).append(rect)
    report = Report(pdf=str(pdf), ocr=ocr)
    allowed, allowed_keys = list(allowed), list(allowed_keys)
    scanner = Scanner(matcher, known, allowed, allowed_keys)
    try:
        doc = pymupdf.open(pdf)
        report.pages = doc.page_count
        report.issues += _structure(doc)
        # a value left readable in one spot is in the file's raw text; the text and OCR
        # checks below hold it to that spot
        excused = [v for s in shown for v in s.values]
        report.issues += _raw(doc, Scanner(matcher, known, [*allowed, *excused],
                                           [*allowed_keys, *(s.key for s in shown if s.key)]))
        if shown:
            doc = _without_shown(doc, list(shown))
        if txt is not None:
            # text from scanned pages is OCR output, so it gets OCR tolerance too
            text = _txt_without_shown(Path(txt).read_text(), list(shown))
            report.issues += [Issue("txt", k) for k in scanner.scan(text, fuzzy=True)]
        progress.start("checking", doc.page_count)
        passes = []
        codes = []  # each page's barcodes, looked for while the page is read

        def pages():
            """Each page's text and barcode checks, then its picture for OCR: one render
            (barcodes are found at OCR's resolution), made as OCR is ready for it."""
            for page in doc:
                text = page.get_text()
                report.issues += [Issue("text", k, page.number + 1) for k in scanner.scan(text)]
                pix = _render(page, cleared.get(page.number, ()))
                if page.number in cleared:
                    report.cleared.append(page.number + 1)
                codes.append(barcode.in_pixmap_later(page, pix))
                if page.get_images():
                    report.pictures.append(page.number + 1)
                if not ocr:
                    report.engines.append([])
                    progress.step()
                    continue
                pictures = _pictures(page)
                passes.append(_reads(page, pictures, text))
                report.engines.append(_engines(psm for psm, _ in passes[-1]))
                whole, part = ocr_mod.pixmap_picture(pix), None
                for psm, only_pictures in passes[-1]:
                    if only_pictures and part is None:
                        part = _only_pictures(page, pix, pictures)
                    yield (part if only_pictures else whole), psm
        if not ocr:
            for _ in pages():
                pass
        else:
            ocr_mod.require()
            # each page's reads as they come back, the pages after it rendered meanwhile
            # (`passes` fills as they are: a page is in it once its first read is asked for)
            texts = ocr_mod.stream(pages(), done=progress.per_page(passes))
            n = 0
            for first in texts:
                n += 1
                found = set(scanner.scan(first, fuzzy=True))
                for _ in passes[n - 1][1:]:
                    found.update(scanner.scan(next(texts), fuzzy=True))
                if found:  # where: read again with positions (only a page that fails)
                    where = _where(doc[n - 1], scanner, found, cleared.get(n - 1, ()))
                    report.issues += [Issue("ocr", k, n, rects=where.get(k, [])) for k in sorted(found)]
            if n != doc.page_count:  # never a pass with a page unread
                raise RuntimeError(f"{n} of {doc.page_count} pages were read")
        if len(codes) != doc.page_count:
            raise RuntimeError(f"{len(codes)} of {doc.page_count} pages were looked over for barcodes")
        for n, found in enumerate(codes, 1):
            if found():  # one that still reads: whatever it holds is in the file
                report.issues.append(Issue("structure", "barcode", n))
    except Exception as e:  # anything unexpected is a failure, never a pass
        report.issues.append(Issue("error", type(e).__name__, detail=str(e)[:300]))
    report.passed = not report.issues
    return report
