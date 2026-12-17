import type { LookupAddress } from "node:dns";
import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request, type RequestOptions } from "node:https";
import { isIP, type TcpSocketConnectOpts } from "node:net";
import { getDomain } from "tldts";
import { NETWORK } from "../constants.js";
import { USER_AGENT } from "../userop.js";
import { isSafePublicHttpsUrl } from "./public-url.js";

const MAX_DOCUMENT_BYTES = 8_192;
const REQUEST_TIMEOUT_MS = 2_000;
// A host is reached through any of the first four addresses it lists, as in Happy Eyeballs (RFC 8305): an attempt
// that has not connected after 250 milliseconds, or has failed, starts the next one while the earlier ones go on.
// After a failure the next waits 10 milliseconds, the least the RFC allows between attempts.
const MAX_CONNECT_ADDRESSES = 4;
const CONNECT_ATTEMPT_MS = 250;
const MIN_CONNECT_GAP_MS = 10;
const PROOF_TTL_MS = 60 * 60_000;
// A full sweep must finish before a healthy proof expires, even when checks take the full request budget.
const REFRESH_MARGIN_MS = 35 * 60_000;
export const ORIGIN_SWEEP_INTERVAL_MS = 1_000;
const ADMISSION_QUEUE_TIMEOUT_MS = 3_000;
const NEGATIVE_TTL_MS = 30_000;
// Room for the 7,000 origins a full catalog and its waiting routes can name, and for new listings' origins beyond
// them. When it is full, an origin no listing or waiting route names goes first: see `retainOrigins`.
const MAX_CACHED_ORIGINS = 8_192;
const MAX_NEGATIVE_ORIGINS = 128;
const MAX_RECIPIENTS = 128;
// What the last full read listed and what rereads have added since: a full answer still takes as many again.
const MAX_CACHED_RECIPIENTS = 2 * MAX_RECIPIENTS;
const NO_RECIPIENTS: ReadonlySet<string> = new Set();
// The dedicated path can explicitly revoke the whole origin, even during a read for a new recipient.
const DEDICATED_REVOCATION: ReadonlySet<string> = new Set();
const CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
// The eip155 profile of CAIP-2 names the chain by its decimal id.
const EIP155 = /^eip155:[1-9][0-9]{0,31}$/;

/**
 * Where an origin confirms its Incentiv recipients. The dedicated document comes first, so an origin can keep the
 * shared /.well-known/x402 in whatever form other directories read it. The shared one is read only when the
 * dedicated one answers 404: any other answer there, a 410 or a document without the recipient included, decides.
 */
export const ORIGIN_DOCUMENT_PATH = "/.well-known/x402-incentiv";
export const SHARED_ORIGIN_DOCUMENT_PATH = "/.well-known/x402";

export function originOf(resource: string) {
  return new URL(resource).origin;
}

/**
 * The domain a resource's listing quota is counted under: the registrable domain of its host under the ICANN
 * section of the Public Suffix List. Names below a registered domain cost its owner nothing, so they share its
 * quota: subdomains, and the sites of a hosting service such as `github.io` or `pages.dev`, which hands them out
 * for free. Labels the list's own hostname rules refuse, such as one starting with a hyphen, still pass the URL
 * parser, DNS and a wildcard certificate, so they are not checked here. A host that is itself a public suffix
 * counts alone. An IPv4 address counts alone, and an IPv6 address with the rest of its /48.
 */
export function domainOf(resource: string) {
  const host = new URL(resource).hostname.replace(/\.+$/, "");
  if (host.startsWith("[")) {
    // The URL parser writes IPv6 as hex groups with at most one "::".
    const [head = "", tail] = host.slice(1, -1).split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
    return `${groups.slice(0, 3).join(":")}::/48`;
  }
  if (isIP(host)) return host;
  return getDomain(host, { allowPrivateDomains: false, validateHostname: false }) ?? host;
}

