/**
 * ga-thermostat-card — the resident "Steuerung" control, first-party.
 *
 * One card, three looks (Odoo #518), chosen with `variant`:
 *   classic  (default) big current value + a +/- setpoint + AUS/MANUEL/KI chips
 *   dial               a round control (drag the ring to set), same chips
 *   setpoint           the target is the big number, large +/- buttons
 *
 * All three talk ONLY to the standard climate.* services
 * (`climate.set_temperature`, `climate.set_hvac_mode`) — the ones every
 * thermostat implements — so they work on a Zigbee TRV today and a heat pump
 * tomorrow. No third-party card, no add-on. The built-in HA thermostat card
 * (the round dial with HA's default mode names) is a separate strategy option
 * (`thermostat_style: "core"`); this card is our own KI/MANUEL/AUS look.
 *
 * A resident (Non-Admin) can use it: it only calls climate services on the
 * entity, which their room scope already permits.
 *
 * Mode mapping (ga_heating semantics — see ga-home-strategy / ADR-0014):
 *   KI     = hvac_mode "auto"  (the plan runs)   [mdi:brain]
 *   MANUEL = hvac_mode "heat"  (resident's dial)  [mdi:hand-back-left]
 *   AUS    = hvac_mode "off"
 * Only modes the entity actually exposes (hvac_modes) are shown.
 *
 * Config:
 *   type: custom:ga-thermostat-card
 *   entity: climate.wohnzimmer
 *   header: "Steuerung"             # optional, default "Steuerung"; "" = no
 *                                  # title (the room heading above already
 *                                  # says what the card is); the running-
 *                                  # state badge then takes its place
 *   variant: classic|dial|setpoint  # optional, default "classic"
 *   show_current: true             # optional, default FALSE — the card shows the
 *                                  # TARGET only; true puts the measured room
 *                                  # temperature back (diagnostic views)
 */

//: How long a run of presses is allowed to accumulate before one command is
//: sent. Long enough that a human pressing repeatedly produces ONE call, short
//: enough that a single press still feels immediate.
const COMMIT_DELAY_MS = 400;

//: How long the resident's un-confirmed intent may stay on screen.
//:
//: Long enough to cover a slow Zigbee round trip, short enough that a press the
//: device will never honour does not freeze the card. Measured on a device
//: 2026-09-16: in `auto` mode `climate.set_temperature` answers 200 and changes
//: nothing, so "wait for confirmation" is a wait that never ends.
const PENDING_TTL_MS = 8000;

/**
 * How recently a `preheat` calibration must have been WRITTEN to count as one.
 *
 * ga_heating rate-limits calibration writes to 10 minutes
 * (`CALIBRATION_MIN_INTERVAL`), so a live pre-heat can legitimately show a
 * write that old; 15 gives slack for a slow cycle without letting a latch
 * through. See the long note in `_preheatRowOrThrow` for why a timestamp is
 * needed at all.
 */
const PREHEAT_FRESH_MS = 15 * 60 * 1000;

//: AUS ... MANUEL ... KI, left to right — least heating to most, so the row
//: reads as one scale instead of three unrelated buttons. Asked for 2026-09-30.
//: ORDER IS PRESENTATION ONLY: each button carries its own `data-mode` and the
//: click handler reads THAT (`_wireCommon`), never a position, so the services
//: called are unchanged.
const MODE_LABELS = [
  ["off", "AUS", "mdi:power"],
  ["heat", "MANUELL", "mdi:hand-back-left"],
  ["auto", "KI", "mdi:brain"],
];

// Dial geometry: a 270° arc with a 90° gap at the bottom (0° = top, clockwise).
const DIAL = { size: 200, c: 100, r: 82, start: -135, sweep: 270 };

/**
 * How long the room's own Boost asks for, in minutes.
 *
 * THE SAME 15 AS THE WHOLE-HOME BUTTON (`BOOST_MINUTES` in
 * ga-heating-actions-card), and for the same reason it stopped being 5 on
 * 2026-10-27: five minutes is shorter than a TRV takes to open and the
 * radiator to make itself felt, so the run was over about when the room
 * started to notice it. Two buttons that both say "Boost" must not mean two
 * different things, so this number and that one move together.
 *
 * ONE TAP, NO PICKER (2026-11-17). A duration control per room is a decision
 * asked for before the resident has any information to make it with, and the
 * row already offers `Beenden` the moment the boost is running — so ending it
 * early is cheaper than choosing right. `boost_minutes:` overrides it for a
 * hand-written dashboard; ga_heating caps whatever arrives at 240.
 */
const BOOST_MINUTES = 15;

/** Fallback when a room publishes no usable `max_temp` — see `_boostTarget`. */
const BOOST_FALLBACK_TEMP = 30;

/**
 * How far above the room a boost asks for, and the word that stands in for the
 * number while one runs.
 *
 * NOT `max_temp` ANY MORE (2026-11-18). Both boost buttons used to send the
 * room's warmest value, 30 °C, to emulate "open the valves 100 %". It did open
 * them — and the card then read `30.0`, because `target_temperature` reports
 * what the RADIATORS are set to, not what the plan intends. A resident reading
 * that as "this room is being driven to 30 degrees" is reading the number
 * correctly; it was the number that was wrong ("30 is not accurate, we dont
 * want to reach 30", 2026-11-18).
 *
 * 3 °C IS GA_HEATING'S OWN STEP (`BOOST_STEP` in its `__init__.py`), the value
 * the service picks for itself when no temperature is sent. A TRV calls for
 * heat on the gap between its setpoint and what it reads, and a room does not
 * climb 3 K in fifteen minutes — so for a run this short 3 K holds the valve
 * open just as 30 did, while asking for nothing it could overshoot into if the
 * run is ever extended.
 *
 * WHAT IT DOES NOT DO is drive the valve POSITION. `valve_opening_degree` is
 * how far the valve opens once the TRV has decided to heat, not a lever that
 * makes it decide; on this hardware it never moves off 100 anyway (14 827
 * samples over 30 days on KIB-SON-00000055, all 100.0 — ichb.py records it).
 * A setpoint above the room is the one thing that makes a TRVZB open.
 */
const BOOST_STEP = 3;
/** What the number slot reads while a boost runs. See `_boostTarget`. */
const BOOST_WORD = "Boost";

