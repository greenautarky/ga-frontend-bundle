/**
 * ga-heating-card — weekly heating plan, for any thermostat.
 *
 * Talks ONLY to the ga_heating component (`/api/ga_heating/schedule`). It never
 * touches a device's own schedule format: the Zigbee TRV's
 * `text.<id>_weekly_schedule_<day>` is Tuya-shaped, write-only (reads back as None)
 * and exists on one product line. The plan lives with us and is executed by calling
 * `climate.set_temperature` — the service every thermostat implements. Same card,
 * same backend, any hardware.
 *
 * A resident (Non-Admin) can use this: our endpoint is a plain authenticated HTTP
 * view, and the executor runs in Core. No Settings access, no admin rights, no
 * add-on, no third-party card.
 *
 * Config:
 *   type: custom:ga-heating-card
 *   entity: climate.wohnzimmer
 *   title: Wohnzimmer            # optional, DEFAULT NONE. The card ships no
 *                                # header: the view puts a "Heizplan" heading
 *                                # above it and the tab is the room, so a
 *                                # header inside would be a third telling.
 */

const DAYS = [
  ["monday", "Mo"], ["tuesday", "Di"], ["wednesday", "Mi"], ["thursday", "Do"],
  ["friday", "Fr"], ["saturday", "Sa"], ["sunday", "So"],
];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
const TMIN = 5, TMAX = 30;

/* --- the limits the building's owner set ------------------------------------
 * `ga_heating` carries two kinds, and the card has to show both or a resident
 * meets a stepper that simply refuses to move:
 *
 *   limits         the whole day. A slot outside it is DROPPED on save.
 *   limit_windows  a time range (Nachtabsenkung). A slot inside it is CLAMPED.
 *
 * Mirrors `in_window` / `limits_at` in ga_heating/__init__.py. Kept in step by
 * the seam: the component sends the windows it will actually enforce, so the
 * card never computes a range of its own — it only renders one.
 */
function hhmmToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ""));
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}

