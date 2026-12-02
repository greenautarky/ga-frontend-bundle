/**
 * The Ethernet section of ga-master-card, mounted as shipped in Chromium
 * (Odoo #2226). `hass.callApi` is the one fake, and only as far as Home
 * Assistant's own is: a `fetch` to `/api/<path>` that rejects with the body on
 * non-2xx. The fake DEVICE answers GET/POST /ethernet_settings from a variable
 * each scenario sets, and records every POST that leaves the page: whether a
 * request was SENT is the assertion for a locked switch.
 *
 * Usage:  node master-card-ethernet.mjs <ga-master-card.js>  → JSON on stdout
 */
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const cardPath = process.argv[2];
if (!cardPath) {
  console.error("usage: node master-card-ethernet.mjs <ga-master-card.js>");
  process.exit(2);
}
const CARD_JS = readFileSync(cardPath, "utf8");
const ORIGIN = "http://ga-test.invalid";
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
  window.__hass = {
    async callApi(method, path, data) {
      const r = await fetch("/api/" + path, {
        method,
        headers: { "content-type": "application/json" },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw { status_code: r.status, body };
      return body;
    },
  };
</script>
<script src="/card.js"></script>
</body></html>`;

// The wizard's notice, as the server serves it (pinned in the Core repo to the
// wizard bundle). The card must show THESE words and THIS version.
const NOTICE = {
  version: 1,
  text: {
    de: {
      header: "Netzwerk-Einstellungen",
      intro: "Ihr Gerät verbindet sich standardmäßig über Mobilfunk (LTE).",
      warning: "Hinweis: Ethernet ermöglicht den Zugriff über das lokale Netzwerk.",
      toggle_heading: "Ethernet-Verbindung aktivieren",
      toggle_description: "Gerät über Ethernet im lokalen Netzwerk erreichbar machen",
    },
    en: { header: "Network settings" },
  },
};
const WARN = { de: "Wenn Sie Ethernet abschalten ... kann die Verbindung unterbrochen werden.", en: "x" };
const REASON_NO_LTE = {
  reason: "no_lte",
  reason_text: { de: "Für diese Installation ist kein Mobilfunk (LTE) eingerichtet.", en: "x" },
};
const base = (over) => ({
  notice: NOTICE, withdraw_warning: WARN, host: "ok", enabled: true, can_disable: true,
  consent: { value: true, version: 1, accepted_at: "2026-11-20T10:11:12+00:00" }, ...over,
});

const browser = await chromium.launch({ headless: true });
const out = { scenarios: {} };

async function mount(dev) {
  const page = await browser.newPage();
  const errors = [];
  const posts = [];
  page.on("pageerror", (e) => errors.push(String(e.message || e)));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (status, body) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/") return route.fulfill({ status: 200, contentType: "text/html", body: PAGE });
    if (path === "/card.js") return route.fulfill({ status: 200, contentType: "text/javascript", body: CARD_JS });
    if (path === "/api/greenautarky_site/sub_user/list")
      return json(200, { sub_users: [], dashboards: [], areas: [] });
    if (path === "/api/greenautarky_site/zigbee_devices") return json(200, { devices: [] });
    if (path === "/api/greenautarky_site/versions") return json(200, { status: "missing", bundle: null, components: [] });
    if (path === "/api/greenautarky_site/ethernet_settings") {
      if (req.method() === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        posts.push(body);
        return dev.post(json, body);
      }
      return dev.get(json);
    }
    return json(404, { message: "not found: " + path });
  });
  await page.goto(ORIGIN + "/");
  await page.evaluate(() => {
    const el = document.createElement("ga-master-card");
    el.setConfig({});
    document.body.appendChild(el);
    el.hass = window.__hass;
  });
  return { page, errors, posts };
}

const snap = (page) => page.evaluate(() => {
  const card = document.querySelector("ga-master-card");
  const sw = card.querySelector(".eth-switch");
  return {
    present: !!sw,
    checked: sw ? sw.checked : null,
    disabled: sw ? sw.disabled : null,
    text: card.querySelector(".eth").textContent.replace(/\s+/g, " ").trim(),
    why: (card.querySelector(".eth-why") || {}).textContent || null,
    msg: card.querySelector(".msg").textContent,
    msgClass: card.querySelector(".msg").className,
  };
});

try {
  // 1. Allowed: shows the wizard's words and version; switching off sends one POST.
  {
    const dev = {
      state: base({}),
      get(json) { return json(200, this.state); },
      post(json, body) {
        this.state = base({ enabled: body.enable_ethernet, can_disable: true,
          consent: { value: body.enable_ethernet, version: 1, accepted_at: "2026-12-02T09:00:00+00:00" } });
        return json(200, { status: "ok", enabled: body.enable_ethernet });
      },
    };
    const { page, errors, posts } = await mount(dev);
    await page.waitForSelector(".eth-switch");
    const before = await snap(page);
    await page.click(".eth-switch");
    await page.waitForFunction(() => !document.querySelector(".eth-switch").checked
      && !document.querySelector(".eth-switch").disabled, null, { timeout: 5000 });
    out.scenarios.allowed = { before, after: await snap(page), posts, errors };
    await page.close();
  }

  // 2. Locked (no LTE): switch disabled, reason shown, a click sends NOTHING.
  {
    const dev = {
      get: (json) => json(200, base({ can_disable: false, ...REASON_NO_LTE })),
      post: (json) => json(200, { status: "ok" }),
    };
    const { page, posts } = await mount(dev);
    await page.waitForSelector(".eth-switch");
    const locked = await snap(page);
    await page.evaluate(() => document.querySelector(".eth-switch").click());
    await page.click(".eth-row", { force: true });
    await page.waitForTimeout(300);
    out.scenarios.locked_no_lte = { locked, after_click: await snap(page), posts };
    await page.close();
  }

  // 3. The server refuses what the card allowed (a race): the reason is shown,
  //    the switch goes back to what is true.
  {
    const dev = {
      get: (json) => json(200, base({})),
      post: (json) => json(409, { message: "refused", ...REASON_NO_LTE }),
    };
    const { page, posts } = await mount(dev);
    await page.waitForSelector(".eth-switch");
    await page.click(".eth-switch");
    await page.waitForFunction(() => document.querySelector(".msg").className.includes("err")
      && !document.querySelector(".eth-switch").disabled, null, { timeout: 5000 });
    out.scenarios.server_refuses = { after: await snap(page), posts };
    await page.close();
  }

  // 4. Off: the switch is usable and turns it on with one POST.
  {
    const dev = {
      state: base({ enabled: false, can_disable: true, consent: { value: false, version: 1, accepted_at: "2026-11-20T10:11:12+00:00" } }),
      get(json) { return json(200, this.state); },
      post(json, body) {
        this.state = base({ enabled: true });
        return json(200, { status: "ok", enabled: true });
      },
    };
    const { page, posts } = await mount(dev);
    await page.waitForSelector(".eth-switch");
    const before = await snap(page);
    await page.click(".eth-switch");
    await page.waitForFunction(() => document.querySelector(".eth-switch").checked, null, { timeout: 5000 });
    out.scenarios.off_to_on = { before, after: await snap(page), posts };
    await page.close();
  }

  // 5. The device does not answer: locked, says so, sends nothing.
  {
    const dev = {
      get: (json) => json(200, base({ host: "unavailable", enabled: null, can_disable: false,
        reason: "host_unavailable", reason_text: { de: "Das Gerät hat nicht rechtzeitig geantwortet.", en: "x" } })),
      post: (json) => json(200, {}),
    };
    const { page, posts } = await mount(dev);
    await page.waitForSelector(".eth-switch");
    out.scenarios.host_unavailable = { state: await snap(page), posts };
    await page.close();
  }

  // 6. A non-master gets 403: no switch. And a failing section does not take the rest down.
  {
    const dev = { get: (json) => json(403, { message: "Master privileges required" }), post: (json) => json(403, {}) };
    const { page, posts } = await mount(dev);
    await page.waitForFunction(() => document.querySelector(".eth").textContent.includes("Hauptnutzer"), null, { timeout: 5000 });
    out.scenarios.forbidden = {
      state: await snap(page), posts,
      dangerZonePresent: await page.evaluate(() => !!document.querySelector(".danger-zone")),
    };
    await page.close();
  }
  {
    const dev = { get: (json) => json(500, { message: "boom-eth" }), post: (json) => json(500, {}) };
    const { page } = await mount(dev);
    await page.waitForFunction(() => document.querySelector(".eth").textContent.includes("boom-eth"), null, { timeout: 5000 });
    out.scenarios.isolated_failure = {
      state: await snap(page),
      dangerZonePresent: await page.evaluate(() => !!document.querySelector(".danger-zone")),
    };
    await page.close();
  }
} finally {
  await browser.close();
}
process.stdout.write(JSON.stringify(out));