function publicAddress({ address, family }: LookupAddress) {
  if (isIP(address) !== family) return false;
  // 192.88.99.0/24, the deprecated 6to4 relay anycast range and the 6a44 relay, is refused here only: the catalog's
  // URL rules also apply to the listings it loads, so one an earlier release saved there stays, hidden, not dropped.
  if (family === 4) return isSafePublicHttpsUrl(`https://${address}/`) && !address.startsWith("192.88.99.");
  // Only native global unicast. Tunnel and translation addresses are unnecessary for verification, and so is the
  // IETF protocol block 2001::/23: it holds no web hosts, and parts of it are not globally reachable.
  const [first, second] = address.split(":", 2).map((word) => Number.parseInt(word || "0", 16)) as [number, number];
  if (first === 0x2001 && second < 0x200) return false;
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && isSafePublicHttpsUrl(`https://[${address}]/`);
}

/**
 * The URL of an origin's dedicated document, or undefined for an origin that can never be checked: one that is not public HTTPS
 * on port 443, has credentials or a hostname ending in a dot, or is an IP literal the check does not connect to.
 */
export function originEndpoint(origin: string): URL | undefined {
  if (!isSafePublicHttpsUrl(origin)) return undefined;
  const endpoint = new URL(ORIGIN_DOCUMENT_PATH, origin);
  // A hostname ending in a dot is the same DNS name, but a server may route it apart from the one without, so the
  // document of either does not vouch for the other.
  if (endpoint.port || endpoint.username || endpoint.password || endpoint.hostname.endsWith(".")) return undefined;
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  return !family || publicAddress({ address: host, family }) ? endpoint : undefined;
}

export async function resolveOriginEndpoint(
  origin: string,
  resolve: (host: string) => Promise<LookupAddress[]>,
) {
  const endpoint = originEndpoint(origin);
  if (!endpoint) return undefined;
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family) return { endpoint, addresses: [{ address: host, family }] };
  // DNS answers are not authenticated: an empty or non-public answer can come from a resolver fault or a
  // split-horizon record, so it fails this check without denying the origin. Nothing is sent to it.
  const addresses = await resolve(host);
  if (!addresses.length || addresses.some((address) => !publicAddress(address))) return null;
  // The addresses the connection may use, in the order tried: families alternate, IPv4 first.
  const ipv4 = addresses.filter((address) => address.family === 4);
  const ipv6 = addresses.filter((address) => address.family === 6);
  const alternating = Array.from({ length: Math.max(ipv4.length, ipv6.length) }, (_, i) => [ipv4[i], ipv6[i]]).flat();
  return {
    endpoint,
    addresses: alternating.filter((address) => address !== undefined).slice(0, MAX_CONNECT_ADDRESSES),
  };
}

/**
 * The recipients a document confirms: none for a well-formed document of another network. A body that is not
 * UTF-8 JSON, or not an object with a CAIP-2 chain id (a decimal one for eip155) as `network` and a `payTo` array of at most 128 addresses, gives
 * undefined: a document the origin got wrong fails the check but denies no recipient it may still name.
 */
export function parseOriginDocument(body: string | Uint8Array): ReadonlySet<string> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { network, payTo } = value as { network?: unknown; payTo?: unknown };
  if (!isChainId(network) || !Array.isArray(payTo) || payTo.length > MAX_RECIPIENTS) return undefined;
  if (!payTo.every((address) => typeof address === "string" && /^0x[0-9a-f]{40}$/i.test(address))) return undefined;
  if (network !== NETWORK) return NO_RECIPIENTS;
  return new Set(payTo.map((address: string) => address.toLowerCase()));
}

function isChainId(value: unknown): value is string {
  return typeof value === "string" && CAIP2.test(value) && (!value.startsWith("eip155:") || EIP155.test(value));
}

