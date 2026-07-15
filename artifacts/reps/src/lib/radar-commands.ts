/**
 * Client-side radar/radio/track/help command handler.
 *
 * Commands are intercepted before reaching the socket so they run entirely
 * in-browser, writing directly to the xterm Terminal instance with animated
 * output. No server command log is produced for these (by design — they are
 * read-only queries against the public /api/flights endpoints).
 *
 * Color policy: output is uniform (follows the terminal's default
 * foreground — white in dark mode, black in light mode). Red is reserved
 * strictly for real errors and declared in-flight emergencies (squawk 7700
 * / 7500). No other color is used for normal output.
 */
import type { Terminal as XTerminal } from "@xterm/xterm";

interface RouteAirport {
  iata: string | null;
  icao: string | null;
  name: string;
  municipality: string | null;
  country: string | null;
  lat: number;
  lon: number;
}

interface FlightRoute {
  airline: string | null;
  origin: RouteAirport | null;
  destination: RouteAirport | null;
  distance_total_nm: number | null;
  distance_remaining_nm: number | null;
  progress_percent: number | null;
  eta_minutes: number | null;
}

interface Flight {
  icao24: string;
  callsign: string;
  origin_country: string;
  longitude: number;
  latitude: number;
  altitude: number;
  velocity: number;
  heading: number;
  vertical_rate: number;
  squawk: string;
  origin_airport: string;
  dest_airport: string;
  airline: string;
  aircraft_type?: string;
  route?: FlightRoute | null;
}

const COMMAND_VERBS = new Set(["radar", "radio", "track", "telemetry", "squawk", "freq", "help", "?"]);

