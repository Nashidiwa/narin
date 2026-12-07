import dnsPromises from "node:dns/promises";
import type { LookupAddress, LookupAllOptions, LookupOneOptions } from "node:dns";
import http from "node:http";
import type { IncomingMessage, RequestOptions } from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { SecurityError, ValidationError } from "./errors.ts";
import type {
  SafeEgressClient,
  SsrfEgressPolicy,
  SsrfHttpRequestOptions,
  SsrfResponseStream
} from "./ports.ts";

export type SsrfLookupRecord = {
  readonly address: string;
  readonly family: 4 | 6;
};

export type SsrfDnsLookupFn = (hostname: string) => Promise<readonly SsrfLookupRecord[]>;

export type SsrfRequestTransportFn = (
  protocol: "http:" | "https:",
  options: RequestOptions & { readonly servername?: string; readonly autoSelectFamily?: boolean },
  callback: (res: IncomingMessage) => void
) => http.ClientRequest;

export type SafeEgressClientDeps = {
  readonly lookup?: SsrfDnsLookupFn;
  readonly request?: SsrfRequestTransportFn;
  readonly daemonHttpHost?: string | (() => string);
  readonly daemonHttpPort?: number | (() => number);
};

type IpClassification =
  | "public"
  | "loopback"
  | "private_lan"
  | "imds_link_local"
  | "blocked_special";

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const IPV4_OCTET_RE = /^(0|[1-9]\d{0,2})$/;
const HEX_HEXTET_RE = /^[0-9a-fA-F]{1,4}$/;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "host",
  "x-subscription-token",
  "x-auth-token",
  "api-key"
]);

type CidrV4 = readonly [network: number, prefix: number];
type CidrV6 = readonly [network: bigint, prefix: number];

