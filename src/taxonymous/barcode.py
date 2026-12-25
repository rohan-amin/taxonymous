"""Barcodes, found on the page as drawn and blacked out whatever they hold: a state
return's 2D barcode carries the whole return (names, SSNs, address, birth dates), a
payment voucher's the SSN. Nothing in one is needed to review a document, and verification
fails a page that still has one that reads.

A page's barcodes are looked for while other work goes on (`Later`): reading a page for
them takes a tenth of a second, twice a page, and nothing waits on the answer until the
page is cleaned or its check is summed up."""

import hashlib
import threading
from collections import deque
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor

import pymupdf
import zxingcpp
from PIL import Image

from . import ocr

DPI = 200  # a PDF417's narrowest bars are about 0.7 pt: 2 pixels or more at this resolution
PAD = 3.0  # points around what the decoder reports, which is the code's outline, not its quiet zone
# stacked and 2D codes, and the linear codes forms use; not Codabar, DataBar or EAN/UPC,
# which are for goods and more prone to reading table stripes as a code
FORMATS = [zxingcpp.PDF417, zxingcpp.MicroPDF417, zxingcpp.CompactPDF417, zxingcpp.QRCode,
           zxingcpp.MicroQRCode, zxingcpp.RMQRCode, zxingcpp.DataMatrix, zxingcpp.Aztec,
           zxingcpp.MaxiCode, zxingcpp.Code128, zxingcpp.Code39, zxingcpp.Code93, zxingcpp.ITF]


# pictures being read for barcodes at a time: each is a page's pixels, held until it's read
AHEAD = 8
_local = threading.local()
_pool: ThreadPoolExecutor | None = None


# how a read is started, waited for and let go: on a thread here; in the browser, on the
# page (web/engine/bridge.py puts its own three in place)
def _begin(img: Image.Image) -> Future:
    global _pool
    if _pool is None:
        _pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="taxonymous-barcodes")
    return _pool.submit(zxingcpp.read_barcodes, img, formats=FORMATS)


def _finish(handle: Future) -> list:
    return handle.result()


def _abandon(handle: Future) -> None:
    handle.cancel()


def _waiting() -> deque:
    """This thread's reads that haven't been asked for yet, oldest first."""
    if not hasattr(_local, "waiting"):
        _local.waiting = deque()
    return _local.waiting


class Later:
    """A picture's barcodes, being read meanwhile: call it for each one's outline in pixels
    (it waits if they aren't read yet). A picture read before in this cleaning
    (ocr.remember) isn't read again. `img`: grey, and not changed after this."""

    def __init__(self, img: Image.Image):
        seen = ocr.memo()
        self.key = ("barcodes", img.size, hashlib.sha1(img.tobytes()).digest()) if seen is not None else None
        self.outlines: list[tuple[float, float, float, float]] | None = None
        self.handle = None
        if self.key is not None and self.key in seen:
            self.outlines = seen[self.key]
            return
        waiting = _waiting()
        while len(waiting) >= AHEAD:  # enough pages' pixels held: the oldest is finished first
            waiting[0]()
        self.handle = _begin(img)
        waiting.append(self)

    def __call__(self) -> list[tuple[float, float, float, float]]:
        if self.outlines is None:
            waiting = _waiting()
            if self in waiting:
                waiting.remove(self)
            handle, self.handle = self.handle, None
            if handle is None:
                raise RuntimeError("this read was let go (barcode.drop)")
            out = []
            for r in _finish(handle):
                p = r.position
                xs = [p.top_left.x, p.top_right.x, p.bottom_left.x, p.bottom_right.x]
                ys = [p.top_left.y, p.top_right.y, p.bottom_left.y, p.bottom_right.y]
                out.append((min(xs), min(ys), max(xs) + 1, max(ys) + 1))
            self.outlines = out
            seen = ocr.memo()
            if self.key is not None and seen is not None:
                seen[self.key] = out
        return self.outlines


def drop() -> None:
    """Let go of this thread's reads that were never asked for (a cleaning that stopped)."""
    waiting = _waiting()
    while waiting:
        later = waiting.popleft()
        handle, later.handle = later.handle, None
        if handle is not None:
            _abandon(handle)


def placed(outlines: list[tuple[float, float, float, float]], scale: float) -> list[pymupdf.Rect]:
    """Outlines in a picture's pixels, as rectangles in page points (`scale`: points per
    pixel), with room for each code's quiet zone."""
    return [pymupdf.Rect(r) * scale + (-PAD, -PAD, PAD, PAD) for r in outlines]


def find(img: Image.Image, scale: float) -> list[pymupdf.Rect]:
    """Each barcode in a picture of a page, as a rectangle in page points."""
    return placed(Later(img.convert("L"))(), scale)


def on_page_later(page: pymupdf.Page) -> Callable[[], list[pymupdf.Rect]]:
    """Start looking for the barcodes a page shows; the function given back waits for them:
    each one in the page's own (unrotated) coordinates, as redaction takes them (the
    picture is of the page as shown, turned). The page as it is now: what is done to it
    after doesn't count."""
    return in_pixmap_later(page, page.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY, alpha=False))


def in_pixmap_later(page: pymupdf.Page, pix: pymupdf.Pixmap) -> Callable[[], list[pymupdf.Rect]]:
    """`on_page_later`, for a gray picture of the page already rendered (at any resolution)."""
    later = Later(Image.frombytes("L", (pix.width, pix.height), pix.samples))
    scale, turn = page.rect.width / pix.width, page.derotation_matrix
    return lambda: [r * turn for r in placed(later(), scale)]


def on_page(page: pymupdf.Page) -> list[pymupdf.Rect]:
    """Each barcode the page shows (`on_page_later`, waited for)."""
    return on_page_later(page)()


def in_pixmap(page: pymupdf.Page, pix: pymupdf.Pixmap) -> list[pymupdf.Rect]:
    """`on_page`, for a gray picture of the page already rendered."""
    return in_pixmap_later(page, pix)()