async function resolveDns(host: string, signal: AbortSignal): Promise<LookupAddress[]> {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const missingAddress = (error: NodeJS.ErrnoException) => {
    if (error.code === "ENODATA" || error.code === "ENOTFOUND") return [];
    throw error;
  };
  try {
    const [ipv4, ipv6] = await Promise.all([
      resolver.resolve4(host).catch(missingAddress),
      resolver.resolve6(host).catch(missingAddress),
    ]);
    return [
      ...ipv4.map((address) => ({ address, family: 4 })),
      ...ipv6.map((address) => ({ address, family: 6 })),
    ];
  } finally {
    signal.removeEventListener("abort", cancel);
    resolver.cancel();
  }
}

/**
 * A missing result means the check could not complete, or the origin can never be checked (see originEndpoint): only
 * the origin's own answer over TLS denies. An empty set is that denial: a 410 or a JSON document that does not list
 * the recipient at the dedicated path, or, when that path answers 404, a 404, a 410 or such a document at the shared
 * one. Anything else the origin answers, a body that is not JSON included, may be a deploy or a maintenance page, so
 * it fails the check without denying, and the shared document is not read. Both reads share one deadline and the
 * validated addresses, with the fallback trying the address that returned the 404 first.
 */
export async function readOrigin(
  origin: string,
  resolve = resolveDns,
  send: typeof request = request,
): Promise<ReadonlySet<string> | undefined> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const target = await resolveOriginEndpoint(origin, (host) => resolve(host, signal));
  if (signal.aborted || !target) return undefined;
  const dedicated = await readDocument(target.endpoint, target.addresses, signal, send);
  if (!dedicated || dedicated.status === 200) return dedicated?.recipients;
  if (dedicated.status === 410) return DEDICATED_REVOCATION;

  // The address that returned the 404 has already answered over TLS. Try it first so a slow
  // address earlier in the DNS order does not consume the fallback's remaining time again.
  const addresses = [dedicated.address, ...target.addresses.filter((address) => address !== dedicated.address)];
  const shared = await readDocument(new URL(SHARED_ORIGIN_DOCUMENT_PATH, target.endpoint), addresses, signal, send);
  if (!shared || shared.status === 200) return shared?.recipients;
  return NO_RECIPIENTS;
}

type DocumentResult =
  | { status: 200; recipients: ReadonlySet<string> }
  | { status: 404; address: LookupAddress }
  | { status: 410 };

/** One document, or undefined when the read fails. */
function readDocument(
  endpoint: URL,
  addresses: LookupAddress[],
  signal: AbortSignal,
  send: typeof request,
): Promise<DocumentResult | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  // Each attempt connects only to its validated address, while TLS is checked for the URL's hostname. Node's own
  // family autoselection is off: it closes an attempt when it starts the next. node:https does not follow redirects.
  // No credentials or payment data are sent. The request carries the facilitator's user agent, as its RPC calls do:
  // hosts behind a firewall often refuse requests without one.
  const options = (address: LookupAddress): RequestOptions & Pick<TcpSocketConnectOpts, "autoSelectFamily"> => ({
    agent: false,
    rejectUnauthorized: true,
    signal,
    autoSelectFamily: false,
    lookup: (_host, { all }, callback) =>
      all ? callback(null, [address]) : callback(null, address.address, address.family),
    headers: { accept: "application/json", "user-agent": USER_AGENT },
  });
  return new Promise((resolve) => {
    const attempts = new Set<ClientRequest>();
    let connected: ClientRequest | undefined;
    let next = 0;
    let delay: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (result?: DocumentResult) => {
      if (done) return;
      done = true;
      clearTimeout(delay);
      signal.removeEventListener("abort", abort);
      resolve(result);
      for (const pending of attempts) pending.destroy();
    };
    const abort = () => finish();
    const answer = (res: IncomingMessage, address: LookupAddress) => {
      if (res.statusCode === 404) return finish({ status: 404, address });
      if (res.statusCode === 410) return finish({ status: 410 });
      if (res.statusCode !== 200) return finish();
      if (!/^application\/json(?:\s*;|$)/i.test(res.headers["content-type"] ?? "")) return finish();
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_DOCUMENT_BYTES) finish();
        else chunks.push(chunk);
      });
      res.on("end", () => {
        const recipients = parseOriginDocument(Buffer.concat(chunks));
        finish(recipients && { status: 200, recipients });
      });
      res.on("error", () => finish());
      res.on("aborted", () => finish());
    };
    const attempt = () => {
      clearTimeout(delay);
      const address = addresses[next++];
      if (done || !address) {
        if (!done && !attempts.size) finish();
        return;
      }
      delay = setTimeout(attempt, CONNECT_ATTEMPT_MS);
      let req: ClientRequest;
      try {
        req = send(endpoint, options(address), (res) => answer(res, address));
      } catch {
        attempt();
        return;
      }
      attempts.add(req);
      // The first address that accepts the connection gives the outcome, a TLS failure there included; the other
      // attempts end.
      req.once("socket", (socket) => socket.once("connect", () => {
        if (connected) return;
        connected = req;
        clearTimeout(delay);
        for (const other of attempts) if (other !== req) other.destroy();
      }));
      // A request can also close with neither an answer nor an error: node:http closes the socket of a 101 that
      // switches protocols. An attempt that fails before it connects starts the next soon after.
      const failed = () => {
        if (!attempts.delete(req) || done) return;
        if (req === connected) finish();
        else if (!connected) {
          clearTimeout(delay);
          if (next < addresses.length) delay = setTimeout(attempt, MIN_CONNECT_GAP_MS);
          else if (!attempts.size) finish();
        }
      };
      req.on("error", failed);
      req.on("close", failed);
      req.end();
    };
    // Whatever the attempts do, the deadline ends the check.
    signal.addEventListener("abort", abort, { once: true });
    attempt();
  });
}

