"""ga-tab-chrome: the hook that lets a theme fill the ACTIVE dashboard tab.

Home Assistant 2026.10 gives a theme no variable for a tab background, so a
green active tab needs one rule in hui-root's shadow root. The contract pinned
here is the one that keeps it harmless: with no theme stating the variables,
the rule must paint NOTHING (transparent fill, Core's own text colour).
Rendered proof on a real Core 2026.10.4 is in the PR description.
"""

from __future__ import annotations

import re

from conftest import PKG

SRC = (PKG / "first_party" / "ga-tab-chrome" / "ga-tab-chrome.js").read_text(encoding="utf-8")
CODE = re.sub(r"/\*.*?\*/", "", SRC, flags=re.S)


def _css() -> str:
    m = re.search(r'var CSS =(.*?);\n', CODE, re.S)
    assert m, "the extraction found no CSS: fail, never skip"
    return "".join(re.findall(r'"([^"]*)"', m.group(1)))


def test_fill_falls_back_to_transparent():
    assert "background:var(--ga-tab-active,transparent)" in _css()


def test_text_falls_back_to_cores_own_value():
    assert "--ga-tab-active-text,var(--app-header-text-color,white)" in _css()


def test_only_the_active_tab_is_touched():
    sel = re.findall(r"([^{}]+)\{", _css())
    assert sel == ["ha-tab-group-tab[active]"], sel


def test_defines_no_element_and_is_guarded():
    assert "customElements.define" not in CODE
    assert "try {" in CODE and "catch (e)" in CODE
