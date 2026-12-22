"""A room says when it is being pre-heated, and only when it is.

WHY THE ROW EXISTS
------------------
Pre-heating is the one thing the heating does that a resident can neither see
nor explain. The radiator runs while the card shows a target BELOW the room's
temperature, because hmvapp opens the valve by writing a negative calibration
so the head feels a colder room than it is in. On K55: target 18.0, room 20.9,
calibration -7.4, valve reporting ``heating``. With no word for it, the honest
questions are "why is it hot" and "why does the dial say 18".

WHY IT IS NOT ENOUGH TO ASK "DOES THE ROW APPEAR"
-------------------------------------------------
Because it did appear, and was wrong three times over. Every test below exists
because one of these reached a screen or a review:

1. ``calibration[*].reason`` LAGS the engine by at least one cycle. At 14:00 on
   K55 hmvapp had moved to ``heating`` for the step it had just reached, while
   the published reason still read ``preheat``. The next step by then was the
   18:00 SETBACK, and the row announced "wird vorgeheizt für 17.0 °C" at a room
   sitting on 21.1 — pre-heating towards a colder number, which is not a thing.
   So ``reason`` means "a pre-heat was the last thing decided", not "one is
   running now", and the named step must be a CLIMB.
2. A ``weekly_plan`` day that was not a list threw out of ``_nextStep``
   (``plan[d] || []`` is not a guard: an object, a string or a number is truthy
   and has no ``.filter``). The row renders inside ``_modeRow``, so the throw
   took the WHOLE room card down. A resident looking at an unexplained warm
   radiator was exactly who was about to lose it.
3. ``Number(null)`` and ``Number("")`` are both 0, which is finite, so a slot
   with no temperature became a step towards 0.0 — and the climb guard then
   swallowed the row, staying silent through a pre-heat that WAS running.

WHAT THE ROW IS NOT ALLOWED TO CLAIM
------------------------------------
That the room will arrive. The lead time it describes is computed upstream in
hmvapp from a heating rate, and on the canary room that rate carries
``arrivals: 0, non_arrivals: 2``, so it rests on ``DEFAULT_HEATING_RATE``. The
row names the step being heated TOWARDS and says nothing about reaching it.

``tests/browser/preheat-row.mjs`` mounts the SHIPPED card in Chromium and reads
the row back. Times in the fixtures are relative to the run: an absolute time
silently becomes a different test once the clock passes it, which is how the
setback case first went green for the wrong reason.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess

import pytest
from conftest import PKG, REPO

FIRST_PARTY = PKG / "first_party"
BROWSER_DIR = REPO / "tests" / "browser"
HARNESS = BROWSER_DIR / "preheat-row.mjs"

_RESULT: dict | None = None


def _result() -> dict:
    global _RESULT
    if _RESULT is not None:
        return _RESULT
    if shutil.which("node") is None:
        pytest.fail("node is required for the pre-heat row proof")
    if not (BROWSER_DIR / "node_modules").is_dir():
        pytest.fail(
            f"{BROWSER_DIR}/node_modules missing — run `npm ci` there "
            "(and `npx playwright install chromium` once)"
        )
    proc = subprocess.run(
        ["node", str(HARNESS), str(FIRST_PARTY)],
        capture_output=True,
        text=True,
        cwd=str(BROWSER_DIR),
        timeout=300,
    )
    if proc.returncode != 0:
        pytest.fail(f"harness exited {proc.returncode}\n--- stderr ---\n{proc.stderr}")
    _RESULT = json.loads(proc.stdout)
    return _RESULT


def _sc(name: str) -> dict:
    sc = _result()["scenarios"][name]
    assert not sc["errors"], f"the card threw in the page: {sc['errors']}"
    return sc


# ── it speaks when a pre-heat is running ───────────────────────────────────


def test_a_pre_heating_room_says_so_with_the_step_it_climbs_to():
    sc = _sc("climbing")
    assert sc["hasRow"], "no pre-heat row while reason == preheat and the next step climbs"
    assert re.search(r"Wird vorgeheizt für 24[.,]0 ?°C ab \d{2}:\d{2}", sc["rowText"]), (
        f"row reads {sc['rowText']!r}"
    )
    assert sc["stepAt"] in sc["rowText"], (
        "the row must name the step from the room's OWN weekly_plan, not a "
        f"different time — plan says {sc['stepAt']}, row says {sc['rowText']!r}"
    )


def test_it_promises_the_step_and_never_the_arrival():
    """The lead time rests on an unvalidated constant, so the row may not vouch for it."""
    sc = _sc("climbing")
    low = sc["rowText"].lower()
    for word in ("rechtzeitig", "erreicht", "fertig", "bereit um"):
        assert word not in low, (
            f"the row claims arrival ({word!r}); it is only entitled to name the step"
        )


# ── it is silent when one is not ───────────────────────────────────────────


def test_a_room_that_is_not_pre_heating_says_nothing_about_it():
    sc = _sc("not pre-heating")
    assert not sc["hasRow"]
    assert "vorgeheizt" not in sc["text"].lower()


def test_a_setback_is_never_announced_as_a_pre_heat():
    """The defect a resident caught: reason lagged, the next step was a setback.

    Reported from K55 on 2026-12-22 — the row read "Wird vorgeheizt für 17.0 °C
    um 18:00" in a room sitting on 21.1.
    """
    sc = _sc("next step is a setback")
    assert not sc["hasRow"], (
        f"announced a pre-heat towards a COLDER step: {sc['rowText']!r}"
    )


def test_a_step_at_the_room_temperature_is_not_a_climb_either():
    sc = _sc("next step equals the room")
    assert not sc["hasRow"], f"row reads {sc['rowText']!r}"


# ── it degrades rather than inventing or crashing ──────────────────────────


def test_a_room_with_no_plan_says_it_plainly_instead_of_inventing_a_step():
    sc = _sc("no plan at all")
    assert sc["hasRow"]
    assert sc["rowText"].strip().lower() == "wird vorgeheizt", (
        f"invented something from an absent plan: {sc['rowText']!r}"
    )


def test_a_malformed_plan_day_does_not_take_the_card_down():
    """`plan[d] || []` was not a guard, and this row renders inside `_modeRow`.

    A truthy non-list day has no `.filter`, so it threw, and with no try/catch
    anywhere in the file the throw blanked the whole room card.
    """
    sc = _sc("a day that is not a list")
    assert sc["cardRendered"], "the room card did not render at all"


def test_a_malformed_today_still_finds_tomorrows_step():
    """This is the assertion the Array.isArray guard actually earns.

    With the try/catch in place a throw is swallowed and the card still
    renders — so "it did not crash" passes even without the guard. What the
    guard buys is that the day loop CONTINUES: a malformed today must not cost
    the resident tomorrow's step.
    """
    sc = _sc("a day that is not a list")
    assert sc["hasRow"], "a malformed today swallowed tomorrow's step"
    assert re.search(r"24[.,]0 ?°C ab 07:00", sc["rowText"]), (
        f"row reads {sc['rowText']!r}"
    )


def test_a_slot_with_no_temperature_does_not_silence_a_real_pre_heat():
    """`Number(null)` is 0 and 0 is finite, so the slot became a step to 0.0.

    The climb guard then compared 0.0 against the room and said nothing, which
    is the worst shape of this defect: silent through a pre-heat that is
    actually running.
    """
    sc = _sc("a slot with no temperature")
    assert sc["hasRow"], "a null-temperature slot swallowed the row"
    assert re.search(r"24[.,]0 ?°C", sc["rowText"]), f"row reads {sc['rowText']!r}"


# ── it does not disturb what was already there ─────────────────────────────


def test_the_hardware_badge_is_untouched():
    """The row explains the heat; the badge still READS it. Separate questions."""
    sc = _sc("climbing")
    assert "Heizt" in sc["text"]


# ── the latch ──────────────────────────────────────────────────────────────


def test_a_reason_latched_hours_ago_is_not_announced():
    """`reason` is a LATCH, and the climb guard alone does not bound it.

    ga_heating rewrites the calibration record only when a write actually goes
    through. On the no-write paths — the offset is already inside the 0.3 K
    deadband, the 10-minute rate limit refuses, or the ±12.6 rail means the
    request equals the held value — it returns early and pops only ``due``.
    Nothing clears ``reason``, there is no TTL, and the record is not persisted.

    So a pre-heat that ended at 06:00 leaves ``reason: "preheat"`` in place, and
    at 09:30 the next step (17:00 → 21.0) is a genuine CLIMB: the guard passes
    and the row announced a pre-heat seven and a half hours early over a cold
    radiator, in the heat colour, with a tooltip explaining the warmth.
    """
    sc = _sc("a reason latched hours ago")
    assert not sc["hasRow"], (
        f"announced a pre-heat from a latched reason: {sc['rowText']!r}"
    )


def test_a_reason_without_a_usable_timestamp_is_not_announced():
    """No timestamp means no evidence the decision is current — so no claim."""
    for name in ("a reason with no timestamp",
                 "a reason with an unparseable timestamp"):
        sc = _sc(name)
        assert not sc["hasRow"], f"{name}: {sc['rowText']!r}"


def test_the_row_names_a_start_not_an_arrival():
    """"ab", never "um".

    A temperature paired with a clock time reads as a promise to arrive, and
    the fleet's own data says it usually will not: apt-2 measured 2.24 h/K over
    230 sessions against hmvapp's 0.5 h/K default — over an hour late on 61% of
    pre-heats — and HTWG rooms arrive 3-5 K short. This room has no measured
    rate at all.
    """
    sc = _sc("climbing")
    assert re.search(r" ab \d{2}:\d{2}", sc["rowText"]), sc["rowText"]
    assert not re.search(r" um \d{2}:\d{2}", sc["rowText"]), (
        f"the row promises arrival: {sc['rowText']!r}"
    )
