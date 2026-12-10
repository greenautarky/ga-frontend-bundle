/**
 * ga-tab-chrome — a theme can fill the ACTIVE dashboard tab.
 *
 * WHY THIS EXISTS. Home Assistant 2026.10's top bar offers a theme exactly ONE
 * lever on its tabs: `--app-header-selection-bar-color`, the 2 px underline.
 * The tab's text colour is tied to `--app-header-text-color` (active and
 * inactive alike; inactive is the same colour at .8 opacity) and there is no
 * variable for a background at all. Thomas asked for a GREEN ACTIVE TAB
 * (2026-12-10); that cannot be said in a theme file.
 *
 * WHAT IT DOES. It adds ONE rule to the dashboard's own shadow root (hui-root),
 * where the tabs live, and only reads two variables a theme may define:
 *
 *   --ga-tab-active        the FILL of the active tab
 *   --ga-tab-active-text   its text colour (a text variable says so in its name,
 *                          see tests/test_ga_variable_roles.py)
 *
 * WITH NEITHER DEFINED NOTHING CHANGES: the fill falls back to `transparent` and
 * the text to Core's own value, so a device whose theme does not state them —
 * every device today — renders byte-for-byte what it renders without this file.
 * Which look the fleet gets is therefore a THEME decision (ga_manager), and this
 * file is only the hook.
 *
 * An asset that defines no custom element, injected early like
 * ga-resident-chrome (see const.py EARLY_INJECT_ASSET_IDS). Every step is
 * guarded so it can never break the frontend, and it is presentation only.
 */
(function () {
  "use strict";

  var STYLE_ATTR = "data-ga-tab-chrome";
  // `--ha-tab-active-text-color` is what the tab reads for its active text. Core
  // sets it on <ha-tab-group>; setting it on the TAB (closer) wins for that tab.
  var CSS =
    "ha-tab-group-tab[active]{" +
    "background:var(--ga-tab-active,transparent);" +
    "border-radius:8px 8px 0 0;" +
    "--ha-tab-active-text-color:var(--ga-tab-active-text,var(--app-header-text-color,white));" +
    "}";
  var FAST_MS = 200;
  var SLOW_MS = 1000;
  var FAST_FOR_MS = 60000;

  /** Every element under `root`, descending through open shadow roots. */
  function deepAll(root, out) {
    var nodes = root.querySelectorAll("*");
    for (var i = 0; i < nodes.length; i++) {
      out.push(nodes[i]);
      if (nodes[i].shadowRoot) deepAll(nodes[i].shadowRoot, out);
    }
    return out;
  }

  function style(rootEl) {
    var sr = rootEl.shadowRoot;
    if (!sr || sr.querySelector("style[" + STYLE_ATTR + "]")) return;
    var el = document.createElement("style");
    el.setAttribute(STYLE_ATTR, "1");
    el.textContent = CSS;
    sr.appendChild(el);
  }

  function tick() {
    try {
      var app = document.querySelector("home-assistant");
      if (!app || !app.shadowRoot) return;
      var all = deepAll(app.shadowRoot, []);
      for (var i = 0; i < all.length; i++) {
        if (all[i].localName === "hui-root") style(all[i]);
      }
    } catch (e) {
      /* never break the frontend over a cosmetic rule */
    }
  }

  var started = Date.now();
  function schedule() {
    setTimeout(function () {
      tick();
      schedule();
    }, Date.now() - started < FAST_FOR_MS ? FAST_MS : SLOW_MS);
  }
  schedule();
  tick();
})();
