"""How pages are read: reads asked for a few ahead and given back in order, a text page
checked by whichever engine is free, the pictures on it by every engine, and the pieces
that were rewritten to be fast giving what the slow ones gave."""

import io

import numpy as np
import pymupdf
import pytest
from PIL import Image, ImageDraw

from taxonymous import ocr
from taxonymous import verify as verify_mod
from taxonymous.detect import ProfileMatcher
from taxonymous.pagetext import Boxes, PageText
from taxonymous.profile import Profile
from taxonymous.verify import Known, verify

PROFILE = {"people": [{"name": "Avery F Abernathy", "ssn": "987-65-4323"}], "accounts": ["8320968305"]}


@pytest.fixture
def matcher():
    return ProfileMatcher(Profile.from_dict(PROFILE))


def pic(text: str) -> ocr.Picture:
    return ocr.Picture(text.encode())


# ---------------------------------------------------------------- reads, in order, a few ahead

def test_reads_come_back_in_order_with_those_made_before(monkeypatch):
    sent = []

    def fake(jobs, tsv=False, done=None):
        for p, psm in jobs:
            sent.append((p.data.decode(), psm))
            yield f"{p.data.decode()}/{psm}"

    monkeypatch.setattr(ocr, "_run_all", fake)
    given = []
    with ocr.remember():
        ocr.memo()[("ocr", pic("b").key, "3", False)] = "b/3, read before"
        jobs = [(pic("a"), "3"), (pic("b"), "3"), (pic("a"), "3"), (pic("c"), "11"), (pic("b"), "3")]
        out = ocr.run_all(jobs, done=given.append)
    assert out == ["a/3", "b/3, read before", "a/3", "c/11", "b/3, read before"]
    assert sent == [("a", "3"), ("c", "11")]  # one read of each new picture, however often it's asked for
    assert given == [0, 1, 2, 3, 4]


def test_pages_are_made_only_a_few_ahead_of_the_reads(monkeypatch):
    """A long document's pictures are never all in memory: the jobs are pulled as the reads
    go, not all at the start."""
    monkeypatch.setenv("TAXONYMOUS_WORKERS", "1")
    monkeypatch.setattr(ocr, "require", lambda: None)
    monkeypatch.setattr(ocr, "read", lambda p, psm, tsv=False: p.data.decode())
    made = []

    def jobs():
        for n in range(40):
            made.append(n)
            yield pic(str(n)), "3"

    ahead = []
    for n, text in enumerate(ocr.stream(jobs())):
        assert text == str(n)
        ahead.append(len(made) - n)
    assert max(ahead) <= 3, max(ahead)  # one read at a time: two waiting at most, and the one given


def test_a_read_by_either_engine_without_the_second_is_tesseracts(monkeypatch):
    monkeypatch.setattr(ocr, "vision_on", lambda: False)
    monkeypatch.setattr(ocr, "tesseract", lambda p, psm, tsv=False: f"mode {psm}")
    assert ocr.read(pic("x"), ocr.either(dense=True)) == "mode 3"  # dense text: the layout mode alone
    assert ocr.read(pic("x"), ocr.either(dense=False)) == "mode 3\nmode 11"
    with pytest.raises(ValueError):
        ocr.read(pic("x"), ocr.either(dense=True), tsv=True)  # word positions come from one engine


def test_a_read_by_either_engine_with_the_second_is_its(monkeypatch):
    monkeypatch.setattr(ocr, "vision_on", lambda: True)
    monkeypatch.setattr(ocr, "_vision", lambda p, tsv: "the second engine")
    assert ocr.read(pic("x"), ocr.either(dense=False)) == "the second engine"


# ---------------------------------------------------------------- what reads each kind of page

def logo() -> bytes:
    img = Image.new("RGB", (240, 80), "white")
    draw = ImageDraw.Draw(img)
    draw.rectangle([4, 4, 76, 76], fill=(20, 60, 140))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def text_page(doc: pymupdf.Document, lines: int = 3) -> pymupdf.Page:
    page = doc.new_page()
    for i in range(lines):
        page.insert_text((72, 100 + 14 * i), f"Line {i}: interest income 1,250.00 for the year", fontsize=10)
    return page


def scanned_page(doc: pymupdf.Document) -> pymupdf.Page:
    src = pymupdf.open()
    text_page(src)
    page = doc.new_page()
    page.insert_image(page.rect, pixmap=src[0].get_pixmap(dpi=100))
    return page


def seen(report) -> list:
    """What the check found in what the pages show (these files weren't cleaned: their
    file details are still in them, which is a finding of its own)."""
    return [i for i in report.issues if i.check != "structure"]


