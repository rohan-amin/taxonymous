"""Character-level view of a PDF page.

`PageText.text` is the page's text with lines joined by "\\n"; `boxes[i]` is
the bounding box of `text[i]` (None for separators we inserted). Detectors
run regexes over `text` and map character ranges back to rectangles, so a
redaction covers exactly the matched characters and nothing next to them.
"""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field

import pymupdf

FLAGS = pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_PRESERVE_LIGATURES | pymupdf.TEXT_MEDIABOX_CLIP


@dataclass
class Line:
    start: int  # offset of first char in PageText.text
    end: int  # offset one past the last char
    rect: pymupdf.Rect


class Boxes(Sequence):
    """Each character's box, kept as four numbers (`raw`) and made a Rect when it's asked for:
    a page has thousands of characters, a redaction looks at a few of them, and making a Rect
    for each was a large part of reading a page."""
    __slots__ = ("raw",)

    def __init__(self, raw: list[tuple[float, float, float, float] | None]):
        self.raw = raw

    def __len__(self) -> int:
        return len(self.raw)

    def __getitem__(self, i):
        if isinstance(i, slice):
            return [None if b is None else pymupdf.Rect(b) for b in self.raw[i]]
        b = self.raw[i]
        return None if b is None else pymupdf.Rect(b)

    def __iter__(self) -> Iterator[pymupdf.Rect | None]:
        return (None if b is None else pymupdf.Rect(b) for b in self.raw)


@dataclass
class PageText:
    number: int
    text: str = ""
    boxes: Sequence[pymupdf.Rect | None] = field(default_factory=list)
    lines: list[Line] = field(default_factory=list)

    def rects(self, start: int, end: int) -> list[pymupdf.Rect]:
        """One rectangle per text line covered by text[start:end]."""
        out: list[pymupdf.Rect] = []
        current: pymupdf.Rect | None = None
        for i in range(start, end):
            if self.text[i] == "\n":
                if current is not None:
                    out.append(current)
                    current = None
                continue
            box = self.boxes[i]
            if box is None or box.is_empty:
                continue
            current = pymupdf.Rect(box) if current is None else current | box
        if current is not None:
            out.append(current)
        return out

    def raw_boxes(self) -> Sequence[tuple[float, float, float, float] | None]:
        """Each character's box as four numbers (x0, y0, x1, y1): for going over a whole page."""
        if isinstance(self.boxes, Boxes):
            return self.boxes.raw
        return [None if b is None else (b.x0, b.y0, b.x1, b.y1) for b in self.boxes]

    def line_at(self, offset: int) -> Line | None:
        for line in self.lines:
            if line.start <= offset < line.end:
                return line
        return None


def extract(page: pymupdf.Page) -> PageText:
    pt = PageText(number=page.number)
    chunks: list[str] = []
    boxes: list[tuple[float, float, float, float] | None] = []
    pos = 0
    raw = page.get_text("rawdict", flags=FLAGS)
    for block in raw["blocks"]:
        for line in block.get("lines", []):
            start = pos
            prev: dict | None = None
            size = 0.0
            for span in line["spans"]:
                size = span["size"]
                for ch in span["chars"]:
                    c = ch["c"]
                    if prev is not None and c != " " and prev["c"] != " ":
                        # separate words that were placed apart without a space character
                        if ch["bbox"][0] - prev["bbox"][2] > 0.25 * size:
                            chunks.append(" ")
                            boxes.append(None)
                            pos += 1
                    chunks.append(c)
                    boxes.append(tuple(ch["bbox"]) if c.strip() else None)
                    pos += 1
                    prev = ch
            if pos > start:
                pt.lines.append(Line(start, pos, pymupdf.Rect(line["bbox"])))
                chunks.append("\n")
                boxes.append(None)
                pos += 1
    pt.text = "".join(chunks)
    pt.boxes = Boxes(boxes)
    return pt
