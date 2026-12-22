/**
 * Does the room say it is being pre-heated — and only when it is?
 *
 * Pre-heating is the one thing the heating does that a resident can neither
 * see nor explain: the radiator runs while the card shows a target BELOW the
 * room's temperature, because hmvapp opens the valve by writing a negative
 * calibration so the head feels a colder room than it is in. On K55 that read
 * target 18.0, room 20.9, calibration -7.4, valve reporting `heating`.
 *
 * The row is READ, not guessed: it keys on `calibration[valve].reason ===
 * "preheat"` — what hmvapp actually decided — and names the step from the
 * room's own `weekly_plan`.
 *
 * WHAT THIS HARNESS IS FOR, beyond "the row appears". Three defects, each
 * found after the row looked finished:
 *
 *   1. `reason` LAGS the engine by at least a cycle. At 14:00 on K55 hmvapp
 *      had moved to `heating` for the step it had just reached while the
 *      published reason still read `preheat`; the next step by then was the
 *      18:00 SETBACK, and the row announced "wird vorgeheizt für 17.0 °C" at a
 *      room sitting on 21.1. So `reason` alone is not sufficient: the named
 *      step must be a CLIMB.
 *   2. A `weekly_plan` day that is not a list threw out of `_nextStep`, and
 *      this row renders inside `_modeRow`, so the throw took the WHOLE room
 *      card down — mode buttons, temperature, all of it.
 *   3. `Number(null)` and `Number("")` are 0, which is finite, so a slot with
 *      no temperature became a step towards 0.0 and the climb guard then
 *      silenced the row through a pre-heat that WAS running.
 *
 * Each scenario below exists because one of those was once wrong.
 *
 * Usage:  node preheat-row.mjs <first_party dir>  → JSON on stdout
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node preheat-row.mjs <first_party dir>");
  process.exit(2);
}
const ORIGIN = "http://ga-test.invalid";

const VALVE = "climate.0xc4d8c8fffe48c786";
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday",
              "friday", "saturday"];

// Times are built relative to the run, never pinned: an absolute fixture time
// silently becomes a different test once the clock passes it.
const SCENARIOS = [
  { name: "climbing",            aheadMin: 75, to: 24, room: 20.9 },
  { name: "not pre-heating",     aheadMin: 75, to: 24, room: 20.9, reason: null },
  { name: "next step is a setback", aheadMin: 75, to: 17, room: 21.1 },
  { name: "next step equals the room", aheadMin: 75, to: 21.1, room: 21.1 },
  { name: "no plan at all",      aheadMin: 75, to: 24, room: 20.9, plan: null },
  { name: "a day that is not a list", aheadMin: 75, to: 24, room: 21.1,
    badDay: {}, tomorrow: 24 },
  { name: "a slot with no temperature", aheadMin: 75, to: 24, room: 21.1,
    nullSlot: true },
  // The shape the climb guard cannot catch: `reason` LATCHES (ga_heating
  // rewrites the record only when a write goes through), so a pre-heat that
  // ended at 06:00 is still "preheat" at 09:30 — when the next step is a
  // genuine climb and the guard passes.
  { name: "a reason latched hours ago", aheadMin: 450, to: 21, room: 19.5,
    writtenMinAgo: 240 },
  { name: "a reason with no timestamp", aheadMin: 75, to: 24, room: 20.9,
    writtenAt: null },
  { name: "a reason with an unparseable timestamp", aheadMin: 75, to: 24,
    room: 20.9, writtenAt: "not a date" },
];

const browser = await chromium.launch({ headless: true });
const out = { scenarios: {} };

try {
  const cardJs = readFileSync(
    join(dir, "ga-thermostat-card/ga-thermostat-card.js"), "utf8");

  for (const sc of SCENARIOS) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e.message || e)));
    await page.route(`${ORIGIN}/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        return route.fulfill({ status: 200, contentType: "text/html",
          body: '<!doctype html><html><head><meta charset="utf-8"></head>'
            + '<body><script type="module" src="/card.js"></script></body></html>' });
      }
      if (path === "/card.js") {
        return route.fulfill({ status: 200, contentType: "text/javascript",
                               body: cardJs });
      }
      return route.fulfill({ status: 404, body: "" });
    });
    await page.goto(ORIGIN + "/");
    await page.waitForFunction(
      () => !!customElements.get("ga-thermostat-card"), null, { timeout: 5000 });

    const res = await page.evaluate(async ({ sc, VALVE, DAYS }) => {
      const hhmm = (d) => String(d.getHours()).padStart(2, "0") + ":"
                        + String(d.getMinutes()).padStart(2, "0");
      const step = new Date(Date.now() + sc.aheadMin * 60000);
      const stepAt = hhmm(step);

      let plan = null;
      if (sc.plan !== null) {
        plan = {};
        for (const d of DAYS) plan[d] = [{ time: "00:00", temp: 17 }];
        const todayKey = DAYS[step.getDay()];
        if (sc.badDay !== undefined) {
          plan[todayKey] = sc.badDay;
          if (sc.tomorrow !== undefined) {
            const t = new Date(Date.now() + 24 * 3600 * 1000);
            plan[DAYS[t.getDay()]] = [{ time: "07:00", temp: sc.tomorrow }];
          }
        } else if (sc.nullSlot) {
          const earlier = hhmm(new Date(Date.now() + 30 * 60000));
          plan[todayKey] = [{ time: "00:00", temp: 17 },
                            { time: earlier, temp: null },
                            { time: stepAt, temp: sc.to }];
        } else {
          plan[todayKey] = [{ time: "00:00", temp: 17 },
                            { time: stepAt, temp: sc.to }];
        }
      }

      const reason = sc.reason === undefined ? "preheat" : sc.reason;
      // Relative, never pinned: a fixed timestamp silently becomes a
      // different test as the clock moves past it.
      const writtenAt = sc.writtenAt !== undefined
        ? sc.writtenAt
        : new Date(Date.now() - (sc.writtenMinAgo || 1) * 60000).toISOString();
      const el = document.createElement("ga-thermostat-card");
      el.setConfig({ entity: "climate.r" });
      document.body.appendChild(el);
      el.hass = {
        states: { "climate.r": { entity_id: "climate.r", state: "auto",
          attributes: {
            friendly_name: "Raum", hvac_modes: ["off", "heat", "auto"],
            current_temperature: sc.room, temperature: 18.0,
            hvac_action: "heating", hvac_action_source: "valve",
            weekly_plan: plan, valves: [VALVE],
            calibration: { [VALVE]: { offset: -7.4, source: "hmvapp", reason,
              written_at: writtenAt } },
            override: null, manual_until: null } } },
        callService() {},
        themes: {},
      };

      const row = el.querySelector(".manualrow.preheat");
      const text = (el.innerText || el.textContent || "")
        .replace(/\s+/g, " ").trim();
      return {
        hasRow: !!row,
        rowText: row ? (row.innerText || row.textContent || "")
          .replace(/\s+/g, " ").trim() : null,
        // Proof the card survived at all: its own chrome, not the row.
        cardRendered: !!el.querySelector("ha-card")
          && el.querySelectorAll("button.m").length > 0,
        badgeText: (el.querySelector(".badge") || {}).textContent || null,
        stepAt,
        text,
      };
    }, { sc, VALVE, DAYS });

    out.scenarios[sc.name] = { ...res, errors };
    await page.close();
  }
} finally {
  await browser.close();
}

process.stdout.write(JSON.stringify(out, null, 2));
