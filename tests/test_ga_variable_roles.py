"""One `--ga-*` variable, one role — a fill is never also a text colour.

THE DEFECT THIS EXISTS FOR. A `var()` fallback applies only while the
variable is UNDEFINED, so a card's literal fallback is its decision right up
to the moment a theme states that name. ga-heating-card's "being applied"
banner used `var(--ga-heat,#b35f1b)` for `color:` while every other rule in
the bundle used `--ga-heat` as a FILL (#ff8a3d). Both readings were correct in
isolation and the contradiction was invisible: nothing resolved the variable,
so each rule rendered its own fallback. The moment ga_manager's theme defined
`--ga-heat` fleet-wide, the fill value would have become that banner's text
colour — measured on the rendered band at .85em, 4.10 contrast down to 2.82.

So the contract is a NAMING one: a variable used for `color:` is a text
variable and carries a `-text` name, and no name is used for both. That is
checkable from the source, which is the point — the contradiction was not
visible in either card on its own, and no browser test would have caught it
either, because nothing defined the variable at the time.

WHAT THIS CANNOT SEE, stated so the next reader does not trust it further than
it goes: only CSS declarations are classified. `ga-thermostat-card` passes
`"var(--ga-heat, #ff8a3d)"` through a JS const into an SVG `stroke=`, and that
use is invisible here — it is a fill either way, and the CSS rules already
establish `--ga-heat` as a fill, so the verdict does not depend on it.
"""

from __future__ import annotations

import re

from conftest import PKG

FIRST_PARTY = PKG / "first_party"

#: Declarations whose value paints TEXT. Everything else — background,
#: border-color, box-shadow, border-top, fill, stroke — paints a shape.
TEXT_PROPERTIES = {"color", "-webkit-text-fill-color"}

#: `prop: … var(--ga-name …)`, with the property captured. Anchored on the
#: declaration separator so a value spanning lines still finds its property.
DECL = re.compile(r"([-a-zA-Z]+)\s*:\s*([^;{}]*?var\(\s*(--ga-[-a-z0-9]+)[^;{}]*)",
                  re.S)

COMMENT = re.compile(r"/\*.*?\*/", re.S)


def _roles() -> dict[str, dict[str, set[str]]]:
    """Every `--ga-*` variable mapped to the roles it is used in, and where."""
    out: dict[str, dict[str, set[str]]] = {}
    for path in sorted(FIRST_PARTY.rglob("*.js")):
        # A comment naming a variable is not a use of it.
        src = COMMENT.sub("", path.read_text(encoding="utf-8"))
        for prop, _value, name in DECL.findall(src):
            role = "text" if prop.lower() in TEXT_PROPERTIES else "fill"
            out.setdefault(name, {}).setdefault(role, set()).add(
                f"{path.name}:{prop}")
    return out


def test_the_scan_actually_finds_the_variables():
    """A contract test that matches nothing passes for the wrong reason."""
    roles = _roles()
    assert "--ga-heat" in roles, "the scan found no --ga-heat use at all"
    assert "--ga-room" in roles
    assert len(roles) >= 4, roles.keys()


def test_no_ga_variable_is_both_a_fill_and_a_text_colour():
    both = {name: where for name, where in _roles().items() if len(where) > 1}
    assert not both, (
        "these variables are used as BOTH a fill and a text colour, so a "
        "theme defining them repaints one of the two with the other's value: "
        + "; ".join(f"{n} -> {sorted(r['fill'])} vs {sorted(r['text'])}"
                    for n, r in both.items()))


def test_every_text_role_variable_says_so_in_its_name():
    """The naming half of the same contract.

    A `-text` suffix is what makes the split survive the next edit: somebody
    adding a rule reaches for `--ga-heat` for a fill and `--ga-heat-text` for
    text without having to know this file exists.
    """
    text_only = [n for n, r in _roles().items() if set(r) == {"text"}]
    assert text_only, "no text-role variable found; the scan is wrong"
    assert all(n.endswith("-text") for n in text_only), text_only


def test_the_pending_banner_reads_the_text_variable_not_the_fill():
    """The specific rule the defect was in, pinned by name.

    Read off the `.pending` rule rather than the file as a whole: this is the
    one declaration where the brand orange is unreadable, and a test that
    only asked whether `--ga-heat-text` appears somewhere would pass with the
    banner still on the fill.
    """
    src = (FIRST_PARTY / "ga-heating-card" / "ga-heating-card.js").read_text(
        encoding="utf-8")
    rules = re.findall(r"ga-heating-card \.pending \{(.*?)\}", src, re.S)
    assert len(rules) == 1, f"{len(rules)} `.pending` rules; the last one wins"
    body = COMMENT.sub("", rules[0])
    assert "color: var(--ga-heat-text,#b35f1b)" in body, body
    assert "var(--ga-heat," not in body, (
        "the banner is back on the fill variable, which measures 2.82 "
        "contrast at .85em once a theme defines it")
