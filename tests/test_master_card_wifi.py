"""The resident's own Wi-Fi block of ga-master-card (Odoo #2227).

What a person sees up to the click is easy to get right and says nothing; what
counts is what LEAVES the page and what STAYS in it. ``tests/browser/
master-card-wifi.mjs`` mounts the SHIPPED card in Chromium, drives the form like a
person and records the requests, so the assertions are on:

  * the one POST that carries the credentials and the privacy-notice version,
    and no POST at all when the notice is not confirmed or the input is bad;
  * the password NOT being in the page afterwards (field cleared, no text);
  * each answer of the device told in the resident's words: a wrong password
    and a Wi-Fi without internet both say the previous connection stays;
  * a user the server refuses (403) seeing no form at all.

Like the other browser tests this FAILS (never skips) without its runtime.
"""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest
from conftest import PKG, REPO
from test_rendered_output import run_js

CARD = PKG / "first_party" / "ga-master-card" / "ga-master-card.js"
BROWSER_DIR = REPO / "tests" / "browser"
HARNESS = BROWSER_DIR / "master-card-wifi.mjs"

# Pinned expectations - never derived from the card under test.
GOOD_POST = {
    "ssid": "Casa Müller 5G",
    "psk": "tr0ub4dor&3-Xyz",
    "notice_version": 1,
    "accepted": True,
}
EXPECTED = {
    "connected": dict(posts=[GOOD_POST], dels=0, text="Verbunden", have="Casa Müller 5G"),
    "wrong_password": dict(posts=[GOOD_POST], dels=0, text="vermutlich ist das Passwort falsch", have="Kein eigenes WLAN"),
    "no_internet": dict(posts=[GOOD_POST], dels=0, text="kein Internet", have="Casa Müller 5G"),
    "not_acknowledged": dict(posts=[], dels=0, text="Hinweis gelesen", have="Kein eigenes WLAN"),
    "bad_password_length": dict(posts=[], dels=0, text="8 bis 63", have="Kein eigenes WLAN"),
    "forget": dict(posts=[], dels=1, text="entfernt", have="Kein eigenes WLAN"),
}

_RESULT: dict | None = None


def _result() -> dict:
    global _RESULT
    if _RESULT is not None:
        return _RESULT
    if not CARD.is_file():
        pytest.fail(f"{CARD} is missing - nothing to test is a failure, not a pass")
    if shutil.which("node") is None:
        pytest.fail("node is required for the Wi-Fi browser proof")
    if not (BROWSER_DIR / "node_modules").is_dir():
        pytest.fail(f"{BROWSER_DIR}/node_modules missing - run `npm ci` there")
    proc = subprocess.run(
        ["node", str(HARNESS), str(CARD)],
        capture_output=True, text=True, cwd=str(BROWSER_DIR), timeout=300,
    )
    if proc.returncode != 0:
        pytest.fail(f"harness exited {proc.returncode}\n{proc.stderr}")
    _RESULT = json.loads(proc.stdout)
    return _RESULT


def test_every_scenario_ran():
    got = set(_result()["scenarios"])
    assert got == set(EXPECTED) | {"forbidden_for_this_user"}, sorted(got)


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_requests_and_answers(name):
    res = _result()["scenarios"][name]
    want = EXPECTED[name]
    assert not res["errors"], f"the card threw in the page: {res['errors']}"
    assert res["stepError"] is None, f"a step could not complete: {res['stepError']}"
    assert res["posts"] == want["posts"], f"POSTs that left the page: {res['posts']}"
    assert res["dels"] == want["dels"]
    assert want["have"] in (res["dom"]["haveLine"] or "")


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_the_password_does_not_stay_in_the_page(name):
    dom = _result()["scenarios"][name]["dom"]
    assert dom["pskFieldType"] == "password", "the password field must mask its input"
    assert dom["pskFieldValue"] == "", "the password is still in its field"
    assert dom["pskInDomText"] is False, "the password was written into the page"
    assert dom["pskFieldAutocomplete"] == "new-password", "the browser would offer to save it"


@pytest.mark.parametrize("name", ["connected", "wrong_password", "no_internet"])
def test_the_password_is_out_of_the_page_before_the_request_leaves(name):
    at_post = _result()["scenarios"][name]["fieldAtPost"]
    assert at_post == [""], f"the password field held {at_post!r} when the request left"


def test_the_notice_the_server_serves_is_shown_with_the_form():
    dom = _result()["scenarios"]["connected"]["dom"]
    assert "bleiben auf diesem Gerät" in dom["noticeShown"]
    assert dom["formShown"] is True


def test_a_refused_user_gets_no_form():
    res = _result()["scenarios"]["forbidden_for_this_user"]
    assert not res["errors"], res["errors"]
    assert res["dom"]["formShown"] is False and res["dom"]["unavailableText"] is True
    assert res["posts"] == []


# ---- the pure helpers, from the shipped bytes -------------------------------
@pytest.mark.parametrize(
    ("ssid", "psk", "ok"),
    [
        ("Casa Müller 5G", "correct horse", True),
        ("x" * 32, "p" * 63, True),
        ("x", "ab" * 32, True),
        ("a$(id)`x`", "p$(id)`id`;&| x1", True),
        ("", "correct horse", False),
        ("x" * 33, "correct horse", False),
        ("ä" * 17, "correct horse", False),  # 34 bytes
        ("a\nb", "correct horse", False),
        ("ok", "1234567", False),
        ("ok", "x" * 64, False),
        ("ok", " correct horse", False),
        ("ok", "correct horsé", False),
        ("ok", "", False),
    ],
)
def test_wifi_problem_mirrors_the_server_rule(ssid, psk, ok):
    msg = run_js(CARD, f"wifiProblem({json.dumps(ssid)}, {json.dumps(psk)})")
    assert (msg == "") is ok, msg
    # the message never repeats what was typed
    assert not psk or psk not in msg or len(psk) < 3


@pytest.mark.parametrize(
    ("state", "kind", "needle"),
    [
        ("connected", "ok", "Verbunden"),
        ("join_failed", "err", "bisherige Verbindung"),
        ("no_internet", "err", "bisherige Verbindung"),
        ("not_found", "err", "nicht gefunden"),
        ("forgotten", "ok", "entfernt"),
        ("refused_last_uplink", "err", "einzige Verbindung"),
        ("host_unavailable", "err", "nicht angenommen"),
        ("something-new", "err", "Unbekannte"),
    ],
)
def test_every_host_answer_has_words(state, kind, needle):
    k, text = run_js(CARD, f"wifiResultText({json.dumps(state)})")
    assert k == kind and needle in text
