import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, it } from "node:test";
import zlib from "node:zlib";
import {
	closePhoneUploadSession,
	createPhoneUploadSession,
} from "../src/server/phone-upload.ts";
import {
	closeWebShareSession,
	getWebShareConfigSummary,
	getWebShareStatus,
	saveWebShareConfig,
	startWebShareSession,
	WEB_SHARE_COOKIE,
} from "../src/server/web-share.ts";

let upstreamServer: http.Server;
let upstreamPort = 0;
let upstreamHitCount = 0;
let tempDir = "";
let testConfigCounter = 0;
let lastUpstreamRequest: {
	url: string;
	method: string;
	headers: http.IncomingHttpHeaders;
	body: string;
} | null = null;

const LARGE_JSON_PAYLOAD = JSON.stringify({
	ok: true,
	items: Array.from({ length: 40 }, (_, i) => ({
		id: i,
		topic: `Linear Algebra & Probability Lecture ${i}`,
		summary: "Repeated text payload designed to compress efficiently over Brotli and Gzip for 5G Web Share.",
	})),
});

function nextConfigPath(): string {
	testConfigCounter += 1;
	return path.join(tempDir, `web-share-config-${testConfigCounter}.json`);
}

function rawHttpGet(
	port: number,
	reqPath: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				agent: false,
				hostname: "127.0.0.1",
				port,
				method: "GET",
				path: reqPath,
				headers: {
					...headers,
					connection: "close",
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks),
					});
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

async function allocateFreePort(): Promise<number> {
	const srv = http.createServer();
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
	const addr = srv.address();
	assert.ok(addr && typeof addr !== "string");
	const port = addr.port;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

before(async () => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-web-share-test-"));
	upstreamServer = http.createServer((req, res) => {
		upstreamHitCount++;
		const url = req.url ?? "/";
		if (url === "/api/events") {
			lastUpstreamRequest = { url, method: req.method ?? "GET", headers: req.headers, body: "" };
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			res.write("data: hello\n\n");
			const timer = setTimeout(() => {
				res.write("data: world\n\n");
				res.end();
			}, 40);
			timer.unref?.();
			return;
		}
		if (url === "/redirect-local") {
			res.writeHead(302, { Location: `http://127.0.0.1:${upstreamPort}/planner` });
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk as Buffer));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			lastUpstreamRequest = { url, method: req.method ?? "GET", headers: req.headers, body };
			if (url === "/api/large") {
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Content-Length": String(Buffer.byteLength(LARGE_JSON_PAYLOAD)),
					ETag: '"abc123"',
				});
				res.end(LARGE_JSON_PAYLOAD);
				return;
			}
			if (url === "/api/tiny") {
				const tiny = JSON.stringify({ ok: true });
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Content-Length": String(Buffer.byteLength(tiny)),
				});
				res.end(tiny);
				return;
			}
			if (url === "/_next/static/chunks/main.js") {
				const js = `console.log("chronoharness chunk ".repeat(40));`;
				res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
				res.end(js);
				return;
			}
			if (url === "/fonts/cmu.woff2") {
				res.writeHead(200, { "Content-Type": "font/woff2" });
				res.end(Buffer.from("wOF2-binary-font-data"));
				return;
			}
			if (url === "/api/echo") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						ok: true,
						body,
						desktopSecret: req.headers["x-learnharness-desktop"] ?? null,
						remoteMark: req.headers["x-lh-web-share-remote"] ?? null,
						liteMark: req.headers["x-lh-web-share-lite"] ?? null,
						host: req.headers.host ?? null,
						origin: req.headers.origin ?? null,
						cookie: req.headers.cookie ?? null,
					}),
				);
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end("<html><body>Full ChronoHarness Home</body></html>");
		});
	});
	await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve()));
	const addr = upstreamServer.address();
	assert.ok(addr && typeof addr !== "string");
	upstreamPort = addr.port;
});