const STYLE = `
  ga-thermostat-card .ga-body { padding: 16px; }
  /* The room name is what a resident looks for first, so it is the one thing in
     the header that is NOT dimmed. The opacity used to sit on .hdr itself, and a
     child cannot raise its parent's opacity again, so a tinted name under it
     would have rendered washed out. REMOVED here rather than pushed down to the
     children: .act already asked for opacity 1 and could never get it, and .lk
     is muted by --secondary-text-color and not by this. So the badge and the
     padlock come up to full strength too, which is what both already asked for. */
  ga-thermostat-card .hdr { font-weight: 600; margin-bottom: 10px; }
  /* GA green BY NAME, not --primary-color: that variable is the THEME ACCENT and
     is not the same colour on every device -- measured 2026-12-01, it paints the
     KI button green on one prototype device and blue on the device in the report
     that asked for this. A name asked to be green has to be green on both.
     A theme can still recolour it through --ga-room. */
  ga-thermostat-card .hdr .name { display: inline-block; font-size: 18px;
    background: var(--ga-room, #4A7D59); color: var(--ga-room-text, #fff);
    padding: 2px 10px; border-radius: 8px; }
  /* The running-state badge floats to the TOP of the line box, and the name is
     now taller than it — without this the badge rides high against the chip. */
  ga-thermostat-card .hdr:not(.notitle) .act { margin-top: 4px; }
  /* No title: the badge takes the title's place, left. A float in an otherwise
     empty line collapses the line and lets the value wrap up beside the badge. */
  ga-thermostat-card .hdr.notitle .act { float: none; }
  /* The running state is a WORD first; the colour only reinforces it. A badge
     that says nothing without colour says nothing to a reader who cannot
     distinguish it. */
  ga-thermostat-card .act { float: right; display: inline-flex; align-items: center;
    gap: 4px; font-size: 12px; font-weight: 600;
    padding: 1px 8px; border-radius: 10px; opacity: 1; }
  ga-thermostat-card .act ha-icon { --mdc-icon-size: 14px; }
  /* A LOCK IS A STATE, NOT AN ACTION: no background, no colour of its own, and
     it does not float right the way the running-state badge does — it belongs
     to the room name it follows, the way a padlock follows a title. Muted,
     because a locked thermostat is normal in a child's room and must not
     read as a fault. NO BACKTICKS IN HERE: this block is a template literal,
     so one ends the string and the card stops defining itself (2026-11-02). */
  ga-thermostat-card .lk { margin-left: 6px; vertical-align: text-bottom;
    color: var(--secondary-text-color, #7f8c8d); cursor: help; }
  ga-thermostat-card .lk ha-icon { --mdc-icon-size: 16px; }
  /* The count rides inside the padlock chip so the tooltip covers both and it
     cannot drift away from the lock it counts. Same muted ink, no background:
     still a state, not an alarm. */
  ga-thermostat-card .lkn { font-size: 11px; font-weight: 600; margin-left: 1px;
    vertical-align: text-bottom; }
  ga-thermostat-card .act-heating { background: rgba(230,126,34,.16); color: #b95b0b; }
  ga-thermostat-card .act-idle { background: rgba(127,140,141,.16); color: #5d6d6e; }
  ga-thermostat-card .act-off { background: rgba(127,140,141,.12); color: #7f8c8d; }
  /* The manual clock sits under the modes, because it is a statement ABOUT the
     mode that is active — not a fourth thing to press. */
  ga-thermostat-card .manualrow { display: flex; align-items: center; gap: 6px;
    margin-top: 8px; font-size: 13px; opacity: .85; }
  ga-thermostat-card .manualrow ha-icon { --mdc-icon-size: 18px; }
  /* The same row, in the heat colour, because it is explaining heat. */
  ga-thermostat-card .manualrow.preheat { color: var(--ga-heat-text, #b95b0b); }
  /* The way out, beside the thing it ends. Quiet by default: the row is a
     statement, and the button is only for the resident who disagrees with it. */
  ga-thermostat-card .manualrow .endov { margin-left: auto; font-family: inherit;
    font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 12px;
    border: 1px solid var(--divider-color, #e0e0e0); cursor: pointer;
    background: transparent; color: var(--primary-text-color, #212121); }
  /* The action, on its own line under the statement rows. Right-aligned to
     sit where "Beenden" sits, so start and stop occupy one column. */
  ga-thermostat-card .boostrow { display: flex; justify-content: flex-end;
    margin-top: 8px; }
  ga-thermostat-card .boostrow .boost { display: inline-flex; align-items: center;
    gap: 4px; font-family: inherit; font-size: 12px; font-weight: 600;
    padding: 3px 10px; border-radius: 12px; cursor: pointer;
    border: 1px solid var(--divider-color, #e0e0e0);
    background: transparent; color: var(--primary-text-color, #212121); }
  ga-thermostat-card .boostrow .boost ha-icon { --mdc-icon-size: 16px; }
  ga-thermostat-card .val { text-align: center; font-size: 35px; font-weight: 500; line-height: 1.1; }
  ga-thermostat-card .val small { font-size: 15px; opacity: .6; }
  ga-thermostat-card .set { display: flex; align-items: center; justify-content: center;
    gap: 18px; margin: 10px 0 14px; }
  ga-thermostat-card .set button { width: 44px; height: 44px; border-radius: 50%;
    border: none; cursor: pointer; font-size: 22px; line-height: 1;
    background: var(--secondary-background-color, #e8e8e8);
    color: var(--primary-text-color, #212121); }
  ga-thermostat-card .set .target { min-width: 82px; text-align: center; font-size: 22px; font-weight: 600; }
  ga-thermostat-card .modes { display: flex; gap: 8px; }
  ga-thermostat-card .modes .m { flex: 1; padding: 9px 0; border-radius: 10px; text-align: center;
    cursor: pointer; font-weight: 600; font-size: .9em; border: none;
    background: var(--secondary-background-color, #e8e8e8);
    color: var(--primary-text-color, #212121); }
  ga-thermostat-card .modes .m.on { background: var(--primary-color, #03a9f4); color: #fff; }
  ga-thermostat-card .modes .m.on.heat { background: var(--ga-heat, #ff8a3d); }
  /* AUS is not a brand moment. Painted in the theme's primary like KI, "off"
     reads as a state somebody is pleased about; a dark neutral says only that
     the room is off, which is all it means. */
  ga-thermostat-card .modes .m.on.off { background: var(--ga-off, #616161); }
  ga-thermostat-card .modes .m ha-icon { --mdc-icon-size: 20px; display: block; margin: 0 auto 2px; }
  ga-thermostat-card .off { text-align: center; opacity: .6; padding: 20px 0; }
  /* setpoint */
  ga-thermostat-card .sp .cur { text-align: center; opacity: .6; font-size: 13px; margin-bottom: 4px; }
  /* The label over the big number. Uppercase and small so it reads as a caption
     rather than as another value. */
  ga-thermostat-card .ziel { display: flex; align-items: center; gap: 5px;
    justify-content: center; font-size: 11px; letter-spacing: .08em;
    text-transform: uppercase; opacity: .55; margin-bottom: 2px; }
  ga-thermostat-card .ziel ha-icon { --mdc-icon-size: 15px; }
  ga-thermostat-card .sp .big { display: flex; align-items: center; justify-content: center;
    gap: 16px; margin: 2px 0 14px; }
  ga-thermostat-card .sp .big button { width: 52px; height: 52px; border-radius: 16px; border: none;
    cursor: pointer; font-size: 26px; line-height: 1;
    background: var(--secondary-background-color, #e8e8e8); color: var(--primary-text-color, #212121); }
  ga-thermostat-card .sp .big .t { font-size: 50px; font-weight: 600; line-height: 1; min-width: 118px; text-align: center; }
  ga-thermostat-card .sp .big .t small { font-size: 17px; opacity: .55; font-weight: 500; }
  /* dial */
  ga-thermostat-card .dialwrap { display: flex; justify-content: center; margin: 4px 0 12px; }
  ga-thermostat-card svg.dial { touch-action: none; cursor: pointer; width: 200px; max-width: 100%; }
  ga-thermostat-card svg.dial text { fill: var(--primary-text-color, #212121); }
  ga-thermostat-card svg.dial .d-act { font-size: 12px; fill: var(--secondary-text-color, #888); }
  ga-thermostat-card svg.dial .d-tgt { font-size: 30px; font-weight: 600; }
  ga-thermostat-card svg.dial .d-cur { font-size: 12px; fill: var(--secondary-text-color, #888); }
  /* The number slot while a boost runs. Same slot, same weight, a little
     smaller: a word set in a 50px number face reads as a label that overflowed,
     and in the dial it has to fit inside the ring. */
  ga-thermostat-card .val.target.boosting { font-size: 26px; letter-spacing: .01em; }
  ga-thermostat-card .set .target.boosting { font-size: 18px; }
  ga-thermostat-card .sp .big .t.boosting { font-size: 34px; }
  ga-thermostat-card svg.dial .d-tgt.boosting { font-size: 22px; }
`;

/**
 * Text for HTML. Names and texts from Home Assistant (entity names, room names,
 * attributes, stored plans) are escaped before they are rendered, so they show
 * as written. Every first-party card carries this same helper; a test keeps the
 * copies identical.
 */
function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * The GA label printed on the device, short form: TRV-SON-00000015 -> TRV-SON-15.
 *
 * SECOND COPY, deliberately: `gaLabel` in ga-maintenance-card.js is the same
 * three lines, and these cards share no module (nothing in first_party/ imports
 * anything). The two must agree, so test_thermostat_child_lock.py pins the
 * padded form rendering short here exactly as the maintenance row renders it.
 */