function ipv4FromOctets(a: number, b: number, c: number, d: number): number {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

const IMDS_V4_CIDR: CidrV4 = [ipv4FromOctets(169, 254, 0, 0), 16];
const LOOPBACK_V4_CIDR: CidrV4 = [ipv4FromOctets(127, 0, 0, 0), 8];
const PRIVATE_LAN_V4_CIDRS: readonly CidrV4[] = [
  [ipv4FromOctets(10, 0, 0, 0), 8],
  [ipv4FromOctets(172, 16, 0, 0), 12],
  [ipv4FromOctets(192, 168, 0, 0), 16]
];
const ALWAYS_BLOCKED_V4_CIDRS: readonly CidrV4[] = [
  [ipv4FromOctets(0, 0, 0, 0), 8],
  [ipv4FromOctets(100, 64, 0, 0), 10],
  [ipv4FromOctets(192, 0, 0, 0), 24],
  [ipv4FromOctets(192, 0, 2, 0), 24],
  [ipv4FromOctets(198, 18, 0, 0), 15],
  [ipv4FromOctets(198, 51, 100, 0), 24],
  [ipv4FromOctets(203, 0, 113, 0), 24],
  [ipv4FromOctets(224, 0, 0, 0), 4],
  [ipv4FromOctets(240, 0, 0, 0), 4]
];

function ipv6FromHextets(
  h0: number,
  h1: number,
  h2: number,
  h3: number,
  h4: number,
  h5: number,
  h6: number,
  h7: number
): bigint {
  return (
    (BigInt(h0) << 112n) |
    (BigInt(h1) << 96n) |
    (BigInt(h2) << 80n) |
    (BigInt(h3) << 64n) |
    (BigInt(h4) << 48n) |
    (BigInt(h5) << 32n) |
    (BigInt(h6) << 16n) |
    BigInt(h7)
  );
}

const V6_UNSPECIFIED: CidrV6 = [0n, 128];
const V6_LOOPBACK: CidrV6 = [1n, 128];
const V6_IPV4_MAPPED: CidrV6 = [ipv6FromHextets(0, 0, 0, 0, 0, 0xffff, 0, 0), 96];
const V6_IPV4_TRANSLATED: CidrV6 = [ipv6FromHextets(0, 0, 0, 0, 0xffff, 0, 0, 0), 96];
const V6_IPV4_COMPAT: CidrV6 = [0n, 96];
const V6_AWS_IMDS: CidrV6 = [ipv6FromHextets(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254), 128];
const V6_ULA: CidrV6 = [ipv6FromHextets(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7];

const ALWAYS_BLOCKED_V6_CIDRS: readonly CidrV6[] = [
  V6_UNSPECIFIED,
  V6_IPV4_COMPAT,
  V6_IPV4_TRANSLATED,
  [ipv6FromHextets(0x0064, 0xff9b, 0, 0, 0, 0, 0, 0), 96],
  [ipv6FromHextets(0x0064, 0xff9b, 0x0001, 0, 0, 0, 0, 0), 48],
  [ipv6FromHextets(0x0100, 0, 0, 0, 0, 0, 0, 0), 64],
  [ipv6FromHextets(0x2001, 0, 0, 0, 0, 0, 0, 0), 32],
  [ipv6FromHextets(0x2001, 0x0002, 0, 0, 0, 0, 0, 0), 48],
  [ipv6FromHextets(0x2001, 0x0db8, 0, 0, 0, 0, 0, 0), 32],
  [ipv6FromHextets(0x2002, 0, 0, 0, 0, 0, 0, 0), 16],
  [ipv6FromHextets(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10],
  [ipv6FromHextets(0xfec0, 0, 0, 0, 0, 0, 0, 0), 10],
  [ipv6FromHextets(0xff00, 0, 0, 0, 0, 0, 0, 0), 8]
];

export function stripHostBracketsAndExtractZone(rawHost: string): {
  readonly host: string;
  readonly hasZoneId: boolean;
} {
  let inner = rawHost.trim();
  if (inner.startsWith("[") && inner.endsWith("]")) {
    inner = inner.slice(1, -1);
  }
  const zoneIdx = inner.indexOf("%");
  if (zoneIdx !== -1) {
    return {
      host: inner.slice(0, zoneIdx),
      hasZoneId: true
    };
  }
  return {
    host: inner,
    hasZoneId: false
  };
}

export function parseIpv4ToUint32(rawIp: string): number | null {
  const parts = rawIp.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return ipv4FromOctets(octets[0]!, octets[1]!, octets[2]!, octets[3]!);
}

function parseIpv6SegmentList(segment: string): number[] | null {
  if (segment.length === 0) {
    return [];
  }
  const parts = segment.split(":");
  const hextets: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.includes(".")) {
      if (i !== parts.length - 1) {
        return null;
      }
      const embeddedV4 = parseIpv4ToUint32(part);
      if (embeddedV4 === null) {
        return null;
      }
      hextets.push((embeddedV4 >>> 16) & 0xffff, embeddedV4 & 0xffff);
      continue;
    }
    if (!HEX_HEXTET_RE.test(part)) {
      return null;
    }
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

export function parseIpv6ToBigInt(rawIp: string): bigint | null {
  const { host, hasZoneId } = stripHostBracketsAndExtractZone(rawIp);
  if (hasZoneId || host.length === 0) {
    return null;
  }
  const firstDoubleColon = host.indexOf("::");
  let hextets: number[];
  if (firstDoubleColon !== -1) {
    if (host.indexOf("::", firstDoubleColon + 2) !== -1) {
      return null;
    }
    const leftRaw = host.slice(0, firstDoubleColon);
    const rightRaw = host.slice(firstDoubleColon + 2);
    const left = parseIpv6SegmentList(leftRaw);
    const right = parseIpv6SegmentList(rightRaw);
    if (left === null || right === null) {
      return null;
    }
    const zeroCount = 8 - (left.length + right.length);
    if (zeroCount < 1) {
      return null;
    }
    hextets = [...left, ...new Array<number>(zeroCount).fill(0), ...right];
  } else {
    const full = parseIpv6SegmentList(host);
    if (full === null || full.length !== 8) {
      return null;
    }
    hextets = full;
  }

  let result = 0n;
  for (const h of hextets) {
    result = (result << 16n) | BigInt(h);
  }
  return result;
}

function isIpv4InCidr(ipVal: number, cidr: CidrV4): boolean {
  const [network, prefix] = cidr;
  const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
  return (ipVal & mask) === (network & mask);
}

function isIpv6InCidr(ipVal: bigint, cidr: CidrV6): boolean {
  const [network, prefix] = cidr;
  const shift = BigInt(128 - prefix);
  return (ipVal >> shift) === (network >> shift);
}

function classifyIpv4Uint32(ipVal: number): IpClassification {
  if (isIpv4InCidr(ipVal, IMDS_V4_CIDR)) {
    return "imds_link_local";
  }
  if (isIpv4InCidr(ipVal, LOOPBACK_V4_CIDR)) {
    return "loopback";
  }
  for (const cidr of PRIVATE_LAN_V4_CIDRS) {
    if (isIpv4InCidr(ipVal, cidr)) {
      return "private_lan";
    }
  }
  for (const cidr of ALWAYS_BLOCKED_V4_CIDRS) {
    if (isIpv4InCidr(ipVal, cidr)) {
      return "blocked_special";
    }
  }
  return "public";
}

function classifyIpv6BigInt(ipVal: bigint): IpClassification {
  if (isIpv6InCidr(ipVal, V6_IPV4_MAPPED)) {
    const embeddedV4 = Number(ipVal & 0xffff_ffffn);
    return classifyIpv4Uint32(embeddedV4);
  }
  if (isIpv6InCidr(ipVal, V6_LOOPBACK)) {
    return "loopback";
  }
  if (isIpv6InCidr(ipVal, V6_AWS_IMDS)) {
    return "imds_link_local";
  }
  for (const cidr of ALWAYS_BLOCKED_V6_CIDRS) {
    if (isIpv6InCidr(ipVal, cidr)) {
      return "blocked_special";
    }
  }
  if (isIpv6InCidr(ipVal, V6_ULA)) {
    return "private_lan";
  }
  return "public";
}

function classifyIpOrThrow(rawIp: string): {
  readonly canonicalIp: string;
  readonly family: 4 | 6;
  readonly classification: IpClassification;
} {
  const { host, hasZoneId } = stripHostBracketsAndExtractZone(rawIp);
  if (hasZoneId) {
    throw new SecurityError(`SSRF blocked: zone-scoped IP address "${rawIp}" is forbidden`);
  }
  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) {
    return {
      canonicalIp: host,
      family: 4,
      classification: classifyIpv4Uint32(v4)
    };
  }
  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    return {
      canonicalIp: host,
      family: 6,
      classification: classifyIpv6BigInt(v6)
    };
  }
  throw new SecurityError(`SSRF blocked: invalid IP address "${rawIp}"`);
}

function isHostAllowlisted(hostname: string, port: number, allowlistedHosts: readonly string[] | undefined): boolean {
  if (!allowlistedHosts || allowlistedHosts.length === 0) {
    return false;
  }
  const normalizedHost = stripHostBracketsAndExtractZone(hostname).host.toLowerCase();
  const hostWithPort = normalizedHost.includes(":") ? `[${normalizedHost}]:${port}` : `${normalizedHost}:${port}`;
  for (const entry of allowlistedHosts) {
    const trimmed = entry.trim().toLowerCase();
    if (trimmed.length === 0) {
      continue;
    }
    const { host: entryHost } = stripHostBracketsAndExtractZone(trimmed);
    if (entryHost === normalizedHost || trimmed === hostWithPort) {
      return true;
    }
  }
  return false;
}

function isDaemonSelfTarget(
  targetHostname: string,
  targetPort: number,
  resolvedIp: string,
  classification: IpClassification,
  daemonHttpHost: string | undefined,
  daemonHttpPort: number | undefined
): boolean {
  if (daemonHttpPort === undefined || targetPort !== daemonHttpPort) {
    return false;
  }
  if (classification === "loopback") {
    return true;
  }
  const normalizedDaemonHost = stripHostBracketsAndExtractZone(daemonHttpHost ?? "127.0.0.1").host.toLowerCase();
  if (normalizedDaemonHost === "0.0.0.0" || normalizedDaemonHost === "::") {
    return true;
  }
  const normalizedTarget = stripHostBracketsAndExtractZone(targetHostname).host.toLowerCase();
  const normalizedResolved = stripHostBracketsAndExtractZone(resolvedIp).host.toLowerCase();
  return normalizedTarget === normalizedDaemonHost || normalizedResolved === normalizedDaemonHost;
}

export function validateIpForPolicy(params: {
  readonly rawIp: string;
  readonly targetHostname: string;
  readonly targetPort: number;
  readonly protocol: "http:" | "https:";
  readonly policy: SsrfEgressPolicy;
  readonly allowlistedHosts?: readonly string[];
  readonly daemonHttpHost?: string;
  readonly daemonHttpPort?: number;
}): SsrfLookupRecord {
  const { canonicalIp, family, classification } = classifyIpOrThrow(params.rawIp);

  if (classification === "imds_link_local") {
    throw new SecurityError(`SSRF blocked: IMDS/link-local address "${params.rawIp}" is unconditionally forbidden`);
  }
  if (classification === "blocked_special") {
    throw new SecurityError(`SSRF blocked: special/reserved CIDR address "${params.rawIp}" is forbidden`);
  }
  if (
    isDaemonSelfTarget(
      params.targetHostname,
      params.targetPort,
      canonicalIp,
      classification,
      params.daemonHttpHost,
      params.daemonHttpPort
    )
  ) {
    throw new SecurityError(`SSRF blocked: egress to daemon HTTP port ${params.daemonHttpPort} is forbidden`);
  }

  if (classification === "loopback") {
    if (params.policy === "public_https") {
      throw new SecurityError(`SSRF blocked: loopback address "${params.rawIp}" forbidden under public_https policy`);
    }
    if (!isHostAllowlisted(params.targetHostname, params.targetPort, params.allowlistedHosts)) {
      throw new SecurityError(`SSRF blocked: loopback host "${params.targetHostname}" is not in allowlistedHosts`);
    }
    return { address: canonicalIp, family };
  }

  if (classification === "private_lan") {
    if (params.policy !== "private_lan_allowlisted") {
      throw new SecurityError(`SSRF blocked: private LAN address "${params.rawIp}" forbidden under ${params.policy} policy`);
    }
    if (!isHostAllowlisted(params.targetHostname, params.targetPort, params.allowlistedHosts)) {
      throw new SecurityError(`SSRF blocked: private LAN host "${params.targetHostname}" is not in allowlistedHosts`);
    }
    return { address: canonicalIp, family };
  }

  if (params.protocol !== "https:") {
    throw new SecurityError(`SSRF blocked: plain HTTP is forbidden for non-local address "${params.rawIp}"`);
  }
  return { address: canonicalIp, family };
}

/**
 * Builds a Node.js custom lookup function pinned to pre-validated IP records,
 * supporting both options.all === true and options.all !== true callback signatures.
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedRecords: readonly SsrfLookupRecord[]
): NonNullable<RequestOptions["lookup"]> {
  if (pinnedRecords.length === 0) {
    throw new SecurityError("SSRF blocked: cannot build pinned lookup without resolved addresses");
  }
  const normalizedExpected = stripHostBracketsAndExtractZone(expectedHostname).host.toLowerCase();

  const pinnedLookup = (
    hostname: string,
    options: LookupOneOptions | LookupAllOptions | number | undefined,
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
  ): void => {
    const normalizedRequested = stripHostBracketsAndExtractZone(hostname).host.toLowerCase();
    if (normalizedRequested !== normalizedExpected) {
      callback(new SecurityError(`SSRF blocked: pinned lookup host mismatch "${hostname}"`), "");
      return;
    }

    const optsObj = typeof options === "object" && options !== null ? options : undefined;
    const requestedAll = optsObj?.all === true;
    const requestedFamily = typeof options === "number" ? options : optsObj?.family;

    const filtered =
      requestedFamily === 4 || requestedFamily === 6
        ? pinnedRecords.filter((rec) => rec.family === requestedFamily)
        : pinnedRecords;

    if (requestedAll) {
      if (filtered.length === 0) {
        callback(new SecurityError(`SSRF blocked: no pinned record for family ${String(requestedFamily)}`), []);
        return;
      }
      callback(
        null,
        filtered.map((rec) => ({ address: rec.address, family: rec.family }))
      );
      return;
    }

    const chosen = filtered[0];
    if (!chosen) {
      callback(new SecurityError(`SSRF blocked: no pinned record for family ${String(requestedFamily)}`), "");
      return;
    }
    callback(null, chosen.address, chosen.family);
  };

  return pinnedLookup as unknown as NonNullable<RequestOptions["lookup"]>;
}

async function defaultDnsLookup(hostname: string): Promise<readonly SsrfLookupRecord[]> {
  const records = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
  return records.map((rec) => ({
    address: rec.address,
    family: rec.family === 6 ? 6 : 4
  }));
}

const defaultRequestTransport: SsrfRequestTransportFn = (protocol, options, callback) => {
  return protocol === "https:" ? https.request(options, callback) : http.request(options, callback);
};

function parseAndValidateUrlBase(rawUrl: string, policy: SsrfEgressPolicy): {
  readonly url: URL;
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
} {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (err) {
    throw new ValidationError(`Invalid URL "${rawUrl}"`, { cause: err });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new SecurityError(`SSRF blocked: unsupported protocol "${url.protocol}"`);
  }
  if (policy === "public_https" && url.protocol !== "https:") {
    throw new SecurityError(`SSRF blocked: protocol "${url.protocol}" forbidden under public_https policy`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new SecurityError("SSRF blocked: embedded URL credentials are forbidden");
  }
  const { host, hasZoneId } = stripHostBracketsAndExtractZone(url.hostname);
  if (hasZoneId || host.length === 0) {
    throw new SecurityError(`SSRF blocked: invalid or zone-scoped URL hostname "${url.hostname}"`);
  }
  const port = url.port.length > 0 ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(`Invalid URL port "${url.port}"`);
  }
  return {
    url,
    protocol: url.protocol,
    hostname: host,
    port
  };
}

function isIpLiteral(hostname: string): boolean {
  return parseIpv4ToUint32(hostname) !== null || parseIpv6ToBigInt(hostname) !== null;
}

function buildDecompressor(
  encodingHeader: string | string[] | undefined,
  maxDecompressedBytes: number
): {
  readonly stream: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null;
} {
  if (encodingHeader === undefined) {
    return { stream: null };
  }
  const raw = Array.isArray(encodingHeader) ? encodingHeader.join(",") : encodingHeader;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "identity") {
    return { stream: null };
  }
  const zlibOpts: zlib.ZlibOptions = {
    chunkSize: 16 * 1024,
    maxOutputLength: maxDecompressedBytes + 1
  };
  if (normalized === "gzip" || normalized === "x-gzip") {
    return { stream: zlib.createGunzip(zlibOpts) };
  }
  if (normalized === "deflate") {
    return { stream: zlib.createInflate(zlibOpts) };
  }
  if (normalized === "br") {
    return { stream: zlib.createBrotliDecompress({ chunkSize: 16 * 1024, maxOutputLength: maxDecompressedBytes + 1 }) };
  }
  throw new SecurityError(`SSRF blocked: unsupported or chained content-encoding "${normalized}"`);
}

function readBoundedResponseBody(
  res: IncomingMessage,
  maxBodyBytes: number,
  maxDecompressedBytes: number,
  signal: AbortSignal,
  isTimedOut: () => boolean,
  timeoutMs: number
): Promise<{ readonly bodyBuffer: Buffer; readonly truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const buildAbortError = (): Error =>
      isTimedOut()
        ? new SecurityError(`SSRF egress request timed out after ${timeoutMs}ms`, {
            code: "EGRESS_TIMEOUT",
            details: { pre_first_byte: false }
          })
        : signal.reason instanceof Error
          ? signal.reason
          : new SecurityError("SSRF egress request aborted", {
              code: "EGRESS_STREAM_ABORTED",
              details: { pre_first_byte: false }
            });

    if (signal.aborted) {
      res.on("error", () => {});
      res.destroy();
      reject(buildAbortError());
      return;
    }

    let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null;
    try {
      decompressor = buildDecompressor(res.headers["content-encoding"], maxDecompressedBytes).stream;
    } catch (err) {
      res.on("error", () => {});
      res.destroy();
      reject(err);
      return;
    }

    let settled = false;
    let rawBytes = 0;
    let rawTruncated = false;
    let outBytes = 0;
    let outTruncated = false;
    const outChunks: Buffer[] = [];

    const onSignalAbort = (): void => {
      finish(buildAbortError());
    };
    signal.addEventListener("abort", onSignalAbort, { once: true });

    const attachNoopErrorHandlers = (): void => {
      res.on("error", () => {});
      decompressor?.on("error", () => {});
    };

    const finish = (err?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onSignalAbort);
      res.removeAllListeners();
      if (decompressor) {
        decompressor.removeAllListeners();
      }
      attachNoopErrorHandlers();
      if (err !== undefined) {
        res.destroy();
        decompressor?.destroy();
        reject(err);
        return;
      }
      resolve({
        bodyBuffer: Buffer.concat(outChunks),
        truncated: rawTruncated || outTruncated
      });
    };

    if (!decompressor) {
      const cap = Math.min(maxBodyBytes, maxDecompressedBytes);
      res.on("data", (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        if (rawBytes + buf.length > cap) {
          const remaining = cap - rawBytes;
          if (remaining > 0) {
            outChunks.push(buf.subarray(0, remaining));
            rawBytes += remaining;
          }
          rawTruncated = true;
          finish();
          res.destroy();
          return;
        }
        outChunks.push(buf);
        rawBytes += buf.length;
      });
      res.on("end", () => {
        finish();
      });
      res.on("error", (err) => {
        if (rawTruncated) {
          finish();
        } else {
          finish(err);
        }
      });
      res.on("aborted", () => {
        if (!settled) {
          finish(
            isTimedOut()
              ? new SecurityError(`SSRF egress request timed out after ${timeoutMs}ms`, {
                  code: "EGRESS_TIMEOUT",
                  details: { pre_first_byte: false }
                })
              : new SecurityError("HTTP response aborted prematurely", {
                  code: "EGRESS_STREAM_ABORTED",
                  details: { pre_first_byte: false }
                })
          );
        }
      });
      res.on("close", () => {
        if (!settled && !res.complete && !rawTruncated) {
          finish(
            new SecurityError("HTTP response closed prematurely", {
              code: "EGRESS_STREAM_ABORTED",
              details: { pre_first_byte: false }
            })
          );
        }
      });
      return;
    }

    const decoder = decompressor;
    decoder.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      if (outBytes + chunk.length > maxDecompressedBytes) {
        const remaining = maxDecompressedBytes - outBytes;
        if (remaining > 0) {
          outChunks.push(chunk.subarray(0, remaining));
          outBytes += remaining;
        }
        outTruncated = true;
        finish();
        res.destroy();
        decoder.destroy();
        return;
      }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });

    decoder.on("end", () => {
      finish();
    });

    decoder.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        outTruncated = true;
      }
      if (rawTruncated || outTruncated) {
        finish();
        res.destroy();
        decoder.destroy();
      } else {
        finish(new SecurityError(`Failed to decompress HTTP response: ${err.message}`, { cause: err }));
      }
    });

    decoder.on("drain", () => {
      if (!settled && !rawTruncated && !outTruncated) {
        res.resume();
      }
    });

    res.on("data", (chunk: Buffer | string) => {
      if (settled || rawTruncated || outTruncated) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (rawBytes + buf.length > maxBodyBytes) {
        const remaining = maxBodyBytes - rawBytes;
        if (remaining > 0) {
          decoder.write(buf.subarray(0, remaining));
          rawBytes += remaining;
        }
        rawTruncated = true;
        res.destroy();
        decoder.end();
        return;
      }
      rawBytes += buf.length;
      if (!decoder.write(buf)) {
        res.pause();
      }
    });

    res.on("end", () => {
      if (!settled && !rawTruncated && !outTruncated) {
        decoder.end();
      }
    });

    res.on("error", (err) => {
      if (rawTruncated || outTruncated) {
        finish();
      } else {
        finish(err);
      }
    });

    res.on("aborted", () => {
      if (!settled) {
        finish(
          isTimedOut()
            ? new SecurityError(`SSRF egress request timed out after ${timeoutMs}ms`, {
                code: "EGRESS_TIMEOUT",
                details: { pre_first_byte: false }
              })
            : new SecurityError("HTTP response aborted prematurely", {
                code: "EGRESS_STREAM_ABORTED",
                details: { pre_first_byte: false }
              })
        );
      }
    });

    res.on("close", () => {
      if (!settled && !res.complete && !rawTruncated && !outTruncated) {
        finish(
          new SecurityError("HTTP response closed prematurely", {
            code: "EGRESS_STREAM_ABORTED",
            details: { pre_first_byte: false }
          })
        );
      }
    });
  });
}

function sanitizeRedirectHeaders(
  headers: Record<string, string> | undefined,
  prevOrigin: string,
  nextOrigin: string
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  if (prevOrigin === nextOrigin) {
    return { ...headers };
  }
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) {
      filtered[k] = v;
    }
  }
  return filtered;
}

function racePromiseWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  toAbortError: () => Error
): Promise<T> {
  // Attach a no-op handler so late rejection after abort never triggers unhandledRejection.
  promise.catch(() => {});
  if (signal.aborted) {
    return Promise.reject(toAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(toAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Creates an SSRF-hardened SafeEgressClient using IP-pinned node:http / node:https requests,
 * canonical IPv4/IPv6 CIDR validation, manual redirect verification, and bounded decompression.
 */
export function createSafeEgressClient(deps: SafeEgressClientDeps = {}): SafeEgressClient {
  const lookupFn = deps.lookup ?? defaultDnsLookup;
  const requestFn = deps.request ?? defaultRequestTransport;
  const resolveDaemonHost = (): string | undefined =>
    typeof deps.daemonHttpHost === "function" ? deps.daemonHttpHost() : deps.daemonHttpHost;
  const resolveDaemonPort = (): number | undefined =>
    typeof deps.daemonHttpPort === "function" ? deps.daemonHttpPort() : deps.daemonHttpPort;

  return {
    async fetchSafe(opts: SsrfHttpRequestOptions): Promise<SsrfResponseStream> {
      if (!Number.isInteger(opts.maxRedirects) || opts.maxRedirects < 0) {
        throw new ValidationError(`maxRedirects must be a non-negative integer, got: ${String(opts.maxRedirects)}`);
      }
      if (!Number.isInteger(opts.maxBodyBytes) || opts.maxBodyBytes <= 0) {
        throw new ValidationError(`maxBodyBytes must be a positive integer, got: ${String(opts.maxBodyBytes)}`);
      }
      if (!Number.isInteger(opts.maxDecompressedBytes) || opts.maxDecompressedBytes <= 0) {
        throw new ValidationError(`maxDecompressedBytes must be a positive integer, got: ${String(opts.maxDecompressedBytes)}`);
      }
      if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) {
        throw new ValidationError(`timeoutMs must be a positive integer, got: ${String(opts.timeoutMs)}`);
      }

      const policy: SsrfEgressPolicy = opts.policy ?? "public_https";
      let currentUrlRaw = opts.url;
      let currentMethod: "GET" | "POST" = opts.method;
      let currentHeaders = opts.headers ? { ...opts.headers } : undefined;
      let currentBody = opts.body;
      let redirectsUsed = 0;

      const controller = new AbortController();
      let timedOut = false;
      let requestDispatched = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new SecurityError(`SSRF egress request timed out after ${opts.timeoutMs}ms`, {
            code: "EGRESS_TIMEOUT",
            details: { pre_first_byte: !requestDispatched }
          })
        );
      }, opts.timeoutMs);

      const onExternalAbort = (): void => {
        controller.abort(opts.signal?.reason ?? new Error("Request aborted"));
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          clearTimeout(timer);
          throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Request aborted");
        }
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      try {
        while (true) {
          if (controller.signal.aborted) {
            throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error("Request aborted");
          }

          const parsed = parseAndValidateUrlBase(currentUrlRaw, policy);
          if (opts.allowedPorts !== undefined && !opts.allowedPorts.includes(parsed.port)) {
            throw new SecurityError(
              `SSRF blocked: port ${parsed.port} is not in allowedPorts`
            );
          }
          const effectiveDaemonHost = opts.daemonHttpHost ?? resolveDaemonHost();
          const effectiveDaemonPort = opts.daemonHttpPort ?? resolveDaemonPort();
          let pinnedRecords: SsrfLookupRecord[];

          if (isIpLiteral(parsed.hostname)) {
            const validated = validateIpForPolicy({
              rawIp: parsed.hostname,
              targetHostname: parsed.hostname,
              targetPort: parsed.port,
              protocol: parsed.protocol,
              policy,
              allowlistedHosts: opts.allowlistedHosts,
              daemonHttpHost: effectiveDaemonHost,
              daemonHttpPort: effectiveDaemonPort
            });
            pinnedRecords = [validated];
          } else {
            const resolved = await racePromiseWithAbort(
              lookupFn(parsed.hostname),
              controller.signal,
              () =>
                controller.signal.reason instanceof Error
                  ? controller.signal.reason
                  : new Error("Request aborted")
            );
            if (resolved.length === 0) {
              throw new SecurityError(`SSRF blocked: DNS lookup returned no addresses for "${parsed.hostname}"`);
            }
            pinnedRecords = resolved.map((rec) =>
              validateIpForPolicy({
                rawIp: rec.address,
                targetHostname: parsed.hostname,
                targetPort: parsed.port,
                protocol: parsed.protocol,
                policy,
                allowlistedHosts: opts.allowlistedHosts,
                daemonHttpHost: effectiveDaemonHost,
                daemonHttpPort: effectiveDaemonPort
              })
            );
          }

          const pinnedLookup = createPinnedLookup(parsed.hostname, pinnedRecords);
          const reqOptions: RequestOptions & { readonly servername?: string; readonly autoSelectFamily?: boolean } = {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port,
            path: `${parsed.url.pathname}${parsed.url.search}`,
            method: currentMethod,
            headers: currentHeaders,
            agent: false,
            lookup: pinnedLookup,
            autoSelectFamily: false,
            signal: controller.signal,
            ...(parsed.protocol === "https:" && !isIpLiteral(parsed.hostname) ? { servername: parsed.hostname } : {})
          };

          const response = await new Promise<IncomingMessage>((resolve, reject) => {
            requestDispatched = true;
            const req = requestFn(parsed.protocol, reqOptions, (res) => {
              resolve(res);
            });
            req.on("error", (err) => {
              if (timedOut) {
                reject(
                  new SecurityError(`SSRF egress request timed out after ${opts.timeoutMs}ms`, {
                    code: "EGRESS_TIMEOUT",
                    details: { pre_first_byte: false },
                    cause: err
                  })
                );
              } else {
                reject(err);
              }
            });
            if (currentMethod === "POST" && currentBody !== undefined) {
              req.write(currentBody);
            }
            req.end();
          });

          const status = response.statusCode ?? 0;
          const locationHeader = response.headers.location;
          const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

          if (REDIRECT_STATUS_CODES.has(status) && location !== undefined) {
            response.on("error", () => {});
            response.destroy();
            if (redirectsUsed >= opts.maxRedirects) {
              throw new SecurityError(`SSRF blocked: exceeded maxRedirects (${opts.maxRedirects})`);
            }
            redirectsUsed += 1;
            let nextUrl: URL;
            try {
              nextUrl = new URL(location, parsed.url);
            } catch (err) {
              throw new SecurityError(`SSRF blocked: invalid redirect location "${location}"`, { cause: err });
            }
            if (parsed.protocol === "https:" && nextUrl.protocol === "http:") {
              throw new SecurityError("SSRF blocked: HTTPS-to-HTTP redirect downgrade is forbidden");
            }
            currentHeaders = sanitizeRedirectHeaders(currentHeaders, parsed.url.origin, nextUrl.origin);
            if ((status === 301 || status === 302 || status === 303) && currentMethod === "POST") {
              currentMethod = "GET";
              currentBody = undefined;
              if (currentHeaders) {
                const cleaned: Record<string, string> = {};
                for (const [k, v] of Object.entries(currentHeaders)) {
                  const lower = k.toLowerCase();
                  if (lower !== "content-length" && lower !== "content-type") {
                    cleaned[k] = v;
                  }
                }
                currentHeaders = cleaned;
              }
            }
            currentUrlRaw = nextUrl.toString();
            continue;
          }

          const { bodyBuffer, truncated } = await readBoundedResponseBody(
            response,
            opts.maxBodyBytes,
            opts.maxDecompressedBytes,
            controller.signal,
            () => timedOut,
            opts.timeoutMs
          );

          return {
            finalUrl: parsed.url.toString(),
            status,
            headers: response.headers,
            bodyBuffer,
            truncated
          };
        }
      } finally {
        clearTimeout(timer);
        if (opts.signal) {
          opts.signal.removeEventListener("abort", onExternalAbort);
        }
      }
    }
  };
}
