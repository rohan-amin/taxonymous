"""What the engine needs from the page, in the browser: OCR (Tesseract and PaddleOCR, on
pools of workers), barcodes (zxing-wasm) and the vault's lock. The engine calls them as
ordinary functions; each is a synchronous call to the page (worker.js syncCall, bridge.js),
which does the work and wakes the engine with the answer. OCR is asked for and collected in
two calls, so the page reads while the engine renders the next pages (`_run_all`).

Imported first, by home.py and lane.py: it puts these in place before the engine loads.
"""

import json
import sys
import types
from collections import deque
from pathlib import Path


def call(kind: str, payload: dict, blobs: list[bytes] = ()):
    """A synchronous call to the page."""
    from js import syncCall
    from pyodide.ffi import to_js
    return json.loads(syncCall(kind, json.dumps(payload), to_js(list(blobs))))


# ---- the vault's lock: the page holds the vault (the open Taxonymous file's) and lends it to
# one engine at a time, taking it back with whatever that engine named; as the app's lanes
# share the vault file. vault.py locks ".placeholders.json.lock" beside the file it guards.

def _flock(lock_file, op: int) -> None:
    name = Path(lock_file.name)
    vault = name.with_name(name.name.removeprefix(".").removesuffix(".lock"))
    if op == 2:
        vault.parent.mkdir(parents=True, exist_ok=True)
        vault.write_text(call("vault_lock", {}) or '{"placeholders": {}}')
    elif op == 8:
        call("vault_unlock", {"vault": vault.read_text() if vault.exists() else ""})


sys.modules["fcntl"] = types.SimpleNamespace(flock=_flock, LOCK_EX=2, LOCK_UN=8)


# ---- barcodes: zxingcpp as the engine calls it, read by zxing-wasm (the same ZXing C++), in
# workers of the page's: a read is asked for (a ticket, at once) and collected when it's
# needed, so the engine works on while a page is looked over (barcode.Later)

BARCODES = ["PDF417", "QRCode", "MicroQRCode", "rMQRCode", "DataMatrix", "Aztec", "MaxiCode", "Code128",
            "Code39", "Code93", "ITF"]  # barcode.py's formats, as zxing-wasm names them


class _Barcodes(types.ModuleType):
    def __getattr__(self, name):  # the format constants: the reader is told its own list
        return name

    @staticmethod
    def read_barcodes(img, formats=None):
        return _barcodes_read(_barcodes_asked(img.convert("L")))


def _barcodes_asked(img) -> int:
    """A ticket for the read of a grey picture. Its pixels go as they are: no picture file
    is made of them for the page to read back."""
    return call("barcodes_submit", {"formats": BARCODES, "width": img.width, "height": img.height},
                [img.tobytes()])["id"]


def _barcodes_read(ticket: int) -> list:
    point = lambda p: types.SimpleNamespace(x=p["x"], y=p["y"])  # noqa: E731
    return [types.SimpleNamespace(position=types.SimpleNamespace(
        top_left=point(p["topLeft"]), top_right=point(p["topRight"]),
        bottom_left=point(p["bottomLeft"]), bottom_right=point(p["bottomRight"])))
        for p in call("barcodes_collect", {"id": ticket})]


sys.modules["zxingcpp"] = _Barcodes("zxingcpp")

from taxonymous import barcode  # noqa: E402

barcode._begin, barcode._finish = _barcodes_asked, _barcodes_read
barcode._abandon = lambda ticket: call("barcodes_drop", {"id": ticket})


# ---- OCR: every (picture, psm) read on the page; psm "vision" is the second engine's read
# (PaddleOCR, where the Mac has Vision), handled by the engine exactly as Vision's

from taxonymous import ocr  # noqa: E402


def _run_all(jobs, tsv=False, done=None):
    """The reads, in order, as `ocr._run_all` gives them. A picture goes to the page once,
    with the reads wanted of it (the jobs for one picture come one after the other), and the
    page answers at once with a ticket for each: it reads while the next pages are rendered
    here. A read is collected when its turn comes; no more are asked for ahead than the page
    says it has room for (`window`), so a long document's pictures are never all in memory."""
    waiting = deque()  # tickets, in order
    window = 8
    given = 0
    last, psms = None, []  # the picture whose jobs are being gathered, and their reads
    for pic, psm in jobs:
        if pic is not last:
            if psms:
                answer = call("ocr_submit", {"psms": psms, "tsv": tsv}, [last.data])
                waiting.extend(answer["ids"])
                window = answer["window"]
            last, psms = pic, []
            while len(waiting) >= window:
                yield call("ocr_collect", {"id": waiting.popleft()})
                if done is not None:
                    done(given)
                given += 1
        psms.append(psm)
    if psms:
        waiting.extend(call("ocr_submit", {"psms": psms, "tsv": tsv}, [last.data])["ids"])
    while waiting:
        yield call("ocr_collect", {"id": waiting.popleft()})
        if done is not None:
            done(given)
        given += 1


def _read(pic, psm, tsv=False):
    return next(iter(_run_all([(pic, psm)], tsv)))


# the reads themselves: ocr.stream still gives back a read made before in this cleaning. The
# second engine is always there (Paddle, as "vision"), and a read by either engine (ocr.either)
# is the page's to share out: whichever is free takes it (bridge.js)
ocr._run_all, ocr.read, ocr.vision_on, ocr.require = _run_all, _read, (lambda: True), (lambda: None)


# ---- the vault, opened: read from the page first (another engine may have named labels since
# this one last had it), as the app's lanes read the shared file

from taxonymous import vault as vault_mod  # noqa: E402

_open = vault_mod.Vault.__init__


def _fresh(self, path=None):
    if path is not None and Path(path).name == "placeholders.json":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        text = call("vault_read", {})
        if text:
            Path(path).write_text(text)
    _open(self, path)


vault_mod.Vault.__init__ = _fresh