function gaLabel(text) {
  const m = /^([A-Z0-9]{2,4})-([A-Z]{2,4})-0*(\d+)$/.exec(String(text || "").trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * What to call one thermostat: its GA label if anything carries one, else the
 * name Zigbee2MQTT gives it with the switch's "child lock" suffix taken off
 * ("Thermostat 1 Child lock" -> "Thermostat 1").
 *
 * THE LABEL WINS OUTRIGHT, and the z2m name is not appended to it (Ahmad,
 * 2026-11-03: "only TRV-SON-15"). The label is on a sticker on the radiator, so
 * it is the one name a person can check against the thing in front of them;
 * "Thermostat 1" is only unique inside its own room, because that is how z2m
 * numbers them. Same order of preference as a maintenance row, so one device is
 * never called two different things on two cards.
 *
 * The label is read off the TRV's own climate entity first and the lock switch
 * second, and a z2m name that IS label-shaped counts as a label - which is how
 * the devices already named `TRV-SON-000000NN` in z2m surface today. Nothing
 * publishes a `ga_label` attribute yet (checked across the bundle 2026-11-03:
 * one consumer, no producer), so until the sync lands this falls through to the
 * z2m name for every device on the fleet.
 */
function trvName(st, clim) {
  const own = (st && st.attributes) || {};
  const dev = (clim && clim.attributes) || {};
  const fn = String(own.friendly_name || "")
    .replace(/\s*(child\s*lock|kindersicherung)\s*$/i, "").trim();
  return gaLabel(dev.ga_label) || gaLabel(own.ga_label) || gaLabel(fn) || fn;
}

/** "a" / "a und b" / "a, b und c" - a German list, not a joined array. */
function joinDe(xs) {
  if (xs.length < 2) return xs[0] || "";
  return `${xs.slice(0, -1).join(", ")} und ${xs[xs.length - 1]}`;
}

/**
 * The names in the order a person reads them, which is NOT the order they
 * arrive in.
 *
 * `attributes.valves` is not sorted by thermostat number: on K181 the
 * Wohnzimmer lists Thermostat 2 first, so an untouched map reads
 * "Thermostat 2 und Thermostat 1" (live, 2026-11-03). Numeric collation, so
 * "Thermostat 10" lands after "Thermostat 9" rather than after "Thermostat 1".
 */
function sortNames(xs) {
  return xs.slice().sort((a, b) =>
    a.localeCompare(b, "de", { numeric: true, sensitivity: "base" }));
}

class GaThermostatCard extends HTMLElement {
  setConfig(config) {
    if (!config || !config.entity || !config.entity.startsWith("climate.")) {
      throw new Error("ga-thermostat-card: 'entity' muss eine climate.* Entity sein");
    }
    this._config = config;
    this._variant = ["dial", "setpoint"].includes(config.variant) ? config.variant : "classic";
    // The resident asked for the TARGET, not the measurement (2026-09-23): a
    // thermostat card that leads with the room's current temperature answers a
    // question nobody asked while burying the one number the resident can act
    // on. Default off, so every dashboard that does not say otherwise shows the
    // setpoint alone; `show_current: true` puts the measurement back for a
    // diagnostic view. The measurement itself is untouched — it is still on the
    // entity and still drawn by the temperature/humidity view.
    this._showCurrent = config.show_current === true;
    // Clamped to what ga_heating will accept, so a typo in a hand-written
    // dashboard is a short boost and not a rejected service call the resident
    // sees as a dead button.
    const minutes = Number(config.boost_minutes);
    this._boostMinutes = Number.isFinite(minutes) && minutes >= 1
      ? Math.min(Math.round(minutes), 240)
      : BOOST_MINUTES;
    this._root = null;
  }

  set hass(hass) {
    this._hass = hass;
    const s = this._state();
    this._reconcilePending(s);
    if (this._dragging) return;
    if (this._pending != null) {
      // A press run is still in flight. Rebuilding now would both replace the
      // buttons under the resident's finger and overwrite their intent with
      // the value the backend has not yet been told about.
      this._showPending();
      return;
    }
    this._render();
  }

  getCardSize() { return this._variant === "dial" ? 4 : 3; }

  //: The countdown rows ("Boost noch 4 min", "Manuell noch 2 h 10 min") are read
  //: from a deadline, so they need a clock. Home Assistant pushes a state change
  //: when something CHANGES, and time passing is not that — left to state
  //: updates the minutes stand still.
  //:
  //: Every 30 s, because these rows are in minutes: a second-by-second redraw of
  //: a whole card to move a number that changes once a minute is work nobody
  //: asked for. NEVER while a press is in flight or a dial is being dragged —
  //: `_render` rebuilds the markup, which would replace the button under the
  //: resident's finger and discard the value they are still typing in.
  connectedCallback() {
    this._ticker = setInterval(() => {
      if (!this._hass || this._pending != null || this._dragging) return;
      const s = this._state();
      if (s && (this._manualRemaining(s) || this._overrideRow(s))) this._render();
    }, 30000);
  }

  disconnectedCallback() {
    clearInterval(this._ticker);
    this._ticker = null;
  }

  _state() { return this._hass && this._hass.states[this._config.entity]; }
  _step(s) { return Number(s.attributes.target_temp_step) || 0.5; }
  _clamp(s, t) {
    const min = Number(s.attributes.min_temp), max = Number(s.attributes.max_temp);
    if (!Number.isNaN(min)) t = Math.max(min, t);
    if (!Number.isNaN(max)) t = Math.min(max, t);
    return t;
  }
  _commitTemp(t) {
    this._hass.callService("climate", "set_temperature", { entity_id: this._config.entity, temperature: t });
  }

  /**
   * Step the setpoint. Presses accumulate; none of them is lost.
   *
   * THE DEFECT THIS REPLACES, measured on a bench device on 2026-09-16: nine
   * presses produced seven steps. Two independent causes, and fixing either
   * alone still loses presses.
   *
   * 1. READ-MODIFY-WRITE AGAINST A STALE VALUE. Each press read
   *    `attributes.temperature` — the value the BACKEND last confirmed — and
   *    wrote that plus one step. Two presses inside one round trip therefore
   *    both read 19.5 and both wrote 20.0, and the second one vanished. The
   *    faster the resident presses, the more they lose, which is precisely
   *    backwards.
   * 2. THE BUTTON IS REPLACED MID-CLICK. Every state update re-renders the
   *    whole card with `innerHTML`, so the element a press is travelling to
   *    can be detached before the event lands (observed as "Element is not
   *    attached to the DOM"). Handled separately by delegating the listener
   *    to the root, which survives a re-render.
   *
   * The pending value is the resident's intent, and it is what the card shows
   * until the backend confirms it. The service call is debounced so a run of
   * presses is one command, not one per press — a TRV that is asked five times
   * in two seconds obeys the last answer anyway.
   */
  _setTemp(delta) {
    const s = this._state();
    if (!s) return;
    const step = this._step(s);
    const base = this._pending != null ? this._pending : Number(s.attributes.temperature);
    if (Number.isNaN(base)) return;
    this._pending = this._clamp(s, Math.round((base + delta * step) / step) * step);
    if (!this._pendingSince) this._pendingSince = Date.now();
    this._showPending();
    clearTimeout(this._commitTimer);
    this._commitTimer = setTimeout(() => this._flushTemp(), COMMIT_DELAY_MS);
  }

  /** Send the accumulated intent, once. */
  _flushTemp() {
    if (this._pending == null || !this._hass) return;
    this._commitTemp(this._pending);
  }

  /**
   * Paint the pending value without rebuilding the card.
   *
   * A full re-render here would replace the very buttons being pressed, which
   * is cause 2 above. Only the number changes.
   */
  _showPending() {
    if (!this._root || this._pending == null) return;
    // NOT DURING A BOOST: the slot holds a word, not a value, and `set hass`
    // calls this on every push — a pending value from before the boost began
    // would be painted over the word on the next TRV report.
    const live = this._state();
    if (live && this._boosting(live)) return;
    const el = this._root.querySelector(".target, .sp .t");
    if (!el) return;
    // Format follows the element, not the variant: with the measurement hidden,
    // classic's target sits in `.val.target` and is rendered with <small> too.
    const small = this._variant === "setpoint" || el.classList.contains("val");
    el.innerHTML = small
      ? `${this._pending.toFixed(1)}<small> °C</small>`
      : `${this._pending.toFixed(1)} °C`;
  }

  /**
   * Has the backend caught up with what the resident asked for?
   *
   * Cleared only when the confirmed value MATCHES the pending one. Clearing on
   * any update instead would drop the intent every time an unrelated attribute
   * changes — a TRV reports its local temperature every few seconds, so that
   * is most updates.
   */
  _reconcilePending(s) {
    if (this._pending == null) return;
    const confirmed = Number(s && s.attributes && s.attributes.temperature);
    if (!Number.isNaN(confirmed) && Math.abs(confirmed - this._pending) < 1e-6) {
      this._pending = null;
      this._pendingSince = 0;
      return;
    }
    // The device may never confirm. Measured on a device 2026-09-16: in `auto`
    // the plan owns the setpoint, `climate.set_temperature` is accepted with
    // 200 and changes nothing, so the pending value was never confirmed, the
    // early return in `set hass` fired on every update for ever, and the card
    // stopped following the device at all — no current temperature, no mode, no
    // running state. A card frozen on a number the device does not have is
    // worse than the lost press this optimism was built to fix.
    if (this._pendingSince && Date.now() - this._pendingSince > PENDING_TTL_MS) {
      this._pending = null;
      this._pendingSince = 0;
    }
  }
  /**
   * End a running boost or Urlaub for THIS room, and nothing else.
   *
   * NO MODE IS SENT WITH IT, which is the whole reason this is its own path and
   * not a press on KI. An override wins over the room's stored decision while it
   * runs; it never replaced it. So dropping the override IS the way back to
   * whatever the room was before — KI, MANUEL with its own clock, or AUS — and
   * sending a mode as well would overwrite that decision with the card's guess.
   * Pressing KI to escape a boost is exactly that guess, and it silently
   * converts an AUS room into a heating one.
   *
   * `cancel_boost` and `cancel_absence` both pop their key and re-apply the
   * room, so one call per press and the component decides what the room is.
   */
  _endOverride(kind) {
    const service = kind === "boost" ? "cancel_boost"
      : kind === "absence" ? "cancel_absence"
      : null;
    if (!service) return;
    this._hass.callService("ga_heating", service, { entity_id: this._config.entity });
  }

  _setMode(mode) {
    this._hass.callService("climate", "set_hvac_mode", { entity_id: this._config.entity, hvac_mode: mode });
  }

  /**
   * How long a manual override still has, in words a resident reads.
   *
   * `manual_until` is an ISO timestamp the room entity carries while the plan is
   * paused; ga_heating hands the room back to `auto` when it passes. Until now
   * that clock was invisible: the card showed MANUEL highlighted and nothing
   * about how long it would last, so "why did my temperature change back?" had
   * no answer on the screen.
   *
   * BOTH numbers, on purpose. The remaining time answers "how long have I got",
   * the wall-clock answers "when does it end" — and the second one is what
   * someone leaving the house actually plans around. One without the other
   * sends the reader to do arithmetic.
   *
   * Returns null when nothing is running, so the row disappears rather than
   * showing a zero.
   */
  _manualRemaining(s) {
    const raw = s.attributes && s.attributes.manual_until;
    if (!raw) return null;
    const until = new Date(raw);
    if (Number.isNaN(until.getTime())) return null;
    const ms = until.getTime() - Date.now();
    // A clock that has run out is not a clock. ga_heating clears the attribute on
    // its next tick; until then, saying nothing beats counting backwards.
    if (ms <= 0) return null;

    const mins = Math.round(ms / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const left = h > 0 ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
    const clock = until.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    return { left, clock, minutes: mins };
  }

  /**
   * A running override, as the room publishes it (`attributes.override`).
   *
   * ga_heating already decided what is in force and until when; reading its own
   * dict means the card cannot disagree with the heating about whether a boost
   * is running — the mistake `override_view` exists to prevent. `active` is its
   * word, not ours: a holiday booked for next week is stored but not in force.
   */
  _overrideRow(s) {
    const ov = (s.attributes && s.attributes.override) || {};
    //: `end` is the service that UNDOES this override. A boost and a Sonderplan
    //: never touched the room's stored decision — they win over it while they
    //: run — so cancelling one puts the room back exactly as it was, with no
    //: bookkeeping to restore. A WINDOW has no button: it ends when the window
    //: closes, and a button that says otherwise would be a lie about a contact.
    //:
    //: THIS ORDER IS THE PRECEDENCE, and it is ga_heating's own:
    //: window > ichb > boost > absence > slot (`effective_target`). The loop
    //: below returns the FIRST active entry, so the row names the override
    //: actually driving the radiators rather than the first one written down.
    //:
    //: The window used to be last, which was wrong in a way nothing noticed
    //: until a balancing run made it visible: a window open during a boost put
    //: "Boost" on a room whose valves ga_heating had already shut, and a window
    //: open during a run put "Abgleich läuft" on a cold one (CI, 2026-10-06).
    const kinds = [
      ["window", "Fenster offen", "mdi:window-open-variant", "Heizt wieder, sobald es zu ist", null],
      // No Beenden button on a balancing run. `cancel_ichb` ends it for the
      // WHOLE flat — the hour only means anything if every room is measured at
      // once — and a button inside one room's card that silently stops all six
      // would be a lie about its own scope. It is cancelled from the Profil
      // card, where the scope is stated.
      ["ichb", "Abgleich läuft", "mdi:scale-balance",
       "Hydraulischer Abgleich — danach gilt wieder der Plan", null],
      ["boost", "Boost", "mdi:rocket-launch-outline", "Danach gilt wieder der Plan", "boost"],
      // "Urlaub" SINCE 2026-10-21, and the reason the umbrella word existed is
      // gone with it.
      //
      // It read "Sonderplan" because ga_heating stores ONE absence override and
      // the Krankheit and Urlaub forms both wrote it, so the card could not tell
      // them apart — guessing once told a resident who had just entered a
      // sickness that they were on holiday (2026-10-05). Krankheit was removed
      // from the actions card on 2026-10-20 ("remove krankheit"), so a holiday
      // is now the only absence a resident can enter, and the word is safe.
      //
      // IT ALSO HAD TO CHANGE. The room view is where this is read: a room on KI
      // showing 13 °C looks like a contradiction until something names what is
      // overriding it, and "Sonderplan" was a word that by then appeared nowhere
      // else in the product — the Services section, its buttons and its messages
      // all say Urlaub ("wohnzimmer also is on KI with 13", 2026-10-21).
      //
      // The residual cost, written down rather than discovered: an absence set
      // over the API with an hours-style window — the sickness shape, which no
      // screen can produce any more — is now labelled a holiday. Mislabelling an
      // override nobody can create beats a label nobody recognises.
      ["absence", "Urlaub", "mdi:calendar-clock", "Bis zum Ende des Urlaubs", "absence"],
    ];
    for (const [key, label, icon, hint, end] of kinds) {
      const o = ov[key];
      if (!o || o.active !== true) continue;
      const left = this._fromNow(o.until || o.end);
      const stop = end
        ? `<button class="endov" data-end="${end}" title="Zurück zum vorherigen Zustand">Beenden</button>`
        : "";
      return `<div class="manualrow" title="${hint}">` +
        `<ha-icon icon="${icon}"></ha-icon>` +
        `<span>${label}${left ? ` noch ${left.left} — bis ${left.clock}` : ""}</span>${stop}</div>`;
    }
    return "";
  }

  /** `{left, clock}` for an ISO timestamp still in the future, else null. */
  _fromNow(raw) {
    if (!raw) return null;
    const until = new Date(raw);
    if (Number.isNaN(until.getTime())) return null;
    const ms = until.getTime() - Date.now();
    if (ms <= 0) return null;
    const mins = Math.round(ms / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return {
      left: h > 0 ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`,
      clock: until.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }),
    };
  }

  _manualRow(s) {
    // An override FIRST: while a boost runs, the room reports `heat` because its
    // radiators are being driven — so a bare "Manuell noch …" would name the
    // symptom and hide the cause (reported 2026-10-05: a boosted room read as
    // MANUEL with no boost anywhere on the card).
    const override = this._overrideRow(s);
    if (override) return override;
    const r = this._manualRemaining(s);
    if (!r) return "";
    return `<div class="manualrow" title="Danach übernimmt der Heizplan wieder">` +
      `<ha-icon icon="mdi:timer-sand"></ha-icon>` +
      `<span>Manuell noch ${r.left} — bis ${r.clock}</span></div>`;
  }

  //: Weekday keys as `weekly_plan` stores them, indexed by `Date.getDay()`
  //: (0 = Sunday). Written out rather than computed, because a locale-derived
  //: name would not match the attribute's own English keys.
  static PLAN_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday",
                      "friday", "saturday"];

  /**
   * The step the plan goes to next: `{to, time}`, or null if it cannot be read.
   *
   * Read from the room's OWN `weekly_plan` — THE RESIDENT'S PLAN, which is not
   * provably the same schedule hmvapp pre-heats from. An earlier version of
   * this comment claimed the card "cannot name a different step"; it can.
   * hmvapp takes its step from InfluxDB (`gd_data.radiator_data`'s
   * `weekly_schedule_<day>`), i.e. the schedule the VALVE reports holding,
   * and the two agree only if every plan write reached the valve and the
   * valve's report reached Influx. This fleet has recorded valves that
   * silently refuse our writes, and a TRVZB holds only six slots a day. So
   * the row names the step the resident's plan holds, which is the right
   * thing to show them, and is not a claim about what the engine is doing.
   * Nothing is fetched and no endpoint
   * is called — an earlier attempt at this message was built on
   * `POST /api/ga_heating/schedule/preview`, which was never committed to any
   * ga-heating ref and so never shipped; the plan was on the entity the whole
   * time.
   *
   * Rolls over midnight: with no later step today, the next one is tomorrow's
   * first. Returns null rather than guessing when the plan is missing or
   * malformed, so a room with no plan says "wird vorgeheizt" and no more.
   */
  _nextStep(s) {
    const plan = s.attributes && s.attributes.weekly_plan;
    if (!plan || typeof plan !== "object") return null;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    // `Number.isFinite(Number(e.temp))` is not enough on its own: `Number(null)`
    // and `Number("")` are both 0, which is finite, so a slot with no
    // temperature became a step towards 0.0 - and the climb guard below then
    // swallowed the row, staying silent through a pre-heat that WAS running.
    const valid = (e) => e && typeof e.time === "string"
      && /^\d{1,2}:\d{2}$/.test(e.time)
      && e.temp !== null && e.temp !== "" && typeof e.temp !== "boolean"
      && Number.isFinite(Number(e.temp));
    const at = (e) => {
      const [h, m] = e.time.split(":");
      return Number(h) * 60 + Number(m);
    };
    for (let ahead = 0; ahead < 8; ahead++) {
      const d = GaThermostatCard.PLAN_DAYS[(now.getDay() + ahead) % 7];
      // A DAY THAT IS NOT A LIST. `plan[d] || []` was not a guard: an
      // object, a string or a number is truthy and has no `.filter`, so it
      // threw - and this runs inside `_modeRow`, so the throw took the
      // WHOLE room card down, not just this row. The docstring above
      // claimed malformed plans returned null; it did not, and that claim
      // is now true.
      const day = Array.isArray(plan[d]) ? plan[d] : [];
      const steps = day.filter(valid).sort((a, b) => at(a) - at(b));
      for (const step of steps) {
        if (ahead > 0 || at(step) > mins) {
          return { to: Number(step.temp), time: step.time };
        }
      }
    }
    return null;
  }

  /**
   * "It is being pre-heated", said because the room says so — not inferred.
   *
   * WHY THIS ROW EXISTS. Pre-heating is the one thing the heating does that a
   * resident cannot see and cannot explain: the radiator runs while the card
   * shows a target BELOW the room's temperature, because hmvapp opens the valve
   * by writing a negative calibration so the head feels a colder room than it
   * is in. On K55 on 2026-12-22 that read: target 18.0, room 20.9, calibration
   * −7.4, valve reporting `heating`. Without a word for it, the honest
   * questions are "why is it hot" and "why does the dial say 18".
   *
   * READ, NOT GUESSED, and that distinction is the whole design. ga_heating
   * republishes `calibration[valve].reason` every minute from what hmvapp
   * actually wrote (`decision_publisher.REASONS` — manual, ai, preheat,
   * solar_thu, sensor_offline, hold), and it CLEARS to null when the pre-heat
   * ends. It does NOT clear promptly, and an earlier version of this comment
   * said it could never get stuck — on the strength of having watched it go
   * null -> preheat, and never once the other way. On K55 at 14:00 the
   * engine moved to `heating` for the step it had just reached while the
   * published reason still read `preheat`, by which time the NEXT step was
   * an 18:00 setback; this row duly announced a pre-heat towards 17.0 °C in
   * a room sitting on 21.1.
   *
   * So `reason` means "a pre-heat was the last thing decided", not "one is
   * running now", and it is not sufficient on its own. The climb test in
   * `_preheatRow` is the second, independent reason to believe it.
   *
   * IT DOES NOT PROMISE ARRIVAL, and says "ab" rather than "um" for that
   * reason: it names when the step BEGINS, never that the room will be there.
   * This room has no measured heat-up rate at all (`arrivals: 0,
   * non_arrivals: 2`), so the lead time behind it is hmvapp's
   * `DEFAULT_HEATING_RATE` of 0.5 h/K — and on the only flats with data
   * (apt-2, 230 sessions) the real figure is 2.24 h/K, so that default is
   * about 4.5x optimistic: >1 h late on 61% of pre-heats. An earlier version
   * of this comment said "measured reality is nearer 2.2" without naming the
   * flat, the n or the quantity, which is how a p75 arrival DURATION got
   * quoted as a rate elsewhere in this project. A row reading "rechtzeitig"
   * would be the card vouching for a number it has no part in.
   */
  _preheatRow(s) {
    try {
      return this._preheatRowOrThrow(s);
    } catch (e) {
      // THIS ROW IS NOT WORTH A CARD. It renders inside `_modeRow`, which
      // is concatenated straight into the template, and this file has no
      // other try/catch - so anything thrown here used to blank the room
      // card: mode buttons, temperature, the lot. A resident looking at an
      // unexplained warm radiator is exactly who was about to lose it.
      console.error("ga-thermostat-card: pre-heat row failed", e);
      return "";
    }
  }

  _preheatRowOrThrow(s) {
    const cal = (s.attributes && s.attributes.calibration) || {};
    // `reason` IS A LATCH, NOT A STATE. It was first read as lagging the engine
    // by one cycle; it is worse than that. ga_heating writes the record only
    // when a calibration write actually GOES THROUGH: on the no-write paths -
    // the offset is already inside the 0.3 K deadband, the 10-minute rate limit
    // refuses, or the +/-12.6 rail means the request equals the held value - it
    // returns early and pops only `due`. Nothing clears `reason`, there is no
    // TTL, and the record is not persisted.
    //
    // So a pre-heat that ended at 06:00 leaves `reason: "preheat"` sitting
    // there, and at 09:30 the next step (17:00 -> 21.0) is a genuine CLIMB: the
    // climb guard below passes and the row announced a pre-heat SEVEN AND A
    // HALF HOURS EARLY over a cold radiator, in the heat colour, with a tooltip
    // explaining why the radiator is warm. The climb test silences the one
    // setback shape that was observed; it does not make `reason` mean "now".
    //
    // `written_at` is the evidence, published beside it and until now unused.
    // THE COST OF THIS GATE, stated plainly: on the saturation rail a real
    // pre-heat writes nothing, so its timestamp goes stale and the row
    // disappears mid-pre-heat. That is the right way to be wrong - on the rail
    // the valve regulates its own head and delivers nothing to the room, so a
    // confident row would be the worse error.
    const fresh = (c) => {
      if (!c || c.reason !== "preheat" || !c.written_at) return false;
      const at = Date.parse(c.written_at);
      return Number.isFinite(at) && Date.now() - at <= PREHEAT_FRESH_MS;
    };
    const preheating = Object.keys(cal).some((v) => fresh(cal[v]));
    if (!preheating) return "";
    const next = this._nextStep(s);
    // IT MUST BE A CLIMB. `reason` LAGS the engine: on K55 at 14:00 hmvapp
    // moved to `heating` for the step it had just reached, while the published
    // calibration still read `preheat` for a cycle. By then the NEXT step was
    // the 18:00 SETBACK, and this row announced "wird vorgeheizt für 17.0 °C"
    // at a room sitting on 21.1 - pre-heating towards a colder number, which
    // is not a thing. Naming the next step is only honest when there is
    // something to warm up TO, so a step at or below the room's temperature
    // produces no row at all rather than a smaller lie.
    const room = Number(s.attributes.current_temperature);
    if (next && Number.isFinite(room) && next.to <= room) return "";
    const what = next
      // "ab", NOT "um". A temperature paired with a clock time reads as a
      // promise to arrive, and the fleet's own data says it usually will
      // not: apt-2 measured 2.24 h/degC over 230 sessions against hmvapp's
      // 0.5 h/degC default, i.e. >1 h late on 61% of pre-heats, and HTWG
      // rooms arrive 3-5 K short. The row may say when the step BEGINS; it
      // may not say the room will be there.
      ? `Wird vorgeheizt für ${next.to.toFixed(1)} °C ab ${esc(next.time)}`
      : "Wird vorgeheizt";
    return `<div class="manualrow preheat" title="Das Ventil wird jetzt schon `
      + `geöffnet, damit der Raum früher mit dem Aufheizen beginnt. Deshalb `
      + `heizt der Heizkörper, obwohl das Ziel noch niedriger steht.">`
      + `<ha-icon icon="mdi:thermometer-chevron-up"></ha-icon>`
      + `<span>${what}</span></div>`;
  }

  _modeRow(s) {
    const modes = s.attributes.hvac_modes || [];
    return `<div class="modes">` + MODE_LABELS
      .filter(([m]) => modes.includes(m))
      .map(([m, label, icon]) =>
        `<button class="m ${s.state === m ? "on" : ""} ${m === "heat" || m === "off" ? m : ""}" data-mode="${m}">` +
        `<ha-icon icon="${icon}"></ha-icon>${label}</button>`)
      .join("") + `</div>` + (this._manualRow(s) || this._preheatRow(s))
      + this._boostRow(s);
  }

  /**
   * The room's own Boost button.
   *
   * IT STARTS HERE BECAUSE IT ALREADY ENDS HERE. A running boost has been
   * reported in the row above since 2026-10-05, with its own `Beenden`; the
   * start was the only half missing, and it lived on the whole-home card
   * behind a room picker — a house control, not the thing you reach for while
   * standing in the room (asked for 2026-11-17). Splitting one feature across
   * two cards left a resident who had found the stop with nowhere to look for
   * the start.
   *
   * NOT A FOURTH MODE BUTTON. KI / MANUEL / AUS come from `hvac_modes` and are
   * states a room can be left in; a boost runs OVER whichever is chosen and
   * hands the room back when the time is up. In the mode row it would read as
   * a state, and `s.state === m` has no truth to highlight for it.
   *
   * A ROW OF ITS OWN, not a button inside the manual/override row. That row is
   * a statement about the active mode and renders NOTHING for a room on its
   * plan — deliberately, so a plan-following room grows no empty timer
   * (`test_no_override_renders_nothing`). Hanging the button in there would
   * have meant breaking that rule to reach the common case.
   */
  _boostRow(s) {
    const ov = (s.attributes && s.attributes.override) || {};
    const active = (k) => ov[k] && ov[k].active === true;
    // HIDDEN WHEN A BOOST COULD NOT WIN, which is ga_heating's own precedence:
    // window > ichb > boost > absence > slot. With a window open the valves are
    // already shut and with a balancing run in progress the hour owns them, so
    // the service would accept the press and the room would stay as it is. That
    // is the same lie as a `Beenden` on an open window.
    //
    // DURING AN URLAUB IT STAYS: a boost outranks an absence, so "I am home
    // early, warm this room" does what it says.
    //
    // And while a boost RUNS, the row above is the control — `Beenden` there,
    // not a second press here that would only restart the clock.
    if (active("window") || active("ichb") || active("boost")) return "";
    return `<div class="boostrow">` +
      `<button class="boost" data-boost="1" ` +
      `title="${this._boostMinutes} Minuten warm, danach gilt wieder der Plan">` +
      `<ha-icon icon="mdi:rocket-launch-outline"></ha-icon>Boost</button></div>`;
  }

  /**
   * Is a boost the thing in force in this room right now?
   *
   * Read from the `override` attribute the room publishes — the same source
   * `_overrideRow` and `_boostRow` read, so the three cannot disagree about
   * what is running.
   */
  _boosting(s) {
    const boost = ((s && s.attributes && s.attributes.override) || {}).boost;
    return Boolean(boost && boost.active === true);
  }

  /**
   * The setpoint a boost asks for: `BOOST_STEP` above whichever is higher, the
   * room or the setpoint it is on, capped at what the room accepts.
   *
   * ABOVE THE ROOM, not merely above the setpoint. A TRV calls for heat on the
   * gap between its setpoint and what it reads, so the only setpoint that
   * guarantees a boost heats is one above the room. AN AUS ROOM IS THE CASE
   * THAT PROVES IT: its radiators sit at their frost value, and `frost + 3` is
   * 11 °C in a room at 19 — a boost that sent that would be the dead button
   * this card keeps paying to avoid. Taking the room as well costs nothing in
   * the ordinary case, where the setpoint is the higher of the two.
   *
   * CAPPED at `max_temp`, so a room already held at its maximum gets its
   * maximum and the press is a no-op rather than a rejected service call.
   *
   * THE CARD COMPUTES IT rather than letting the service default to plan + 3:
   * omitting the temperature raises a ServiceValidationError on a room with no
   * plan, and Home Assistant's /api/services turns that into a bare 500 with no
   * body (measured on a canary 2026-08-18, see ga-heating-actions-card), so the
   * reason reaches the log and nobody else.
   */
  _boostTarget(s) {
    const a = (s && s.attributes) || {};
    // `> 0`, not `isFinite` alone: `Number(null)` is 0, and a room that
    // publishes `max_temp: null` would otherwise be boosted to 0 degC — the
    // exact opposite of the press. Caught by its own test, not on a device.
    const max = Number(a.max_temp);
    const ceiling = Number.isFinite(max) && max > 0 ? max : BOOST_FALLBACK_TEMP;
    const base = [Number(a.temperature), Number(a.current_temperature)]
      .filter((v) => Number.isFinite(v) && v > 0);
    if (!base.length) return ceiling;
    // ONE DECIMAL, because `current_temperature` arrives with the sensor's own:
    // a room reading 19.37 would otherwise ask its valve for 22.37 and put that
    // number in the service log. Adding 3 to a one-decimal value needs no
    // rounding of its own -- checked across 5.0 to 30.0, no binary artefact.
    return Math.round(Math.min(Math.max(...base) + BOOST_STEP, ceiling) * 10) / 10;
  }

  /**
   * Boost THIS room, through the service ga_heating already had.
   *
   * THE TEMPERATURE IS ALWAYS SENT — `_boostTarget` says which one and why.
   */
  async _boost() {
    const s = this._state();
    if (!s) return;
    await this._hass.callService("ga_heating", "boost", {
      entity_id: this._config.entity,
      minutes: this._boostMinutes,
      temperature: this._boostTarget(s),
    });
  }

  _render() {
    const s = this._state();
    if (!this._root) {
      this._root = document.createElement("ha-card");
      this._root.className = "ga-thermostat";
      const style = document.createElement("style");
      style.textContent = STYLE;
      this.appendChild(style);
      this.appendChild(this._root);
    }
    if (!s) {
      this._root.innerHTML = `<div class="ga-body off">Thermostat nicht verfügbar</div>`;
      return;
    }
    // `??`, not `||`: an empty string is a request for no title, not a missing one.
    const header = this._config.header ?? "Steuerung";
    if (this._variant === "dial") this._renderDial(s, header);
    else if (this._variant === "setpoint") this._renderSetpoint(s, header);
    else this._renderClassic(s, header);
    this._wireCommon();
    if (this._variant === "dial") this._wireDial(s);
  }

  _renderClassic(s, header) {
    const cur = s.attributes.current_temperature;
    const target = s.attributes.temperature;
    const heating = s.state !== "off";
    const tTxt = target != null ? `${Number(target).toFixed(1)}<small> °C</small>` : "–";
    // Exactly one element carries the class `target`, in both layouts, because
    // `_showPending` finds the number by that class. Two of them, or none,
    // breaks the optimistic press without breaking anything a test would see.
    const boosting = this._boosting(s);
    const big = this._showCurrent
      ? `<div class="val">${cur != null ? `${Number(cur).toFixed(1)}<small> °C</small>` : "–"}</div>`
      : boosting
        ? `<div class="val target boosting">${BOOST_WORD}</div>`
        : `<div class="val target">${tTxt}</div>`;
    //: `heating` is deliberately NOT a condition here any more. An off room keeps
    //: the same body and the same −/+ (asked for 2026-09-30); pressing one is a
    //: setpoint, which ga_heating treats as a manual change — so the room leaves
    //: AUS and heats. That is the resident's intent, expressed on the one control
    //: that was already there.
    //: NO − / + WHILE A BOOST RUNS, and no `Ziel` caption over a word. Those
    //: buttons provably cannot move the number: `target_temperature` reports what
    //: the radiators are set to, and `_apply` writes the OVERRIDE's value to them
    //: for as long as the boost outranks the room's own decision — so a press
    //: would land, be stored for afterwards, and show nothing meanwhile. This
    //: card already hides a control that cannot win (`_boostRow` with a window
    //: open); this is that rule applied to the one control a boost takes over.
    //: `Beenden` in the row below is the way out, and the − / + come back with it.
    const setRow = boosting
      ? (this._showCurrent
          ? `<div class="set"><div class="target boosting">${BOOST_WORD}</div></div>`
          : "")
      : (target != null)
        ? `<div class="set"><button data-delta="-1" aria-label="kälter">−</button>` +
          (this._showCurrent ? `<div class="target">${Number(target).toFixed(1)} °C</div>` : "") +
          `<button data-delta="1" aria-label="wärmer">+</button></div>`
        : "";
    this._root.innerHTML = `<div class="ga-body">${this._hdr(s, header)}` +
      `${this._showCurrent || boosting ? "" : this._targetLabel()}${big}${setRow}${this._modeRow(s)}</div>`;
  }

  _renderSetpoint(s, header) {
    const cur = s.attributes.current_temperature;
    const target = s.attributes.temperature;
    //: One body for every state — an off room renders exactly like a heating one.
    //: See `setRow` in _renderClassic for why its −/+ stay live.
    //: While a boost runs: the word where the number was, no caption and no
    //: − / +. See `setRow` in _renderClassic for why those go.
    const boosting = this._boosting(s);
    const body =
      (this._showCurrent
        ? `<div class="cur">aktuell ${cur != null ? Number(cur).toFixed(1) : "–"} °C</div>`
        : "") +
      (boosting ? "" : this._targetLabel()) +
      (boosting
        ? `<div class="big"><div class="t boosting">${BOOST_WORD}</div></div>`
        : `<div class="big"><button data-delta="-1">−</button>` +
          `<div class="t">${target != null ? Number(target).toFixed(1) : "–"}<small> °C</small></div>` +
          `<button data-delta="1">+</button></div>`);
    this._root.innerHTML = `<div class="ga-body sp">${this._hdr(s, header)}${body}${this._modeRow(s)}</div>`;
  }

  _renderDial(s, header) {
    this._root.innerHTML = `<div class="ga-body dl">${this._hdr(s, header)}` +
      `<div class="dialwrap">${this._dialSVG(s)}</div>${this._modeRow(s)}</div>`;
  }

  // --- dial helpers ---
  _angle(s, t) {
    const min = Number(s.attributes.min_temp) || 5, max = Number(s.attributes.max_temp) || 30;
    return DIAL.start + ((t - min) / (max - min)) * DIAL.sweep;
  }
  _pt(deg, r) { const a = deg * Math.PI / 180; return [DIAL.c + r * Math.sin(a), DIAL.c - r * Math.cos(a)]; }
  _arc(a0, a1, r) {
    const [x0, y0] = this._pt(a0, r), [x1, y1] = this._pt(a1, r);
    const large = (a1 - a0) > 180 ? 1 : 0;
    return `M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  /**
   * What the heating is DOING right now — read, not guessed.
   *
   * `hvac_action` is the thermostat's own answer and Home Assistant keeps it
   * current; it is the only source here that can tell "the valve is open" from
   * "the target is above the room". Those differ in practice: a valve holds
   * `idle` with a target above the room when a window contact is open or the
   * valve is closed, and reports `heating` at equal temperatures while it
   * catches up. The comparison this used to make gets both of those wrong, and
   * it gets them wrong silently.
   *
   * The comparison survives as a FALLBACK for a thermostat that publishes no
   * `hvac_action` at all, and it is marked as an inference so the caller can
   * word it less definitely. Guessing is acceptable; presenting a guess as a
   * reading is not.
   */
  //: One icon per running state, next to the word — never instead of it.
  //: The radiator pair (2026-09-30) shows the THING, hot or cold, rather than a
  //: generic symbol: a resident reads a radiator faster than a flame or a pause
  //: bar. `off` keeps mdi:power, the AUS mode button's own icon.
  //:
  //: "Leerlauf" (2026-09-30) is Home Assistant's own German for `hvac_action:
  //: idle`, so this card and a stock HA card never say different words about the
  //: same reading. It also says only what was READ: a valve reports `idle` with
  //: an open window too, where "Temperatur erreicht" or "Warm genug" would be a
  //: claim about a room nobody measured.
  static ACTION_ICONS = { heating: "mdi:radiator", idle: "mdi:radiator-off", off: "mdi:power" };

  _action(s) {
    if (s.state === "off") return { key: "off", label: "Aus", inferred: false };
    const action = s.attributes.hvac_action;
    if (action === "heating") return { key: "heating", label: "Heizt", inferred: false };
    if (action === "idle") return { key: "idle", label: "Leerlauf", inferred: false };
    if (action === "off") return { key: "off", label: "Aus", inferred: false };
    const cur = s.attributes.current_temperature, t = s.attributes.temperature;
    if (cur != null && t != null) {
      return Number(t) > Number(cur)
        ? { key: "heating", label: "Heizt", inferred: true }
        : { key: "idle", label: "Leerlauf", inferred: true };
    }
    return { key: "unknown", label: "", inferred: true };
  }

  /** The title line every variant shows: title, running-state badge, or both. */
  /** "Ziel" over the number the room is being driven to. */
  _targetLabel() {
    return `<div class="ziel"><ha-icon icon="mdi:target"></ha-icon>` +
      `<span>Ziel</span></div>`;
  }

  _hdr(s, header) {
    const badge = this._actionBadge(s);
    const lock = this._childLockChip(s);
    if (header) return `<div class="hdr"><span class="name">${esc(header)}</span>${lock}${badge}</div>`;
    return badge || lock ? `<div class="hdr notitle">${lock}${badge}</div>` : "";
  }

  /**
   * A padlock after the room name while a thermostat in it is child-locked.
   *
   * WHY IT IS WORTH A MARK AT ALL: a locked TRV ignores the dial, so a resident
   * turning it sees nothing happen and reports a broken radiator. The lock is
   * the answer to that, and it is invisible until something says so — the
   * buttons on this card still work, because they go over the network.
   *
   * READ FROM THE MODEL, NOT GUESSED. The room names its thermostats
   * (`attributes.valves`) and Zigbee2MQTT names each one's switch after the same
   * IEEE, so the entity is derived rather than matched on a title. A card bound
   * straight to a TRV (`climate.0x…`) has no `valves`, so its own address is
   * used — the same rule, one device instead of a room.
   *
   * ANY of them locked earns the mark: a room with two radiators where one
   * ignores its dial has the problem this exists to explain.
   *
   * WHICH ONE, IN A ROOM THAT HAS MORE THAN ONE: every locked thermostat is
   * named in the tooltip, and the chip carries locked/total. The tooltip alone
   * was not enough - `title` has no hover on a phone, which is how residents
   * read this card, so the one fact that has to survive without a pointer is
   * on the chip itself.
   */
  _childLockChip(s) {
    const states = (this._hass && this._hass.states) || {};
    const own = String((this._config && this._config.entity) || "").split(".").pop();
    const valves = (s && s.attributes && s.attributes.valves) || [];
    const ieees = valves.length
      ? valves.map((v) => String(v).split(".").pop())
      : (/^0x[0-9a-f]+$/i.test(own) ? [own] : []);
    //: The ieee rides along with the switch state because the label is looked
    //: for on the TRV's climate entity too, and a state object does not know
    //: its own entity_id.
    const locked = ieees
      .map((ieee) => {
        const st = states[`switch.${ieee}_child_lock`];
        return st && st.state === "on" ? Object.assign({ ga_ieee: ieee }, st) : null;
      })
      .filter(Boolean);
    if (!locked.length) return "";
    //: Name them only in a room that HAS more than one. In a one-radiator room
    //: "Thermostat 1" is the radiator the resident is standing in front of, and
    //: a longer sentence that adds nothing is a worse sentence.
    const many = ieees.length > 1;
    const names = many
      ? sortNames(locked
          .map((st) => trvName(st, states[`climate.${st.ga_ieee}`]))
          .filter(Boolean))
      : [];
    const title = `Kindersicherung${names.length ? ` an ${joinDe(names)}` : ""} aktiv`
      + " — zum Deaktivieren 3 Sekunden auf das Thermostat drücken";
    //: locked/total, never a bare count: beside thermostats actually CALLED
    //: "Thermostat 1" and "Thermostat 2", a lone "1" reads as the name of one of
    //: them instead of as how many are locked. A ratio cannot be misread that
    //: way. The aria-label stays the sentence, which names them outright.
    const count = many
      ? `<span class="lkn">${locked.length}/${ieees.length}</span>`
      : "";
    return `<span class="lk" title="${esc(title)}" role="img"`
      + ` aria-label="${esc(title)}"><ha-icon icon="mdi:lock"></ha-icon>${count}</span>`;
  }

  /** The badge every variant shows. Empty string when there is nothing to say. */
  _actionBadge(s) {
    const a = this._action(s);
    if (!a.label) return "";
    const title = a.inferred
      ? ' title="abgeleitet aus Soll und Ist — dieses Thermostat meldet seinen Betriebszustand nicht"'
      : "";
    const icon = GaThermostatCard.ACTION_ICONS[a.key];
    const ico = icon ? `<ha-icon icon="${icon}"></ha-icon>` : "";
    return `<span class="act act-${a.key}"${title}>${ico}${a.label}</span>`;
  }

  _actionLabel(s) { return this._action(s).label; }
  _dialSVG(s) {
    const heating = s.state !== "off";
    const target = Number(s.attributes.temperature), cur = s.attributes.current_temperature;
    const ang = heating && !Number.isNaN(target) ? this._angle(s, target) : DIAL.start;
    const [kx, ky] = this._pt(ang, DIAL.r);
    const col = heating ? "var(--ga-heat, #ff8a3d)" : "var(--secondary-text-color, #888)";
    return `<svg class="dial" viewBox="0 0 ${DIAL.size} ${DIAL.size}">` +
      `<path class="track" d="${this._arc(DIAL.start, DIAL.start + DIAL.sweep, DIAL.r)}" fill="none" stroke="var(--divider-color,#e0e0e0)" stroke-width="12" stroke-linecap="round"/>` +
      `<path class="prog" d="${this._arc(DIAL.start, ang, DIAL.r)}" fill="none" stroke="${col}" stroke-width="12" stroke-linecap="round"/>` +
      `<circle class="knob" cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="9" fill="#fff" stroke="${col}" stroke-width="2"/>` +
      `<text class="d-act" x="${DIAL.c}" y="${DIAL.c - 16}" text-anchor="middle">${this._actionLabel(s)}</text>` +
      // The word inside the ring while a boost runs, for the reason the other
      // two variants show it: the number there is the override's, not the room's.
      (this._boosting(s)
        ? `<text class="d-tgt boosting" x="${DIAL.c}" y="${DIAL.c + 8}" text-anchor="middle">${BOOST_WORD}</text>`
        : `<text class="d-tgt" x="${DIAL.c}" y="${DIAL.c + 10}" text-anchor="middle">${heating && !Number.isNaN(target) ? Number(target).toFixed(1) : "–"}</text>`) +
      // The dial is the variant the canary actually renders (measured on
      // a test device, 2026-09-23): the first version of this change fixed
      // `classic` and `setpoint` and left the dial showing the measurement, so
      // the fix was correct and not on the path the device takes. Reachability is
      // part of correctness, and only the browser test said so.
      (this._showCurrent
        ? `<text class="d-cur" x="${DIAL.c}" y="${DIAL.c + 30}" text-anchor="middle">${cur != null ? Number(cur).toFixed(1) + " °C" : ""}</text>`
        : "") +
      `</svg>`;
  }
  _wireDial(s) {
    const dial = this._root.querySelector("svg.dial");
    // NO DRAG WHILE A BOOST RUNS, for the same reason classic and setpoint drop
    // their − / + — `live()` would paint a number over the word, and the commit
    // would not reach the valves until the boost ended. The gesture returns when
    // it does, because this is re-wired on every render.
    if (!dial || s.state === "off" || this._boosting(s)) return;
    const step = this._step(s);
    const min = Number(s.attributes.min_temp) || 5, max = Number(s.attributes.max_temp) || 30;
    const toTemp = (ev) => {
      const r = dial.getBoundingClientRect();
      const px = ((ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left) * DIAL.size / r.width - DIAL.c;
      const py = ((ev.touches ? ev.touches[0].clientY : ev.clientY) - r.top) * DIAL.size / r.height - DIAL.c;
      let deg = Math.atan2(px, -py) * 180 / Math.PI;
      deg = Math.max(DIAL.start, Math.min(DIAL.start + DIAL.sweep, deg));
      return this._clamp(s, Math.round((min + ((deg - DIAL.start) / DIAL.sweep) * (max - min)) / step) * step);
    };
    // Redraw the arc/knob/target LIVE while dragging; commit to the device only
    // on release (so a zigbee TRV is not spammed on every pointermove).
    const live = (t) => {
      const ang = this._angle(s, t), [kx, ky] = this._pt(ang, DIAL.r);
      dial.querySelector(".prog").setAttribute("d", this._arc(DIAL.start, ang, DIAL.r));
      const k = dial.querySelector(".knob");
      k.setAttribute("cx", kx.toFixed(1)); k.setAttribute("cy", ky.toFixed(1));
      dial.querySelector(".d-tgt").textContent = Number(t).toFixed(1);
    };
    dial.addEventListener("pointerdown", (e) => { this._dragging = true; dial.setPointerCapture(e.pointerId); live(toTemp(e)); });
    dial.addEventListener("pointermove", (e) => { if (this._dragging) live(toTemp(e)); });
    const end = (e) => { if (!this._dragging) return; this._dragging = false; this._commitTemp(toTemp(e)); };
    dial.addEventListener("pointerup", end);
    dial.addEventListener("pointercancel", end);
  }

  /**
   * One listener on the root, bound once, instead of one per button per render.
   *
   * The second cause of lost presses: `_render()` rebuilds the card with
   * `innerHTML`, so every re-render throws away the button a press may already
   * be travelling to — the press then lands on a node that is no longer in the
   * document and does nothing ("Element is not attached to the DOM", observed
   * while driving the card on 2026-09-16). Re-binding faster does not fix it;
   * not depending on the element's identity does.
   *
   * The root survives every re-render, so a listener here cannot be detached
   * mid-click, and rendering no longer has to re-wire anything.
   */
  _wireCommon() {
    if (this._wired) return;
    this._wired = true;
    this._root.addEventListener("click", (ev) => {
      const target = ev.target && ev.target.closest && ev.target.closest(
        ".set button, .big button, .modes .m, .manualrow .endov, .boostrow .boost");
      if (!target || !this._root.contains(target)) return;
      if (target.dataset.boost) {
        this._boost();
      } else if (target.dataset.end) {
        this._endOverride(target.dataset.end);
      } else if (target.dataset.mode) {
        this._setMode(target.dataset.mode);
      } else if (target.dataset.delta) {
        this._setTemp(Number(target.dataset.delta));
      }
    });
  }
}

customElements.define("ga-thermostat-card", GaThermostatCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "ga-thermostat-card",
  name: "GA Thermostat Card",
  description: "Resident heating control (AUS/MANUEL/KI + setpoint) — first-party, variant: classic|dial|setpoint.",
});