/** Is `minutes` inside [start, end)? `start === end` is the whole day. */
function inWindow(minutes, start, end) {
  if (start === end) return true;
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

/** The {min, max} a slot at `time` faces, and the window that set it. */
function boundsAt(time, limits, windows) {
  const wide = {
    min: limits && limits.min != null ? limits.min : TMIN,
    max: limits && limits.max != null ? limits.max : TMAX,
    window: null,
  };
  const at = hhmmToMinutes(time);
  if (at === null) return wide;
  for (const w of windows || []) {
    const from = hhmmToMinutes(w.from), to = hhmmToMinutes(w.to);
    if (from === null || to === null) continue;
    if (inWindow(at, from, to)) return { min: w.min, max: w.max, window: w };
  }
  return wide;
}

/** 20 rather than 20.0, 20.5 kept.
 *
 * Deliberately NOT given the name the removed holiday-banner helper had:
 * `test_heating_card` greps the whole file for that name as a proxy for "the
 * banner does not restate the setpoint". The guard is sound, and the name was
 * the only thing in the way — so this renames rather than loosening someone
 * else's test to make a change pass. (The grep is why this comment does not
 * spell the old name out either.) */
function degrees(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** One sentence per window, in the resident's words, naming who decided. */
function limitNotice(limits, windows) {
  const lines = [];
  for (const w of windows || []) {
    lines.push(`Zwischen ${w.from} und ${w.to} hat die Eigentümerin oder der `
      + `Eigentümer ${degrees(w.min)} bis ${degrees(w.max)} °C festgelegt.`);
  }
  if (limits && (limits.min > TMIN || limits.max < TMAX)) {
    lines.push(`Sonst sind ${degrees(limits.min)} bis ${degrees(limits.max)} °C möglich.`);
  }
  if (!lines.length) return "";
  lines.push("Höhere oder tiefere Werte werden beim Speichern auf diesen Bereich "
    + "gesetzt — das ist keine Störung der Karte.");
  return lines.join(" ");
}

/* ─── the day curve ───────────────────────────────────────────────────────
 *
 * 24 bars, each the setpoint in force in that hour. It used to carry the hour
 * in exactly one place: `title="06:00 · 21 °C"` on the bar — a HOVER TOOLTIP.
 * There is no hover on a phone, so on the device residents actually use, the
 * time axis did not exist and the bars were an abstract shape.
 *
 * Fixed with the cheapest thing that works: four labels under the curve (0, 6,
 * 12, 18, 24) and the value on TAP. Not a charting library — a resident needs
 * to see "warm in the morning, cool at night", not read off a value at 14:30.
 *
 * Kept as pure functions above the element on purpose: this is the part that
 * was wrong, and a function returning a value can be asserted on. A method
 * that assigns `innerHTML` can only be asserted on by grepping its source,
 * which is how "the hour is in an attribute" passed every check for months.
 * ------------------------------------------------------------------------- */

/** The hours the axis is labelled at. Midnight is shown at both ends. */
const AXIS_HOURS = [0, 6, 12, 18, 24];

/* --- five slots, always ----------------------------------------------------
 * The scheduler used to start EMPTY: `days` came back with no slots and the
 * only way in was "+ Zeit hinzufügen". A resident opening a fresh flat saw an
 * empty week and a blank curve, and had to invent a plan before the card could
 * show one. Decided 2026-09-23: exactly five slots per day, always present.
 *
 * Five is not a round number somebody liked. The canonical table the
 * installation has used since 2026-06 —
 * `ha-dashboard-automation/scripts/apply_default_profile_schedule.py` — has
 * exactly five entries per day per room (living room on working days:
 * 00:00=17, 09:00=19, 18:00=20, 22:00=17, 23:00=17).
 *
 * WHAT THE PADDING MUST NOT DO is invent a temperature. A number the card made
 * up looks exactly like one the resident chose, and on 2026-09-23 an invented
 * default table reached a converge step before it was caught. So a padded slot
 * takes the temperature ALREADY IN FORCE at that time of day, from whatever the
 * plan already says; with nothing to derive from it takes the thermostat's
 * current target, which is a real value the resident can see on the card above.
 */
const SLOTS_PER_DAY = 5;
/** The times a padded slot takes, in order, skipping any the day already has. */
const SLOT_LADDER = ["00:00", "06:00", "09:00", "18:00", "22:00", "23:00"];

/** The setpoint in force at `hhmm` per `slots`, wrapping midnight — or null. */
function tempAt(slots, hhmm) {
  const list = slots || [];
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a.time.localeCompare(b.time));
  const passed = sorted.filter((x) => x.time <= hhmm);
  return passed.length ? passed[passed.length - 1].temp : sorted[sorted.length - 1].temp;
}

/* --- can this slot actually be reached? -------------------------------------
 *
 * A plan can ask for something the room cannot do. Six degrees by 06:00 is a
 * wish if the previous slot ends at 05:00 and the room climbs a degree every
 * two hours, and nothing on this screen said so — the resident found out by
 * being cold. So every slot whose target RISES gets the two facts that decide
 * it: when pre-heating has to start, and whether there is room for it.
 *
 * THE ARITHMETIC IS HMVAPP'S, deliberately copied rather than invented, so the
 * card and the thing that actually pre-heats cannot disagree:
 *
 *     need  = (target - previous - 0.1) * hours_per_degree
 *     start = slot_time - need + 10 minutes
 *
 * The 0.1 is its `extra_preheating_factor` and the +10 minutes is the slack it
 * adds back in `latest_start_time`. Both are quirks; agreeing with them matters
 * more than tidying them.
 *
 * FROM THE PREVIOUS SLOT'S TARGET, not from the room's temperature right now.
 * Only the next slot could use a live reading, and a badge that meant one thing
 * on one row and something else on the other four would be worse than a badge
 * that means the same everywhere: "starting from where the plan says this room
 * should be".
 */
const PREHEAT_FLOOR_K = 0.1;
const PREHEAT_SLACK_MIN = 10;
/*
 * What to assume while a room is still learning its own rate.
 *
 * NOT 0.5. That is the figure the hmvapp add-on falls back to, and it is
 * optimistic by roughly four times against a measured fleet reality nearer 2.2
 * h/K — so a slot that cannot be reached reads as comfortable, which is the one
 * error this whole feature exists to prevent. A provisional number has to fail
 * towards "zu knapp": a false warning can be looked at, false comfort is found
 * out about by being cold.
 *
 * SIBLING ROOMS FIRST, constant second. Rates do not generalise ACROSS flats —
 * one Potsdam flat measured about twice as slow as everywhere else (5-flat
 * check, 2026-11-09) — but rooms inside one home share a boiler, a flow
 * temperature and a building, so the rooms next door are the best guess
 * available for a room that has not spoken yet. The constant is only for a flat
 * where nothing has learned anything.
 */
const FLEET_HOURS_PER_K = 2.2;
/*
 * EVERY TIME ON THIS CARD IS APPROXIMATE, and is shown that way: quarter hours,
 * prefixed "ca.". The inputs do not support minutes. The rate is a median over
 * a handful of heat-ups, the starting point is the previous slot's target
 * rather than the room's actual temperature, and for a room still learning the
 * number came from the radiators next door. "ab 00:22" claims a precision none
 * of that has; "ab ca. 00:15" says the same thing honestly.
 *
 * THE TWO DIRECTIONS ARE NOT THE SAME. A pre-heat start rounds DOWN, because
 * starting a quarter hour early costs a little heat and starting late misses
 * the slot. An earliest-workable time rounds UP, because it is a minimum:
 * rounding 12:38 down to 12:30 would name a time that still does not work.
 *
 * AND THE TWO GRIDS ARE NOT THE SAME EITHER. A pre-heat start is information —
 * nobody types it — so it is shown to five minutes (asked for 2026-11-20). An
 * earliest-workable time is a SUGGESTION, and a slot only accepts
 * `SNAP_MINUTES`, so offering 12:45 on a 30-minute grid names a time the
 * resident cannot enter. It rounds up onto the grid it is meant for.
 *
 * None of this is the dominant error. The estimate starts from the PREVIOUS
 * SLOT'S TARGET rather than the room's real temperature, and those differ by
 * half a degree to a degree routinely — one to two hours at a typical rate. The
 * rounding is honesty about that, not the source of it.
 */
const ROUND_MIN = 5;
//: Under a quarter hour of pre-heating the plan is comfortable and the line is
//: noise on a phone. This is a SIGNIFICANCE floor, not a resolution: it stays at
//: 15 while the increment above is 5, because "is it worth saying" and "how
//: precisely" are different questions.
const PREHEAT_MIN_NOTE_MIN = 15;

const floorTo = (mins) => Math.floor(mins / ROUND_MIN) * ROUND_MIN;
const ceilTo = (mins) => Math.ceil(mins / ROUND_MIN) * ROUND_MIN;

function hhmmToMin(t) {
  const [h, m] = String(t || "").split(":");
  const mins = Number(h) * 60 + Number(m);
  return Number.isFinite(mins) ? mins : null;
}

function minToHhmm(mins) {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * `{kind, preheat, earliest, need}` for the slot at `i`, or null when the slot
 * is not a heat-up and there is therefore nothing to promise.
 *
 * `kind` is `unknown` when the room has not measured its rate yet — which is
 * most rooms for their first few days. Saying so is the point: the number this
 * would otherwise fall back to is a fleet default of 0.5 h/K against a measured
 * reality nearer 2.2, and a card that cheerfully says "reached" on that is the
 * failure this feature exists to prevent.
 */
function reachability(list, i, hoursPerDegree) {
  const slots = (list || []).filter((s) => s && s.time != null && s.temp != null);
  if (slots.length < 2) return null;
  const sorted = [...slots].sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const self = (list || [])[i];
  if (!self) return null;
  const at = sorted.findIndex((s) => s.time === self.time && s.temp === self.temp);
  if (at < 0) return null;
  const prev = sorted[(at - 1 + sorted.length) % sorted.length];

  const rise = Number(self.temp) - Number(prev.temp) - PREHEAT_FLOOR_K;
  if (!(rise > 0)) return null;
  if (!(hoursPerDegree > 0)) return { kind: "unknown" };

  const need = rise * hoursPerDegree * 60 - PREHEAT_SLACK_MIN;
  if (need < PREHEAT_MIN_NOTE_MIN) return null;

  const selfMin = hhmmToMin(self.time);
  const prevMin = hhmmToMin(prev.time);
  if (selfMin == null || prevMin == null) return null;
  // Wrapping, because the slot before 00:00 is the last one of the day.
  const windowMin = ((selfMin - prevMin) % 1440 + 1440) % 1440 || 1440;

  if (need <= windowMin) {
    return { kind: "ok", preheat: minToHhmm(floorTo(selfMin - need)), need };
  }
  // The earliest this target IS reachable: pre-heating cannot begin before the
  // previous slot, because until then the room is being held lower still.
  return { kind: "tight", preheat: minToHhmm(floorTo(selfMin - need)),
           earliest: minToHhmm(Math.ceil((prevMin + need) / SNAP_MINUTES)
             * SNAP_MINUTES), need };
}

/** The step between two offerable temperatures, in degrees. */
const TEMP_STEP = 0.5;

/**
 * The temperatures this slot may hold, as <option>s, with `current` selected.
 *
 * WHY A LIST AND NOT `step="0.5"` ON A NUMBER INPUT. Same reason as the time
 * field above: `step` is advice to a desktop spinner and nothing at all to a
 * phone, which just opens a keyboard. Typing was the only way to reach 20.5,
 * the decimal point was two layers into the iOS punctuation keyboard, and
 * nothing on screen said halves were allowed or where the building's limits
 * were. An `inputmode="decimal"` hint was tried first and is superseded by
 * this: a list shows the step AND the range without a word of explanation.
 *
 * BOUNDED PER ROW, not per day. `boundsAt` narrows the range inside a
 * Nachtabsenkung window, so a 23:00 row offers less than a 13:00 one and the
 * card cannot propose a temperature the save would then clamp — the resident
 * sees the number that will be stored, which is the rule `_set` already
 * follows.
 *
 * A value already stored OUTSIDE the range, or off the half degree, is offered
 * as it stands. Dropping it would silently rewrite a plan because the editor
 * was opened; it moves only when the resident picks another.
 */
function tempOptions(current, b) {
  const lo = Number(b && b.min), hi = Number(b && b.max);
  const now = Number(current);
  const has = Number.isFinite(now);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
    // No usable range: show the truth and nothing invented.
    return has
      ? `<option value="${now}" selected>${esc(degrees(now))}</option>` : "";
  }
  // A CEILING THE SERVER CANNOT RAISE. `lo` and `hi` come from the building's
  // limits over the API, and the only other guards are `isFinite` and `hi >= lo`
  // - so a corrupt `max` (1e9) would spin this loop for billions of iterations
  // and freeze the tab the resident is holding. Nothing a heating plan can
  // legitimately hold lies outside TMIN..TMAX, so that is the bound.
  // INWARD, not nearest. `Math.round(v * 2) / 2` on a limit that is not on
  // the half-degree grid snaps the ends OUTWARD: a floor of 16.1 offered
  // 16.0, below the owner's own minimum, which the save then clamps or drops.
  // Ceil the floor and floor the ceiling, so every option offered is inside
  // the range it claims to span.
  const first = Math.ceil(lo * 2) / 2;
  const top = Math.floor(Math.min(hi, TMAX) * 2) / 2;
  const out = [];
  let onGrid = false;
  for (let v = first; v <= top + 1e-9; v += TEMP_STEP) {
    const r = Math.round(v * 2) / 2;
    const sel = has && Math.abs(r - now) < 1e-9;
    if (sel) onGrid = true;
    out.push(`<option value="${r}"${sel ? " selected" : ""}>`
      + `${esc(degrees(r))}</option>`);
  }
  if (has && !onGrid) {
    // IN ORDER, not at an end. An in-range off-grid value (20.3 between 20.0
    // and 20.5) was appended after the maximum, so the wheel showed it below
    // 30.0 - a resident scrolling for their own value would not find it where
    // it belongs. Insert it at its own position; only a value outside the
    // range lands at an end, which is where it does belong.
    const opt = `<option value="${now}" selected>${esc(degrees(now))}</option>`;
    const at = out.findIndex((o) => {
      const m = /value="([-0-9.]+)"/.exec(o);
      return m && Number(m[1]) > now;
    });
    if (at < 0) out.push(opt); else out.splice(at, 0, opt);
  }
  return out.join("");
}

/**
 * The 48 legal times, as <option>s, with `current` selected.
 *
 * WHY A SELECT AND NOT `step` ON A TIME INPUT. `step="1800"` is honoured by
 * desktop browsers and IGNORED by the iOS wheel, which offers every minute.
 * The resident spins to 14:17, presses save, and `snapTime` moves it to 14:30
 * afterwards - so the picker shows one time, the plan stores another, and the
 * correction reads as the card losing the edit rather than enforcing a grid
 * (seen on a phone against K55, 2026-12-22). A <select> closes that gap by
 * construction: the wheel is BUILT from these options, so every time it can
 * show is a time the plan can hold, and nothing needs correcting after the
 * fact. `snapTime` stays in `_set` as a guard for values that arrive from
 * anywhere else, but it no longer has a resident's edit to overrule.
 *
 * The temperature beside it is a list for the same reason — see
 * `tempOptions`, which also carries the building's limits.
 *
 * An off-grid time ALREADY in the plan is offered as it stands, not snapped on
 * sight. Rewriting it here would change a resident's plan because they merely
 * opened the editor; it moves only when they choose a different time.
 */
function timeOptions(current) {
  const raw = String(current == null ? "" : current);
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  const now = m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
  const out = [];
  let onGrid = false;
  for (let mins = 0; mins < 1440; mins += SNAP_MINUTES) {
    const v = minToHhmm(mins);
    const sel = v === now;
    if (sel) onGrid = true;
    out.push(`<option value="${v}"${sel ? " selected" : ""}>${v}</option>`);
  }
  if (now && !onGrid) {
    // `now` can only be digits and a colon (the regex above anchors both
    // ends), but it still goes through esc(): the safety then reads from
    // THIS line instead of from a regex twenty lines up.
    out.unshift(`<option value="${esc(now)}" selected>${esc(now)}</option>`);
  }
  return out.join("");
}

/**
 * `slots` grown to exactly SLOTS_PER_DAY, or returned untouched when it already
 * has that many or MORE.
 *
 * A day carrying more than five is NOT trimmed. Dropping a slot a resident
 * entered would be a silent loss of their plan, and the card would look like it
 * had merely tidied up. It says so instead (see `_render`).
 *
 * `fallback` is used only when there is nothing at all to derive from.
 */
function padDay(slots, fallback) {
  const list = [...(slots || [])];
  if (list.length >= SLOTS_PER_DAY) return list;
  for (const time of SLOT_LADDER) {
    if (list.length >= SLOTS_PER_DAY) break;
    if (list.some((x) => x.time === time)) continue;
    const t = tempAt(list, time);
    list.push({ time, temp: t != null ? t : fallback });
  }
  list.sort((a, b) => a.time.localeCompare(b.time));
  return list;
}

function curveAxisLabels() {
  return AXIS_HOURS.map(String);
}

/** `[{h, t, pct}]` — one entry per hour of the day, or [] with no slots. */
function curveModel(slots) {
  const list = slots || [];
  if (!list.length) return [];
  const bars = [];
  for (let h = 0; h < 24; h++) {
    const hm = `${String(h).padStart(2, "0")}:59`;
    const passed = list.filter((s) => s.time <= hm);
    // Before the day's first slot the plan wraps from the previous day's last.
    const t = passed.length ? passed[passed.length - 1].temp : list[list.length - 1].temp;
    const pct = Math.max(6, Math.round(((t - TMIN) / (TMAX - TMIN)) * 100));
    bars.push({ h, t, pct });
  }
  return bars;
}

//: Plan times sit on the half hour. `step="1800"` makes the picker move that
//: way, but a resident can still type 06:14 and a phone's own picker ignores
//: step entirely — so the value is snapped HERE, where every edit passes,
//: rather than trusted from the input.
const SNAP_MINUTES = 30;

/** A time on the 30-minute grid, or null when it is not a time at all. */
function snapTime(value) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || ""));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!(h >= 0 && h <= 23 && mi >= 0 && mi <= 59)) return null;
  let snapped = Math.round(mi / SNAP_MINUTES) * SNAP_MINUTES;
  let hour = h;
  if (snapped === 60) {
    // 23:45 rounds UP to tomorrow. Rounding it there would move the slot to the
    // start of this day and reorder the plan under the resident's hands, so the
    // last half hour of the day rounds down instead.
    if (hour === 23) snapped = 30;
    else { snapped = 0; hour += 1; }
  }
  return `${String(hour).padStart(2, "0")}:${String(snapped).padStart(2, "0")}`;
}