def test_each_kind_of_page_gets_its_reads(monkeypatch):
    monkeypatch.setattr(ocr, "vision_on", lambda: True)
    every = [("3", False), ("11", False), (ocr.VISION, False)]
    doc = pymupdf.open()

    def reads(page):
        return verify_mod._reads(page, verify_mod._pictures(page))

    # text alone: one read, by whichever engine is free (its text layer is checked directly)
    assert reads(text_page(doc)) == [("any:3+11", False)]
    assert reads(text_page(doc, lines=60)) == [("any:3", False)]  # dense: Tesseract's layout mode
    # text with a picture: that, and every engine on the pictures alone
    page = text_page(doc)
    page.insert_image(pymupdf.Rect(400, 20, 520, 60), stream=logo())
    assert reads(page) == [("any:3+11", False), ("3", True), ("11", True), (ocr.VISION, True)]
    # a picture of a page (a scan, a rebuilt page): every engine, the whole page
    assert reads(scanned_page(doc)) == every
    # a turned page with a picture is read whole too (its pictures aren't placed)
    page = text_page(doc)
    page.insert_image(pymupdf.Rect(400, 20, 520, 60), stream=logo())
    page.set_rotation(90)
    assert reads(page) == every


def test_the_pictures_alone_are_what_every_engine_reads_on_a_text_page(tmp_path, matcher, monkeypatch):
    """Each page of a statement has the same logo: with the rest of the page painted out,
    it's one picture, read once. The whole page is read once too, by either engine."""
    doc = pymupdf.open()
    for n in range(3):
        page = text_page(doc)
        page.insert_text((72, 300), f"Page {n + 1} of 3", fontsize=10)
        page.insert_image(pymupdf.Rect(400, 20, 520, 60), stream=logo())
    doc.save(tmp_path / "statement.pdf")
    asked = []
    real = ocr._run_all

    def counted(jobs, tsv=False, done=None):
        jobs = list(jobs)
        asked.extend(psm for _, psm in jobs)
        return real(jobs, tsv, done)

    monkeypatch.setattr(ocr, "_run_all", counted)
    with ocr.remember():
        report = verify(tmp_path / "statement.pdf", matcher, [])
    assert seen(report) == [], report.issues
    assert sum(psm.startswith(ocr.EITHER) for psm in asked) == 3  # each page, whole, once
    assert asked.count("3") == 1 and asked.count("11") == 1  # the logo, once for all three pages
    assert all(len(e) >= 2 for e in report.engines)  # the report says two kinds of read


def test_a_value_in_a_picture_on_a_text_page_fails_the_check(tmp_path, matcher, monkeypatch):
    """What a picture on a text page shows has no text layer behind it: the reads of the
    pictures alone find it, whichever engine took the whole page (here: none finds it there)."""
    held = pymupdf.open()
    held.new_page(width=300, height=60).insert_text((10, 35), "SSN 987-65-4323", fontsize=16)
    doc = pymupdf.open()
    page = text_page(doc)
    page.insert_image(pymupdf.Rect(72, 300, 372, 360), pixmap=held[0].get_pixmap(dpi=200))
    doc.save(tmp_path / "with_picture.pdf")
    read = ocr.read

    def blind_to_the_whole_page(p, psm, tsv=False):
        return "" if psm.startswith(ocr.EITHER) else read(p, psm, tsv)

    monkeypatch.setattr(ocr, "read", blind_to_the_whole_page)
    report = verify(tmp_path / "with_picture.pdf", matcher, [Known("SSN", "987-65-4323")])
    assert [(i.check, i.kind, i.page) for i in seen(report)] == [("ocr", "SSN", 1)]
    assert seen(report)[0].rects  # and it's found on the page, for Show me


def test_a_check_that_reads_no_pages_never_passes(tmp_path, matcher, monkeypatch):
    doc = pymupdf.open()
    text_page(doc)
    doc.save(tmp_path / "one.pdf")
    monkeypatch.setattr(ocr, "stream", lambda jobs, tsv=False, done=None: iter(()))
    report = verify(tmp_path / "one.pdf", matcher, [])
    assert not report.passed and [i.check for i in seen(report)] == ["error"]


# ---------------------------------------------------------------- the same, faster

def test_boxes_are_made_when_asked_for():
    boxes = Boxes([(0, 0, 5, 10), None, (5, 0, 10, 10)])
    assert len(boxes) == 3 and boxes[1] is None
    assert boxes[0] == pymupdf.Rect(0, 0, 5, 10) and boxes[-1].x1 == 10
    assert boxes[1:] == [None, pymupdf.Rect(5, 0, 10, 10)]
    assert list(boxes) == [pymupdf.Rect(0, 0, 5, 10), None, pymupdf.Rect(5, 0, 10, 10)]
    pt = PageText(0, "a b\n", Boxes([(0, 0, 5, 10), None, (5, 0, 10, 10), None]))
    assert pt.rects(0, 3) == [pymupdf.Rect(0, 0, 10, 10)]
    assert PageText(0, "a", [pymupdf.Rect(1, 2, 3, 4)]).raw_boxes() == [(1, 2, 3, 4)]  # a plain list too


