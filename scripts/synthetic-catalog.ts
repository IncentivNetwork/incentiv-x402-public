/**
 * Synthetic discovery catalogs in the `catalog.json` format, for tests and `scripts/bench-discovery.ts`. Everything is
 * derived from a seed, so a run can be repeated exactly. No listing here was paid for or signed: the files say
 * `merchantVerified`, which a facilitator trusts only in a file it wrote itself.
 */
import { writeFileSync } from "node:fs";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { EOA_SCHEME, MAINNET, NETWORK, SCHEME } from "../src/constants.js";

const DAY = 24 * 60 * 60_000;

export interface SyntheticListing {
  url: string;
  payTo: string;
  /** When it was last paid, ms. */
  at: number;
  scheme?: string;
  description?: string;
  /** Text inside the Bazaar output example, to make the extension larger. */
  example?: string;
  /** Distinct payers recorded, at most 32. */
  payers?: number;
  /** Competing versions saved with their details. */
  alternatives?: number;
}

export interface SyntheticWaiting extends SyntheticListing {
  /** Versions saved, with their details: at most 3. */
  versions?: number;
  confirmed?: boolean;
}

export const routeKey = (url: string, payTo: string) => `GET ${url} ${NETWORK} ${payTo.toLowerCase()}`;
export const payerAddress = (i: number) => `0x${(0xa000_0000 + i).toString(16).padStart(40, "0")}`;
export const recipientAddress = (i: number) => `0x${(0xb000_0000 + i).toString(16).padStart(40, "0")}`;

