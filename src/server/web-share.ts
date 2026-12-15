import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { PATHS } from "../../config.ts";
import {
	buildWebShareLanUrl,
	buildWebShareTunnelUrl,
	DEFAULT_NAMED_TUNNEL_PORT,
	type LanAddressCandidate,
	normalizeNamedTunnelPort,
	normalizeNamedTunnelPublicUrl,
	type WebShareNamedTunnelSummary,
	type WebShareSessionInfo,
	type WebShareTunnelMode,
	type WebShareTunnelStatus,
} from "../core/index.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import {
	defaultPhoneTunnelSpawner,
	handleActivePhoneCompanionRequest,
	rankLanAddresses,
	registerNamedTunnelProvider,
	startCloudflareNamedTunnel,
	type PhoneTunnelSpawner,
} from "./phone-upload.ts";

export const WEB_SHARE_TTL_MS = 12 * 60 * 60 * 1000;
export const WEB_SHARE_NAMED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WEB_SHARE_COOKIE = "lh_web_share";

const MIN_COMPRESS_BYTES = 512;
const COMPRESSIBLE_CONTENT_TYPE_RE =
	/(?:^text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|wasm|manifest\+json)|image\/svg\+xml|\+json\b|\+xml\b)/i;
const STATIC_CACHEABLE_ASSET_RE =
	/^\/(?:fonts|icons|katex)\//i;
const STATIC_CACHEABLE_EXT_RE =
	/\.(?:woff2?|ttf|otf|ico|svg|png|webp|jpg|jpeg)$/i;

const upstreamAgent = new http.Agent({
	keepAlive: true,
	keepAliveMsecs: 15_000,
	maxSockets: 32,
	maxFreeSockets: 8,
});

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

interface StoredWebShareConfig {
	tunnelMode: WebShareTunnelMode;
	lowBandwidth: boolean;
	namedTunnelToken: string | null;
	namedTunnelPublicUrl: string | null;
	namedTunnelPort: number;
	persistentPairToken: string | null;
	persistentCookieSecret: string | null;
}

export interface WebShareConfigSummary {
	tunnelMode: WebShareTunnelMode;
	lowBandwidth: boolean;
	namedTunnel: WebShareNamedTunnelSummary;
}

export interface WebShareConfigPatch {
	tunnelMode?: WebShareTunnelMode;
	lowBandwidth?: boolean;
	namedTunnelToken?: string | null;
	clearNamedToken?: boolean;
	namedTunnelPublicUrl?: string | null;
	namedTunnelPort?: number;
	configFilePath?: string;
}

export interface StartWebShareOptions {
	targetPort: number;
	refresh?: boolean;
	tunnel?: boolean;
	tunnelMode?: WebShareTunnelMode;
	lowBandwidth?: boolean;
	configFilePath?: string;
	reconnectDelayMs?: number;
	autoReconnect?: boolean;
	ttlMs?: number;
	desktopApiSecret?: string;
	tunnelSpawner?: PhoneTunnelSpawner;
	interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

interface InternalWebShareSession {
	id: string;
	pairToken: string;
	cookieSecret: string;
	probeToken: string;
	targetPort: number;
	desktopApiSecret: string | null;
	server: http.Server;
	port: number;
	addresses: LanAddressCandidate[];
	recommendedAddress: string | null;
	tunnelEnabled: boolean;
	tunnelMode: WebShareTunnelMode;
	lowBandwidth: boolean;
	configFilePath: string;
	tunnelSpawner: PhoneTunnelSpawner;
	tunnelStatus: WebShareTunnelStatus;
	tunnelUrl: string | null;
	tunnelError: string | null;
	tunnelHandle: { close: () => void } | null;
	tunnelGeneration: number;
	everReady: boolean;
	autoReconnect: boolean;
	reconnectAttempts: number;
	reconnectDelayMs?: number;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	expiresAt: number;
	ttlMs: number;
	lastClientAt: number | null;
	expiryTimer: ReturnType<typeof setTimeout> | null;
	closed: boolean;
}

interface GlobalWebShareState {
	session: InternalWebShareSession | null;
	hooksAttached: boolean;
}

const GLOBAL_KEY = Symbol.for("chronoharness.webShare.v1");

function getGlobalState(): GlobalWebShareState {
	const g = globalThis as typeof globalThis & { [GLOBAL_KEY]?: GlobalWebShareState };
	if (!g[GLOBAL_KEY]) {
		g[GLOBAL_KEY] = { session: null, hooksAttached: false };
	}
	if (!g[GLOBAL_KEY].hooksAttached) {
		g[GLOBAL_KEY].hooksAttached = true;
		registerNamedTunnelProvider(() => {
			const active = getGlobalState().session;
			if (
				active &&
				!active.closed &&
				active.expiresAt > Date.now() &&
				active.tunnelMode === "named" &&
				active.tunnelStatus === "ready" &&
				active.tunnelUrl
			) {
				return { url: active.tunnelUrl };
			}
			return null;
		});
		const cleanup = () => {
			teardownSync();
		};
		process.once("exit", cleanup);
		process.once("SIGINT", cleanup);
		process.once("SIGTERM", cleanup);
	}
	return g[GLOBAL_KEY];
}

function getDefaultConfigFilePath(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "web-share-config.json");
}

