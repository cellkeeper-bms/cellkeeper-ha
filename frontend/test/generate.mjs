// Offline check: generate the dashboard from a pack's entity list and verify that every
// entity the config references exists. `node test/generate.mjs [prefix] [--print]`
// prints the generated config as JSON with --print.
import { readFileSync } from "node:fs";

globalThis.HTMLElement = class {};
globalThis.customElements = { define() {}, get() {} };

const { generateDashboard } = await import("../src/strategy.js");
const { toCelsius, toUnit } = await import("../src/context.js");

const fixture = JSON.parse(readFileSync(new URL("./fixtures/ck0.json", import.meta.url), "utf8"));
const prefix = process.argv.find((a, i) => i > 1 && !a.startsWith("--")) ?? "ck0";

// Fake hass with the fixture's entities renamed to the requested prefix.
function fakeHass(dropKeys = []) {
  const states = {};
  const entities = {};
  for (const [id, name] of fixture.entities) {
    const pid = id.replace(/^(\w+)\.ck0_/, `$1.${prefix}_`);
    if (dropKeys.some((k) => pid.endsWith(`_${k}`))) continue;
    states[pid] = { entity_id: pid, state: "1", attributes: { friendly_name: `${prefix} ${name}` } };
    entities[pid] = { entity_id: pid, device_id: "dev", platform: "esphome" };
  }
  return { states, entities, devices: { dev: { name: prefix.toUpperCase(), name_by_user: prefix } } };
}

function referencedEntities(node, out = new Set()) {
  if (Array.isArray(node)) node.forEach((n) => referencedEntities(n, out));
  else if (node && typeof node === "object") {
    if (typeof node.entity === "string" && node.entity) out.add(node.entity);
    Object.values(node).forEach((n) => referencedEntities(n, out));
  }
  return out;
}

let failed = false;
function check(label, ok) {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  if (!ok) failed = true;
}

const hass = fakeHass();
const config = await generateDashboard({ prefix }, hass);
if (process.argv.includes("--print")) {
  console.log(JSON.stringify(config, null, 2));
  process.exit(0);
}

const missing = [...referencedEntities(config)].filter((id) => !(id in hass.states));
check(`all referenced entities exist (${missing.join(", ") || "none missing"})`, missing.length === 0);
check(
  "views",
  JSON.stringify(config.views.map((v) => v.title)) ===
    JSON.stringify(["Overview", "Event", "Cell History", "Configuration", "System", "Log", "Note"])
);
const historyView = config.views.find((v) => v.title === "Cell History");
check(
  "Cell History view: the history card at path cell-history",
  historyView?.path === "cell-history" && JSON.stringify(historyView).includes("custom:cellkeeper-cell-history-card")
);
check(
  "System view: a dashboard card beside the HMI",
  JSON.stringify(config.views.find((v) => v.title === "System")).includes('"kind":"dashboard"')
);
check("every entity id uses the prefix", [...referencedEntities(config)].every((id) => id.split(".")[1].startsWith(`${prefix}_`)));

// Older firmware: no balance charge, no isolation, no module ID events.
const old = await generateDashboard(
  { prefix },
  fakeHass(["balance_charge_status", "balance_charge_interval", "balance_charge_start_hour", "balance_charge_duration",
    "float_offset_upper", "balance_charge_offset_upper", "start_balance_charge_now", "stop_balance_charge",
    "event_info_bmb_module_id_unknown", "event_warning_bmb_module_id_check_failed", "event_fatal_bmb_module_id_conflict"])
);
const oldText = JSON.stringify(old);
check("older firmware: no balance charge card", !oldText.includes("balance_charge"));
check("older firmware: no module ID event tiles", !oldText.includes("module_id"));

// HV calibration: the note and the warning Run tile show only while the BMS says "off"; an
// HMI without the entity gets neither.
const overviewJson = JSON.stringify(config.views[0]);
check(
  "HV not calibrated: note and warning Run tile, both shown only while off",
  overviewJson.includes("HV not calibrated on this board") &&
    overviewJson.includes("HV is not calibrated on this board") &&
    (overviewJson.match(/"state":"off"/g) || []).length === 2 &&
    overviewJson.includes('"state_not":"off"') &&
    overviewJson.includes('"name":"Calibrate HV"')
);
const noHv = JSON.stringify((await generateDashboard({ prefix }, fakeHass(["hv_calibrated"]))).views[0]);
check(
  "older HMI: no HV note, one Run tile",
  !noHv.includes("hv_calibrated") && (noHv.match(/"entity":"button\.\w+_run"/g) || []).length === 1
);

