import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";

const router: IRouter = Router();

export interface Flight {
  icao24: string;
  callsign: string;
  origin_country: string;
  longitude: number;
  latitude: number;
  altitude: number;      // feet
  on_ground: boolean;
  velocity: number;      // knots
  heading: number;       // degrees true
  vertical_rate: number; // ft/min
  squawk: string;
  origin_airport: string;
  dest_airport: string;
  airline: string;
  aircraft_type: string;
}

export interface RouteAirport {
  iata: string | null;
  icao: string | null;
  name: string;
  municipality: string | null;
  country: string | null;
  lat: number;
  lon: number;
}

export interface FlightRoute {
  airline: string | null;
  origin: RouteAirport | null;
  destination: RouteAirport | null;
  distance_total_nm: number | null;
  distance_remaining_nm: number | null;
  progress_percent: number | null;
  eta_minutes: number | null;
}

// ── Live ADS-B sources ───────────────────────────────────────────────────────
//
// OpenSky Network is unreachable from this host (outbound network policy
// blocks it — confirmed via direct connection timeouts). airplanes.live and
// adsb.lol are free, unauthenticated, community ADS-B aggregators reachable
// from here; both expose the same `/v2/point/<lat>/<lon>/<radiusNm>` shape,
// capped at a 250nm radius per request. There is no free "whole planet in
// one call" endpoint, so global-ish coverage is built by querying several
// major aviation hubs in parallel and merging/deduping the results by hex.

interface AdsbAircraft {
  hex?: string;
  flight?: string;
  lat?: number;
  lon?: number;
  alt_baro?: number | "ground";
  gs?: number;        // knots
  track?: number;      // degrees true
  baro_rate?: number;  // ft/min
  squawk?: string;
  r?: string;          // registration
  t?: string;           // ICAO aircraft type
  desc?: string;        // human aircraft description
}

interface AdsbResponse {
  ac?: AdsbAircraft[];
}

const HUBS: Array<{ lat: number; lon: number }> = [
  { lat: 40.64, lon: -73.78 },   // New York / JFK
  { lat: 34.05, lon: -118.24 },  // Los Angeles
  { lat: 41.85, lon: -87.65 },   // Chicago
  { lat: 25.76, lon: -80.19 },   // Miami
  { lat: 32.78, lon: -96.8 },    // Dallas
  { lat: 51.47, lon: -0.46 },    // London / Heathrow
  { lat: 48.85, lon: 2.35 },     // Paris
  { lat: 50.03, lon: 8.57 },     // Frankfurt
  { lat: 25.25, lon: 55.36 },    // Dubai
  { lat: 1.36, lon: 103.99 },    // Singapore
  { lat: 35.55, lon: 139.78 },   // Tokyo / Haneda
  { lat: -33.95, lon: 151.18 },  // Sydney
];

const RADIUS_NM = 250; // free-tier maximum for these providers

function mapAircraft(a: AdsbAircraft): Flight | null {
  const icao24   = (a.hex ?? "").trim().toLowerCase();
  const callsign = (a.flight ?? "").trim();
  const lon      = a.lon ?? null;
  const lat      = a.lat ?? null;
  const altBaro  = typeof a.alt_baro === "number" ? a.alt_baro : null;
  const onGround = a.alt_baro === "ground";

  if (!icao24 || !callsign || lon === null || lat === null) return null;
  if (onGround || altBaro === null || altBaro <= 0) return null;

  return {
    icao24,
    callsign,
    origin_country: "Unknown",
    longitude: lon,
    latitude: lat,
    altitude: Math.round(altBaro),
    on_ground: false,
    velocity: Math.round(a.gs ?? 0),
    heading: Math.round(a.track ?? 0),
    vertical_rate: Math.round(a.baro_rate ?? 0),
    squawk: (a.squawk ?? "1200").trim() || "1200",
    origin_airport: "UNKN",
    dest_airport: "UNKN",
    airline: "Unknown",
    aircraft_type: a.t ?? a.desc ?? "Unknown",
  };
}

async function fetchJson(url: string, timeoutMs = 8_000): Promise<AdsbResponse> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return (await res.json()) as AdsbResponse;
}

/** Try airplanes.live first, fall back to adsb.lol on any failure. */
async function fetchPoint(lat: number, lon: number, radiusNm: number): Promise<AdsbAircraft[]> {
  try {
    const data = await fetchJson(`https://api.airplanes.live/v2/point/${lat}/${lon}/${radiusNm}`);
    return data.ac ?? [];
  } catch (err) {
    logger.warn({ err, lat, lon }, "airplanes.live point query failed — trying adsb.lol");
    const data = await fetchJson(`https://api.adsb.lol/v2/point/${lat}/${lon}/${radiusNm}`);
    return data.ac ?? [];
  }
}