function defaultStoredConfig(): StoredWebShareConfig {
	return {
		tunnelMode: "quick",
		lowBandwidth: true,
		namedTunnelToken: null,
		namedTunnelPublicUrl: null,
		namedTunnelPort: DEFAULT_NAMED_TUNNEL_PORT,
		persistentPairToken: null,
		persistentCookieSecret: null,
	};
}

function sanitizeTunnelTokenInput(raw: string): string {
	let token = raw.trim();
	// Strip accidental full CLI snippets copied from the Cloudflare dashboard.
	const tokenFlagMatch = /(?:^|\s)--token\s+(\S+)/i.exec(token);
	if (tokenFlagMatch?.[1]) {
		token = tokenFlagMatch[1];
	} else {
		const serviceMatch = /^(?:cloudflared(?:\.exe)?\s+)?service\s+install\s+(\S+)$/i.exec(token);
		if (serviceMatch?.[1]) {
			token = serviceMatch[1];
		}
	}
	return token.replace(/^['"]|['"]$/g, "").trim();
}

function loadWebShareConfig(configFilePath = getDefaultConfigFilePath()): StoredWebShareConfig {
	const defaults = defaultStoredConfig();
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ configFilePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<StoredWebShareConfig>;
		return {
			tunnelMode: parsed.tunnelMode === "named" ? "named" : "quick",
			lowBandwidth: typeof parsed.lowBandwidth === "boolean" ? parsed.lowBandwidth : true,
			namedTunnelToken:
				typeof parsed.namedTunnelToken === "string" && parsed.namedTunnelToken.trim()
					? parsed.namedTunnelToken.trim()
					: null,
			namedTunnelPublicUrl: normalizeNamedTunnelPublicUrl(parsed.namedTunnelPublicUrl),
			namedTunnelPort: normalizeNamedTunnelPort(parsed.namedTunnelPort),
			persistentPairToken:
				typeof parsed.persistentPairToken === "string" && parsed.persistentPairToken.trim()
					? parsed.persistentPairToken.trim()
					: null,
			persistentCookieSecret:
				typeof parsed.persistentCookieSecret === "string" && parsed.persistentCookieSecret.trim()
					? parsed.persistentCookieSecret.trim()
					: null,
		};
	} catch {
		return defaults;
	}
}

function persistWebShareConfig(config: StoredWebShareConfig, configFilePath = getDefaultConfigFilePath()): void {
	fs.mkdirSync(path.dirname(configFilePath), { recursive: true });
	writeFileAtomicSync(configFilePath, JSON.stringify(config, null, "\t"), {
		mode: 0o600,
		allowInPlaceFallback: true,
	});
	try {
		fs.chmodSync(configFilePath, 0o600);
	} catch {
		// Ignore permission adjust errors on non-POSIX filesystems
	}
}

function toConfigSummary(config: StoredWebShareConfig): WebShareConfigSummary {
	const hasToken = Boolean(config.namedTunnelToken);
	const publicUrl = config.namedTunnelPublicUrl;
	return {
		tunnelMode: config.tunnelMode,
		lowBandwidth: config.lowBandwidth,
		namedTunnel: {
			configured: hasToken && Boolean(publicUrl),
			hasToken,
			publicUrl,
			localPort: config.namedTunnelPort,
		},
	};
}

/** Read sanitized Web Share config (never exposing raw Cloudflare Tunnel tokens). */
export function getWebShareConfigSummary(configFilePath = getDefaultConfigFilePath()): WebShareConfigSummary {
	return toConfigSummary(loadWebShareConfig(configFilePath));
}

/** Persist Web Share preferences & Cloudflare Named Tunnel configuration securely (0o600). */
export function saveWebShareConfig(patch: WebShareConfigPatch): WebShareConfigSummary {
	const configFilePath = patch.configFilePath ?? getDefaultConfigFilePath();
	const current = loadWebShareConfig(configFilePath);

	let nextPublicUrl = current.namedTunnelPublicUrl;
	if (patch.namedTunnelPublicUrl !== undefined) {
		if (patch.namedTunnelPublicUrl === null || !patch.namedTunnelPublicUrl.trim()) {
			nextPublicUrl = null;
		} else {
			const normalized = normalizeNamedTunnelPublicUrl(patch.namedTunnelPublicUrl);
			if (!normalized) {
				throw new Error("Invalid public URL. Enter a valid HTTPS domain such as https://study.example.com");
			}
			nextPublicUrl = normalized;
		}
	}

	let nextToken = current.namedTunnelToken;
	if (patch.clearNamedToken) {
		nextToken = null;
	} else if (patch.namedTunnelToken === null) {
		nextToken = null;
	} else if (typeof patch.namedTunnelToken === "string" && patch.namedTunnelToken.trim()) {
		const cleaned = sanitizeTunnelTokenInput(patch.namedTunnelToken);
		if (cleaned) nextToken = cleaned;
	}

	const next: StoredWebShareConfig = {
		...current,
		tunnelMode: patch.tunnelMode === "named" ? "named" : patch.tunnelMode === "quick" ? "quick" : current.tunnelMode,
		lowBandwidth: typeof patch.lowBandwidth === "boolean" ? patch.lowBandwidth : current.lowBandwidth,
		namedTunnelToken: nextToken,
		namedTunnelPublicUrl: nextPublicUrl,
		namedTunnelPort:
			patch.namedTunnelPort !== undefined ? normalizeNamedTunnelPort(patch.namedTunnelPort) : current.namedTunnelPort,
	};

	persistWebShareConfig(next, configFilePath);
	return toConfigSummary(next);
}

function timingSafeEqualStr(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, "utf8");
	const bBuf = Buffer.from(b, "utf8");
	if (aBuf.length !== bBuf.length) return false;
	return crypto.timingSafeEqual(aBuf, bBuf);
}

