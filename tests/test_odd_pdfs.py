"""M7: odd PDFs (tools/fixtures/odd.py) through the whole pipeline.

Every file must come out with no identifier anywhere in it, checked here
independently of the verifier: in the raw bytes of every object and stream,
in all text including text outside the page, and in the outline and page
labels. And the verifier alone must catch each hiding place, so a redactor
bug there fails rather than passes.
"""

import json
from pathlib import Path

import pymupdf
import pytest

from taxonymous.detect import ProfileMatcher
from taxonymous.pipeline import Workspace, process
from taxonymous.profile import Profile
from taxonymous.sanitize import strip_replacement_strings
from taxonymous.vault import Vault
from taxonymous.verify import Known, verify
from tools.fixtures import fake, odd

AMOUNT = "1,234.56"  # printed on every odd page; amounts stay


@pytest.fixture(scope="module")
def processed(tmp_path_factory):
    h = fake.household(7)
    ws = Workspace(tmp_path_factory.mktemp("oddws"))
    ws.init()
    ws.profile_path.write_text(json.dumps(h.profile()))
    cases = odd.build_all(h, ws.inbox)
    matcher = ProfileMatcher(Profile.load(ws.profile_path))
    vault = Vault(ws.vault_dir / "placeholders.json")
    outcomes = {name: process(ws.inbox / name, ws, matcher, vault, release=True) for name in cases}
    return h, ws, cases, outcomes


def leaks(pdf: Path, values: list[str]) -> set[str]:
    """Every value found anywhere in the file, by any means short of rendering."""
    doc = pymupdf.open(pdf)
    blobs = [pdf.read_bytes()]
    for xref in range(1, doc.xref_length()):
        blobs.append(doc.xref_object(xref, compressed=False).encode("latin-1", "replace"))
        if doc.xref_is_stream(xref):
            blobs.append(doc.xref_stream(xref) or b"")
    text = "".join(p.get_text(clip=pymupdf.INFINITE_RECT()) for p in doc)
    text += str(doc.get_toc()) + str(doc.get_page_labels()) + str(doc.metadata)
    found = set()
    for v in values:
        hexed = v.encode().hex().encode()
        forms = [v.encode(), v.encode("utf-16-be"), hexed, hexed.upper()]
        if v in text or any(f in b for f in forms for b in blobs):
            found.add(v)
    return found


@pytest.mark.parametrize("name", [n for n in odd.BUILDERS if n not in odd.REFUSED])
def test_odd_pdf_is_redacted_with_nothing_left_anywhere(processed, name):
    _, ws, cases, outcomes = processed
    outcome = outcomes[name]
    assert outcome.report.passed, outcome.report.issues
    assert not leaks(outcome.result.pdf, cases[name])
    assert outcome.released  # it passed, so it went to ready-to-upload/
    assert AMOUNT in outcome.result.text.read_text()


def test_password_protected_pdf_is_held_back(processed):
    _, ws, _, outcomes = processed
    report = outcomes["user_password.pdf"].report
    assert not report.passed and "password" in report.issues[0].detail
    assert not any(p.exists() for p in ws.released("user_password"))


@pytest.mark.parametrize("name", ["type3_broken_encoding.pdf", "vector_text.pdf", "letter_spaced.pdf"])
def test_a_text_layer_that_doesnt_match_the_page_is_rebuilt_from_ocr(processed, name):
    outcome = processed[3][name]
    assert outcome.result.image_pages == [1]
    assert "rebuilt as an image" in outcome.report.notes[0]


@pytest.mark.parametrize("name, pages", [("flipped_coordinates.pdf", [1]), ("flipped_past_edge.pdf", [1]),
                                         ("flipped_plain_page.pdf", [1, 2])])
def test_a_page_whose_text_redaction_moves_is_rebuilt_from_ocr(processed, name, pages):
    """MuPDF misplaces text on a page with downward coordinates and ' lines, when it
    removes an identifier, cuts away what reaches past the page's edge, or only cleans
    the page as the file is saved."""
    outcome = processed[3][name]
    assert outcome.result.moved == pages and outcome.result.image_pages == pages
    assert any("moved the text around it" in n for n in outcome.report.notes)