def long_runs_one_by_one(dark: np.ndarray, length: int) -> np.ndarray:
    out = np.zeros(dark.shape, dtype=bool)
    for y, row in enumerate(dark):
        x = 0
        while x < len(row):
            if not row[x]:
                x += 1
                continue
            end = x
            while end < len(row) and row[end]:
                end += 1
            if end - x >= length:
                out[y, x:end] = True
            x = end
    return out


def test_long_runs_are_the_runs_found_one_by_one():
    rng = np.random.default_rng(11)
    for _ in range(300):
        dark = rng.random((int(rng.integers(1, 20)), int(rng.integers(1, 60)))) < rng.choice([0.2, 0.7, 0.95])
        for length in (1, 3, 8):
            assert np.array_equal(ocr._long_runs(dark, length), long_runs_one_by_one(dark, length))
    assert not ocr._long_runs(np.zeros((4, 9), dtype=bool), 2).any()
    assert ocr._long_runs(np.ones((2, 5), dtype=bool), 5).all()


def test_ink_is_the_band_with_the_most():
    dark = np.zeros((10, 12), dtype=bool)
    dark[1, 2:4] = True  # a scrap of the row above
    dark[4:8, 3:9] = True  # the text
    assert ocr._ink(dark) == (3, 4, 9, 8)
    assert ocr._ink(np.zeros((3, 3), dtype=bool)) is None


@pytest.mark.parametrize("angle", [0.0, 0.7, -1.6, 2.4])
def test_the_tilt_of_a_page_is_found(angle):
    img = Image.new("L", (1700, 2200), 255)
    draw = ImageDraw.Draw(img)
    for y in range(150, 2100, 60):
        draw.rectangle([150, y, 1500 - (y * 7) % 400, y + 18], fill=0)  # lines of "text"
    tilted = img.rotate(-angle, resample=Image.Resampling.BICUBIC, fillcolor=255)
    assert abs(ocr.skew(tilted) - angle) <= 0.2


# ---------------------------------------------------------------- barcodes, looked for meanwhile

def code_page(doc: pymupdf.Document, text: str | None) -> pymupdf.Page:
    """A text page, with a QR code on it when `text` is given."""
    import zxingcpp
    page = text_page(doc)
    if text:
        buf = io.BytesIO()
        code = zxingcpp.create_barcode(text, zxingcpp.QRCode).to_image(scale=6)
        Image.fromarray(np.asarray(code)).save(buf, "PNG")
        page.insert_image(pymupdf.Rect(300, 300, 420, 420), stream=buf.getvalue())
    return page


def test_barcodes_are_looked_for_while_other_work_goes_on(monkeypatch):
    """A search is started when a page is first seen and waited for only when its answer
    is needed; no more than a few pages' pixels are held at a time."""
    from taxonymous import barcode
    started, finished = [], []
    begin, finish = barcode._begin, barcode._finish
    monkeypatch.setattr(barcode, "_begin", lambda img: started.append(1) or begin(img))
    monkeypatch.setattr(barcode, "_finish", lambda handle: finished.append(1) or finish(handle))
    doc = pymupdf.open()
    for n in range(12):
        code_page(doc, "987-65-4323" if n == 2 else None)
    pages = list(doc)
    later = [barcode.on_page_later(page) for page in pages]
    assert len(started) == 12 and len(finished) == 12 - barcode.AHEAD  # the oldest, to make room
    found = [codes() for codes in later]
    assert len(finished) == 12
    assert [len(f) for f in found] == [0, 0, 1] + [0] * 9
    assert found[2][0].intersects(pymupdf.Rect(300, 300, 420, 420))
    assert found[2] == barcode.on_page(pages[2])  # the same as asking and waiting
    assert not barcode._waiting()


def test_a_barcode_search_that_was_never_asked_for_is_let_go():
    from taxonymous import barcode
    doc = pymupdf.open()
    barcode.on_page_later(text_page(doc))
    assert len(barcode._waiting()) == 1
    barcode.drop()
    assert not barcode._waiting()


def test_a_barcode_left_in_the_safe_copy_fails_the_check(tmp_path, matcher):
    doc = pymupdf.open()
    for n in range(3):
        code_page(doc, "whatever it holds" if n == 1 else None)
    doc.save(tmp_path / "codes.pdf")
    report = verify(tmp_path / "codes.pdf", matcher, [])
    assert [(i.kind, i.page) for i in report.issues if i.kind == "barcode"] == [("barcode", 2)]
    report = verify(tmp_path / "codes.pdf", matcher, [], ocr=False)  # found without OCR too
    assert [(i.kind, i.page) for i in report.issues if i.kind == "barcode"] == [("barcode", 2)]