after(async () => {
	await closeWebShareSession();
	await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
	if (tempDir) {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

it("enforces pairing authentication, injects loopback secrets safely, streams SSE, rewrites redirects, and revokes on refresh", async () => {
	const configFilePath = nextConfigPath();
	let tunnelClosedCount = 0;
	let pingPath = "";
	const info = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		desktopApiSecret: "super-secret-desktop-capability-string-0123456789abcdef0123456789abcdef",
		interfaces: {
			"Wi-Fi": [{ address: "192.168.1.55", netmask: "255.255.255.0", family: "IPv4", mac: "00:11:22:33:44:55", internal: false, cidr: "192.168.1.55/24" }],
		},
		tunnelSpawner: (port, cb) => {
			assert.ok(port > 0);
			assert.ok(cb.pingPath?.startsWith("/__probe/"));
			pingPath = cb.pingPath!;
			cb.onReady("https://demo-study.trycloudflare.com");
			return {
				close() {
					tunnelClosedCount++;
				},
			};
		},
	});

	assert.equal(info.active, true);
	assert.equal(info.tunnelStatus, "ready");
	assert.equal(info.tunnelUrl, "https://demo-study.trycloudflare.com");
	assert.equal(info.shareUrl, `https://demo-study.trycloudflare.com/__share/${encodeURIComponent(info.token!)}`);
	assert.equal(info.lanShareUrl, `http://192.168.1.55:${info.port}/__share/${encodeURIComponent(info.token!)}`);

	const base = `http://127.0.0.1:${info.port}`;
	const hitsBefore = upstreamHitCount;

	// 0. Probe path responds 200 "ok" without hitting upstream
	const probeRes = await fetch(`${base}${pingPath}`);
	assert.equal(probeRes.status, 200);
	assert.equal(await probeRes.text(), "ok");

	// 1. Unauthenticated requests must get 403 and NEVER reach upstream
	const unauthHome = await fetch(`${base}/`);
	assert.equal(unauthHome.status, 403);
	const unauthApi = await fetch(`${base}/api/echo`);
	assert.equal(unauthApi.status, 403);
	assert.equal(upstreamHitCount, hitsBefore, "unauthenticated requests must not hit upstream");

	// 2. Invalid pairing token gets 403
	const badPair = await fetch(`${base}/__share/wrong-token-value`);
	assert.equal(badPair.status, 403);

	// 3. Valid pairing link sets HttpOnly + Secure (on HTTPS proto) cookie and redirects to /
	const pairRes = await fetch(`${base}/__share/${encodeURIComponent(info.token!)}`, {
		headers: { "x-forwarded-proto": "https" },
		redirect: "manual",
	});
	assert.equal(pairRes.status, 302);
	assert.equal(pairRes.headers.get("location"), "/");
	const setCookie = pairRes.headers.get("set-cookie") ?? "";
	assert.ok(setCookie.includes(`${WEB_SHARE_COOKIE}=`));
	assert.ok(setCookie.includes("HttpOnly"));
	assert.ok(setCookie.includes("SameSite=Lax"));
	assert.ok(setCookie.includes("Secure"));

	const shareCookiePair = setCookie.split(";")[0]!;

	// 4. Authenticated GET / and POST /api/echo proxy cleanly with loopback secret and stripped share cookie
	const homeRes = await fetch(`${base}/`, { headers: { cookie: shareCookiePair } });
	assert.equal(homeRes.status, 200);
	assert.match(await homeRes.text(), /Full ChronoHarness Home/);

	const echoRes = await fetch(`${base}/api/echo`, {
		method: "POST",
		headers: {
			cookie: `${shareCookiePair}; other_pref=1`,
			origin: "https://demo-study.trycloudflare.com",
			"sec-fetch-site": "same-origin",
			"x-learnharness-desktop": "attacker-spoofed-value",
		},
		body: JSON.stringify({ hello: "gf" }),
	});
	assert.equal(echoRes.status, 200);
	const echoJson = (await echoRes.json()) as Record<string, unknown>;
	assert.equal(echoJson.ok, true);
	assert.equal(echoJson.body, JSON.stringify({ hello: "gf" }));
	assert.equal(echoJson.desktopSecret, "super-secret-desktop-capability-string-0123456789abcdef0123456789abcdef");
	assert.equal(echoJson.remoteMark, "1");
	assert.equal(echoJson.liteMark, "1");
	assert.equal(echoJson.host, `127.0.0.1:${upstreamPort}`);
	assert.equal(echoJson.origin, `http://127.0.0.1:${upstreamPort}`);
	assert.equal(echoJson.cookie, "other_pref=1", "share cookie stripped while preserving app cookies");
	assert.equal(lastUpstreamRequest?.headers["sec-fetch-site"], "same-origin");

	// 5. Redirect from localhost:targetPort rewrites to relative path
	const redirRes = await fetch(`${base}/redirect-local`, {
		headers: { cookie: shareCookiePair },
		redirect: "manual",
	});
	assert.equal(redirRes.status, 302);
	assert.equal(redirRes.headers.get("location"), "/planner");

	// 6. SSE stream passes through cleanly without buffering or compression
	const sseRaw = await rawHttpGet(info.port!, "/api/events", {
		cookie: shareCookiePair,
		"accept-encoding": "br, gzip",
	});
	assert.equal(sseRaw.status, 200);
	assert.equal(sseRaw.headers["x-accel-buffering"], "no");
	assert.equal(sseRaw.headers["content-encoding"], undefined);
	const sseText = sseRaw.body.toString("utf8");
	assert.match(sseText, /data: hello/);
	assert.match(sseText, /data: world/);

	// 7. Refresh rotates secret & invalidates old cookie immediately
	const refreshed = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		refresh: true,
		tunnel: false,
	});
	assert.equal(tunnelClosedCount, 1);
	assert.notEqual(refreshed.token, info.token);
	const staleRes = await fetch(`http://127.0.0.1:${refreshed.port}/`, {
		headers: { cookie: shareCookiePair },
	});
	assert.equal(staleRes.status, 403, "old cookie rejected after refresh");

	// 8. Logout clears cookie, and close shuts everything down cleanly
	const logoutRes = await fetch(`http://127.0.0.1:${refreshed.port}/__share/logout`);
	assert.equal(logoutRes.status, 200);
	assert.match(logoutRes.headers.get("set-cookie") ?? "", /Max-Age=0/);

	assert.equal(await closeWebShareSession(), true);
	assert.equal(getWebShareStatus(configFilePath).active, false);
});