function parseAndStripShareCookie(cookieHeader: string | undefined): {
	shareCookie: string | null;
	strippedHeader: string | undefined;
} {
	if (!cookieHeader || !cookieHeader.trim()) {
		return { shareCookie: null, strippedHeader: undefined };
	}
	let shareCookie: string | null = null;
	const kept: string[] = [];
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const eqIdx = trimmed.indexOf("=");
		if (eqIdx < 0) {
			kept.push(trimmed);
			continue;
		}
		const name = trimmed.slice(0, eqIdx).trim();
		const value = trimmed.slice(eqIdx + 1).trim();
		if (name === WEB_SHARE_COOKIE) {
			try {
				shareCookie = decodeURIComponent(value);
			} catch {
				shareCookie = value;
			}
		} else {
			kept.push(trimmed);
		}
	}
	return {
		shareCookie,
		strippedHeader: kept.length > 0 ? kept.join("; ") : undefined,
	};
}

function isHttpsRequest(req: http.IncomingMessage, session?: InternalWebShareSession): boolean {
	const xfp = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
	const cfv = String(req.headers["cf-visitor"] ?? "").toLowerCase();
	const hostHdr = String(req.headers.host ?? "").toLowerCase();
	const hasCfRay = typeof req.headers["cf-ray"] === "string" && req.headers["cf-ray"].length > 0;
	return (
		xfp.includes("https") ||
		cfv.includes("https") ||
		hostHdr.endsWith(".trycloudflare.com") ||
		hostHdr.endsWith(".lhr.life") ||
		(hasCfRay && Boolean(session?.tunnelUrl?.startsWith("https://")))
	);
}