const custom = await generateDashboard(
  { prefix, overview: "classic", hide_views: ["note", "cell_history"], gauges: { pack_voltage: { min: 40, max: 58 } } },
  hass
);
const packGauge = JSON.stringify(custom.views[0]).match(/"entity":"sensor\.\w+_pack_internal_voltage"[^}]*/)[0];
check("classic overview: gauges option overrides min/max", packGauge.includes('"min":40') && packGauge.includes('"max":58'));
check("hide_views drops views", !custom.views.some((v) => v.title === "Note" || v.title === "Cell History"));

const overviewTypes = JSON.stringify(config.views[0]);
check(
  "overview has pack, cells and stat cards",
  ["cellkeeper-pack-card", "cellkeeper-cells-card", "cellkeeper-stat-card"].every((t) => overviewTypes.includes(t))
);
check("views have paths", config.views.every((v) => v.path));
check(
  "event view: status, log and catalogue",
  ["status", "log", "catalog"].every((m) => JSON.stringify(config.views.find((v) => v.path === "event")).includes(`"mode":"${m}"`))
);
check(
  "classic event view still lists the tiles",
  JSON.stringify(await generateDashboard({ prefix, events: "classic" }, hass)).includes("cellkeeper-state-tile")
);
check(
  "system view: link, BMS and HMI cards",
  ["link", "bms", "hmi"].every((k) => JSON.stringify(config.views.find((v) => v.path === "system")).includes(`"kind":"${k}"`))
);
check("no audio amplifier on the dashboard", !JSON.stringify(config).includes("audio_amplifier"));
check(
  "classic configuration: no audio amplifier",
  !JSON.stringify(await generateDashboard({ prefix, configuration: "classic" }, hass)).includes("audio_amplifier")
);

const near = (a, b) => a !== undefined && Math.abs(a - b) < 0.01;
check(
  "temperatures: °C, °F, K and no unit convert; unknown units don't",
  near(toCelsius(33.2, "°C"), 33.2) && near(toCelsius(91.8, "°F"), 33.22) && near(toCelsius(306.35, "K"), 33.2) &&
    near(toCelsius(33.2, ""), 33.2) && near(toCelsius(33.2, undefined), 33.2) && toCelsius(33.2, "%") === undefined &&
    toCelsius(undefined, "°F") === undefined
);

check(
  "units: V/mV, kW→W, Wh→kWh, h→s, MΩ→Ω, ms; no unit passes, others don't",
  near(toUnit(3650, "mV", "V"), 3.65) && near(toUnit(1.27, "kW", "W"), 1270) && near(toUnit(800, "Wh", "kWh"), 0.8) &&
    near(toUnit(2, "h", "s"), 7200) && near(toUnit(100, "MΩ", "Ω"), 1e8) && near(toUnit(0.044, "s", "ms"), 44) &&
    near(toUnit(3.65, "", "V"), 3.65) && near(toUnit(3.65, "V", "V"), 3.65) && toUnit(3.65, "A", "V") === undefined &&
    toUnit(1, "furlong", "V") === undefined && toUnit(undefined, "V", "V") === undefined
);

const { recordRows } = await import("../src/events/records.js");
const recs = recordRows(
  [
    { t: 100, kind: "contactor", key: "opened", old: "CLOSED", new: "OPEN", time_known: true, data: { values: { current: 80, pack_voltage: 400 } } },
    { t: 200, kind: "setting", key: "max_charge_current", old: "50", new: "60", time_known: true, data: { by: "user", user: "Chester" } },
    { t: 300, kind: "balance_charge", time_known: true, end: 7500, data: { before: { spread: 0.012 }, after: { spread: 0.003 }, balanced: { 2: 40 } } },
    { t: 400, kind: "restart", key: "bms", time_known: true, data: { uptime_before: 90000 } },
    { t: 500, kind: "nothing_known", time_known: true, data: {} },
  ],
  { states: {}, locale: { language: "en" } },
  prefix
);
check(
  "records: opened under load, who set a setting, a balance charge's spread and length, a restart",
  recs.length === 4 && recs[0].warn && recs[0].text === "Contactors opened under load" &&
    recs[1].detail.includes("by Chester") && recs[2].t === 7500000 && recs[2].text.includes("2 h") &&
    recs[2].detail.includes("12 mV → 3 mV") && recs[2].detail.includes("1 cell bled") && recs[3].bms
);