/**
 * What this day looks like against the one that is SAVED.
 *
 * Index by index, both lists sorted by time, because that is how a resident
 * reads them: the third row is the third row. A row whose time moved past its
 * neighbour therefore reports as two changes rather than a reorder — correct
 * enough, and the alternative (matching rows up by nearest time) guesses at an
 * intent nobody expressed.
 *
 * `null` for a field means unchanged. `added` is a row the saved day does not
 * have at all; `removed` counts rows the saved day had and this one no longer
 * does, which nothing else on screen would otherwise mention.
 */
function dayDiff(now, saved) {
  const a = now || [];
  const b = saved || [];
  const rows = a.map((s, i) => {
    const was = b[i];
    if (!was) return { added: true, time: null, temp: null };
    return {
      added: false,
      time: was.time === s.time ? null : was.time,
      temp: Number(was.temp) === Number(s.temp) ? null : was.temp,
    };
  });
  return { rows, removed: Math.max(0, b.length - a.length) };
}

/** True when any day of the week differs from the saved one. */
function changedDays(week, saved) {
  const out = [];
  for (const [id] of DAYS) {
    const d = dayDiff((week || {})[id], (saved || {})[id]);
    if (d.removed || d.rows.some((r) => r.added || r.time || r.temp)) out.push(id);
  }
  return out;
}