async function fetchCallsignGlobal(callsign: string): Promise<AdsbAircraft | null> {
  const cs = callsign.trim().toUpperCase();
  try {
    const data = await fetchJson(`https://api.airplanes.live/v2/callsign/${encodeURIComponent(cs)}`);
    return data.ac?.[0] ?? null;
  } catch (err) {
    logger.warn({ err, callsign: cs }, "airplanes.live callsign query failed — trying adsb.lol");
    const data = await fetchJson(`https://api.adsb.lol/v2/callsign/${encodeURIComponent(cs)}`);
    return data.ac?.[0] ?? null;
  }
}

async function fetchHex(icao24: string): Promise<AdsbAircraft | null> {
  const hex = icao24.trim().toLowerCase();
  try {
    const data = await fetchJson(`https://api.airplanes.live/v2/hex/${encodeURIComponent(hex)}`);
    return data.ac?.[0] ?? null;
  } catch (err) {
    logger.warn({ err, hex }, "airplanes.live hex query failed — trying adsb.lol");
    const data = await fetchJson(`https://api.adsb.lol/v2/hex/${encodeURIComponent(hex)}`);
    return data.ac?.[0] ?? null;
  }
}

// ── adsbdb.com route enrichment (free, unauthenticated) ─────────────────────
// Public ADS-B feeds carry no schedule/route metadata — adsbdb.com maps a
// live callsign to its filed route (airline + origin/destination airports)
// from real published route data. Cached per callsign since routes for a
// given flight number rarely change within a session.

interface AdsbdbAirport {
  iata_code: string | null;
  icao_code: string | null;
  name: string;
  municipality: string | null;
  country_name: string | null;
  latitude: number;
  longitude: number;
}

interface AdsbdbFlightRoute {
  airline?: { name?: string };
  origin?: AdsbdbAirport;
  destination?: AdsbdbAirport;
}

const routeCache = new Map<string, { route: FlightRoute | null; expires: number }>();
const ROUTE_CACHE_TTL_MS = 30 * 60_000;