def test_a_rebuilt_page_with_a_right_text_layer_blacks_out_what_the_text_has(tmp_path, monkeypatch):
    """OCR can misread a value on a page rebuilt because redaction moved its text; its
    text layer is right, so what that finds is blacked out too."""
    from taxonymous import ocr, redact

    def blind(pages, matcher, progress=None):  # OCR that reads nothing
        for p in pages:
            p.reads = [(ocr.page_text([], p.number, p.scale), [])]
            p.found = []
    monkeypatch.setattr(redact, "_read_all", blind)
    h = fake.household(7)
    odd.flipped_coordinates(h, tmp_path / "w2.pdf")
    matcher = ProfileMatcher(Profile.from_dict(h.profile()))
    result = redact.redact_file(tmp_path / "w2.pdf", tmp_path / "out", matcher, Vault(tmp_path / "v.json"))
    assert result.moved == [1] and result.image_pages == [1]
    assert {"SSN", "NAME", "ACCT"} <= {r.kind for r in result.regions}


@pytest.mark.parametrize("name", ["barcodes.pdf", "barcodes_rotated.pdf"])
def test_barcodes_are_blacked_out(processed, name):
    """A picture of a 2D barcode and two drawn as bars: each is found and covered, and
    nothing of them is left to read."""
    from taxonymous import barcode

    _, ws, _, outcomes = processed
    original = pymupdf.open(ws.inbox / name)
    assert len(barcode.on_page(original[0])) == 3
    outcome = outcomes[name]
    assert sum(r.kind == "BARCODE" for r in outcome.result.regions) == 3
    out = pymupdf.open(outcome.result.pdf)[0]
    assert not barcode.on_page(out)
    # the drawn ones' bars are gone from the file, not only covered
    assert not [d for d in out.get_drawings() if d["rect"].width < 3 and d["fill"] == (0, 0, 0)]


def test_a_scanned_barcode_is_blacked_out(tmp_path):
    from taxonymous import barcode
    from taxonymous.redact import redact_file

    h = fake.household(7)
    odd.barcodes(h, tmp_path / "drawn.pdf")
    scan = pymupdf.open()
    scan.new_page().insert_image(scan[0].rect, stream=pymupdf.open(tmp_path / "drawn.pdf")[0]
                                 .get_pixmap(dpi=200).tobytes("png"))
    scan.save(tmp_path / "scan.pdf")
    matcher = ProfileMatcher(Profile.from_dict(h.profile()))
    result = redact_file(tmp_path / "scan.pdf", tmp_path / "out", matcher, Vault(tmp_path / "v.json"))
    assert result.image_pages == [1] and sum(r.kind == "BARCODE" for r in result.regions) == 3
    assert not barcode.on_page(pymupdf.open(result.pdf)[0])


def test_pages_keep_their_visible_area_and_rotation(processed):
    _, _, _, outcomes = processed
    cropped = pymupdf.open(outcomes["outside_cropbox.pdf"].result.pdf)[0]
    assert cropped.rect == pymupdf.Rect(0, 0, 595, 442) and "Statement of account" in cropped.get_text()
    for angle in (90, 180, 270):
        page = pymupdf.open(outcomes[f"rotate_{angle}.pdf"].result.pdf)[0]
        assert page.rotation == angle and "<TAXPAYER_SSN>" in page.get_text()


@pytest.mark.parametrize("name, check", [
    ("off_page.pdf", "structure"),
    ("outside_cropbox.pdf", "structure"),
    ("hidden_layer.pdf", "structure"),
    ("actual_text.pdf", "raw"),
    ("bookmarks.pdf", "raw"),
    ("orphan_object.pdf", "raw"),
    ("incremental_update.pdf", "raw"),
    ("barcodes.pdf", "structure"),
])
def test_the_verifier_alone_catches_each_hiding_place(processed, tmp_path, name, check):
    """The original file, as if the redactor had done nothing at all."""
    h, *_ = processed
    values = odd.BUILDERS[name](h, tmp_path / name)
    report = verify(tmp_path / name, ProfileMatcher(Profile.from_dict(h.profile())),
                    [Known("ID", v) for v in values], ocr=False)
    assert not report.passed
    assert check in {i.check for i in report.issues}
    assert {i.kind for i in report.issues if i.check == "raw"} >= {"SSN"}  # the value itself, in the file