type CheckResult = ReadonlySet<string> | undefined;
type Proof = { addresses: CheckResult; expiresAt: number; refreshAt: number; readAt: number; refreshFailed?: boolean };
// A read, or a check waiting for a slot, with the recipients of the checks that wait on it; a waiting check keeps
// its own recipient as payTo, for the read it starts.
type Read = { promise: Promise<CheckResult>; asked: Set<string> };
// A read in flight, and whether a background check started it: each kind has its own slots.
type InFlightRead = Read & { background: boolean };
type WaitingCheck = Read & { resolve: (value: CheckResult) => void; timer: NodeJS.Timeout; payTo?: string };

export class OriginVerifier {
  // New listings and background checks have their own slots, so neither can hold the other's. Even when every origin
  // takes its full two seconds and a pass comes every three, eleven of the twelve background slots refresh 7,700
  // proofs, each read once since a failed refresh joins the retries, in the 35 minutes before expiry: more than the
  // 7,000 origins of a full catalog and its waiting routes. The twelfth serves retries.
  static readonly admissionSlots = 8;
  static readonly backgroundSlots = 12;
  static readonly concurrency = OriginVerifier.admissionSlots + OriginVerifier.backgroundSlots;
  private readonly positive = new Map<string, Proof>();
  private readonly negative = new Map<string, Proof>();
  private readonly inFlight = new Map<string, InFlightRead>();
  private retained: (origin: string) => boolean = () => false;
  private counts = { lateRefreshes: 0, admissionsRefused: 0 };
  private readonly queued = new Map<string, WaitingCheck>();
  private readonly listeners = new Set<(origin: string, recipients: ReadonlySet<string>) => void>();

  constructor(
    private readonly now = () => performance.now(),
    private readonly read = readOrigin,
  ) {}

  confirms(origin: string, payTo: string): boolean {
    const proof = this.positive.get(origin);
    return !!proof && proof.expiresAt > this.now() && proof.addresses?.has(payTo.toLowerCase()) === true;
  }

  needsRefresh(origin: string): boolean {
    return !this.inFlight.has(origin) && !this.queued.has(origin) && (this.proof(origin)?.refreshAt ?? 0) <= this.now();
  }