function haversineNm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 3440.065; // nm
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function lookupRoute(
  callsign: string,
  current?: { lat: number; lon: number; velocity: number },
): Promise<FlightRoute | null> {
  const cs = callsign.trim().toUpperCase();
  if (!cs) return null;

  const cached = routeCache.get(cs);
  let route: FlightRoute | null;
  if (cached && cached.expires > Date.now()) {
    route = cached.route;
  } else {
    try {
      const res = await fetch(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`, {
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`adsbdb HTTP ${res.status}`);
      const data = (await res.json()) as { response?: { flightroute?: AdsbdbFlightRoute } };
      const fr = data.response?.flightroute;
      if (!fr) {
        route = null;
      } else {
        const toAirport = (a?: AdsbdbAirport): RouteAirport | null =>
          a
            ? {
                iata: a.iata_code ?? null,
                icao: a.icao_code ?? null,
                name: a.name,
                municipality: a.municipality,
                country: a.country_name,
                lat: a.latitude,
                lon: a.longitude,
              }
            : null;

        route = {
          airline: fr.airline?.name ?? null,
          origin: toAirport(fr.origin),
          destination: toAirport(fr.destination),
          distance_total_nm: null,
          distance_remaining_nm: null,
          progress_percent: null,
          eta_minutes: null,
        };
      }
    } catch (err) {
      logger.warn({ err, callsign: cs }, "adsbdb route lookup failed");
      route = null;
    }
    routeCache.set(cs, { route, expires: Date.now() + ROUTE_CACHE_TTL_MS });
  }

  // Route progress/ETA are computed fresh every call from the *current*
  // position — public ADS-B feeds carry no scheduled departure/arrival
  // times, so instead of fabricating a schedule we derive genuine
  // physics-based telemetry from the live position and groundspeed.
  if (route && route.origin && route.destination && current) {
    const totalNm = haversineNm(route.origin, route.destination);
    const remainingNm = haversineNm(current, route.destination);
    const progress = totalNm > 0 ? Math.max(0, Math.min(100, ((totalNm - remainingNm) / totalNm) * 100)) : null;
    const etaMin = current.velocity > 5 ? (remainingNm / current.velocity) * 60 : null;
    return {
      ...route,
      distance_total_nm: Math.round(totalNm),
      distance_remaining_nm: Math.round(remainingNm),
      progress_percent: progress === null ? null : Math.round(progress),
      eta_minutes: etaMin === null ? null : Math.round(etaMin),
    };
  }
  return route;
}

// ── Aggregate map feed (multi-hub, cached) ───────────────────────────────────

let cachedFlights: Flight[] = [];
let cacheTimestamp = 0;
let cacheIsStale = false;
const CACHE_TTL_MS = 20_000;

async function refreshFlights(): Promise<Flight[]> {
  const settled = await Promise.allSettled(
    HUBS.map((h) => fetchPoint(h.lat, h.lon, RADIUS_NM)),
  );

  const byHex = new Map<string, Flight>();
  let anySucceeded = false;
  for (const result of settled) {
    if (result.status !== "fulfilled") continue;
    anySucceeded = true;
    for (const ac of result.value) {
      const flight = mapAircraft(ac);
      if (flight) byHex.set(flight.icao24, flight);
    }
  }

  if (!anySucceeded) {
    throw new Error("All live ADS-B sources unreachable");
  }

  return [...byHex.values()];
}

async function getFlights(): Promise<{ flights: Flight[]; stale: boolean }> {
  const now = Date.now();
  if (cachedFlights.length > 0 && now - cacheTimestamp < CACHE_TTL_MS) {
    return { flights: cachedFlights, stale: cacheIsStale };
  }

  try {
    cachedFlights = await refreshFlights();
    cacheTimestamp = now;
    cacheIsStale = false;
    logger.info({ count: cachedFlights.length }, "Live flight feed refreshed");
  } catch (err) {
    // Real failure — do not fabricate data. Serve a short-lived stale cache
    // (clearly labeled) if we have one; otherwise the caller sees an error.
    if (cachedFlights.length > 0 && now - cacheTimestamp < 2 * 60_000) {
      cacheIsStale = true;
      logger.warn({ err }, "Live refresh failed — serving stale cache");
    } else {
      logger.error({ err }, "Live flight feed unavailable and no usable cache");
      throw err;
    }
  }

  return { flights: cachedFlights, stale: cacheIsStale };
}

// ── Routes ────────────────────────────────────────────────────────────────────

router.get("/flights", async (_req, res): Promise<void> => {
  try {
    const { flights, stale } = await getFlights();
    res.set("X-Flight-Status", stale ? "stale" : "live");
    res.json(flights);
  } catch (err) {
    logger.error({ err }, "GET /flights failed");
    res.set("X-Flight-Status", "unavailable");
    res.status(503).json({ error: "Live ADS-B data unavailable" });
  }
});

/** Global callsign search — not limited to the hub regions above. */
router.get("/flights/search", async (req, res): Promise<void> => {
  const callsign = String(req.query.callsign ?? "").trim();
  if (!callsign) {
    res.status(400).json({ error: "Missing ?callsign=" });
    return;
  }

  try {
    const ac = await fetchCallsignGlobal(callsign);
    if (!ac) {
      res.status(404).json({ error: `No active flight found for ${callsign.toUpperCase()}` });
      return;
    }
    const flight = mapAircraft(ac);
    if (!flight) {
      res.status(404).json({ error: `${callsign.toUpperCase()} has no valid live position` });
      return;
    }
    const route = await lookupRoute(flight.callsign, {
      lat: flight.latitude,
      lon: flight.longitude,
      velocity: flight.velocity,
    });
    if (route?.origin?.icao) flight.origin_airport = route.origin.icao;
    if (route?.destination?.icao) flight.dest_airport = route.destination.icao;
    if (route?.airline) flight.airline = route.airline;
    res.json({ ...flight, route });
  } catch (err) {
    logger.error({ err, callsign }, "GET /flights/search failed");
    res.status(503).json({ error: "Live ADS-B data unavailable" });
  }
});

router.get("/flights/:id", async (req, res): Promise<void> => {
  const id = req.params.id.toLowerCase().replace(/\s/g, "");

  try {
    // Check the cached map feed first (cheap, already-fetched positions).
    const { flights } = await getFlights();
    let flight = flights.find(
      (f) =>
        f.icao24.toLowerCase() === id ||
        f.callsign.toLowerCase().replace(/\s/g, "") === id,
    );

    // Not currently in the hub-region cache — try a direct global lookup
    // (works for any active flight worldwide, not just the 12 hub regions).
    if (!flight) {
      const ac = id.length === 6 && /^[0-9a-f]{6}$/.test(id)
        ? await fetchHex(id)
        : await fetchCallsignGlobal(req.params.id);
      const mapped = ac ? mapAircraft(ac) : null;
      if (!mapped) {
        res.status(404).json({ error: `Flight not found: ${req.params.id}` });
        return;
      }
      flight = mapped;
    }

    const route = await lookupRoute(flight.callsign, {
      lat: flight.latitude,
      lon: flight.longitude,
      velocity: flight.velocity,
    });
    if (route?.origin?.icao) flight.origin_airport = route.origin.icao;
    if (route?.destination?.icao) flight.dest_airport = route.destination.icao;
    if (route?.airline) flight.airline = route.airline;

    res.json({ ...flight, route });
  } catch (err) {
    logger.error({ err }, "GET /flights/:id failed");
    res.status(503).json({ error: "Live ADS-B data unavailable" });
  }
});

export default router;