const { parseState } = await import("../src/events/model.js");
const { decodeEventData } = await import("../src/events/data.js");
const { EVENT_CATALOG } = await import("../src/events/catalog.js");
const { EVENT_CATALOG_2 } = await import("../src/events/catalog2.js");
const { eventCatalog } = await import("../src/events/model.js");
const protocolOf = (state) => eventCatalog({ states: { "sensor.ck0_bms_protocol": { state } } }, "ck0");
check(
  "event lists: a pack on HMI protocol 2 gets that firmware's levels, others the fork's",
  protocolOf("2") === EVENT_CATALOG_2 &&
    protocolOf("1") === EVENT_CATALOG &&
    eventCatalog({ states: {} }, "ck0") === EVENT_CATALOG &&
    eventCatalog({ states: { "sensor.ck0_event_warning_cell_missing": { state: "INACTIVE" } } }, "ck0") === EVENT_CATALOG_2 &&
    EVENT_CATALOG_2.warning_fuse_voltage_drop_high.escalate?.ms === 2000 &&
    EVENT_CATALOG_2.warning_cell_missing.type === "CELL_MISSING" &&
    !("fatal_bmb_module_id_conflict" in EVENT_CATALOG_2)
);
const ps = parseState("WARNING (7) d=fa0ffff2d4c");
check("event data: the state's d= suffix parses", ps.active && ps.count === 7 && ps.data === "FA0FFFF2D4C" && parseState("INACTIVE (2) d=1F").data === "1F");
const oc = Object.values(EVENT_CATALOG).find((e) => e.type === "OVERCURRENT_DISCHARGING");
const stale = Object.values(EVENT_CATALOG).find((e) => e.type === "CURRENT_STALE");
const temp = Object.values(EVENT_CATALOG).find((e) => e.type === "BATTERY_TEMPERATURE_LOW");
// −52.4 A (0xFFFF3878 as i32 mA) over a 25.0 A limit (250 dA at bit 32)
const ocText = decodeEventData(oc, "000000FAFFFF3878");
check(
  "event data: an overcurrent's current and limit, a stale code, a negative temperature",
  ocText.includes("current −51.1 A") && ocText.includes("limit 25.0 A") &&
    decodeEventData(stale, "1000000000000000") === "no fresh current" &&
    decodeEventData(temp, "FFFFFFCE").includes("−5.0 °C")
);

const { withoutGlitches } = await import("../src/events/records.js");
const glitchy = withoutGlitches([
  { id: 1, t: 1000, kind: "setting", key: "minimum_balancing_voltage", old: "3770", new: "1", data: {} },
  { id: 2, t: 1030, kind: "setting", key: "minimum_balancing_voltage", old: "1", new: "3770", data: {} },
  { id: 3, t: 2000, kind: "setting", key: "max_charge_current", old: "50", new: "60", data: { by: "user" } },
  { id: 4, t: 2010, kind: "setting", key: "max_charge_current", old: "60", new: "50", data: { by: "user" } },
  { id: 5, t: 3000, kind: "setting", key: "soc_scaling_max", old: "100", new: "95", data: {} },
]);
check("settings: a restart's read-and-back is left out, a user's change and undo aren't", glitchy.map((r) => r.id).join() === "3,4,5");

// With the integration: the Long Term view after Cell History, and the settings history.
const withIntegration = { ...fakeHass(), config: { components: ["cellkeeper"] } };
const integrated = await generateDashboard({ prefix }, withIntegration);
const titles = integrated.views.map((v) => v.title);
check(
  "with the integration: a Long Term view and the settings history",
  titles[3] === "Long Term" &&
    JSON.stringify(integrated.views[3]).includes("custom:cellkeeper-longterm-card") &&
    JSON.stringify(integrated.views.find((v) => v.title === "Configuration")).includes("custom:cellkeeper-settings-history-card")
);

const none = await generateDashboard({ prefix: "nope" }, hass);
check("unknown prefix: one view explaining it", none.views.length === 1 && JSON.stringify(none).includes("No CellKeeper entities"));

process.exit(failed ? 1 : 0);