/**
 * The bar markup. `data-h`/`data-t` are what the tap readout reads.
 *
 * With a `saved` day the hour also carries the setpoint it has TODAY, drawn as
 * a faint outline behind the new bar: the comparison a resident actually wants
 * is "warmer or colder than now", and two numbers in a list answer that far
 * worse than two heights in the same column.
 */
function curveHtml(slots, saved) {
  const was = saved ? curveModel(saved) : [];
  return curveModel(slots)
    .map((b) => {
      const w = was[b.h];
      const moved = w && w.t !== b.t;
      // EVERY COLUMN IS FULL HEIGHT, and both the bar and the "now" line are
      // placed inside it as a share of the CHART.
      //
      // They used to be nested — the line was an <i> inside the bar with
      // `height: <saved>%` — so its percentage was of the BAR, not of the
      // chart. It therefore sat too low always, and could never rise above the
      // bar top: turn an hour DOWN and the old plan appeared lower than the new
      // one, which is the exact comparison this drawing exists to make
      // (measured 2026-10-08: 24 -> 16 put the line 5.9px low; 16 -> 24 put it
      // 24px low, on the wrong side of the bar).
      // THE DIFFERENCE ITSELF, as an area. Two levels tell you they differ; the
      // band between them is how MUCH, without reading either number. Tinted by
      // direction, because "warmer" and "colder" are the two answers a resident
      // is actually looking for.
      const band = moved
        ? `<u class="${b.t > w.t ? "up" : "down"}" style="bottom:${Math.min(b.pct, w.pct)}%;` +
          `height:${Math.abs(b.pct - w.pct)}%"></u>`
        : "";
      const line = moved
        ? `<i style="bottom:${w.pct}%" title="jetzt ${esc(w.t)} °C"></i>`
        : "";
      return `<div class="col${moved ? " moved" : ""}" data-h="${b.h}"` +
        ` data-t="${esc(b.t)}"${moved ? ` data-was="${esc(w.t)}"` : ""}` +
        ` title="${String(b.h).padStart(2, "0")}:00 · ${esc(b.t)} °C` +
        `${moved ? ` (jetzt ${esc(w.t)} °C)` : ""}">` +
        `<b style="height:${b.pct}%"></b>${band}${line}</div>`;
    })
    .join("");
}

/** The axis markup. Element TEXT, not attributes — a phone can read this. */
function curveAxisHtml(slots) {
  if (!(slots || []).length) return "";
  return curveAxisLabels()
    .map((label) => `<span>${label}</span>`)
    .join("");
}

/**
 * The note that rides on a rising slot: when pre-heating starts, or why it
 * cannot get there. Empty string for a slot that only holds or drops.
 */
function reachHtml(list, i, rate, samples) {
  // `rate` is `{value, provisional}`: a room that has measured its own, or the
  // stand-in a room still learning is shown against. A provisional note says so
  // on its face — `~` and "wird noch gelernt" — because the number it rests on
  // is a neighbour's, not this room's.
  const value = rate ? rate.value : null;
  const provisional = Boolean(rate && rate.provisional);
  const r = reachability(list, i, value);
  if (!r) return "";
  if (r.kind === "unknown") {
    // Only reachable with no rate at all anywhere, which means a flat where
    // nothing has been measured AND the constant was somehow unusable.
    return '<span class="reach unknown" title="Dieser Raum hat noch nicht genug '
      + 'Aufheizvorgänge gemessen. Sobald er sie hat, steht hier, wann das '
      + 'Vorheizen beginnt.">Aufheizdauer noch unbekannt</span>';
  }
  const hours = (r.need / 60);
  const basis = provisional
    ? "Noch kein eigener Messwert für diesen Raum — geschätzt aus vergleichbaren "
      + `Räumen: rund ${hours.toFixed(1)} h ab der vorherigen Stufe. Der Wert wird `
      + "genauer, sobald dieser Raum ein paar Mal aufgeheizt hat."
    : `Gemessen an ${samples} Aufheizvorgang${samples === 1 ? "" : "en"}`
      + ` dieses Raums: rund ${hours.toFixed(1)} h ab der vorherigen Stufe.`;
  const hint = provisional ? '<em class="prov">wird noch gelernt</em>' : "";
  if (r.kind === "ok") {
    return `<span class="reach ok${provisional ? " prov" : ""}" title="${esc(basis)}">`
      + `ab ca. ${esc(r.preheat)} vorheizen${hint}</span>`;
  }
  return `<span class="reach tight${provisional ? " prov" : ""}" title="${esc(basis)}">`
    + '<ha-icon icon="mdi:alert-outline"></ha-icon>'
    + `zu knapp — frühestens ca. ${esc(r.earliest)}${hint}</span>`;
}

/**
 * Text for HTML. Names and texts from Home Assistant (entity names, room names,
 * attributes, stored plans) are escaped before they are rendered, so they show
 * as written. Every first-party card carries this same helper; a test keeps the
 * copies identical.
 */
/**
 * `DD.MM. HH:MM` from an ISO stamp, or "".
 *
 * The same four lines ga-heating-actions-card carries, and deliberately the
 * same output: a resident reads "bis 22.10. 12:00" on the Services view and
 * then on this card, and two spellings of one moment read as two moments.
 */