it("applies Brotli/Gzip edge compression, hard static caching, and toggles low-bandwidth header safely", async () => {
	const configFilePath = nextConfigPath();
	const info = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		tunnel: false,
		lowBandwidth: true,
	});
	const pairRes = await fetch(`http://127.0.0.1:${info.port}/__share/${encodeURIComponent(info.token!)}`, {
		redirect: "manual",
	});
	const shareCookiePair = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;

	// Brotli compression on large JSON
	const brRes = await rawHttpGet(info.port!, "/api/large", {
		cookie: shareCookiePair,
		"accept-encoding": "gzip, deflate, br",
	});
	assert.equal(brRes.status, 200);
	assert.equal(brRes.headers["content-encoding"], "br");
	assert.equal(brRes.headers["content-length"], undefined);
	assert.match(String(brRes.headers.vary ?? ""), /Accept-Encoding/i);
	assert.equal(brRes.headers.etag, 'W/"abc123"');
	assert.equal(zlib.brotliDecompressSync(brRes.body).toString("utf8"), LARGE_JSON_PAYLOAD);

	// Gzip compression fallback when br not accepted
	const gzRes = await rawHttpGet(info.port!, "/api/large", {
		cookie: shareCookiePair,
		"accept-encoding": "gzip",
	});
	assert.equal(gzRes.status, 200);
	assert.equal(gzRes.headers["content-encoding"], "gzip");
	assert.equal(zlib.gunzipSync(gzRes.body).toString("utf8"), LARGE_JSON_PAYLOAD);

	// Tiny payloads stay uncompressed
	const tinyRes = await rawHttpGet(info.port!, "/api/tiny", {
		cookie: shareCookiePair,
		"accept-encoding": "br, gzip",
	});
	assert.equal(tinyRes.status, 200);
	assert.equal(tinyRes.headers["content-encoding"], undefined);

	// Immutable Cache-Control on /_next/static/* and cache headers on fonts
	const staticJs = await rawHttpGet(info.port!, "/_next/static/chunks/main.js", {
		cookie: shareCookiePair,
		"accept-encoding": "br",
	});
	assert.equal(staticJs.status, 200);
	assert.equal(staticJs.headers["cache-control"], "public, max-age=31536000, immutable");
	assert.equal(staticJs.headers["content-encoding"], "br");

	const fontRes = await rawHttpGet(info.port!, "/fonts/cmu.woff2", {
		cookie: shareCookiePair,
		"accept-encoding": "br",
	});
	assert.equal(fontRes.status, 200);
	assert.equal(fontRes.headers["cache-control"], "public, max-age=86400, stale-while-revalidate=604800");
	assert.equal(fontRes.headers["content-encoding"], undefined);

	// Turning lowBandwidth off removes x-lh-web-share-lite even if client tries to spoof it
	await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		tunnel: false,
		lowBandwidth: false,
	});
	const noLiteRes = await fetch(`http://127.0.0.1:${info.port}/api/echo`, {
		headers: {
			cookie: shareCookiePair,
			"x-lh-web-share-lite": "1",
		},
	});
	const noLiteJson = (await noLiteRes.json()) as Record<string, unknown>;
	assert.equal(noLiteJson.liteMark, null);

	await closeWebShareSession();
});