export function isRadarCommand(cmd: string): boolean {
  return COMMAND_VERBS.has(cmd.trim().split(/\s+/)[0]?.toLowerCase() ?? "");
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function writeLines(term: XTerminal, lines: string[], msPerLine = 30): Promise<void> {
  for (const line of lines) {
    await delay(msPerLine);
    term.writeln(line);
  }
}

async function fetchFlights(): Promise<Flight[]> {
  const res = await fetch("/api/flights");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<Flight[]>;
}

async function fetchFlight(id: string): Promise<Flight | null> {
  const res = await fetch(`/api/flights/${encodeURIComponent(id)}`);
  if (!res.ok) return null;
  return res.json() as Promise<Flight>;
}

async function searchCallsign(callsign: string): Promise<Flight | null> {
  const res = await fetch(`/api/flights/search?callsign=${encodeURIComponent(callsign)}`);
  if (!res.ok) return null;
  return res.json() as Promise<Flight>;
}

/** Red for declared emergencies/hijack — the ONLY non-default color allowed here. */
function squawkLabel(squawk: string): string {
  if (squawk === "7700") return `\x1b[31m7700  EMERGENCY DECLARED\x1b[0m`;
  if (squawk === "7500") return `\x1b[31m7500  HIJACK ALERT\x1b[0m`;
  if (squawk === "7600") return `\x1b[31m7600  RADIO FAILURE\x1b[0m`;
  return squawk;
}

function compassPoint(h: number): string {
  const pts = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
  return pts[Math.round(h / 22.5) % 16]!;
}

function fmtEta(route?: FlightRoute | null): string {
  if (!route || route.eta_minutes === null || route.eta_minutes === undefined) return "N/A (no filed route)";
  const h = Math.floor(route.eta_minutes / 60);
  const m = route.eta_minutes % 60;
  return `${h}h ${m.toString().padStart(2, "0")}m (live physics-based estimate)`;
}

function fmtRoute(f: Flight): string[] {
  const r = f.route;
  if (!r || !r.origin || !r.destination) {
    return [`  ROUTE       UNKNOWN (no filed route in public database)`];
  }
  const o = r.origin.icao ?? r.origin.iata ?? "?";
  const d = r.destination.icao ?? r.destination.iata ?? "?";
  return [
    `  AIRLINE     ${r.airline ?? f.airline}`,
    `  ORIGIN      ${o}  (${r.origin.municipality ?? r.origin.name})`,
    `  DESTINATION ${d}  (${r.destination.municipality ?? r.destination.name})`,
    `  DISTANCE    ${r.distance_remaining_nm ?? "?"} nm remaining of ${r.distance_total_nm ?? "?"} nm total`,
    `  PROGRESS    ${r.progress_percent ?? "?"}%`,
    `  ETA         ~${fmtEta(r)}`,
  ];
}

let currentRangeNm = 250;

// ── RADAR --SCAN / --SWEEP ───────────────────────────────────────────────────

async function cmdRadarScan(term: XTerminal, sweep: boolean): Promise<void> {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  term.writeln(`\r\n-- ADS-B SECTOR ${sweep ? "SWEEP" : "SCAN"}  ${ts} --`);
  term.writeln(`RANGE: ${currentRangeNm}nm  |  SOURCE: airplanes.live / adsb.lol (live)`);

  let flights: Flight[] = [];
  try {
    term.write("Fetching live contacts...");
    flights = await fetchFlights();
    term.write("\r\x1b[K");
  } catch {
    term.write("\r\x1b[K");
    term.writeln("\x1b[31m[ERROR] Upstream datalink unavailable\x1b[0m");
    return;
  }

  if (flights.length === 0) {
    term.writeln("No contacts returned. All upstream ADS-B feeds unreachable from this node.");
    return;
  }

  term.writeln(`${flights.length} contact${flights.length !== 1 ? "s" : ""} acquired`);
  term.writeln("");

  term.writeln("CALLSIGN     ICAO      LAT       LON        ALT ft   SPD kt   HDG    SQUAWK");
  term.writeln("--------     ----      ---       ---        ------   ------   ---    ------");

  const rows = sweep ? flights : flights.slice(0, 25);
  for (const f of rows) {
    const isAlert = ["7700", "7600", "7500"].includes(f.squawk);
    const sq = isAlert ? `\x1b[31m${f.squawk}⚠\x1b[0m` : f.squawk;

    const row = [
      f.callsign.padEnd(12),
      f.icao24.toUpperCase().padEnd(9),
      f.latitude.toFixed(2).padStart(7) + "°",
      f.longitude.toFixed(2).padStart(9) + "°",
      String(f.altitude).padStart(9),
      String(f.velocity).padStart(8),
      (String(f.heading) + "°").padStart(6),
      "  " + sq,
    ].join(" ");

    term.writeln(row);
    if (!sweep) await delay(18);
  }

  const alerts = flights.filter((f) => ["7700", "7600", "7500"].includes(f.squawk));
  if (alerts.length > 0) {
    term.writeln("");
    for (const a of alerts) {
      term.writeln(
        `\x1b[31m[ALERT] ${a.callsign.trim().padEnd(10)}  SQUAWK ${a.squawk}  ${a.latitude.toFixed(2)}° ${a.longitude.toFixed(2)}°\x1b[0m`,
      );
    }
  }
}

function cmdSetRange(term: XTerminal, arg: string): void {
  const nm = parseInt(arg, 10);
  if (!arg || Number.isNaN(nm) || nm <= 0) {
    term.writeln("\x1b[31m[ERROR] Usage: radar --set-range <nm>  (e.g. radar --set-range 150)\x1b[0m");
    return;
  }
  currentRangeNm = Math.min(nm, 250);
  term.writeln(`Display range set to ${currentRangeNm}nm.`);
  if (nm > 250) {
    term.writeln("Note: 250nm is the maximum radius supported per sector by the live ADS-B feed.");
  }
}

// ── RADIO --LISTEN ────────────────────────────────────────────────────────────

async function cmdRadioListen(term: XTerminal, target: string): Promise<void> {
  if (!target) {
    term.writeln("\x1b[31m[ERROR] Usage: radio --listen <callsign|icao24>\x1b[0m");
    return;
  }

  const ts = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  term.writeln(`\r\n-- TRANSPONDER ACQUISITION  ${ts} --`);
  term.writeln(`Target: ${target.toUpperCase()}`);

  term.write("Mode-S interrogation...");
  await delay(600);
  term.write("\r\x1b[K");

  const flight = await fetchFlight(target);

  if (!flight) {
    term.writeln(`\x1b[31m[LOCK FAILED] No transponder response from ${target.toUpperCase()}\x1b[0m`);
    term.writeln("Run 'radar --scan' to list active contacts, or 'track --flight <callsign>' for a global search.");
    return;
  }

  term.writeln(`Datalink established: ${flight.callsign.trim()}`);
  term.writeln("");

  await writeLines(
    term,
    [
      `  CALLSIGN    ${flight.callsign.trim()}`,
      `  ICAO24      ${flight.icao24.toUpperCase()}`,
      `  AIRCRAFT    ${flight.aircraft_type ?? "Unknown"}`,
      ...fmtRoute(flight),
      "",
      `  POSITION    ${flight.latitude.toFixed(4)}°  ${flight.longitude.toFixed(4)}°`,
      `  ALTITUDE    ${flight.altitude.toLocaleString()} ft`,
      `  SPEED       ${flight.velocity} kts  (${Math.round(flight.velocity * 1.852)} km/h)`,
      `  HEADING     ${flight.heading}°  ${compassPoint(flight.heading)}`,
      `  VERT RATE   ${flight.vertical_rate >= 0 ? "+" : ""}${flight.vertical_rate} fpm`,
      `  SQUAWK      ${squawkLabel(flight.squawk)}`,
      "",
      `  TIMESTAMP   ${new Date().toISOString()}`,
    ],
    28,
  );
}

// ── TRACK --FLIGHT ────────────────────────────────────────────────────────────

async function cmdTrackFlight(term: XTerminal, target: string): Promise<void> {
  if (!target) {
    term.writeln("\x1b[31m[ERROR] Usage: track --flight <callsign|icao24>\x1b[0m");
    return;
  }

  const ts = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  term.writeln(`\r\n-- RADAR LOCK SEQUENCE  ${ts} --`);
  term.writeln(`Target: ${target.toUpperCase()}`);

  term.write("Acquiring track lock...");
  await delay(700);
  term.write("\r\x1b[K");

  // Try the cheap regional lookup first, then a global callsign search —
  // this is how a real flight like TAR705 gets found even outside the
  // dashboard's default hub regions.
  let flight = await fetchFlight(target);
  if (!flight) flight = await searchCallsign(target);

  if (!flight) {
    term.writeln(`\x1b[31m[TRACK FAILED] Cannot acquire ${target.toUpperCase()} — not currently airborne or not broadcasting ADS-B.\x1b[0m`);
    term.writeln("Run 'radar --scan' to list active contacts.");
    return;
  }

  term.writeln(`Track lock confirmed: ${flight.callsign.trim()}`);
  term.writeln("Telemetry stream active (live position, not simulated)");
  term.writeln("");
  term.writeln(...(fmtRoute(flight) as [string]));
  for (const line of fmtRoute(flight).slice(1)) term.writeln(line);
  term.writeln("");

  await streamTelemetry(term, target, 4);

  term.writeln(`  SQUAWK ${squawkLabel(flight.squawk)}`);
  term.writeln("Telemetry stream closed.");
}

// ── TELEMETRY --STREAM ────────────────────────────────────────────────────────

/** Re-fetches the real live position on each tick — no synthetic jitter. */
async function streamTelemetry(term: XTerminal, target: string, ticks: number): Promise<void> {
  for (let tick = 0; tick < ticks; tick++) {
    let flight = await fetchFlight(target);
    if (!flight) flight = await searchCallsign(target);
    const stamp = new Date().toISOString();

    if (!flight) {
      term.writeln(`\x1b[90m[T+${tick * 4}s]\x1b[0m signal lost`);
    } else {
      await writeLines(
        term,
        [
          `[T+${tick * 4}s]`,
          `  LAT    ${flight.latitude.toFixed(5)}°`,
          `  LON    ${flight.longitude.toFixed(5)}°`,
          `  ALT    ${flight.altitude.toLocaleString()} ft`,
          `  SPD    ${flight.velocity} kts`,
          `  HDG    ${flight.heading}°  |  VRATE: ${flight.vertical_rate >= 0 ? "+" : ""}${flight.vertical_rate} fpm`,
          `  STAMP  ${stamp}`,
          "",
        ],
        22,
      );
    }

    if (tick < ticks - 1) await delay(4_000);
  }
}

async function cmdTelemetryStream(term: XTerminal, target: string): Promise<void> {
  if (!target) {
    term.writeln("\x1b[31m[ERROR] Usage: telemetry --stream <callsign|icao24>\x1b[0m");
    return;
  }
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  term.writeln(`\r\n-- LIVE TELEMETRY STREAM  ${ts} --`);
  term.writeln(`Target: ${target.toUpperCase()}  (5 ticks, 4s interval, live re-poll each tick)`);
  term.writeln("");
  await streamTelemetry(term, target, 5);
  term.writeln("Stream closed.");
}

// ── SQUAWK / FREQ reference lookups ──────────────────────────────────────────

const SQUAWK_REFERENCE: Array<[string, string]> = [
  ["0000", "No assigned code / VFR conspicuity (region-dependent)"],
  ["1200", "VFR — standard US visual flight rules code"],
  ["1202", "VFR (glider operations, US)"],
  ["2000", "IFR — default enroute code outside radar contact (EU/ICAO)"],
  ["2200", "NATO/military low-level operations (varies by region)"],
  ["7000", "VFR — standard conspicuity code (EU/ICAO)"],
  ["7500", "HIJACK — unlawful interference, silent alarm"],
  ["7600", "RADIO FAILURE — lost comms with ATC"],
  ["7700", "EMERGENCY — general emergency declared"],
  ["7777", "Military interceptor operations (never assigned to civil ATC)"],
];

function cmdSquawk(term: XTerminal, arg: string): void {
  if (!arg) {
    term.writeln("\r\n-- SQUAWK / TRANSPONDER CODE REFERENCE --");
    for (const [code, desc] of SQUAWK_REFERENCE) {
      const isAlert = ["7500", "7600", "7700"].includes(code);
      term.writeln(isAlert ? `\x1b[31m${code}  ${desc}\x1b[0m` : `${code}  ${desc}`);
    }
    term.writeln("\nUsage: squawk <code>   e.g. squawk 7700");
    return;
  }
  const code = arg.trim();
  const entry = SQUAWK_REFERENCE.find(([c]) => c === code);
  if (!entry) {
    term.writeln(`No reference entry for code ${code}. Codes are 4-digit octal (0000–7777).`);
    return;
  }
  const isAlert = ["7500", "7600", "7700"].includes(code);
  term.writeln(isAlert ? `\x1b[31m${entry[0]}  ${entry[1]}\x1b[0m` : `${entry[0]}  ${entry[1]}`);
}

const FREQ_REFERENCE: Array<[string, string]> = [
  ["121.500", "VHF international air distress / emergency guard"],
  ["243.000", "UHF military air distress / emergency guard"],
  ["121.900", "Ground control (typical, varies by airport)"],
  ["118.000", "Tower (typical, varies by airport)"],
  ["119.000", "Approach/departure control (typical, varies by airport)"],
  ["122.800", "Common traffic advisory frequency (US uncontrolled fields)"],
  ["1090.000", "ADS-B Extended Squitter / Mode S downlink (MHz)"],
  ["978.000", "UAT ADS-B (US, sub-18,000ft aircraft, MHz)"],
];

function cmdFreq(term: XTerminal, arg: string): void {
  if (!arg) {
    term.writeln("\r\n-- RADIO FREQUENCY REFERENCE --");
    for (const [f, desc] of FREQ_REFERENCE) term.writeln(`${f}  ${desc}`);
    term.writeln("\nUsage: freq <frequency>   e.g. freq 121.5");
    return;
  }
  const norm = arg.trim().padEnd(arg.includes(".") ? arg.length : arg.length, "0");
  const entry = FREQ_REFERENCE.find(([f]) => parseFloat(f) === parseFloat(norm));
  if (!entry) {
    term.writeln(`No reference entry for ${arg}. Try 'freq' with no argument for the full table.`);
    return;
  }
  term.writeln(`${entry[0]}  ${entry[1]}`);
}

// ── HELP ──────────────────────────────────────────────────────────────────────

function cmdHelp(term: XTerminal): void {
  const lines = [
    "",
    "REPs terminal — command reference",
    "",
    "SYSTEM OPERATIONS (real sandboxed shell)",
    "  ls, pwd, whoami, id, uname -a       standard Linux introspection",
    "  cat, grep, find, awk, sed, jq       text/file processing",
    "  curl, wget, git, python3, pip       network & dev tooling",
    "  ping, traceroute, dig, nslookup     network diagnostics",
    "  install <pkg> / apt-get install     install a tool into your toolkit",
    "  show tools                          list your installed toolkit",
    "  clear                                clear the terminal",
    "  connect <host>                       alias for ssh/nc — real shell handles it directly",
    "",
    "RADAR UTILITIES (live ADS-B, not simulated)",
    "  radar --scan                        sweep first 25 contacts in range",
    "  radar --sweep                       full sweep, every live contact in range",
    "  radar --set-range <nm>              set display range (max 250nm per sector)",
    "",
    "FLIGHT TRACKING",
    "  radio --listen <callsign|icao24>    lock onto a transponder, show full telemetry + route",
    "  track --flight <callsign|icao24>    acquire track lock + live telemetry stream (4 ticks)",
    "  telemetry --stream <callsign>       continuous live re-poll stream (5 ticks, 4s interval)",
    "",
    "RADIO & TRANSPONDER CODES",
    "  squawk                               show full squawk code reference table",
    "  squawk <code>                        look up one code, e.g. squawk 7700",
    "  freq                                  show full radio frequency reference table",
    "  freq <freq>                          look up one frequency, e.g. freq 121.5",
    "",
    "Color policy: all output is uniform (theme-adaptive). Red is reserved for",
    "real errors and declared emergencies (squawk 7700/7500/7600) only.",
    "",
    "Type 'help' or '?' at any time to see this reference again.",
  ];
  for (const l of lines) term.writeln(l);
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

export async function handleRadarCommand(term: XTerminal, cmd: string): Promise<void> {
  const parts = cmd.trim().split(/\s+/);
  const verb  = parts[0]?.toLowerCase() ?? "";
  const flag  = parts[1]?.toLowerCase() ?? "";
  const arg   = parts.slice(2).join(" ").trim();

  if (verb === "help" || verb === "?") {
    cmdHelp(term);
    return;
  }

  if (verb === "radar") {
    if (flag === "--scan") return void (await cmdRadarScan(term, false));
    if (flag === "--sweep") return void (await cmdRadarScan(term, true));
    if (flag === "--set-range") return cmdSetRange(term, arg);
    term.writeln("\r\nradar --scan               Sweep first 25 contacts in range");
    term.writeln("radar --sweep              Full sweep, every live contact");
    term.writeln("radar --set-range <nm>     Set display range (max 250nm)");
    return;
  }

  if (verb === "radio") {
    if (flag === "--listen") return void (await cmdRadioListen(term, arg));
    term.writeln("\x1b[31m[ERROR] Usage: radio --listen <callsign|icao24>\x1b[0m");
    return;
  }

  if (verb === "track") {
    if (flag === "--flight") return void (await cmdTrackFlight(term, arg));
    term.writeln("\x1b[31m[ERROR] Usage: track --flight <callsign|icao24>\x1b[0m");
    return;
  }

  if (verb === "telemetry") {
    if (flag === "--stream") return void (await cmdTelemetryStream(term, arg));
    term.writeln("\x1b[31m[ERROR] Usage: telemetry --stream <callsign|icao24>\x1b[0m");
    return;
  }

  if (verb === "squawk") return cmdSquawk(term, [flag, arg].filter(Boolean).join(" "));
  if (verb === "freq") return cmdFreq(term, [flag, arg].filter(Boolean).join(" "));

  term.writeln(`\x1b[31m[ERROR] Unknown command: ${cmd}\x1b[0m`);
}
