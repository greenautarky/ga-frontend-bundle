/**
 * Do the Heizplan's pickers OFFER only values the plan can hold?
 *
 * The card has always snapped a time to the half hour — but it snapped it
 * AFTER the resident chose one. `step="1800"` on an `input type="time"` is
 * honoured by desktop browsers and ignored by the iOS wheel, so on a phone the
 * picker offered every minute, the resident spun to 14:17, pressed save, and
 * `snapTime` moved it to 14:30. Measured on a phone against K55, 2026-12-22:
 * the wheel showed 56, 57, 58, 59, 00, 01 as consecutive choices.
 *
 * That is not a grid, it is a correction, and a correction that arrives after
 * the fact reads as the card losing the edit.
 *
 * So this harness does NOT ask whether the value ends up on the grid — the old
 * code passed that. It asks what the picker lets a resident choose in the first
 * place, which is the only question a phone's own UI can answer:
 *
 *   tag            the time field's element — SELECT, not INPUT
 *   values         every option value, which must all be :00 or :30
 *   selected       the option the row shows
 *   offGrid        option values that are not on the half hour
 *   afterChange    the day's times after choosing one, proving the field is WIRED
 *
 * A <select> is the whole point: a wheel built from options cannot show a value
 * the options do not contain, on any platform, with no cooperation from the
 * browser.
 *
 * Usage:  node plan-picker-grid.mjs <first_party dir>  → JSON on stdout
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node plan-picker-grid.mjs <first_party dir>");
  process.exit(2);
}
const ORIGIN = "http://ga-test.invalid";

// The weekday the card opens on is "today", so the fixture fills every day.
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday",
              "saturday", "sunday"];

const SCENARIOS = [
  {
    name: "a plan on the grid",
    slots: [{ time: "00:00", temp: 17 }, { time: "06:00", temp: 18 },
            { time: "14:00", temp: 24 }],
    pickTemp: 21.5,
    pick: "09:30",
  },
  {
    // A plan stored off the grid — by an older card, or by the component —
    // must be SHOWN as it stands. Snapping it because the resident opened the
    // editor would change a plan nobody edited.
    name: "a plan holding an off-grid time",
    // 31.5 is above the building's ceiling of 28: stored values out of
    // range must survive being looked at, exactly as off-grid times do.
    slots: [{ time: "06:14", temp: 31.5 }, { time: "14:00", temp: 24 }],
    pick: null,
  },
  {
    // A Nachtabsenkung window: the bounds belong to the TIME, so moving a
    // row into the window has to re-apply them to its temperature.
    name: "a row moved into a window",
    slots: [{ time: "13:00", temp: 22 }],
    windows: [{ from: "22:00", to: "06:00", min: 5, max: 18 }],
    moveTimeTo: "23:00",
    pick: null,
  },
];

const browser = await chromium.launch({ headless: true });
const out = { scenarios: {} };

try {
  for (const sc of SCENARIOS) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e.message || e)));
    const cardJs = readFileSync(
      join(dir, "ga-heating-card/ga-heating-card.js"), "utf8");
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
      () => !!customElements.get("ga-heating-card"), null, { timeout: 5000 });

    const res = await page.evaluate(async ({ sc, DAYS }) => {
      const days = Object.fromEntries(DAYS.map((d) => [d, sc.slots]));
      const hass = {
        states: {
          "climate.r": { state: "auto", attributes: {
            friendly_name: "Raum", hvac_modes: ["off", "heat", "auto"],
            temperature: 18, current_temperature: 20.9,
            heating_rate: { samples: 0 } } },
        },
        async callApi(method, path) {
          if (method.toLowerCase() === "get" && path.startsWith("ga_heating/schedule")) {
            return JSON.parse(JSON.stringify(
              { days, limits: { min: 5, max: 28 },
                limit_windows: sc.windows || [] }));
          }
          throw { message: "not available in this harness: " + path };
        },
        async callService() {},
      };
      const el = document.createElement("ga-heating-card");
      el.setConfig({ entity: "climate.r" });
      document.body.appendChild(el);
      el.hass = hass;
      // The card renders after its first await on callApi.
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 25));
        if (el.querySelector(".slot")) break;
      }

      const fields = [...el.querySelectorAll('.slot [data-f="time"]')];
      const first = fields[0] || null;
      // The day is PADDED to five slots and sorted, so a fixture row is not
      // necessarily the first field on screen. Find it by what it shows.
      const wanted = sc.slots[0].time;
      const field = fields.find((f) => f.value === wanted) || first;
      const temps = [...el.querySelectorAll('.slot [data-f="temp"]')];
      const tWanted = sc.slots[0].temp;
      const tField = temps.find((f) => Number(f.value) === tWanted) || temps[0] || null;

      const result = {
        fieldCount: fields.length,
        tempTag: tField ? tField.tagName : null,
        tempValues: tField ? [...tField.options].map((o) => Number(o.value)) : [],
        tempSelected: tField ? Number(tField.value) : null,
        tempAfterChange: null,
        tempAfterTimeMove: null,
        tag: field ? field.tagName : null,
        values: field ? [...field.options].map((o) => o.value) : [],
        selected: field ? field.value : null,
        afterChange: null,
      };
      result.offGrid = result.values.filter((v) => !/^([01]\d|2[0-3]):(00|30)$/.test(v));

      if (sc.moveTimeTo && field) {
        field.value = sc.moveTimeTo;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        result.tempAfterTimeMove = el._week[el._day]
          .filter((s) => s.time === sc.moveTimeTo)
          .map((s) => Number(s.temp));
      }
      if (sc.pickTemp && tField) {
        tField.value = String(sc.pickTemp);
        tField.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        // READ THE CARD'S MODEL, NOT THE DOM WE JUST WROTE. Assigning
        // `field.value` and reading `field.value` back passes even when the
        // change handler never fires — the select still carries what the
        // harness put there. `_week` is what gets saved, so it is what the
        // question is about.
        result.tempAfterChange = el._week[el._day].map((s) => Number(s.temp));
      }
      if (sc.pick && field) {
        field.value = sc.pick;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        result.afterChange = el._week[el._day].map((s) => s.time);
      }
      return result;
    }, { sc, DAYS });

    out.scenarios[sc.name] = { ...res, pick: sc.pick,
                               pickTemp: sc.pickTemp, errors };
    await page.close();
  }
} finally {
  await browser.close();
}

process.stdout.write(JSON.stringify(out));
