/**
 * The Wi-Fi block of ga-master-card (Odoo #2227), driven like a person.
 *
 * The network is the assertion: what the page SENDS (the one POST, its body)
 * and what stays in the page afterwards (the password must not). The shipped
 * card file is mounted in Chromium; only `hass.callApi` is replaced, by a
 * `fetch` that has Home Assistant's contract (reject with the body on non-2xx).
 *
 * Usage: node master-card-wifi.mjs <ga-master-card.js>  -> JSON on stdout
 */
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const cardPath = process.argv[2];
if (!cardPath) { console.error("usage: node master-card-wifi.mjs <card.js>"); process.exit(2); }
const CARD_JS = readFileSync(cardPath, "utf8");
const ORIGIN = "http://ga-test.invalid";
const W = "/api/greenautarky_site/wifi";
const PSK = "tr0ub4dor&3-Xyz";
const SSID = "Casa Müller 5G";
const NOTICE = { version: 1, text: { de: "Hinweis-Text: Name und Passwort bleiben auf diesem Gerät.", en: "x" } };

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
  window.__hass = { async callApi(method, path, data) {
    const r = await fetch("/api/" + path, { method,
      headers: { "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw { status_code: r.status, body };
    return body;
  } };
</script><script src="/card.js"></script></body></html>`;

// Each scenario: how the device answers GET (a queue; the last answer repeats) and POST/DELETE.
const SCENARIOS = [
  { name: "connected", post: [202, { status: "accepted", id: "req1" }],
    gets: [[200, { configured: false, pending: false, result: null, notice: NOTICE }],
           [200, { configured: true, ssid: SSID, pending: false, result: { id: "req1", state: "connected" }, notice: NOTICE }]],
    steps: [["fill", ".wifi-ssid-in", SSID], ["fill", ".wifi-psk-in", PSK], ["check", ".wifi-ack"], ["click", ".wifi-save"],
            ["waitText", ".wifi-msg", "Verbunden"]] },
  { name: "wrong_password", post: [202, { status: "accepted", id: "req1" }],
    gets: [[200, { configured: false, pending: false, result: null, notice: NOTICE }],
           [200, { configured: false, pending: false, result: { id: "req1", state: "join_failed" }, notice: NOTICE }]],
    steps: [["fill", ".wifi-ssid-in", SSID], ["fill", ".wifi-psk-in", PSK], ["check", ".wifi-ack"], ["click", ".wifi-save"],
            ["waitText", ".wifi-msg", "vermutlich ist das Passwort falsch"]] },
  { name: "no_internet", post: [202, { status: "accepted", id: "req1" }],
    gets: [[200, { configured: false, pending: false, result: null, notice: NOTICE }],
           [200, { configured: true, ssid: SSID, pending: false, result: { id: "req1", state: "no_internet" }, notice: NOTICE }]],
    steps: [["fill", ".wifi-ssid-in", SSID], ["fill", ".wifi-psk-in", PSK], ["check", ".wifi-ack"], ["click", ".wifi-save"],
            ["waitText", ".wifi-msg", "kein Internet"]] },
  { name: "not_acknowledged", post: [202, { status: "accepted", id: "req1" }],
    gets: [[200, { configured: false, pending: false, result: null, notice: NOTICE }]],
    steps: [["fill", ".wifi-ssid-in", SSID], ["fill", ".wifi-psk-in", PSK], ["click", ".wifi-save"],
            ["waitText", ".wifi-msg", "Hinweis gelesen"]] },
  { name: "bad_password_length", post: [202, { status: "accepted", id: "req1" }],
    gets: [[200, { configured: false, pending: false, result: null, notice: NOTICE }]],
    steps: [["fill", ".wifi-ssid-in", SSID], ["fill", ".wifi-psk-in", "Zz9!sh"], ["check", ".wifi-ack"], ["click", ".wifi-save"],
            ["waitText", ".wifi-msg", "8 bis 63"]] },
  { name: "forget", del: [202, { status: "accepted", id: "req2" }],
    gets: [[200, { configured: true, ssid: SSID, pending: false, result: null, notice: NOTICE }],
           [200, { configured: false, pending: false, result: { id: "req2", state: "forgotten" }, notice: NOTICE }]],
    steps: [["click", ".wifi-forget"], ["waitText", ".wifi-msg", "entfernt"]] },
  { name: "forbidden_for_this_user", post: [202, {}],
    gets: [[403, { message: "Master or administrator privileges required" }]], steps: [] },
];

const browser = await chromium.launch({ headless: true });
const out = { scenarios: {} };
try {
  for (const sc of SCENARIOS) {
    const page = await browser.newPage();
    const errors = [], posts = [], dels = [], fieldAtPost = [];
    const typed = (sc.steps.find((x) => x[0] === "fill" && x[1] === ".wifi-psk-in") || [])[2] || PSK;
    page.on("pageerror", (e) => errors.push(String(e.message || e)));
    const gets = [...sc.gets];
    await page.route(`${ORIGIN}/**`, async (route) => {
      const req = route.request(); const path = new URL(req.url()).pathname;
      const json = (st, b) => route.fulfill({ status: st, contentType: "application/json", body: JSON.stringify(b) });
      if (path === "/") return route.fulfill({ status: 200, contentType: "text/html", body: PAGE });
      if (path === "/card.js") return route.fulfill({ status: 200, contentType: "text/javascript", body: CARD_JS });
      if (path === "/api/greenautarky_site/sub_user/list") return json(200, { sub_users: [], dashboards: [], areas: [] });
      if (path === W && req.method() === "GET") { const a = gets.length > 1 ? gets.shift() : gets[0]; return json(a[0], a[1]); }
      if (path === W && req.method() === "POST") {
        // is the password still in the page at the moment the request leaves?
        fieldAtPost.push(await page.evaluate(() => document.querySelector(".wifi-psk-in")?.value ?? null));
        posts.push(JSON.parse(req.postData() || "null")); return json(...sc.post); }
      if (path === W && req.method() === "DELETE") { dels.push(1); return json(...sc.del); }
      return json(404, { message: "not found: " + path });
    });
    await page.goto(ORIGIN + "/");
    // the card polls every 3 s; the harness polls faster so the run stays short
    await page.addInitScript(() => {});
    await page.evaluate(() => {
      const realSet = window.setTimeout;
      window.setTimeout = (f, ms, ...a) => realSet(f, ms === 3000 ? 50 : ms, ...a);
      const el = document.createElement("ga-master-card"); el.setConfig({}); document.body.appendChild(el); el.hass = window.__hass;
    });
    await page.waitForTimeout(300);
    let stepError = null;
    try {
      for (const [op, sel, arg] of sc.steps) {
        if (op === "click") await page.click(sel, { timeout: 3000 });
        else if (op === "fill") await page.fill(sel, arg, { timeout: 3000 });
        else if (op === "check") await page.check(sel, { timeout: 3000 });
        else if (op === "waitText")
          await page.waitForFunction(([s, t]) => (document.querySelector(s)?.textContent || "").includes(t), [sel, arg], { timeout: 4000 });
      }
      await page.waitForTimeout(300);
    } catch (e) { stepError = String(e.message || e).split("\n")[0]; }
    const dom = await page.evaluate((psk) => {
      const root = document.querySelector("ga-master-card");
      const box = root.querySelector(".wifi");
      const pw = box.querySelector(".wifi-psk-in");
      return {
        pskInDomText: root.innerHTML.includes(psk) || root.textContent.includes(psk),
        pskFieldType: pw ? pw.type : null,
        pskFieldValue: pw ? pw.value : null,
        pskFieldAutocomplete: pw ? pw.autocomplete : null,
        noticeShown: (box.querySelector(".wifi-notice") || {}).textContent || null,
        formShown: !!box.querySelector(".wifi-save"),
        unavailableText: box.textContent.includes("nicht verfügbar"),
        haveLine: (box.querySelector(".wifi-have") || {}).textContent || null,
      };
    }, typed);
    out.scenarios[sc.name] = { posts, dels: dels.length, errors, stepError, dom, fieldAtPost };
    await page.close();
  }
} finally { await browser.close(); }
console.log(JSON.stringify(out));