  /**
   * When the proof due for its scheduled refresh expires. An origin without a proof, or whose refresh failed, has
   * none: the background checks retry those in turn, so failing origins cannot hold the slots of proofs due for
   * their refresh, and a failed refresh keeps its proof until it expires.
   */
  refreshExpiry(origin: string): number | undefined {
    const proof = this.positive.get(origin);
    return proof?.refreshFailed ? undefined : proof?.expiresAt;
  }

  /** Calls `listener` with each answer an origin gives, once per read and as it comes, whoever waits for it. */
  onAnswer(listener: (origin: string, recipients: ReadonlySet<string>) => void) {
    this.listeners.add(listener);
  }

  get elapsedTime(): number {
    return this.now();
  }

  get refreshSlots(): number {
    return OriginVerifier.backgroundSlots - this.running(true);
  }

  /**
   * When the cache of confirmations is full, an origin for which `retain` is false is dropped before one for which it
   * is true, so origins checked for listings that never took a place cannot push out those of listed routes.
   */
  retainOrigins(retain: (origin: string) => boolean) {
    this.retained = retain;
  }

  /**
   * Cache and slot use, and since the last call: confirmations that expired before their refresh brought a new answer
   * (the background checks fell behind), and new listings refused because no check slot freed up in time.
   */
  stats() {
    const counts = this.counts;
    this.counts = { lateRefreshes: 0, admissionsRefused: 0 };
    return {
      cachedOrigins: this.positive.size, failedOrigins: this.negative.size,
      admissionChecks: this.running(false), backgroundChecks: this.running(true), queuedChecks: this.queued.size, ...counts,
    };
  }

  private running(background: boolean) {
    let n = 0;
    for (const read of this.inFlight.values()) if (read.background === background) n++;
    return n;
  }

  /**
   * The recipients the origin confirms, from the cache while its answer is valid. An answer that does not list
   * `payTo` is read again, at most once per NEGATIVE_TTL_MS, so a recipient the origin has just added is not
   * refused until the next refresh. A 410 at the dedicated path revokes the cached proof. Other answers on this
   * read only add recipients, prioritizing those the checks are waiting for, up to twice the document's limit.
   */
  async check(origin: string, refresh = false, payTo?: string): Promise<ReadonlySet<string> | undefined> {
    const now = this.now();
    const existing = this.proof(origin);
    const reread = !!existing?.addresses?.size && payTo !== undefined && !existing.addresses.has(payTo.toLowerCase())
      && existing.readAt + NEGATIVE_TTL_MS <= now;
    if (existing && !reread && (refresh ? existing.refreshAt : existing.expiresAt) > now) return existing.addresses;
    const pending = this.inFlight.get(origin) ?? this.queued.get(origin);
    if (pending) {
      if (payTo !== undefined) pending.asked.add(payTo.toLowerCase());
      return pending.promise;
    }
    // Only a failed read puts the retry past the expiry. Until that retry, a check of the expired confirmation fails
    // without reading the host, as the background checks wait for it, and without using the expired answer.
    if (existing && existing.expiresAt <= now && existing.refreshAt > now) return undefined;
    if (this.running(refresh) >= (refresh ? OriginVerifier.backgroundSlots : OriginVerifier.admissionSlots)) {
      return refresh ? undefined : this.queueAdmission(origin, payTo);
    }
    const asked = new Set(payTo === undefined ? [] : [payTo.toLowerCase()]);
    const read = Promise.resolve().then(() => this.read(origin)).catch(() => undefined).then((addresses) => {
      const at = this.now();
      // An answer applies to the confirmation only while it is still cached; one that expired or was pushed out
      // meanwhile makes this a first read.
      const live = existing?.addresses?.size && existing.expiresAt > at && this.positive.get(origin) === existing
        ? existing
        : undefined;
      // A read for one more recipient adds what its answer lists, for every check waiting on it, and leaves the rest of
      // the cached answer, and its refresh time, as they were: whoever pays for a listing on a host must not choose
      // when an omission applies to the host's other listings. A 410 at the dedicated path is the host revoking every
      // recipient on purpose, not a document in flux, so it applies at once.
      if (live && reread && addresses !== DEDICATED_REVOCATION) {
        live.readAt = at;
        if (!addresses) {
          // The host failed, so its next read waits as after a failed refresh, whether its refresh failed before or
          // falls due sooner. Only the host's own failure moves the refresh: a payer still cannot delay a denial.
          live.refreshAt = Math.max(live.refreshAt, at + NEGATIVE_TTL_MS);
          return undefined;
        }
        const cached = live.addresses!;
        // The recipients the checks waiting on this read are for come first, should the room run short.
        const fresh = [...new Set([...asked, ...addresses])]
          .filter((address) => addresses.has(address) && !cached.has(address))
          .slice(0, Math.max(0, MAX_CACHED_RECIPIENTS - cached.size));
        if (fresh.length) live.addresses = new Set([...cached, ...fresh]);
        return live.addresses;
      }
      // A confirmation that expired before this answer came was not refreshed in time, unless its host failed.
      if (addresses !== undefined && existing?.addresses?.size && !existing.refreshFailed && existing.expiresAt <= at &&
          this.positive.get(origin) === existing) this.counts.lateRefreshes++;
      if (addresses === undefined && live) {
        live.refreshAt = at + NEGATIVE_TTL_MS;
        live.readAt = at;
        live.refreshFailed = true;
        return undefined;
      }
      this.positive.delete(origin);
      this.negative.delete(origin);
      const ttl = addresses?.size ? PROOF_TTL_MS : NEGATIVE_TTL_MS;
      const target = addresses?.size ? this.positive : this.negative;
      const limit = addresses?.size ? MAX_CACHED_ORIGINS : MAX_NEGATIVE_ORIGINS;
      target.set(origin, { addresses, expiresAt: at + ttl, refreshAt: at + ttl - (addresses?.size ? REFRESH_MARGIN_MS : 0), readAt: at });
      if (target.size > limit) target.delete(this.evictable(target, origin));
      return addresses;
    }).then((answer) => {
      if (answer) for (const listener of this.listeners) listener(origin, answer);
      return answer;
    }).finally(() => {
      this.inFlight.delete(origin);
      this.startQueuedAdmissions();
    });
    this.inFlight.set(origin, { promise: read, asked, background: refresh });
    return read;
  }