@pytest.mark.parametrize("data, expected", [
    (b"/Span << /ActualText (987-65-4320) >> BDC", b"/Span << >> BDC"),
    (b"/Span <</Alt (a (nested) one) /Lang (en)>> BDC", b"/Span << /Lang (en)>> BDC"),
    (b"/Span << /ActualText <FEFF0041> >> BDC", b"/Span << >> BDC"),
    (b"/Span << /ActualText (esc \\) aped) >> BDC", b"/Span << >> BDC"),
    (b"/P << /MCID 3 >> BDC /E1 gs", b"/P << /MCID 3 >> BDC /E1 gs"),  # names that only start the same
])
def test_replacement_text_is_stripped_from_content(data, expected):
    assert b" ".join(strip_replacement_strings(data).split()) == b" ".join(expected.split())


@pytest.mark.slow
def test_the_whole_corpus_passes_in_one_workspace(corpus, tmp_path):
    """Values found in one document are checked for in every other: a false positive in
    one (a form's revision date taken for an account number) fails the rest."""
    src, manifest, profile = corpus
    ws = Workspace(tmp_path)
    ws.init()
    ws.profile_path.write_text(json.dumps(profile))
    matcher = ProfileMatcher(Profile.from_dict(profile))
    vault = Vault(ws.vault_dir / "placeholders.json")
    failed = {}
    for d in manifest["documents"]:
        (ws.inbox / d["file"]).write_bytes((src / d["file"]).read_bytes())
        report = process(ws.inbox / d["file"], ws, matcher, vault).report
        if not report.passed:
            failed[d["file"]] = [(i.check, i.kind, i.page) for i in report.issues]
    assert not failed


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_a_rotated_page_is_measured_turned(rotation, tmp_path):
    """A landscape page stored portrait and rotated (a K-1 statement): what is drawn near
    the bottom of the stored page is on the page, not past its edge."""
    from taxonymous.sanitize import clip_to_visible, outside
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 760), "Partner's share of income 1,234.56", fontsize=10)
    page.set_rotation(rotation)
    assert outside(page) == [] and not clip_to_visible(page)
    page.insert_text(page.rect.br + (50, 50), "past the edge", fontsize=10)  # page coordinates
    assert outside(page) and clip_to_visible(page)
    assert outside(doc[0]) == [] and doc[0].rotation == rotation
    assert "Partner's share" in doc[0].get_text()


def test_a_second_look_reads_again_only_what_changed(corpus, tmp_path, monkeypatch):
    """A page whose text layer doesn't match what it shows sends the whole document round
    again (redacted and checked). The pages that come out the same aren't read again:
    their reads are remembered from the first round. The outcome is the same either way."""
    import contextlib

    from taxonymous import ocr as ocr_mod
    h = fake.household(7)
    reads = []
    real = ocr_mod._run_all

    def counted(jobs, tsv=False, done=None):
        jobs = list(jobs)
        reads.append(len(jobs))
        return real(jobs, tsv, done)

    monkeypatch.setattr(ocr_mod, "_run_all", counted)

    def run(folder: str):
        ws = Workspace(tmp_path / folder)
        ws.init()
        ws.profile_path.write_text(json.dumps(h.profile()))
        odd.vector_text(h, tmp_path / "one.pdf")
        doc = pymupdf.open(tmp_path / "one.pdf")
        doc.insert_pdf(pymupdf.open(corpus[0] / "w2.pdf"))  # and six pages that need no second look
        doc.save(ws.inbox / "vector_text.pdf")
        reads.clear()
        out = process(ws.inbox / "vector_text.pdf", ws, ProfileMatcher(Profile.load(ws.profile_path)),
                      Vault(ws.vault_dir / "placeholders.json"), release=False)
        return out, sum(reads)

    remembered, fewer = run("remembered")
    monkeypatch.setattr(ocr_mod, "remember", contextlib.nullcontext)
    forgotten, more = run("forgotten")
    assert "rebuilt as an image" in remembered.report.notes[0]  # it did take a second look
    assert remembered.report.passed and forgotten.report.passed
    assert remembered.result.regions_json() == forgotten.result.regions_json()
    assert fewer < more, (fewer, more)
