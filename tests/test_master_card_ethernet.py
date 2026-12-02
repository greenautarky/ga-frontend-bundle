"""The Ethernet section of ga-master-card (Odoo #2226), in Chromium.

The card shows the wizard's notice (text and version come from the server) and a
switch. The switch is a DISPLAY of what the device allows, so the assertions that
matter are about what is SENT:

* allowed: the wizard's words are on screen, one switch-off sends exactly
  ``{"enable_ethernet": false}``;
* locked (no LTE / no working alternative / no answer): the switch is disabled,
  the reason is on screen in words, and a click sends NOTHING;
* the server refusing what the card allowed (a race) shows the reason and puts the
  switch back to what is true;
* a failing or forbidden section does not take the rest of the card with it.

Pinned expectations, never derived from the card. Like the other browser tests,
this FAILS (never skips) without its runtime.
"""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest
from conftest import PKG, REPO

CARD = PKG / "first_party" / "ga-master-card" / "ga-master-card.js"
BROWSER_DIR = REPO / "tests" / "browser"
HARNESS = BROWSER_DIR / "master-card-ethernet.mjs"

_RESULT: dict | None = None


def _s(name: str) -> dict:
    global _RESULT
    if _RESULT is None:
        if not CARD.is_file():
            pytest.fail(f"{CARD} is missing — nothing to test is a failure, not a pass")
        if shutil.which("node") is None:
            pytest.fail("node is required for the Ethernet card browser proof")
        if not (BROWSER_DIR / "node_modules").is_dir():
            pytest.fail(f"{BROWSER_DIR}/node_modules missing — run `npm ci` there")
        proc = subprocess.run(
            ["node", str(HARNESS), str(CARD)],
            capture_output=True, text=True, cwd=str(BROWSER_DIR), timeout=300,
        )
        if proc.returncode != 0:
            pytest.fail(f"harness exited {proc.returncode}\n{proc.stderr}")
        _RESULT = json.loads(proc.stdout)["scenarios"]
    assert name in _RESULT, f"scenario {name} did not run"
    return _RESULT[name]


def test_every_scenario_ran():
    for n in ("allowed", "locked_no_lte", "server_refuses", "off_to_on",
              "host_unavailable", "forbidden", "isolated_failure"):
        _s(n)


def test_allowed_shows_the_wizards_words_and_version_and_sends_one_withdrawal():
    s = _s("allowed")
    b = s["before"]
    assert b["present"] and b["checked"] is True and b["disabled"] is False
    for words in ("Netzwerk-Einstellungen", "Ethernet-Verbindung aktivieren",
                  "Gerät über Ethernet im lokalen Netzwerk erreichbar machen",
                  "Hinweis: Ethernet ermöglicht den Zugriff über das lokale Netzwerk."):
        assert words in b["text"], f"the wizard's words are missing: {words!r}"
    assert "Version 1" in b["text"]
    assert "unterbrochen werden" in b["text"], (
        "the warning that switching off may cut the connection"
    )
    assert s["posts"] == [{"enable_ethernet": False}]
    assert s["after"]["checked"] is False
    assert s["errors"] == []


def test_locked_without_lte_says_why_and_sends_nothing():
    s = _s("locked_no_lte")
    assert s["locked"]["present"] and s["locked"]["disabled"] is True
    assert s["locked"]["checked"] is True
    assert "kein Mobilfunk (LTE) eingerichtet" in (s["locked"]["why"] or "")
    assert s["posts"] == [], "a locked switch must not send a request"
    assert s["after_click"]["checked"] is True


def test_the_server_refusing_shows_the_reason_and_the_switch_goes_back():
    s = _s("server_refuses")
    assert s["posts"] == [{"enable_ethernet": False}]
    assert "kein Mobilfunk (LTE) eingerichtet" in s["after"]["msg"]
    assert "err" in s["after"]["msgClass"]
    assert s["after"]["checked"] is True, "the switch must show what is true"


def test_off_can_be_switched_on():
    s = _s("off_to_on")
    assert s["before"]["checked"] is False and s["before"]["disabled"] is False
    assert s["posts"] == [{"enable_ethernet": True}]
    assert s["after"]["checked"] is True


def test_no_answer_from_the_device_locks_the_switch():
    s = _s("host_unavailable")
    assert s["state"]["disabled"] is True
    assert "nicht rechtzeitig geantwortet" in (s["state"]["why"] or "")
    assert s["posts"] == []


def test_a_non_master_sees_no_switch_and_the_rest_of_the_card_stays():
    s = _s("forbidden")
    assert s["state"]["present"] is False and "Hauptnutzer" in s["state"]["text"]
    assert s["posts"] == [] and s["dangerZonePresent"] is True


def test_a_failing_section_does_not_take_the_card_down():
    s = _s("isolated_failure")
    assert "boom-eth" in s["state"]["text"] and s["dangerZonePresent"] is True
