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
import {
	getWebShareAuthSummary,
	resetWebShareAuthRateLimitForTests,
	revokeWebShareAuthSession,
	updateWebShareAuthAccount,
	WEB_AUTH_COOKIE,
} from "../src/server/web-share-auth.ts";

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

it("supports persistent 2-account scrypt login, survives server restart, routes /mobile, enforces revocation and rate limits", async () => {
	resetWebShareAuthRateLimitForTests();
	const configFilePath = nextConfigPath();
	const authFilePath = path.join(tempDir, `web-share-auth-${testConfigCounter}.json`);

	// Configure passwords for Mây and Nắng on disk
	const configured = updateWebShareAuthAccount(
		{ accountId: "may", name: "Mây", emoji: "☁️", password: "secret-may-2026" },
		authFilePath,
	);
	assert.equal(configured.active, true);
	updateWebShareAuthAccount(
		{ accountId: "nang", name: "Nắng", emoji: "☀️", password: "secret-nang-2026" },
		authFilePath,
	);

	// Verify passwords are stored as salted scrypt hashes, never plaintext
	const rawDisk = fs.readFileSync(authFilePath, "utf8");
	assert.equal(rawDisk.includes("secret-may-2026"), false);
	assert.match(rawDisk, /scrypt\$/);

	const rawHttpPost = (
		port: number,
		reqPath: string,
		body: string,
		headers: Record<string, string> = {},
	): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> =>
		new Promise((resolve, reject) => {
			const req = http.request(
				{
					agent: false,
					hostname: "127.0.0.1",
					port,
					method: "POST",
					path: reqPath,
					headers: {
						...headers,
						"content-length": String(Buffer.byteLength(body)),
						connection: "close",
					},
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
					res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
				},
			);
			req.on("error", reject);
			req.end(body);
		});

	const fixedPort = await allocateFreePort();
	saveWebShareConfig({
		configFilePath,
		tunnelMode: "named",
		namedTunnelPublicUrl: "https://study.khoivahaanh.dev",
		namedTunnelToken: "eyJ-fake-named-token",
		namedTunnelPort: fixedPort,
	});
	const spawner = (_port: number, cb: { onReady: (u: string) => void }) => {
		cb.onReady("https://study.khoivahaanh.dev");
		return { close() {} };
	};

	await startWebShareSession({
		targetPort: upstreamPort,
		configFilePath,
		authFilePath,
		tunnelSpawner: spawner,
	});

	try {
		// 1. Unauthenticated browser GET / redirects 302 -> /__auth/login; API returns 403 JSON
		const unauthHome = await rawHttpGet(fixedPort, "/", { accept: "text/html" });
		assert.equal(unauthHome.status, 302);
		assert.equal(unauthHome.headers.location, "/__auth/login");

		const unauthMobile = await rawHttpGet(fixedPort, "/mobile", { accept: "text/html" });
		assert.equal(unauthMobile.status, 302);
		assert.equal(unauthMobile.headers.location, "/__auth/login?next=%2Fmobile");

		const unauthApi = await rawHttpGet(fixedPort, "/api/echo");
		assert.equal(unauthApi.status, 403);

		// 2. Login page renders both accounts
		const loginPage = await rawHttpGet(fixedPort, "/__auth/login");
		assert.equal(loginPage.status, 200);
		const loginHtml = loginPage.body.toString("utf8");
		assert.match(loginHtml, /Mây/);
		assert.match(loginHtml, /Nắng/);
		assert.match(loginHtml, /Ghi nhớ thiết bị trong 30 ngày/);

		// 3. Wrong password returns 401
		const badLogin = await rawHttpPost(
			fixedPort,
			"/__auth/login",
			"accountId=may&password=wrong-pass&rememberDevice=1&next=%2F",
			{ "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.10" },
		);
		assert.equal(badLogin.status, 401);

		// 4. Valid login sets HttpOnly, SameSite=Lax, Secure, 30-day Max-Age cookie & sanitizes open redirects
		const goodLogin = await rawHttpPost(
			fixedPort,
			"/__auth/login",
			"accountId=may&password=secret-may-2026&rememberDevice=1&next=%2F%2Fevil.com",
			{
				"content-type": "application/x-www-form-urlencoded",
				"x-forwarded-proto": "https",
				"user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
				"x-forwarded-for": "198.51.100.10",
			},
		);
		assert.equal(goodLogin.status, 302);
		assert.equal(goodLogin.headers.location, "/", "open redirect must be sanitized to /");
		const setCookieRaw = String(goodLogin.headers["set-cookie"] ?? "");
		assert.match(setCookieRaw, new RegExp(`${WEB_AUTH_COOKIE}=`));
		assert.match(setCookieRaw, /HttpOnly/i);
		assert.match(setCookieRaw, /SameSite=Lax/i);
		assert.match(setCookieRaw, /Secure/i);
		assert.match(setCookieRaw, /Max-Age=2592000/i);
		const authCookie = setCookieRaw.split(";")[0]!;

		// Ensure raw token is NOT stored on disk (only SHA-256 hash)
		const rawTokenVal = authCookie.split("=")[1]!;
		assert.equal(fs.readFileSync(authFilePath, "utf8").includes(rawTokenVal), false);

		// 5. Authenticated /api/echo strips auth cookie and forwards safe account headers
		const echoRes = await rawHttpGet(fixedPort, "/api/echo", {
			cookie: `${authCookie}; theme=light`,
			"x-lh-web-share-account-id": "spoofed",
		});
		assert.equal(echoRes.status, 200);
		assert.equal(lastUpstreamRequest?.headers["x-lh-web-share-account-id"], "may");
		assert.equal(decodeURIComponent(String(lastUpstreamRequest?.headers["x-lh-web-share-account-name"])), "Mây");
		assert.equal(lastUpstreamRequest?.headers.cookie, "theme=light");

		// 6. Authenticated /mobile serves Mobile Companion directly (no /p/<token> required!)
		const mobileRes = await rawHttpGet(fixedPort, "/mobile", { cookie: authCookie });
		assert.equal(mobileRes.status, 200);
		const mobileHtml = mobileRes.body.toString("utf8");
		assert.match(mobileHtml, /var UPLOAD_URL = "\/mobile\/upload"/);
		assert.match(mobileHtml, /\/__auth\/logout/);

		// 7. Full Web Share server restart keeps the logged-in device authenticated!
		await closeWebShareSession();
		await startWebShareSession({
			targetPort: upstreamPort,
			configFilePath,
			authFilePath,
			tunnelSpawner: spawner,
		});
		const afterRestart = await rawHttpGet(fixedPort, "/api/echo", { cookie: authCookie });
		assert.equal(afterRestart.status, 200);

		// 8. Device revocation immediately invalidates the cookie
		const summary = getWebShareAuthSummary(authFilePath);
		assert.equal(summary.sessions.length, 1);
		assert.equal(summary.sessions[0]?.deviceLabel, "iPhone · Safari");
		revokeWebShareAuthSession(summary.sessions[0]!.id, authFilePath);

		const afterRevoke = await rawHttpGet(fixedPort, "/api/echo", { cookie: authCookie });
		assert.equal(afterRevoke.status, 403);

		// 9. Brute-force lockout after 5 wrong attempts from same IP
		for (let i = 0; i < 4; i++) {
			const r = await rawHttpPost(
				fixedPort,
				"/__auth/login",
				"accountId=nang&password=bad-pw",
				{ "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.77" },
			);
			assert.equal(r.status, 401);
		}
		const fifth = await rawHttpPost(
			fixedPort,
			"/__auth/login",
			"accountId=nang&password=bad-pw",
			{ "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.77" },
		);
		assert.equal(fifth.status, 429);
	} finally {
		resetWebShareAuthRateLimitForTests();
		await closeWebShareSession();
	}
});