  /**
   * The cached origin to drop: the least recently read that no listing or waiting route names, or else the least
   * recently read, never the one just added. Failures and denials are dropped oldest first.
   */
  private evictable(cache: Map<string, Proof>, added: string): string {
    let oldest: string | undefined;
    for (const origin of cache.keys()) {
      if (origin === added) continue;
      oldest ??= origin;
      if (cache !== this.positive || !this.retained(origin)) return origin;
    }
    return oldest ?? added;
  }

  private queueAdmission(origin: string, payTo?: string): Promise<CheckResult> | undefined {
    if (this.queued.size >= OriginVerifier.admissionSlots) {
      this.counts.admissionsRefused++;
      return undefined;
    }
    let resolve!: WaitingCheck["resolve"];
    const promise = new Promise<CheckResult>((finish) => { resolve = finish; });
    const timer = setTimeout(() => {
      this.queued.delete(origin);
      this.counts.admissionsRefused++;
      resolve(undefined);
    }, ADMISSION_QUEUE_TIMEOUT_MS);
    this.queued.set(origin, { promise, resolve, timer, payTo, asked: new Set() });
    return promise;
  }

  private startQueuedAdmissions() {
    for (const [origin, waiting] of this.queued) {
      if (this.running(false) >= OriginVerifier.admissionSlots) return;
      this.queued.delete(origin);
      clearTimeout(waiting.timer);
      void this.check(origin, false, waiting.payTo).then(waiting.resolve, () => waiting.resolve(undefined));
      // The read that check started, if it needed one, is for every check that waited with it.
      for (const address of waiting.asked) this.inFlight.get(origin)?.asked.add(address);
    }
  }

  private proof(origin: string) {
    return this.positive.get(origin) ?? this.negative.get(origin);
  }
}
