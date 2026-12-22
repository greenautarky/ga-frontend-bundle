"""The Heizplan pickers offer only values the plan can hold.

WHY THIS IS NOT "DOES THE VALUE END UP ON THE GRID"
---------------------------------------------------
That question already passed. ``snapTime`` has rounded a time to the half hour
since 1.22.0, and ``step="1800"`` has been on the field just as long. Both were
working. What nobody could see from a test was that ``step`` does nothing on a
phone: iOS ignores it on ``input type="time"`` and offers every minute. So the
resident spun the wheel to 14:17, pressed save, and watched the card store
14:30 — the grid being enforced AFTER the choice, which reads as the card
losing the edit rather than correcting it. Measured against K55 on 2026-12-22;
the wheel showed 56, 57, 58, 59, 00, 01 as consecutive choices.

The fix is to stop asking the browser to restrict a field it will not restrict.
A ``<select>`` of the 48 legal times is a wheel BUILT from its options, so no
platform can show a value the plan cannot hold, and nothing needs correcting
afterwards.

These assert what the picker OFFERS, because that is the part the old code got
wrong while every value-level test stayed green.

The temperature went the same way on the same day and for the same reason:
``step="0.5"`` is advice a phone ignores, the decimal point was two layers
into the iOS punctuation keyboard, and nothing on screen said halves were
allowed or where the building's limits were. It is now a list spanning the
slot's own ``min``..``max``.

``tests/browser/plan-picker-grid.mjs`` mounts the SHIPPED card in Chromium
and reads both fields back.
"""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest
from conftest import PKG, REPO

FIRST_PARTY = PKG / "first_party"
BROWSER_DIR = REPO / "tests" / "browser"
HARNESS = BROWSER_DIR / "plan-picker-grid.mjs"

ON_GRID = "a plan on the grid"
OFF_GRID = "a plan holding an off-grid time"

_RESULT: dict | None = None


def _result() -> dict:
    global _RESULT
    if _RESULT is not None:
        return _RESULT
    if shutil.which("node") is None:
        pytest.fail("node is required for the plan-picker proof")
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


@pytest.fixture(scope="module")
def on_grid() -> dict:
    sc = _result()["scenarios"][ON_GRID]
    assert not sc["errors"], f"the card threw in the page: {sc['errors']}"
    return sc


def test_the_time_field_is_a_list_of_choices_not_a_free_clock(on_grid):
    """An INPUT is what let a phone offer 14:17. A SELECT cannot."""
    assert on_grid["tag"] == "SELECT", (
        "the time field is a <%s> again — `step` does not bind a phone's "
        "picker, so a free time field can offer minutes the plan will then "
        "silently correct" % str(on_grid["tag"]).lower()
    )


def test_it_offers_every_half_hour_of_the_day_and_nothing_else(on_grid):
    assert len(on_grid["values"]) == 48
    assert on_grid["values"][0] == "00:00"
    assert on_grid["values"][-1] == "23:30"
    assert on_grid["offGrid"] == [], (
        f"these are reachable and should not be: {on_grid['offGrid']}"
    )


def test_a_minute_cannot_be_chosen_at_all(on_grid):
    """The guarantee, stated as the resident meets it: 14:17 is not on offer."""
    assert "14:17" not in on_grid["values"]
    assert "06:14" not in on_grid["values"]


def test_the_field_shows_the_time_the_row_actually_holds(on_grid):
    assert on_grid["selected"] == "00:00"


def test_choosing_a_time_changes_the_plan(on_grid):
    """A rendered but unwired picker is the easy way to get this wrong.

    The change handler bound `querySelectorAll("input")`; a <select> is not an
    <input>, so without widening it the field would look perfect and do
    nothing.
    """
    assert on_grid["afterChange"] is not None
    assert on_grid["pick"] in on_grid["afterChange"], (
        f"chose {on_grid['pick']}, plan now shows {on_grid['afterChange']}"
    )


def test_the_day_stays_in_order_after_a_change(on_grid):
    after = on_grid["afterChange"]
    assert after == sorted(after)


def test_an_off_grid_time_already_stored_is_shown_as_it_stands():
    """Opening the editor must not rewrite a plan.

    A time off the half hour can exist — written by an older card, or by the
    component. Snapping it on sight would change a resident's plan because
    they looked at it. It is offered as it is, and moves only when they pick
    something else.
    """
    sc = _result()["scenarios"][OFF_GRID]
    assert not sc["errors"], f"the card threw in the page: {sc['errors']}"
    assert sc["selected"] == "06:14"
    assert "06:14" in sc["values"]
    assert sc["offGrid"] == ["06:14"], (
        f"exactly one off-grid option is allowed, the stored one; got {sc['offGrid']}"
    )
    assert len(sc["values"]) == 49


# ── the temperature ────────────────────────────────────────────────────────


def test_the_temperature_is_a_list_too(on_grid):
    assert on_grid["tempTag"] == "SELECT"


def test_it_spans_the_buildings_limits(on_grid):
    """The range is the SLOT's, from `boundsAt` — narrower inside a window."""
    assert on_grid["tempValues"][0] == 5
    assert on_grid["tempValues"][-1] == 28


def test_it_steps_by_half_a_degree(on_grid):
    vals = on_grid["tempValues"]
    assert len(vals) == 47
    assert all(abs(b - a - 0.5) < 1e-9 for a, b in zip(vals, vals[1:]))
    assert 20.5 in vals


def test_nothing_outside_the_limits_is_offered(on_grid):
    assert [v for v in on_grid["tempValues"] if v < 5 or v > 28] == []


def test_it_shows_the_temperature_the_row_actually_holds(on_grid):
    assert on_grid["tempSelected"] == 17


def test_choosing_a_temperature_changes_the_plan(on_grid):
    assert on_grid["tempAfterChange"] is not None
    assert on_grid["pickTemp"] in on_grid["tempAfterChange"]


def test_a_temperature_stored_outside_the_limits_is_kept():
    """Opening the editor must not drop a value it would not offer.

    A plan can hold a temperature above the ceiling — written before the limit
    existed, or by the component. Dropping it on sight would rewrite a plan
    nobody edited; `_set` clamps on the next actual change instead.
    """
    sc = _result()["scenarios"][OFF_GRID]
    assert not sc["errors"], f"the card threw in the page: {sc['errors']}"
    assert sc["tempSelected"] == 31.5
    out = [v for v in sc["tempValues"] if v < 5 or v > 28]
    assert out == [31.5], f"exactly the stored one may be out of range; got {out}"