/** One version of a listing as the catalog stores it; `variant` changes the listed price, so it is another version. */
export function storedEntry(l: SyntheticListing, variant = 0) {
  const ext = declareDiscoveryExtension({ output: { example: { text: l.example ?? "ok" } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  return {
    resource: l.url,
    type: "http",
    x402Version: 2,
    accepts: [{
      scheme: l.scheme ?? EOA_SCHEME, network: NETWORK, asset: MAINNET.usdc, amount: String(1_000 + variant), payTo: l.payTo,
      maxTimeoutSeconds: 120,
    }],
    lastUpdated: new Date(l.at).toISOString(),
    ...(l.description ? { description: l.description } : {}),
    extensions: { bazaar: ext.bazaar },
  };
}

const payersOf = (n: number, offset: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [payerAddress(offset + i), 1]));

/** The JSON object a catalog file holds. */
export function catalogFile(listings: SyntheticListing[], waiting: SyntheticWaiting[] = []) {
  const file: Record<string, unknown> = {};
  listings.forEach((l, i) => {
    const entry = storedEntry(l);
    const scheme = entry.accepts[0]!.scheme;
    file[routeKey(l.url, l.payTo)] = {
      ...entry,
      payers: payersOf(l.payers ?? 1, i), paid: String(1_000 * (l.payers ?? 1)), score: 1_000, scoreAt: l.at,
      schemesPaid: { [scheme]: l.at },
      ...(l.alternatives ? {
        alternatives: Array.from({ length: l.alternatives }, (_, v) => ({
          score: 100 - v, at: l.at, entry: storedEntry(l, v + 1), schemesPaid: { [scheme]: l.at },
        })),
      } : {}),
    };
  });
  file.pending = waiting.map((w, i) => ({
    key: routeKey(w.url, w.payTo),
    payers: payersOf(w.payers ?? 1, 1_000_000 + i),
    paid: String(1_000 * (w.payers ?? 1)),
    lastPaid: w.at,
    confirmed: w.confirmed ?? true,
    versions: Array.from({ length: w.versions ?? 1 }, (_, v) => ({
      score: 1_000 - v, at: w.at, entry: storedEntry(w, v), schemesPaid: { [w.scheme ?? EOA_SCHEME]: w.at },
    })),
  }));
  file.merchantVerified = true;
  return file;
}

export function writeCatalogFile(path: string, listings: SyntheticListing[], waiting: SyntheticWaiting[] = []) {
  writeFileSync(path, JSON.stringify(catalogFile(listings, waiting)));
}

/** A small deterministic generator (mulberry32). */
export function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** In about half of all descriptions, and in about one in a hundred. */
export const COMMON_WORD = "weather";
export const RARE_WORD = "zircon";
const WORDS = ["data", "api", "price", "market", "image", "search", "news", "geo", "score", "model", "token", "chart", "feed", "report"];

export interface CatalogShape {
  listings: number;
  waiting?: number;
  seed?: number;
  /** Most listings per recipient and per domain: 50 for a catalog the previous release keeps whole. */
  perMerchant?: number;
  /** A merchant of this many routes on one domain and recipient, as OpenData (`opendata.best`). */
  bigMerchant?: { domain: string; payTo: string; routes: number };
  /** Listings near the size limit: 1,900-character URLs, 500-character descriptions and large examples. */
  full?: boolean;
  /** Text mostly outside ASCII, so the file is larger in UTF-8 than in characters. */
  utf8?: boolean;
  /** Competing versions per listing, and versions per waiting route. */
  alternatives?: number;
  /** Payers per row. */
  payers?: number;
  now?: number;
}

/**
 * A catalog of `listings` listed routes across many small merchants (each its own domain and recipient), plus an
 * optional big merchant, and `waiting` waiting routes. About one listing in ten shares its time with another, so the
 * order among equals is exercised.
 */
export function syntheticCatalog(shape: CatalogShape) {
  const next = random(shape.seed ?? 1);
  const now = shape.now ?? Date.now();
  const per = shape.perMerchant ?? 50;
  const text = (n: number) => {
    const base = shape.utf8 ? "Données météo für 東京 и Київ — " : "Market data and analytics feed ";
    return base.repeat(Math.ceil(n / base.length)).slice(0, n);
  };
  const listings: SyntheticListing[] = [];
  const waiting: SyntheticWaiting[] = [];
  let merchant = 0;
  let left = per;
  let lastAt = now - DAY;
  const make = (domain: string, payTo: string, i: number): SyntheticListing => {
    const words = [WORDS[Math.floor(next() * WORDS.length)], WORDS[Math.floor(next() * WORDS.length)]];
    if (next() < 0.5) words.push(COMMON_WORD);
    if (next() < 0.01) words.push(RARE_WORD);
    // Within the last six days, so nothing expires or goes stale during a run; one in ten ties with the previous.
    const at = next() < 0.1 ? lastAt : now - Math.floor(next() * 6 * DAY);
    lastAt = at;
    const path = shape.full ? `/v1/${"segment/".repeat(235)}r${i}` : `/v1/${words[0]}/r${i}`;
    return {
      url: `https://api.${domain}${path}`, payTo, at,
      scheme: next() < 0.5 ? EOA_SCHEME : SCHEME,
      description: shape.full ? `${words.join(" ")} ${text(480)}`.slice(0, 500) : `${words.join(" ")} ${text(60)}`,
      example: shape.full ? text(3_000) : undefined,
      payers: shape.payers ?? 1,
      alternatives: shape.alternatives,
    };
  };
  const big = shape.bigMerchant;
  for (let i = 0; big && i < Math.min(big.routes, shape.listings); i++) listings.push(make(big.domain, big.payTo, i));
  while (listings.length < shape.listings) {
    if (left === 0) {
      merchant++;
      left = 1 + Math.floor(next() * per);
    }
    left--;
    listings.push(make(`merchant${merchant}.example`, recipientAddress(merchant), listings.length));
  }
  for (let i = 0; i < (shape.waiting ?? 0); i++) {
    // Waiting routes of their own merchants, ten per domain, so no waiting limit trims them.
    const domain = `waiting${Math.floor(i / 10)}.example`;
    waiting.push({ ...make(domain, recipientAddress(1_000_000 + Math.floor(i / 10)), i), versions: shape.alternatives ? Math.min(3, shape.alternatives + 1) : 1 });
  }
  return { listings, waiting };
}
