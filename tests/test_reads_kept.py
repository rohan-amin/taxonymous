"""A document's OCR reads are kept after its cleaning (in memory, in the lane that cleaned it),
so cleaning it again after a box is drawn or a detail added reads only what changed. The
whole safe copy is still checked, and the outcome is the one a cleaning from nothing gives."""

import json
import shutil
from collections import OrderedDict

from taxonymous import api
from taxonymous import ocr as ocr_mod
from taxonymous.detect import ProfileMatcher
from taxonymous.pipeline import Workspace, process, reads_of
from taxonymous.profile import Profile
from taxonymous.redact import Overrides
from taxonymous.vault import Vault


def _workspace(tmp_path, corpus, name: str) -> Workspace:
    src, _, profile = corpus
    ws = Workspace(tmp_path / "ws")
    ws.init()
    ws.profile_path.write_text(json.dumps(profile))
    shutil.copy(src / name, ws.inbox / name)
    return ws


def test_a_box_drawn_reads_again_only_its_page(corpus, tmp_path, monkeypatch):
    reads = []
    real = ocr_mod._run_all

    def counted(jobs, tsv=False, done=None):
        jobs = list(jobs)
        reads.append(len(jobs))
        return real(jobs, tsv, done)

    monkeypatch.setattr(ocr_mod, "_run_all", counted)
    ws = _workspace(tmp_path, corpus, "brokerage_scan.pdf")  # two scanned pages
    src = ws.inbox / "brokerage_scan.pdf"

    def run():
        reads.clear()
        out = process(src, ws, ProfileMatcher(Profile.load(ws.profile_path)),
                      Vault(ws.vault_dir / "placeholders.json"), release=False)
        return out, sum(reads)

    _, first = run()
    assert reads_of(ws, "brokerage_scan") in ocr_mod.kept()
    o = Overrides.load(ws.overrides_path("brokerage_scan"))
    o.add.append((1, (300.0, 600.0, 420.0, 620.0)))  # a box on the second page
    o.save(ws.overrides_path("brokerage_scan"))
    again, fewer = run()
    ocr_mod.forget(reads_of(ws, "brokerage_scan"))
    fresh, more = run()  # the same box, every page read from nothing
    assert again.report.passed and fresh.report.passed
    assert again.result.regions_json() == fresh.result.regions_json()
    assert 0 < fewer < more / 2, (first, fewer, more)


def test_reads_kept_are_bounded_and_forgotten(monkeypatch):
    monkeypatch.setattr(ocr_mod, "_kept", OrderedDict())
    monkeypatch.setattr(ocr_mod, "KEEP_BYTES", 10_000)

    def clean(document: str, text_size: int) -> None:
        with ocr_mod.remember(document):
            ocr_mod.memo()[("ocr", document)] = "x" * text_size

    for document in "abc":
        clean(document, 4000)
    assert list(ocr_mod.kept()) == ["b", "c"]  # the oldest let go
    with ocr_mod.remember("b"):
        assert ocr_mod.memo() == {("ocr", "b"): "x" * 4000}  # taken up again
    assert list(ocr_mod.kept()) == ["c", "b"]  # and now the latest
    clean("huge", 20_000)
    assert "huge" not in ocr_mod.kept()  # more than the whole budget alone
    ocr_mod.forget("c")
    assert list(ocr_mod.kept()) == ["b"]
    with ocr_mod.remember():  # no document: nothing kept after
        ocr_mod.memo()["x"] = "y"
    assert list(ocr_mod.kept()) == ["b"]


def test_a_document_goes_back_to_the_lane_that_has_its_reads():
    w = api.Worker.__new__(api.Worker)  # its choice of job alone, no lanes started
    one, two = object(), object()
    w.running, w.lane_of = {}, {}
    w.home = {"a": one, "b": two}
    w.pending = [api.Job("a", "process"), api.Job("b", "process"), api.Job("c", "process")]
    assert w._next(two).stem == "b"  # not "a": lane one is free to take it
    assert w._next(two).stem == "c"  # never cleaned: any lane
    w.running, w.lane_of = {"x": None}, {"x": one}  # lane one busy with another document
    assert w._next(two).stem == "a"  # so it isn't kept waiting
    assert w._next(two) is None
    w.running, w.lane_of = {}, {}
    w.pending = [api.Job("c", "process"), api.Job("b", "process")]
    assert w._next(two).stem == "b"  # its own before a new one


def test_removing_a_document_forgets_its_reads(corpus, tmp_path):
    ws = _workspace(tmp_path, corpus, "w2_scan.pdf")
    worker = api.Worker(ws, lanes=1)
    worker.submit(api.Job("w2_scan", "process"))
    worker.wait()
    assert reads_of(ws, "w2_scan") in ocr_mod.kept()
    worker.cancel("w2_scan")
    assert reads_of(ws, "w2_scan") not in ocr_mod.kept()