function sendHtml(res: http.ServerResponse, status: number, title: string, message: string, extraHeaders?: Record<string, string>) {
	const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f3ec; color: #26231d; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
  .card { max-width: 440px; width: 100%; background: #fff; border: 1px solid #ddd6c9; border-radius: 14px; padding: 24px; box-shadow: 0 4px 16px rgba(0,0,0,0.06); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 14px; line-height: 1.5; color: #5c564c; margin: 0; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
	res.writeHead(status, {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		...(extraHeaders ?? {}),
	});
	res.end(body);
}

function sendJsonError(res: http.ServerResponse, status: number, error: string) {
	const body = JSON.stringify({ error });
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": String(Buffer.byteLength(body)),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

function rewriteReferer(referer: string | string[] | undefined, targetPort: number): string | undefined {
	const raw = Array.isArray(referer) ? referer[0] : referer;
	if (!raw) return undefined;
	try {
		const u = new URL(raw);
		return `http://127.0.0.1:${targetPort}${u.pathname}${u.search}`;
	} catch {
		return undefined;
	}
}

function rewriteRedirectLocation(location: string, targetPort: number): string {
	const localOriginRe = new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):${targetPort}(/.*)?$`, "i");
	const match = localOriginRe.exec(location);
	if (!match) return location;
	return match[1] || "/";
}

function selectCompressionCodec(acceptEncoding: string): "br" | "gzip" | null {
	if (!acceptEncoding) return null;
	if (/\bbr\b(?!\s*;\s*q=0(?:\.0+)?\b)/i.test(acceptEncoding)) return "br";
	if (/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\b)/i.test(acceptEncoding)) return "gzip";
	return null;
}

function appendVaryHeader(existing: string | string[] | number | undefined, token: string): string {
	const parts = (Array.isArray(existing) ? existing.join(",") : String(existing ?? ""))
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	if (!parts.some((part) => part.toLowerCase() === token.toLowerCase())) {
		parts.push(token);
	}
	return parts.join(", ");
}

function headerToString(value: string | string[] | number | undefined): string {
	if (value === undefined) return "";
	return Array.isArray(value) ? value.join(",") : String(value);
}

function forwardToUpstream(
	session: InternalWebShareSession,
	req: http.IncomingMessage,
	res: http.ServerResponse,
	parsedUrl: URL,
	strippedCookieHeader: string | undefined,
) {
	const clientAcceptEncoding = String(req.headers["accept-encoding"] ?? "");
	const outHeaders: http.OutgoingHttpHeaders = {};
	for (const [key, val] of Object.entries(req.headers)) {
		const lower = key.toLowerCase();
		if (
			HOP_BY_HOP_HEADERS.has(lower) ||
			lower === "cookie" ||
			lower === "accept-encoding" ||
			lower === "x-learnharness-desktop" ||
			lower === "x-lh-web-share-remote" ||
			lower === "x-lh-web-share-lite" ||
			lower === "host"
		) {
			continue;
		}
		if (val !== undefined) outHeaders[lower] = val;
	}
	if (strippedCookieHeader) outHeaders["cookie"] = strippedCookieHeader;
	// Ask loopback upstream for uncompressed bytes so our proxy compresses once at the edge (Brotli/Gzip).
	outHeaders["accept-encoding"] = "identity";
	outHeaders["host"] = `127.0.0.1:${session.targetPort}`;
	if (req.headers.origin !== undefined) {
		outHeaders["origin"] = `http://127.0.0.1:${session.targetPort}`;
	}
	const rewrittenRef = rewriteReferer(req.headers.referer, session.targetPort);
	if (rewrittenRef) outHeaders["referer"] = rewrittenRef;
	else delete outHeaders["referer"];
	if (req.headers["sec-fetch-site"] !== undefined) {
		outHeaders["sec-fetch-site"] = "same-origin";
	}
	if (session.desktopApiSecret) {
		outHeaders["x-learnharness-desktop"] = session.desktopApiSecret;
	}
	outHeaders["x-lh-web-share-remote"] = "1";
	if (session.lowBandwidth) {
		outHeaders["x-lh-web-share-lite"] = "1";
	}

	const upstreamReq = http.request(
		{
			agent: upstreamAgent,
			hostname: "127.0.0.1",
			port: session.targetPort,
			method: req.method,
			path: req.url ?? "/",
			headers: outHeaders,
		},
		(upstreamRes) => {
			res.socket?.setNoDelay?.(true);
			const statusCode = upstreamRes.statusCode ?? 502;
			const resHeaders: http.OutgoingHttpHeaders = {};
			for (const [key, val] of Object.entries(upstreamRes.headers)) {
				const lower = key.toLowerCase();
				if (HOP_BY_HOP_HEADERS.has(lower)) continue;
				if (val !== undefined) resHeaders[lower] = val;
			}
			if (typeof resHeaders.location === "string") {
				resHeaders.location = rewriteRedirectLocation(resHeaders.location, session.targetPort);
			}
			const ctStr = headerToString(resHeaders["content-type"]);
			const isSse = /text\/event-stream/i.test(ctStr);
			if (isSse) {
				resHeaders["cache-control"] = "no-cache, no-transform";
				resHeaders["x-accel-buffering"] = "no";
			} else if ((req.method === "GET" || req.method === "HEAD") && statusCode === 200) {
				const existingCc = headerToString(resHeaders["cache-control"]).toLowerCase();
				if (parsedUrl.pathname.startsWith("/_next/static/")) {
					resHeaders["cache-control"] = "public, max-age=31536000, immutable";
				} else if (
					!parsedUrl.pathname.startsWith("/api/") &&
					(STATIC_CACHEABLE_ASSET_RE.test(parsedUrl.pathname) || STATIC_CACHEABLE_EXT_RE.test(parsedUrl.pathname)) &&
					!existingCc.includes("no-store") &&
					!existingCc.includes("private")
				) {
					resHeaders["cache-control"] = "public, max-age=86400, stale-while-revalidate=604800";
				}
			}

			const existingEncoding = headerToString(resHeaders["content-encoding"]).trim().toLowerCase();
			const cacheControlStr = headerToString(resHeaders["cache-control"]).toLowerCase();
			const contentLengthRaw = headerToString(resHeaders["content-length"]).trim();
			const contentLength = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : Number.NaN;
			const codec = selectCompressionCodec(clientAcceptEncoding);
			const canCompress =
				codec !== null &&
				req.method !== "HEAD" &&
				statusCode >= 200 &&
				statusCode !== 204 &&
				statusCode !== 205 &&
				statusCode !== 304 &&
				!isSse &&
				(!existingEncoding || existingEncoding === "identity") &&
				!cacheControlStr.includes("no-transform") &&
				(!Number.isFinite(contentLength) || contentLength >= MIN_COMPRESS_BYTES) &&
				COMPRESSIBLE_CONTENT_TYPE_RE.test(ctStr);

			if (canCompress) {
				delete resHeaders["content-length"];
				delete resHeaders["accept-ranges"];
				if (typeof resHeaders.etag === "string" && resHeaders.etag.startsWith('"')) {
					resHeaders.etag = `W/${resHeaders.etag}`;
				}
				resHeaders["content-encoding"] = codec;
				resHeaders["vary"] = appendVaryHeader(resHeaders["vary"], "Accept-Encoding");

				const compressor =
					codec === "br"
						? zlib.createBrotliCompress({
								params: {
									[zlib.constants.BROTLI_PARAM_QUALITY]: 4,
									[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
								},
							})
						: zlib.createGzip({ level: 6 });

				res.writeHead(statusCode, resHeaders);
				res.flushHeaders?.();
				upstreamRes.on("error", () => compressor.destroy());
				compressor.on("error", () => {
					if (!res.destroyed) res.destroy();
					upstreamRes.destroy();
				});
				res.on("close", () => {
					if (!res.writableEnded) {
						compressor.destroy();
						upstreamRes.destroy();
					}
				});
				upstreamRes.pipe(compressor).pipe(res);
				return;
			}

			res.writeHead(statusCode, resHeaders);
			res.flushHeaders?.();
			upstreamRes.pipe(res);
		},
	);

	upstreamReq.setTimeout(0);
	upstreamReq.on("error", () => {
		if (!res.headersSent) {
			if ((req.url ?? "/").startsWith("/api")) {
				sendJsonError(res, 502, "ChronoHarness host app is unreachable.");
			} else {
				sendHtml(res, 502, "Host Unavailable", "ChronoHarness could not be reached on the host computer.");
			}
		} else if (!res.destroyed) {
			res.destroy();
		}
	});

	res.on("close", () => {
		if (!res.writableEnded) {
			upstreamReq.destroy();
		}
	});
	req.on("aborted", () => {
		upstreamReq.destroy();
	});

	req.pipe(upstreamReq);
}

function handleProxyRequest(
	session: InternalWebShareSession,
	req: http.IncomingMessage,
	res: http.ServerResponse,
) {
	if (session.closed || session.expiresAt <= Date.now()) {
		if ((req.url ?? "/").startsWith("/api")) {
			sendJsonError(res, 410, "ChronoHarness Web Share session expired.");
		} else {
			sendHtml(res, 410, "Share Link Expired", "This ChronoHarness share session has expired. Generate a fresh link on the host computer.");
		}
		return;
	}

	let parsedUrl: URL;
	try {
		parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
	} catch {
		sendJsonError(res, 400, "Malformed URL");
		return;
	}

	const probePath = `/__probe/${encodeURIComponent(session.probeToken)}`;
	if ((req.method === "GET" || req.method === "HEAD") && parsedUrl.pathname === probePath) {
		res.writeHead(200, {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		});
		res.end(req.method === "HEAD" ? undefined : "ok");
		return;
	}

	if (parsedUrl.pathname.startsWith("/p/")) {
		if (handleActivePhoneCompanionRequest(req, res)) {
			session.lastClientAt = Date.now();
			return;
		}
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
		res.end("No active Mobile Companion session.");
		return;
	}

	if (req.method === "GET" && parsedUrl.pathname === "/__share/logout") {
		const isHttps = isHttpsRequest(req, session);
		sendHtml(
			res,
			200,
			"Signed Out",
			"Your ChronoHarness Web Share browser session has been signed out. Re-open the share link from the host to reconnect.",
			{
				"Set-Cookie": `${WEB_SHARE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`,
			},
		);
		return;
	}

	if (req.method === "GET" && parsedUrl.pathname.startsWith("/__share/")) {
		const rawSegment = parsedUrl.pathname.slice("/__share/".length);
		let supplied = rawSegment;
		try {
			supplied = decodeURIComponent(rawSegment);
		} catch {
			// keep raw segment so timingSafeEqualStr safely rejects it
		}
		if (!rawSegment || rawSegment.includes("/") || !timingSafeEqualStr(supplied, session.pairToken)) {
			sendHtml(res, 403, "Invalid Share Link", "This ChronoHarness share link is invalid or has been revoked by the host.");
			return;
		}
		const maxAge = Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000));
		const isHttps = isHttpsRequest(req, session);
		const cookieAttrs = [
			`${WEB_SHARE_COOKIE}=${session.cookieSecret}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Lax",
			`Max-Age=${maxAge}`,
			...(isHttps ? ["Secure"] : []),
		].join("; ");
		session.lastClientAt = Date.now();
		res.writeHead(302, {
			Location: "/",
			"Set-Cookie": cookieAttrs,
			"Cache-Control": "no-store",
		});
		res.end();
		return;
	}

	const { shareCookie, strippedHeader } = parseAndStripShareCookie(req.headers.cookie);
	if (!shareCookie || !timingSafeEqualStr(shareCookie, session.cookieSecret)) {
		if (parsedUrl.pathname.startsWith("/api")) {
			sendJsonError(res, 403, "ChronoHarness Web Share authentication required.");
		} else {
			sendHtml(res, 403, "Authentication Required", "Please open the ChronoHarness share link or scan the QR code from the host computer.");
		}
		return;
	}

	session.lastClientAt = Date.now();
	forwardToUpstream(session, req, res, parsedUrl, strippedHeader);
}

function listenOnHost(server: http.Server, host: string, desiredPort = 0): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("Failed to inspect Web Share proxy socket address"));
				return;
			}
			resolve(addr.port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(desiredPort, host);
	});
}

async function bindProxyServer(
	sessionRef: { current: InternalWebShareSession | null },
	desiredPort = 0,
): Promise<{ server: http.Server; port: number }> {
	const server = http.createServer((req, res) => {
		const session = sessionRef.current;
		if (!session) {
			sendJsonError(res, 404, "No active Web Share session.");
			return;
		}
		handleProxyRequest(session, req, res);
	});
	server.requestTimeout = 0;
	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 30_000;
	server.on("clientError", (_err, socket) => {
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
	});
	server.on("upgrade", (_req, socket) => {
		socket.destroy();
	});

	let port: number;
	try {
		port = await listenOnHost(server, "0.0.0.0", desiredPort);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (desiredPort > 0 && code === "EADDRINUSE") {
			throw new Error(`Port ${desiredPort} is already in use by another process.`);
		}
		if (desiredPort > 0 && code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") {
			throw err;
		}
		try {
			port = await listenOnHost(server, "127.0.0.1", desiredPort);
		} catch (fallbackErr) {
			const fallbackCode = (fallbackErr as NodeJS.ErrnoException).code;
			if (desiredPort > 0 && fallbackCode === "EADDRINUSE") {
				throw new Error(`Port ${desiredPort} is already in use by another process.`);
			}
			throw fallbackErr;
		}
	}
	server.unref?.();
	return { server, port };
}

function clearSessionTimers(session: InternalWebShareSession): void {
	if (session.expiryTimer) {
		clearTimeout(session.expiryTimer);
		session.expiryTimer = null;
	}
	if (session.reconnectTimer) {
		clearTimeout(session.reconnectTimer);
		session.reconnectTimer = null;
	}
}

function launchTunnelForSession(session: InternalWebShareSession, isReconnect = false): void {
	if (!session.tunnelEnabled || session.closed) return;
	if (session.reconnectTimer) {
		clearTimeout(session.reconnectTimer);
		session.reconnectTimer = null;
	}
	if (session.tunnelHandle) {
		try {
			session.tunnelHandle.close();
		} catch {
			// ignore tunnel shutdown error
		}
		session.tunnelHandle = null;
	}
	const gen = ++session.tunnelGeneration;
	session.tunnelStatus = isReconnect ? "reconnecting" : "starting";
	if (!isReconnect) {
		session.tunnelUrl = null;
		session.tunnelError = null;
	}
	const pingPath = `/__probe/${encodeURIComponent(session.probeToken)}`;
	try {
		const handle = session.tunnelSpawner(session.port, {
			pingPath,
			onReady: (url) => {
				if (session.closed || session.tunnelGeneration !== gen) return;
				session.everReady = true;
				session.reconnectAttempts = 0;
				session.tunnelStatus = "ready";
				session.tunnelUrl = url;
				session.tunnelError = null;
			},
			onError: (msg) => {
				if (session.closed || session.tunnelGeneration !== gen) return;
				if (session.tunnelHandle) {
					try {
						session.tunnelHandle.close();
					} catch {
						// ignore
					}
					session.tunnelHandle = null;
				}
				const shouldReconnect =
					session.autoReconnect &&
					!session.closed &&
					session.expiresAt > Date.now() &&
					(session.tunnelMode === "named" || session.everReady);
				if (shouldReconnect) {
					session.reconnectAttempts += 1;
					session.tunnelStatus = "reconnecting";
					session.tunnelError = msg;
					const delay =
						session.reconnectDelayMs ??
						Math.min(30_000, 2_000 * 2 ** Math.min(4, session.reconnectAttempts - 1));
					session.reconnectTimer = setTimeout(() => {
						session.reconnectTimer = null;
						if (!session.closed && session.tunnelGeneration === gen) {
							launchTunnelForSession(session, true);
						}
					}, delay);
					session.reconnectTimer.unref?.();
					return;
				}
				session.tunnelStatus = "error";
				session.tunnelUrl = null;
				session.tunnelError = msg;
			},
		});
		if (session.closed || session.tunnelGeneration !== gen) {
			try {
				handle.close();
			} catch {
				// ignore
			}
		} else {
			session.tunnelHandle = handle;
		}
	} catch (err) {
		if (!session.closed && session.tunnelGeneration === gen) {
			session.tunnelStatus = "error";
			session.tunnelUrl = null;
			session.tunnelError = err instanceof Error ? err.message : "Failed to start Web Share tunnel";
		}
	}
}

function teardownSync() {
	const state = getGlobalState();
	const session = state.session;
	state.session = null;
	if (!session) return;
	session.closed = true;
	clearSessionTimers(session);
	if (session.tunnelHandle) {
		try {
			session.tunnelHandle.close();
		} catch {
			// ignore
		}
		session.tunnelHandle = null;
	}
	try {
		session.server.closeAllConnections?.();
		session.server.close();
	} catch {
		// ignore
	}
}

function toSessionInfo(
	session: InternalWebShareSession | null,
	configFilePath = session?.configFilePath ?? getDefaultConfigFilePath(),
): WebShareSessionInfo {
	const summary = getWebShareConfigSummary(configFilePath);
	if (!session || session.closed || session.expiresAt <= Date.now()) {
		return {
			active: false,
			tunnelMode: summary.tunnelMode,
			lowBandwidth: summary.lowBandwidth,
			namedTunnel: summary.namedTunnel,
			reconnectAttempts: 0,
			tunnelStatus: "idle",
			tunnelUrl: null,
			tunnelError: null,
			shareUrl: null,
			lanShareUrl: null,
		};
	}
	const lanShareUrl = session.recommendedAddress
		? buildWebShareLanUrl(session.recommendedAddress, session.port, session.pairToken)
		: null;
	const shareUrl = session.tunnelUrl
		? buildWebShareTunnelUrl(session.tunnelUrl, session.pairToken)
		: lanShareUrl;
	return {
		active: true,
		sessionId: session.id,
		token: session.pairToken,
		port: session.port,
		addresses: session.addresses,
		recommendedAddress: session.recommendedAddress,
		tunnelMode: session.tunnelMode,
		lowBandwidth: session.lowBandwidth,
		namedTunnel: summary.namedTunnel,
		reconnectAttempts: session.reconnectAttempts,
		tunnelStatus: session.tunnelStatus,
		tunnelUrl: session.tunnelUrl,
		tunnelError: session.tunnelError,
		shareUrl,
		lanShareUrl,
		expiresAt: session.expiresAt,
		lastClientAt: session.lastClientAt,
	};
}

/** Return the current host Web Share session status (or inactive status + saved config if closed/expired). */
export function getWebShareStatus(configFilePath?: string): WebShareSessionInfo {
	const state = getGlobalState();
	const session = state.session;
	if (session && (session.closed || session.expiresAt <= Date.now())) {
		teardownSync();
		return toSessionInfo(null, configFilePath);
	}
	return toSessionInfo(session, configFilePath);
}

/** Close any active Web Share proxy server and public HTTPS tunnel immediately. */
export async function closeWebShareSession(): Promise<boolean> {
	const state = getGlobalState();
	const session = state.session;
	state.session = null;
	if (!session) return false;
	session.closed = true;
	clearSessionTimers(session);
	if (session.tunnelHandle) {
		try {
			session.tunnelHandle.close();
		} catch {
			// ignore
		}
		session.tunnelHandle = null;
	}
	await new Promise<void>((resolve) => {
		try {
			session.server.closeAllConnections?.();
			session.server.close(() => resolve());
		} catch {
			resolve();
		}
	});
	return true;
}

/** Start (or refresh/reuse) the authenticated Web Share proxy + Quick or Cloudflare Named HTTPS tunnel. */
export async function startWebShareSession(options: StartWebShareOptions): Promise<WebShareSessionInfo> {
	const configFilePath = options.configFilePath ?? getDefaultConfigFilePath();
	let cfg = loadWebShareConfig(configFilePath);
	const state = getGlobalState();
	const existing = state.session;
	const wantTunnel = options.tunnel !== false;
	const tunnelMode = options.tunnelMode ?? cfg.tunnelMode;
	const lowBandwidth = typeof options.lowBandwidth === "boolean" ? options.lowBandwidth : cfg.lowBandwidth;

	if (wantTunnel && tunnelMode === "named") {
		if (!cfg.namedTunnelPublicUrl) {
			throw new Error("Cloudflare Named Tunnel Public URL is not configured.");
		}
		if (!cfg.namedTunnelToken && !options.tunnelSpawner) {
			throw new Error("Cloudflare Named Tunnel Token is not configured.");
		}
	}

	const expectedPort = tunnelMode === "named" ? cfg.namedTunnelPort : 0;
	const defaultTtl = tunnelMode === "named" ? WEB_SHARE_NAMED_TTL_MS : WEB_SHARE_TTL_MS;
	const ttlMs = Math.max(5_000, options.ttlMs ?? defaultTtl);

	const canReuseExisting =
		existing &&
		!existing.closed &&
		existing.expiresAt > Date.now() &&
		existing.targetPort === options.targetPort &&
		existing.tunnelMode === tunnelMode &&
		(expectedPort === 0 || existing.port === expectedPort) &&
		!options.refresh;

	if (canReuseExisting) {
		existing.addresses = rankLanAddresses(options.interfaces);
		existing.recommendedAddress =
			existing.addresses.find((a) => a.recommended)?.address ?? existing.addresses[0]?.address ?? null;
		existing.lowBandwidth = lowBandwidth;
		existing.configFilePath = configFilePath;
		if (options.reconnectDelayMs !== undefined) {
			existing.reconnectDelayMs = options.reconnectDelayMs;
		}
		if (options.autoReconnect !== undefined) {
			existing.autoReconnect = options.autoReconnect;
		}
		if (wantTunnel && !existing.tunnelEnabled) {
			existing.tunnelEnabled = true;
		}
		if (options.tunnelSpawner) {
			existing.tunnelSpawner = options.tunnelSpawner;
		}
		if (wantTunnel && (existing.tunnelStatus === "error" || existing.tunnelStatus === "idle")) {
			launchTunnelForSession(existing);
		}
		return toSessionInfo(existing, configFilePath);
	}

	await closeWebShareSession();

	let pairToken: string;
	let cookieSecret: string;
	if (tunnelMode === "named") {
		if (options.refresh || !cfg.persistentPairToken || !cfg.persistentCookieSecret) {
			pairToken = crypto.randomBytes(24).toString("base64url");
			cookieSecret = crypto.randomBytes(32).toString("base64url");
			cfg = {
				...cfg,
				persistentPairToken: pairToken,
				persistentCookieSecret: cookieSecret,
			};
			persistWebShareConfig(cfg, configFilePath);
		} else {
			pairToken = cfg.persistentPairToken;
			cookieSecret = cfg.persistentCookieSecret;
		}
	} else {
		pairToken = crypto.randomBytes(24).toString("base64url");
		cookieSecret = crypto.randomBytes(32).toString("base64url");
	}

	const resolvedSpawner: PhoneTunnelSpawner =
		options.tunnelSpawner ??
		(tunnelMode === "named"
			? (boundPort, callbacks) =>
					startCloudflareNamedTunnel({
						port: boundPort,
						token: cfg.namedTunnelToken!,
						publicUrl: cfg.namedTunnelPublicUrl!,
						callbacks,
					})
			: defaultPhoneTunnelSpawner);

	const sessionRef: { current: InternalWebShareSession | null } = { current: null };
	const { server, port } = await bindProxyServer(sessionRef, expectedPort);
	const addresses = rankLanAddresses(options.interfaces);
	const recommendedAddress =
		addresses.find((a) => a.recommended)?.address ?? addresses[0]?.address ?? null;

	const session: InternalWebShareSession = {
		id: crypto.randomUUID(),
		pairToken,
		cookieSecret,
		probeToken: crypto.randomBytes(12).toString("base64url"),
		targetPort: options.targetPort,
		desktopApiSecret: options.desktopApiSecret ?? process.env.LH_DESKTOP_API_SECRET ?? null,
		server,
		port,
		addresses,
		recommendedAddress,
		tunnelEnabled: wantTunnel,
		tunnelMode,
		lowBandwidth,
		configFilePath,
		tunnelSpawner: resolvedSpawner,
		tunnelStatus: wantTunnel ? "starting" : "idle",
		tunnelUrl: null,
		tunnelError: null,
		tunnelHandle: null,
		tunnelGeneration: 0,
		everReady: false,
		autoReconnect: options.autoReconnect !== false,
		reconnectAttempts: 0,
		reconnectDelayMs: options.reconnectDelayMs,
		reconnectTimer: null,
		expiresAt: Date.now() + ttlMs,
		ttlMs,
		lastClientAt: null,
		expiryTimer: null,
		closed: false,
	};

	sessionRef.current = session;
	session.expiryTimer = setTimeout(() => {
		if (getGlobalState().session?.id === session.id) {
			teardownSync();
		}
	}, ttlMs);
	session.expiryTimer.unref?.();

	state.session = session;
	if (wantTunnel) {
		launchTunnelForSession(session);
	}

	return toSessionInfo(session, configFilePath);
}