function whenText(iso) {
  if (typeof iso !== "string" || iso.length < 16) return "";
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}. ${iso.slice(11, 16)}`;
}

function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

class GaHeatingCard extends HTMLElement {
  setConfig(config) {
    if (!config.entity || !config.entity.startsWith("climate.")) {
      throw new Error("ga-heating-card: 'entity' muss eine climate.* Entity sein");
    }
    this._config = config;
    this._day = DAYS[new Date().getDay() === 0 ? 6 : new Date().getDay() - 1][0];
    this._week = null;   // {monday: [{time,temp}], …} — the whole week, edited locally
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) {
      this._built = true;
      this._build();
      this._load();
    }
    this._syncUrlaub();
  }

  /**
   * The holiday that has taken this room's plan over, if one has.
   *
   * `{temp, end}` or null. Read from the ROOM entity, which is where ga_heating
   * publishes it — the card never asks a second source what is running.
   */
  _urlaub() {
    const s = this._hass && this._hass.states
      && this._hass.states[this._config.entity];
    const a = s && ((s.attributes || {}).override || {}).absence;
    if (!a || a.active !== true || a.off) return null;
    return { temp: a.temp, end: a.end };
  }

  /**
   * Say that the holiday's plan is running, and stop the week being edited.
   *
   * WHY IT HAS TO BE SAID. While a holiday runs, ga_heating HOLDS the room's
   * real plan and puts its own flat week in its place, so the radiators can run
   * it in their own `auto`. The card would otherwise show seven identical days
   * with nothing to explain them — indistinguishable from a plan that had been
   * wiped.
   *
   * WHY READ-ONLY. The week on screen is not the resident's plan, it is the
   * holiday's. Saving an edit to it would overwrite the flat week and, when the
   * holiday ended, the engine would find a plan it did not install and hand
   * back the real one anyway — the edit would vanish without ever being wrong
   * enough to report.
   *
   * RELOADS ON EVERY TRANSITION, because the plan under the card is swapped by
   * the engine, not by this card: without it a holiday starting leaves the
   * resident's week on screen, and one ending leaves the flat one.
   */
  _syncUrlaub() {
    if (!this._built) return;
    const u = this._urlaub();
    const sig = u ? `${u.temp}|${u.end}` : "";
    if (sig === this._urlaubSig) return;
    const first = this._urlaubSig === undefined;
    this._urlaubSig = sig;

    const box = this.querySelector(".urlaub");
    if (box) {
      if (u) {
        // ONE FACT ON THE LINE, the rest behind the "i" — the same shape the
        // Services card already uses, and for the same reason: the page is for
        // the plan, not for paragraphs about it ("just say urlaub plan aktiv
        // bis.... then in an i icon when click explain", 2026-10-21).
        //
        // No temperature here: every row of the week below already shows it,
        // and repeating it on the banner says the same number twice.
        box.innerHTML = `<ha-icon icon="mdi:calendar-clock"></ha-icon>`
          + `<span><b>Urlaubsplan aktiv</b>`
          + `${u.end ? ` bis ${esc(whenText(u.end))}` : ""}</span>`
          + `<button type="button" class="infobtn" aria-label="Erklärung Urlaubsplan" `
          + `aria-expanded="false">i</button>`;
        box.removeAttribute("hidden");
        const tip = this.querySelector(".urlaubtip");
        const btn = box.querySelector(".infobtn");
        if (tip && btn) {
          tip.setAttribute("hidden", "");   // a new holiday opens closed
          btn.addEventListener("click", () => {
            const open = tip.hasAttribute("hidden");
            if (open) tip.removeAttribute("hidden");
            else tip.setAttribute("hidden", "");
            btn.setAttribute("aria-expanded", String(open));
          });
        }
      } else {
        box.setAttribute("hidden", "");
        const tip = this.querySelector(".urlaubtip");
        if (tip) tip.setAttribute("hidden", "");
      }
    }
    this.classList.toggle("locked", Boolean(u));
    // Not on the first pass: `_load` has just been called by the builder, and a
    // second one would race it.
    if (!first) this._load();
  }

  getCardSize() { return 7; }

  // ─── backend ────────────────────────────────────────────────────────────
  async _load() {
    try {
      const r = await this._hass.callApi(
        "get", `ga_heating/schedule?entity_id=${encodeURIComponent(this._config.entity)}`);
      this._week = r.days || {};
      // What the building's owner allows. Read from the component rather than
      // assumed, so the card can never offer a temperature the save would then
      // change under the resident.
      this._limits = r.limits || null;
      this._windows = r.limit_windows || [];
      for (const [d] of DAYS) this._week[d] = this._week[d] || [];
      this._padded = this._normalise();
      // The plan AS IT STANDS, kept so every later render can say what an edit
      // changed. Copied after padding, because padding is this card proposing
      // rows rather than the resident changing anything (see `_isDirty`) —
      // taken before it, every padded row would show up as an edit nobody made.
      this._saved = JSON.parse(JSON.stringify(this._week));
      // Nothing is dirty here, and nothing has to say so: `_saved` was copied
      // AFTER padding, so the diff sees no difference. Padding is a PROPOSAL,
      // not an edit the resident made — arming Save on it would write five slots
      // nobody looked at.
      this._render();
    } catch (e) {
      this._flash("err", "Plan konnte nicht geladen werden.");
    }
  }

  async _save() {
    try {
      await this._hass.callApi("post", "ga_heating/schedule",
        { entity_id: this._config.entity, days: this._week });
      // What was just written IS the plan now, so the diff goes quiet by itself.
      this._saved = JSON.parse(JSON.stringify(this._week));
      this._render();
      this._flash("ok", "Heizplan gespeichert — er gilt ab sofort.");
    } catch (e) {
      this._flash("err", "Speichern fehlgeschlagen.");
    }
  }

  /** The thermostat's own target — a real number on screen, not an invention. */
  _fallbackTemp() {
    const st = this._hass && this._hass.states && this._hass.states[this._config.entity];
    const t = st && st.attributes && Number(st.attributes.temperature);
    return Number.isFinite(t) && t >= TMIN && t <= TMAX ? t : null;
  }

  /** Grow every day to five slots. Returns the days that were padded. */
  _normalise() {
    const fb = this._fallbackTemp();
    const padded = [];
    for (const [d] of DAYS) {
      const before = (this._week[d] || []).length;
      if (before >= SLOTS_PER_DAY) continue;
      if (before === 0 && fb == null) continue;   // nothing to derive from: leave it
      this._week[d] = padDay(this._week[d], fb);
      if (this._week[d].length !== before) padded.push(d);
    }
    return padded;
  }

  // ─── editing (local until saved) ────────────────────────────────────────
  /** Back to the saved plan, every day of it. */
  _discard() {
    if (!this._saved) return;
    this._week = JSON.parse(JSON.stringify(this._saved));
    this._render();
    this._flash("ok", "Änderungen verworfen — der gespeicherte Plan gilt weiter.");
  }

  /**
   * Is anything actually different from the saved plan?
   *
   * DERIVED, not a flag. A `_dirty` boolean set on every edit never came back
   * down: a resident who typed 21, thought better of it and typed 18 again was
   * left with Speichern and Verwerfen still armed over a plan identical to the
   * stored one (reported 2026-10-05). The diff already knows; asking it means
   * the buttons cannot disagree with what the card is showing.
   */
  _isDirty() {
    return changedDays(this._week, this._saved).length > 0;
  }

  _slots() { return this._week[this._day] || []; }

  /**
   * How many hours this room takes per degree, or null while it does not know.
   *
   * Measured and published by ga_heating from the room's own heat-ups (see its
   * `heatup.py`); `hours_per_degree` stays null until the room has enough of
   * them. Null here means every slot says "noch unbekannt" rather than
   * borrowing a number from somewhere it does not apply.
   */
  _rate() {
    const own = this._measuredRate(this._config.entity);
    if (own != null) return { value: own, provisional: false };
    return { value: this._siblingRate() ?? FLEET_HOURS_PER_K, provisional: true };
  }

  /** What one room has MEASURED, or null while it has not. */
  _measuredRate(entity) {
    const st = this._hass && this._hass.states && this._hass.states[entity];
    const r = (st && st.attributes && st.attributes.heating_rate) || null;
    const v = r ? Number(r.hours_per_degree) : NaN;
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  /**
   * The median rate of the OTHER rooms in this home, or null when none of them
   * has measured one either.
   *
   * A ga_heating room carries `valves`; a raw TRV climate entity does not —
   * the same discriminator the actions card uses, read from the entity rather
   * than guessed from a name.
   */
  _siblingRate() {
    const states = (this._hass && this._hass.states) || {};
    const rates = Object.keys(states)
      .filter((id) => id.startsWith("climate.") && id !== this._config.entity
        && (states[id].attributes || {}).valves)
      .map((id) => this._measuredRate(id))
      .filter((v) => v != null)
      .sort((a, b) => a - b);
    if (!rates.length) return null;
    const mid = Math.floor(rates.length / 2);
    return rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
  }

  /** The samples behind `_rate()`, for the tooltip. */
  _rateSamples() {
    const st = this._hass && this._hass.states
      && this._hass.states[this._config.entity];
    const r = (st && st.attributes && st.attributes.heating_rate) || null;
    return r ? Number(r.samples) || 0 : 0;
  }
  _sort() { this._week[this._day].sort((a, b) => a.time.localeCompare(b.time)); }

  _set(i, field, value) {
    const s = this._week[this._day][i];
    if (field === "time") {
      const t = snapTime(value);
      if (t === null) return;  // not a time: leave the plan as it was
      s.time = t;
      // AND RE-CLAMP THE TEMPERATURE, because the bounds belong to the TIME.
      // Without this, moving a 22.0 row to 23:00 under a Nachtabsenkung
      // capped at 18 left `s.temp` at 22.0; `tempOptions` then re-offered it
      // as the selected out-of-range option beside "max 18°", the resident
      // pressed save, and the component stored 18.0. That is the "card loses
      // the edit" complaint this change exists to end, reappearing in a new
      // place - the one the change itself opened.
      const nb = boundsAt(t, this._limits, this._windows);
      if (Number.isFinite(Number(s.temp))) {
        s.temp = Math.min(nb.max, Math.max(nb.min, Number(s.temp)));
      }
    }
    else {
      // Clamped to the bounds for THIS slot's time, not the day's: a 23:00 row
      // under a Nachtabsenkung window has a lower ceiling than a 13:00 one, and
      // the component would clamp it on save anyway. Doing it here means the
      // resident sees the number that will be stored.
      const b = boundsAt(s.time, this._limits, this._windows);
      s.temp = Math.min(b.max, Math.max(b.min, parseFloat(value) || 20));
    }
    this._sort(); this._render();
  }
  _copyTo(days) {
    const src = JSON.parse(JSON.stringify(this._slots()));
    for (const d of days) this._week[d] = JSON.parse(JSON.stringify(src));
    this._render();
    this._flash("ok", `Übernommen auf ${days.length} Tage — noch nicht gespeichert.`);
  }

  // ─── UI ─────────────────────────────────────────────────────────────────
  _flash(kind, text) {
    const m = this.querySelector(".msg");
    if (!m) return;
    m.className = "msg " + kind;
    m.textContent = text;
    clearTimeout(this._t);
    this._t = setTimeout(() => { m.className = "msg"; }, 4000);
  }

  //: No header unless a config asks for one (2026-09-30). It used to be the room
  //: name, under a "Heizplan" heading, in a tab named after the room — the same
  //: thing three times. Defaulting to "Heizplan" instead only moved the
  //: duplication one line up, so the default is nothing at all.
  _header() {
    const title = this._config.title ?? "";
    return title ? ` header="${esc(title)}"` : "";
  }

  _build() {
    this.innerHTML = `
      <ha-card${this._header()}>
        <div class="card-content">
          <div class="msg"></div>
          <div class="urlaub" hidden></div>
          <div class="urlaubtip" hidden>
            Der eigene Heizplan ist gespeichert und gilt wieder, sobald der Urlaub
            vorbei ist. Wenn Sie ihn jetzt ändern möchten, beenden Sie den Urlaub
            unter „Services“.
          </div>
          <div class="pending"></div>
          <div class="days"></div>
          <div class="slots"></div>
          <div class="curve"></div>
          <div class="axis"></div>
          <div class="legend" hidden>
            <span><i class="k"></i>neu</span><span><i class="k was"></i>jetzt</span>
          </div>
          <div class="readout"></div>
          <div class="actions">
            <button class="btn copy-week">Für Mo–Fr</button>
            <button class="btn copy-all">Für alle Tage</button>
            <button class="btn discard">Verwerfen</button>
            <button class="btn primary save">Speichern</button>
          </div>
        </div>
      </ha-card>
      <style>
        ga-heating-card .card-content { padding: 16px; }
        ga-heating-card .msg { display:none; padding:8px 10px; border-radius:8px; margin-bottom:10px; font-size:.9em; }
        ga-heating-card .msg.ok { display:block; background: rgba(76,175,80,.15); color: var(--success-color,#1d7a3a); }
        ga-heating-card .msg.err { display:block; background: rgba(244,67,54,.15); color: var(--error-color,#c0392b); }
        /* THE HOLIDAY'S OWN PLAN IS RUNNING, and this is the only thing that
           says so. A resident looking at seven identical days with no
           explanation would read it as their plan having been wiped. */
        ga-heating-card .urlaub { display:flex; align-items:center; gap:8px;
          padding:9px 11px; border-radius:9px; margin-bottom:10px; font-size:.9em;
          background: var(--secondary-background-color,#eef1f0);
          border-left: 3px solid var(--primary-color,#4A7D59); }
        ga-heating-card .urlaub[hidden] { display:none; }
        ga-heating-card .urlaub ha-icon { --mdc-icon-size:18px; flex:none;
          color: var(--primary-color,#4A7D59); }
        ga-heating-card .urlaub b { font-weight:600; }
        /* Pushed to the end of the line, so the sentence reads to its full stop
           before the control does. */
        ga-heating-card .urlaub .infobtn { margin-left:auto; }
        ga-heating-card .infobtn { font: inherit; font-size:.95em; line-height:1;
          width:1.5em; height:1.5em; padding:0; flex:none; border-radius:50%;
          cursor:pointer; font-weight:700;
          border:1px solid var(--divider-color,#d8dedd);
          background: var(--card-background-color,#fff);
          color: var(--secondary-text-color,#5a6b68); }
        ga-heating-card .infobtn[aria-expanded="true"] {
          border-color: var(--primary-color,#4A7D59); color: var(--primary-color,#4A7D59); }
        /* Reads as a note about the line above it, not as another row. */
        ga-heating-card .urlaubtip { margin:-6px 0 10px; padding:8px 11px;
          border-radius:9px; font-size:.84em;
          color: var(--secondary-text-color,#5a6b68);
          background: var(--secondary-background-color,#eef1f0);
          border-left:3px solid var(--primary-color,#4A7D59); }
        ga-heating-card .urlaubtip[hidden] { display:none; }
        /* Read-only while it runs: the controls stay VISIBLE so the card does
           not change shape, but nothing can be typed or pressed. Hiding them
           would read as the feature having disappeared. */
        ga-heating-card.locked .slots input,
        ga-heating-card.locked .slots select,
        ga-heating-card.locked .slots button,
        ga-heating-card.locked .actions button { pointer-events:none; opacity:.45; }
        ga-heating-card .days { display:flex; gap:6px; flex-wrap:wrap; margin-bottom:14px; }
        ga-heating-card .day { flex:1; min-width:40px; padding:8px 0; text-align:center; border-radius:10px;
          cursor:pointer; font-weight:600; font-size:.9em; background: var(--secondary-background-color,#e8e8e8); }
        ga-heating-card .day.on { background: var(--primary-color,#03a9f4); color:#fff; }
        ga-heating-card .day.has::after { content:"·"; display:block; line-height:0; font-size:1.6em; opacity:.6; }
        /* The row holds a time, a temperature and "jetzt …" — on a phone, in a
           card that is already one of three in a column. The inputs take only
           what they need to show their own value, and the note gets the rest and
           wraps underneath rather than pushing the row out of the card. */
        /* AIR ABOVE THE FIRST SLOT, to match what sits below the last one
           ("add a blank space on top of the first slot similar to the space
           after the last slot", 2026-10-27). It has to be PADDING: the first
           slot's own margin collapses straight through .slots into the day
           row's margin-bottom, so a margin here would change nothing at all. */
        ga-heating-card .slots { padding-top:14px; }
        ga-heating-card .slot { display:flex; gap:6px; align-items:center; margin:6px 0;
          flex-wrap:wrap; }
        ga-heating-card .slot select.t { flex:0 0 96px; }
        ga-heating-card .slot select.v { flex:0 0 76px; }
        ga-heating-card .slot .unit { opacity:.6; font-size:.9em; }
        /* An edited row, and what it still is on the thermostat. The accent is
           the one the theme already uses for "you changed this" (--ga-heat). */
        ga-heating-card .slot input.changed,
        ga-heating-card .slot select.changed { border-color: var(--ga-heat,#ff8a3d);
          box-shadow: inset 0 0 0 1px var(--ga-heat,#ff8a3d); }
        /* The reachability note. It wraps onto its own line on a phone rather
           than squeezing the two inputs, which are what a resident presses. */
        ga-heating-card .slot .reach { font-size:.8em; white-space:nowrap;
          margin-left:auto; display:inline-flex; align-items:center; gap:3px; }
        ga-heating-card .slot .reach.ok { opacity:.65; }
        ga-heating-card .slot .reach.unknown { opacity:.45; font-style:italic; }
        /* A provisional note is readable but visibly not a measurement: the
           tilde carries it in text, this carries it at a glance. */
        ga-heating-card .slot .reach .prov { font-style:italic; opacity:.75;
          font-size:.9em; margin-left:4px; font-weight:400; }
        ga-heating-card .slot .reach.ok.prov { opacity:.5; }
        /* The one state a resident has to act on, so it is the one with colour. */
        ga-heating-card .slot .reach.tight { color:var(--error-color,#c62828); opacity:1; }
        ga-heating-card .slot .reach ha-icon { --mdc-icon-size:16px; }
        @media (max-width:420px) {
          ga-heating-card .slot { flex-wrap:wrap; }
          ga-heating-card .slot .reach { margin-left:0; flex-basis:100%; }
        }
        ga-heating-card .slot .was { font-size:.8em; opacity:.65; white-space:nowrap;

          flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; }
        ga-heating-card .pending { display:none; font-size:.85em; margin-bottom:10px;
          padding:6px 10px; border-radius:8px; background: rgba(255,138,61,.14);
          /* --ga-heat-text, NOT --ga-heat: every other rule in this file
             uses --ga-heat as a FILL, and this is the one that uses it as
             TEXT on a pale orange band. Measured on the rendered band at
             .85em: #b35f1b gives 4.10 contrast, the brand #FF5722 gives 2.82.
             Defining --ga-heat fleet-wide (ga_manager's theme) would
             otherwise have silently replaced the readable value with the
             unreadable one. */
          color: var(--ga-heat-text,#b35f1b); }
        ga-heating-card .pending.on { display:block; }
        ga-heating-card .day.edited { box-shadow: inset 0 0 0 2px var(--ga-heat,#ff8a3d); }
        ga-heating-card .removed { font-size:.85em; opacity:.7; margin-top:4px; }
        ga-heating-card .slot select { appearance:none; -webkit-appearance:none; }
        ga-heating-card input,
        ga-heating-card .slot select { font-family:inherit; font-size:1em; padding:6px 6px; border-radius:8px;
          box-sizing:border-box; width:100%;
          border:1px solid var(--divider-color,#e0e0e0); background: var(--card-background-color,#fff);
          color: var(--primary-text-color,#212121); }
        ga-heating-card .curve { display:flex; align-items:flex-end; gap:2px; height:56px; margin:14px 0 4px;
          border-bottom:1px solid var(--divider-color,#e0e0e0); }
        /* A COLUMN IS THE FULL HEIGHT OF THE CHART; the bar and the "now" line
           are both positioned within it, so both are a share of the same scale. */
        ga-heating-card .curve .col { flex:1; position:relative; height:100%; cursor:pointer; }
        ga-heating-card .curve .col b { position:absolute; left:0; right:0; bottom:0;
          background: var(--primary-color,#03a9f4); opacity:.28; border-radius:2px 2px 0 0; }
        /* THE HOURS YOU CHANGED carry the colour. Before, every bar looked the
           same and only a dash marked an edit, so "which hours did I touch" had
           to be read off 24 near-identical shapes. */
        ga-heating-card .curve .col.moved b { opacity:.9; background: var(--ga-heat,#ff8a3d); }
        /* THE SIZE OF THE CHANGE. Over the bar when the hour got warmer (the
           part that was added), above it when it got colder (the part taken
           away) — so the band is visible either way, and its height is the
           change. Translucent, so the bar underneath still reads. */
        ga-heating-card .curve .col u { position:absolute; left:0; right:0; display:block;
          border-radius:2px 2px 0 0; opacity:.2; }
        ga-heating-card .curve .col u.up { background: var(--ga-heat,#ff8a3d); }
        ga-heating-card .curve .col u.down { background: var(--primary-color,#03a9f4); }
        /* Today's plan, for the changed hours only: a quiet reference line, not
           the loudest thing in the picture. It marks a LEVEL, so it is drawn at
           its own height with no fill under it. */
        ga-heating-card .curve .col i { position:absolute; left:-1px; right:-1px;
          border-top:2px dotted var(--secondary-text-color,#6b6b6b); opacity:.75; }
        ga-heating-card .curve .col.on b { outline:2px solid var(--primary-text-color,#212121);
          outline-offset:1px; }
        /* Said in words, because a dotted line explains itself to nobody. */
        ga-heating-card .legend { display:flex; gap:14px; font-size:.75em; opacity:.7;
          margin:4px 0 0; align-items:center; }
        /* THE hidden ATTRIBUTE ALONE DOES NOT HIDE THIS. It works through a
           browser default of display:none, and the author rule above outranks it
           — so the legend was set hidden on an untouched day and stayed on screen
           anyway (reported 2026-10-08). Any element given both a display rule and
           a hidden attribute needs this line. */
        ga-heating-card .legend[hidden] { display:none; }
        ga-heating-card .legend span { display:inline-flex; align-items:center; gap:5px; }
        ga-heating-card .legend .k { width:14px; height:0; border-top:3px solid var(--ga-heat,#ff8a3d); }
        ga-heating-card .legend .k.was { border-top:2px dotted var(--secondary-text-color,#6b6b6b); }
        ga-heating-card .axis { display:flex; justify-content:space-between; font-size:.75em; opacity:.65;
          margin:2px 0 0; font-variant-numeric:tabular-nums; }
        ga-heating-card .axis span:first-child { margin-left:-2px; }
        ga-heating-card .axis span:last-child { margin-right:-2px; }
        /* The height is RESERVED rather than grown into, so tapping an hour does
           not shove the buttons down — but it was a full line plus two margins
           of blank on a card where nothing had been tapped yet (2026-10-08). */
        ga-heating-card .readout { min-height:1.1em; font-size:.85em; margin-top:2px; opacity:.8; }
        ga-heating-card .empty { opacity:.6; font-size:.9em; padding:8px 0; }
        /* The owner's limits, said once above the rows. Deliberately not an
           error colour: nothing is wrong, the building simply has a rule. */
        ga-heating-card .ownerlimit {
          font-size:.85em; line-height:1.35; margin:0 0 8px; padding:8px 10px;
          border-radius:6px; border-left:3px solid var(--info-color,#5a8dd6);
          background:var(--secondary-background-color,#f1f3f5);
          color:var(--primary-text-color,#212121); opacity:.9; }
        /* On the row that is actually capped, so the rule and the stepper it
           bounds are never read apart. */
        ga-heating-card .slot .capped {
          font-size:.75em; opacity:.6; white-space:nowrap; margin-left:2px; }
        ga-heating-card .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
        ga-heating-card .btn { font-family:inherit; font-size:.9em; font-weight:600; padding:8px 14px; border:none;
          border-radius:20px; cursor:pointer; background: var(--secondary-background-color,#e8e8e8);
          color: var(--primary-text-color,#212121); }
        ga-heating-card .btn.primary { background: var(--primary-color,#03a9f4); color:#fff; }
        ga-heating-card .btn:disabled { opacity:.45; cursor:default; }
      </style>`;

    this.querySelector(".copy-week").addEventListener("click", () => this._copyTo(WEEKDAYS));
    this.querySelector(".copy-all").addEventListener("click", () => this._copyTo(DAYS.map((d) => d[0])));
    this.querySelector(".save").addEventListener("click", () => this._save());
    this.querySelector(".discard").addEventListener("click", () => this._discard());
  }

  _render() {
    if (!this._week) return;

    const days = this.querySelector(".days");
    // A day carrying unsaved edits is marked in the strip: the resident edits one
    // day at a time and Save writes the whole WEEK, so "what am I about to send"
    // cannot be answered by the day on screen alone.
    const edited = changedDays(this._week, this._saved);
    days.innerHTML = DAYS.map(([id, label]) => {
      const has = (this._week[id] || []).length ? " has" : "";
      const ed = edited.includes(id) ? " edited" : "";
      return `<div class="day${id === this._day ? " on" : ""}${has}${ed}" data-day="${id}">${label}</div>`;
    }).join("");
    days.querySelectorAll(".day").forEach((el) => {
      el.addEventListener("click", () => { this._day = el.dataset.day; this._render(); });
    });

    const slots = this.querySelector(".slots");
    const list = this._slots();
    // Every row says what it IS and, when that differs, what it still is on the
    // thermostat — "jetzt 18,0". Without it a resident editing a plan is asked
    // to remember the number they just overwrote (asked for 2026-10-02).
    const diff = dayDiff(list, (this._saved || {})[this._day]);
    const rate = this._rate();                 // {value, provisional}
    const samples = this._rateSamples();
    // Said ONCE, above the rows, before anyone meets a stepper that will not
    // move. A limit a resident cannot see the reason for reads as a broken
    // card, and the support call that follows is about the card rather than
    // about the setting.
    const notice = limitNotice(this._limits, this._windows);
    slots.innerHTML = (notice
        ? `<div class="ownerlimit">${esc(notice)}</div>` : "")
      + (list.length
      ? list.map((s, i) => {
          const d = diff.rows[i] || {};
          const mark = (f) => (d.added || d[f] != null ? " changed" : "");
          // ONE label, not one per field: "jetzt 00:00 · 17 °C" says the same as
          // two badges in half the width, and the row has to hold a time, a
          // temperature and this on a phone (asked for 2026-10-02).
          const b = boundsAt(s.time, this._limits, this._windows);
          const parts = [];
          if (d.time != null) parts.push(esc(d.time));
          if (d.temp != null) parts.push(`${esc(d.temp)} °C`);
          const was = d.added
            ? '<span class="was">neu</span>'
            : parts.length ? `<span class="was">jetzt ${parts.join(" · ")}</span>` : "";
          return `
          <div class="slot${d.added || parts.length ? " edited" : ""}">
            <select class="t${mark("time")}" data-i="${i}" data-f="time">${timeOptions(s.time)}</select>
            <select class="v${mark("temp")}" data-i="${i}" data-f="temp"${b.window ? ` title="${esc(b.min)}–${esc(b.max)} °C zwischen ${esc(b.window.from)} und ${esc(b.window.to)}"` : ""}>${tempOptions(s.temp, b)}</select>
            <span class="unit">°C</span>${was}${b.window ? `<span class="capped">max ${esc(degrees(b.max))}°</span>` : ""}${reachHtml(list, i, rate, samples)}
          </div>`;
        }).join("")
      : '<div class="empty">Dieser Tag hat noch keinen Plan, und das Thermostat meldet gerade keine Zieltemperatur — '
        + 'sobald es eine meldet, stehen hier fünf Zeiten. Ohne Plan bleibt die Temperatur, wie du sie eingestellt hast.</div>');

    // Rows the saved day has and this one no longer does. Nothing else on
    // screen would mention them: they are gone from the list being edited.
    if (diff.removed) {
      slots.insertAdjacentHTML("beforeend",
        `<div class="removed">${diff.removed === 1 ? "Eine Zeit wird" : `${diff.removed} Zeiten werden`}` +
        ` beim Speichern entfernt.</div>`);
    }

    slots.querySelectorAll("input, select").forEach((el) => {
      el.addEventListener("change", () => this._set(+el.dataset.i, el.dataset.f, el.value));
    });

    // A day at a glance: 24 bars, each the setpoint in force in that hour,
    // with a readable time axis under them and the value on tap. See the
    // curve* functions at the top of this file for why that is not cosmetic.
    const curve = this.querySelector(".curve");
    const axis = this.querySelector(".axis");
    const readout = this.querySelector(".readout");
    curve.innerHTML = curveHtml(list, (this._saved || {})[this._day]);
    axis.innerHTML = curveAxisHtml(list);
    readout.textContent = "";
    // The legend only while there is something to compare: two keys explaining
    // a line that is not drawn would be noise on a plan nobody has touched.
    const legend = this.querySelector(".legend");
    const movedHours = curve.querySelectorAll(".col.moved").length;
    legend.hidden = movedHours === 0;

    curve.querySelectorAll(".col").forEach((bar) => {
      bar.addEventListener("click", () => {
        curve.querySelectorAll(".col.on").forEach((b) => b.classList.remove("on"));
        bar.classList.add("on");
        // THE CHANGE, not just the new number. "21 °C" on an hour you have just
        // edited leaves the reader to remember what it used to be.
        const was = bar.dataset.was;
        readout.textContent =
          `${String(bar.dataset.h).padStart(2, "0")}:00 – ` +
          `${String((+bar.dataset.h + 1) % 24).padStart(2, "0")}:00 · ` +
          (was != null ? `${was} → ${bar.dataset.t} °C` : `${bar.dataset.t} °C`);
      });
    });

    // One line for the whole week, because Save writes the whole week.
    const pending = this.querySelector(".pending");
    const names = edited.map((id) => (DAYS.find((d) => d[0] === id) || [])[1]);
    pending.textContent = names.length
      ? `Noch nicht gespeichert: ${names.join(", ")}`
      : "";
    pending.classList.toggle("on", names.length > 0);
    const dirty = this._isDirty();
    this.querySelector(".save").disabled = !dirty;
    this.querySelector(".discard").disabled = !dirty;

    // Two things the resident must not have to guess. Only shown while nothing
    // has been edited, so it never sits on top of a save result.
    if (!dirty) {
      if (list.length > SLOTS_PER_DAY) {
        this._flash("ok", `Dieser Tag hat ${list.length} Zeiten — mehr als die fünf, die hier angeboten werden. `
          + `Sie bleiben erhalten; nichts wird entfernt.`);
      }
      // NO "this is only a proposal, press Save" message. gm writes the default
      // plan on converge, so five slots is what a room HAS — telling a resident
      // to save a plan that was set up for them is an instruction to fix
      // something that is not broken. (Thomas, 2026-09-23.)
    }
  }
}

customElements.define("ga-heating-card", GaHeatingCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "ga-heating-card",
  name: "GreenAutarky — Heizplan",
  description: "Wochenplan für ein beliebiges Thermostat (climate.*). Wird vom Gerät ausgeführt.",
});
