"""A profile's patterns are only run over a text that has the digits they require. That
must never change what is found: a pattern skipped is a detail missed. These tests run the
search both ways over everything the corpus has, and check how the required digits are
read off a pattern."""

import random
import re

import pymupdf
import pytest

from taxonymous.detect import ProfileMatcher, required_digits
from taxonymous.pagetext import PageText
from taxonymous.profile import Profile
from taxonymous.sanitize import moved
from taxonymous.verify import _decode

ODD = {"people": [{"name": "Jo O'Neil-Smith 3rd", "ssn": "987-65-4321", "dob": "01/02/2003"},
                  {"name": "Li", "ssn": "987654320", "dob": "12/31/1999"}],
       "addresses": [{"street": "1 A St, Apt 2", "city": "Rye", "state": "NY", "zip": "10580-1234"},
                     {"street": "2150 Post Road, 5th Floor", "city": "Fairfield", "state": "CT",
                      "zip": "06824"}],
       "accounts": ["12", "000123456789", "X9-88-7"], "eins": ["00-3456789"],
       "cards": ["4111111111111111"],
       "phones": ["(555) 555-0188"], "emails": ["jo@example.com"], "numbers": ["54321", "A1B2C3"]}


def texts_of(pdf) -> list[str]:
    doc = pymupdf.open(pdf)
    out = [page.get_text() for page in doc]
    out += [_decode(page.read_contents()) for page in doc]
    return out


def both_ways(matcher: ProfileMatcher, text: str, raw: bool) -> tuple[list, list]:
    return matcher.find(PageText(0, text), raw), matcher.find(PageText(0, text), raw, every_rule=True)


def respaced(text: str, rng: random.Random) -> str:
    """The same text as another document might print it: digits spaced, dashed or run
    together, letters in another case."""
    def digits(m: re.Match) -> str:
        sep = rng.choice(["", " ", "-", ".", " - ", "\n"])
        return sep.join(m.group()) if rng.random() < 0.5 else m.group()
    text = re.sub(r"\d{2,}", digits, text)
    return text.upper() if rng.random() < 0.3 else text


def test_skipping_patterns_never_changes_what_is_found(corpus):
    src, manifest, profile = corpus
    rng = random.Random(5)
    matchers = [ProfileMatcher(Profile.from_dict(profile)), ProfileMatcher(Profile.from_dict(ODD))]
    found = skipped = 0
    for d in manifest["documents"]:
        if not d["file"].endswith(".pdf"):
            continue
        for text in texts_of(src / d["file"]):
            for variant in (text, respaced(text, rng), re.sub(r"[-\s]", "", text)):
                for matcher in matchers:
                    for raw in (False, True):
                        fast, slow = both_ways(matcher, variant, raw)
                        assert fast == slow
                        found += len(slow)
    for matcher in matchers:  # and it does skip: a text with none of the digits runs few patterns
        needs = [required_digits(rx) for rx, *_ in matcher.rules]
        skipped += sum(1 for exact, among in needs if exact or among)
        assert both_ways(matcher, "Total interest income 1,250.00 for the year", False) == ([], [])
    assert found > 500 and skipped > 40, (found, skipped)


def test_every_printed_form_of_a_number_is_still_found():
    matcher = ProfileMatcher(Profile.from_dict(ODD))
    for text in ["SSN 987-65-4321", "987 65 4321", "987654321", "XXX-XX-4321", "ssn ending in 4321",
                 "***-**-4321", "DOB 01/02/2003", "1/2/03", "January 2, 2003", "2003-01-02", "01022003",
                 "Jan. 02 2003", "Acct 0001-2345-6789", "000123456789", "acct ...6789", "x6789", "****6789",
                 "account ending in 6789", "EIN 00-3456789", "00 3456789", "4111 1111 1111 1111",
                 "4111-1111-1111-1111", "card ending 1111", "(555) 555-0188", "555.555.0188", "5555550188",
                 "10580-1234", "10580", "06824", "2150 Post Rd., 5th Fl", "2150 POST ROAD",
                 "1 A Street Apt 2", "PIN 54321", "a1b2c3", "X9 88 7"]:
        for variant in (text, text.upper(), f"line one\n{text}\nline three 123.45", f"1{text}", f"{text}9"):
            fast, slow = both_ways(matcher, variant, False)
            assert fast == slow, variant
    assert matcher.find(PageText(0, "SSN 987-65-4321"))  # and these are found at all
    assert matcher.find(PageText(0, "x6789"))


@pytest.mark.parametrize("pattern, exact, among", [
    (r"(?<!\d)1984-04-07(?!\d)", ("1984",), ("19840407",)),  # a separator ends the run as it is, only
    (r"9[\s-]?8[\s-]?7[\s-]?6", (), ("9876",)),  # separators that may be there
    (r"(?:x|#)\s?(?P<v>8305)(?!\d)", ("8305",), ()),  # a group as it is: its digits in line
    (r"0?7,?\s+1984", ("1984",), ("71984",)),  # a digit that may be skipped starts the run over
    (r"12\d34", (), ()),  # \d could be any digit: nothing is assumed either side of it
    (r"1234\d5678", ("1234", "5678"), ()),
    (r"1234.5678", ("1234", "5678"), ()),  # any character could be a digit: the run among digits ends
    (r"1234[^a]5678", ("1234", "5678"), ()),  # so could a class that is "all but"
    (r"1234\w5678", ("1234", "5678"), ()),
    (r"1234\D5678", ("1234", "5678"), ("12345678",)),  # \D can't
    (r"1234(?:ab|cd)5678", ("1234", "5678"), ("12345678",)),  # nor a choice between letters
    (r"1234(?:ab|c9)5678", ("1234", "5678"), ()),  # one of the choices has a digit
    (r"(?:1234|5678)", (), ()),  # either: neither is required
    (r"1234|5678", (), ()),
    (r"(?:1234)?5678", ("5678",), ()),  # what may be skipped isn't required
    (r"(?:1234)+5678", ("5678",), ()),  # nor counted, when it repeats
    (r"12(?=3)34(?<!x)56", ("123456",), ()),  # looking ahead or behind takes no character
    (r"(?i:1234)5678", ("5678",), ()),  # a group with flags of its own: not followed
    (r"12", (), ()),  # too short to be worth a look
])
def test_the_digits_a_pattern_requires(pattern, exact, among):
    assert required_digits(re.compile(pattern, re.I)) == (exact, among)


def test_moved_counts_a_character_as_in_place_within_a_point():
    before = {("a", 10, 10), ("b", 20, 10), ("c", 30, 10)}
    assert not moved(before, before)
    assert not moved(before, {("a", 10, 10), ("c", 30, 10)})  # one taken out: nothing moved
    assert not moved(before, {("a", 11, 9), ("b", 19, 11)})  # within a point
    assert moved(before, {("a", 12, 10)})  # two points off
    assert moved(before, {("a", 10, 10), ("b", 30, 10)})  # where another character was
    assert moved(before, {("z", 10, 10)})  # a character that wasn't there
    assert moved(set(), {("a", 1, 1)}) and not moved(before, set())