it("persists Named Tunnel config securely without token leakage, binds fixed port, preserves bookmark across restarts, and auto-reconnects", async () => {
	const configFilePath = nextConfigPath();
	const fixedPort = await allocateFreePort();

	const summary = saveWebShareConfig({
		configFilePath,
		tunnelMode: "named",
		lowBandwidth: true,
		namedTunnelToken: "cloudflared.exe service install secret-named-token-value-123",
		namedTunnelPublicUrl: "study.example.com/",
		namedTunnelPort: fixedPort,
	});
	assert.equal(summary.tunnelMode, "named");
	assert.equal(summary.namedTunnel.configured, true);
	assert.equal(summary.namedTunnel.hasToken, true);
	assert.equal(summary.namedTunnel.publicUrl, "https://study.example.com");
	assert.equal(summary.namedTunnel.localPort, fixedPort);
	assert.equal(JSON.stringify(summary).includes("secret-named-token-value-123"), false);

	const savedRaw = JSON.parse(fs.readFileSync(configFilePath, "utf8")) as Record<string, unknown>;
	assert.equal(savedRaw.namedTunnelToken, "secret-named-token-value-123");

	let spawnCount = 0;
	let latestCb: Parameters<NonNullable<Parameters<typeof startWebShareSession>[0]["tunnelSpawner"]>>[1] | null = null;
	const spawner: NonNullable<Parameters<typeof startWebShareSession>[0]["tunnelSpawner"]> = (port, cb) => {
		spawnCount += 1;
		assert.equal(port, fixedPort);
		latestCb = cb;
		cb.onReady("https://study.example.com");
		return { close() {} };
	};

	const first = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		reconnectDelayMs: 30,
		tunnelSpawner: spawner,
	});
	assert.equal(first.port, fixedPort);
	assert.equal(first.tunnelMode, "named");
	assert.equal(first.shareUrl, `https://study.example.com/__share/${encodeURIComponent(first.token!)}`);

	const pairRes = await rawHttpGet(fixedPort, `/__share/${encodeURIComponent(first.token!)}`);
	const setCookieHeader = Array.isArray(pairRes.headers["set-cookie"])
		? pairRes.headers["set-cookie"][0]
		: pairRes.headers["set-cookie"];
	const bookmarkCookie = (setCookieHeader ?? "").split(";")[0]!;

	// Simulate tunnel dropping due to weak 5G/Wi-Fi and verify supervised auto-reconnect
	latestCb!.onError("5G connection dropped");
	const reconnecting = getWebShareStatus(configFilePath);
	assert.equal(reconnecting.tunnelStatus, "reconnecting");
	assert.equal(reconnecting.reconnectAttempts, 1);

	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(spawnCount, 2);
	assert.equal(getWebShareStatus(configFilePath).tunnelStatus, "ready");

	// Restart session in Named mode -> same fixed bookmark token and existing browser cookie still work
	await closeWebShareSession();
	const restarted = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		tunnelSpawner: spawner,
	});
	assert.equal(restarted.token, first.token);
	const afterRestartHome = await rawHttpGet(fixedPort, "/", { cookie: bookmarkCookie });
	assert.equal(afterRestartHome.status, 200);

	// Active Mobile Companion session reuses Named Tunnel and /p/<token>/ping routes through Web Share proxy cleanly
	const phoneSession = await createPhoneUploadSession({
		host: "127.0.0.1",
		enableTunnel: true,
	});
	try {
		assert.equal(phoneSession.tunnelStatus, "ready");
		assert.equal(phoneSession.tunnelUrl, "https://study.example.com");

		const pingRes = await rawHttpGet(fixedPort, `/p/${encodeURIComponent(phoneSession.token)}/ping`);
		assert.equal(pingRes.status, 200);
		assert.equal(pingRes.body.toString("utf8"), "ok");

		const hitsBeforeBadPhone = upstreamHitCount;
		const badPhoneRes = await rawHttpGet(fixedPort, "/p/invalid-phone-token/ping");
		assert.equal(badPhoneRes.status, 404);
		assert.equal(upstreamHitCount, hitsBeforeBadPhone, "invalid /p/* must never hit Next.js upstream");
	} finally {
		await closePhoneUploadSession(phoneSession.sessionId);
	}

	// Explicit refresh revokes the permanent bookmark & old cookie
	const rotated = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		refresh: true,
		tunnelSpawner: spawner,
	});
	assert.notEqual(rotated.token, first.token);
	const revokedHome = await rawHttpGet(fixedPort, "/", { cookie: bookmarkCookie });
	assert.equal(revokedHome.status, 403);

	await closeWebShareSession();
});

it("treats *.ts.net with explicit Tailscale Funnel port as HTTPS for Secure pairing cookies", async () => {
	const configFilePath = nextConfigPath();
	const info = await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		tunnelMode: "quick",
		tunnelSpawner: (_port, callbacks) => {
			callbacks.onReady("https://qmh.tail4c075b.ts.net:10000");
			return { close() {} };
		},
	});
	try {
		assert.ok(info.port);
		assert.ok(info.token);
		const res = await rawHttpGet(info.port, `/__share/${encodeURIComponent(info.token)}`, {
			host: "qmh.tail4c075b.ts.net:10000",
		});
		assert.equal(res.status, 302);
		const setCookie = String(res.headers["set-cookie"] ?? "");
		assert.ok(setCookie.includes(`${WEB_SHARE_COOKIE}=`));
		assert.ok(setCookie.includes("Secure"));
	} finally {
		await closeWebShareSession();
	}
});
