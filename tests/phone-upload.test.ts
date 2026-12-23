import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import vm from "node:vm";
import { buildMobileHtml } from "../src/server/phone-mobile-ui.ts";
import {
	buildPhoneTunnelUploadUrl,
	buildPhoneUploadUrl,
	encodeQrMatrix,
	extractClipboardImageFiles,
	qrSvgPath,
} from "../src/core/index.ts";
import {
	AttachmentError,
	appendMobileCompanionSessionNoteOrReply,
	closePhoneUploadSession,
	createPhoneUploadSession,
	exportLearningBackup,
	extractLatestLhrUrl,
	getMobileCompanionSessionDetail,
	importLearningBackup,
	pollPhoneUploadSession,
	rankLanAddresses,
	registerNamedTunnelProvider,
	saveAttachmentFile,
	saveAttachmentImage,
	seedSessionNoteFromLegacyChat,
	stopPhoneUploadTunnel,
	warmPhoneUploadTunnel,
	type PhoneTunnelSpawner,
} from "../src/server/index.ts";
import { POST as postAttachmentRoute } from "../app/api/attachments/route.ts";
import {
	DELETE as deletePhoneRoute,
	GET as getPhoneRoute,
	POST as postPhoneRoute,
} from "../app/api/attachments/phone/route.ts";
import {
	defaultPhoneTunnelSpawner,
} from "../src/server/phone-upload.ts";
import { startTailscaleFunnelTunnel } from "../src/server/tailscale-tunnel.ts";
import {
	findInstalledCloudflared,
	probeTunnelUrl,
	resolveCloudflaredAsset,
	waitForTunnelReadiness,
} from "../src/server/tunnel-binary.ts";

// Minimal valid 1x1 transparent PNG.
const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);
// Minimal JPEG SOI + APP0 header bytes recognized by magic-byte sniffer.
const VALID_JPEG = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-attach-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await closePhoneUploadSession();
	await stopPhoneUploadTunnel();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("QR matrix generator", () => {
	it("generates compliant finder patterns, timing patterns, dark module, and SVG paths across versions", () => {
		const shortQr = encodeQrMatrix("HELLO WORLD");
		assert.equal(shortQr.version, 1);
		assert.equal(shortQr.size, 21);
		// Top-left 7x7 finder corners and center must be dark; (size - 8, 8) dark module must be dark.
		const at = (m: typeof shortQr, r: number, c: number) => m.modules[r * m.size + c];
		assert.equal(at(shortQr, 0, 0), true);
		assert.equal(at(shortQr, 1, 1), false);
		assert.equal(at(shortQr, 3, 3), true);
		assert.equal(at(shortQr, shortQr.size - 8, 8), true);
		assert.equal(at(shortQr, 6, 8), true);
		assert.equal(at(shortQr, 6, 9), false);

		const svg = qrSvgPath(shortQr);
		assert.match(svg, /^M\d+,\d+h\d+v1h-\d+z/);

		const urlQr = encodeQrMatrix("http://192.168.1.42:54321/p/abcdef1234567890abcdef12");
		assert.equal(urlQr.version, 4);
		assert.equal(urlQr.size, 33);

		const maxQr = encodeQrMatrix("a".repeat(210));
		assert.equal(maxQr.version, 10);
		assert.equal(maxQr.size, 57);

		assert.throws(() => encodeQrMatrix("a".repeat(214)), /QR payload too long/);
	});
});

describe("clipboard and URL pure helpers", () => {
	it("builds clean phone URLs and extracts non-empty image Files only", () => {
		assert.equal(
			buildPhoneUploadUrl("192.168.1.25", 5001, "tok_123"),
			"http://192.168.1.25:5001/p/tok_123",
		);

		assert.deepEqual(extractClipboardImageFiles(null), []);
		const emptyMock = { items: undefined, files: undefined } as unknown as DataTransfer;
		assert.deepEqual(extractClipboardImageFiles(emptyMock), []);

		const pngFile = new File([VALID_PNG], "shot.png", { type: "image/png" });
		const emptyFile = new File([], "empty.png", { type: "image/png" });
		const txtFile = new File(["hello"], "note.txt", { type: "text/plain" });
		const transfer = {
			items: [
				{ kind: "file", type: "image/png", getAsFile: () => pngFile },
				{ kind: "file", type: "image/png", getAsFile: () => emptyFile },
				{ kind: "file", type: "text/plain", getAsFile: () => txtFile },
			] as unknown as DataTransferItemList,
			files: [pngFile, txtFile] as unknown as FileList,
		};
		assert.deepEqual(extractClipboardImageFiles(transfer), [pngFile]);

		// Distinct JS File wrapper instances for the same clipboard image across
		// `items` and `files` (as Chromium/Electron emits) must collapse to one.
		const itemWrapper = new File([VALID_PNG], "image.png", { type: "image/png" });
		const fileWrapper = new File([VALID_PNG], "image.png", { type: "image/png" });
		assert.deepEqual(extractClipboardImageFiles({
			items: [{ kind: "file", type: "image/png", getAsFile: () => itemWrapper }] as unknown as DataTransferItemList,
			files: [fileWrapper] as unknown as FileList,
		}), [fileWrapper]);

		// Intentional duplicates inside a single list are preserved.
		const dupA = new File([VALID_PNG], "image.png", { type: "image/png" });
		const dupB = new File([VALID_PNG], "image.png", { type: "image/png" });
		assert.deepEqual(extractClipboardImageFiles({
			items: [{ kind: "file", type: "image/png", getAsFile: () => itemWrapper }] as unknown as DataTransferItemList,
			files: [dupA, dupB] as unknown as FileList,
		}), [dupA, dupB]);
	});
});

describe("saveAttachmentImage", () => {
	it("validates magic bytes and writes safe image attachments to disk", () => {
		const dir = makeTempDir();
		const png = saveAttachmentImage(VALID_PNG, { prefix: "paste", attachmentsDir: dir });
		assert.equal(png.mimeType, "image/png");
		assert.match(png.filename, /^paste-\d{8}-\d{6}-[0-9a-f]{8}\.png$/);
		assert.equal(path.dirname(png.path), dir);
		assert.deepEqual(fs.readFileSync(png.path), VALID_PNG);

		const jpg = saveAttachmentImage(VALID_JPEG, { prefix: "phone", attachmentsDir: dir });
		assert.equal(jpg.mimeType, "image/jpeg");
		assert.match(jpg.filename, /^phone-.*\.jpg$/);

		assert.throws(() => saveAttachmentImage(Buffer.alloc(0), { attachmentsDir: dir }), (err: unknown) =>
			err instanceof AttachmentError && err.status === 400,
		);
		assert.throws(() => saveAttachmentImage(Buffer.from("<svg>not png</svg>"), { attachmentsDir: dir }), (err: unknown) =>
			err instanceof AttachmentError && err.status === 415,
		);
	});

	it("saveAttachmentFile accepts both sniffed images and document files with sanitized names", () => {
		const dir = makeTempDir();
		const pdfBytes = Buffer.from("%PDF-1.4\n%fake-pdf\n");
		const pdf = saveAttachmentFile(pdfBytes, {
			prefix: "phone",
			attachmentsDir: dir,
			originalName: "../Lecture 01 (Final).pdf",
			mimeType: "application/pdf",
		});
		assert.equal(pdf.mimeType, "application/pdf");
		assert.match(pdf.filename, /^phone-\d{8}-\d{6}-[0-9a-f]{8}-Lecture-01-Final\.pdf$/);
		assert.equal(path.dirname(pdf.path), dir);
		assert.deepEqual(fs.readFileSync(pdf.path), pdfBytes);

		// Sniffed image retains true image mimeType & extension regardless of filename
		const png = saveAttachmentFile(VALID_PNG, {
			prefix: "phone",
			attachmentsDir: dir,
			originalName: "camera_snap.jpg",
		});
		assert.equal(png.mimeType, "image/png");
		assert.match(png.filename, /^phone-.*-camera_snap\.png$/);

		assert.throws(() => saveAttachmentFile(Buffer.alloc(0), { attachmentsDir: dir }), (err: unknown) =>
			err instanceof AttachmentError && err.status === 400,
		);
	});
});

describe("rankLanAddresses and phone upload HTTP server", () => {
	it("ranks real Wi-Fi/Ethernet adapters ahead of virtual/VPN NICs", () => {
		const ranked = rankLanAddresses({
			Loopback: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
			"vEthernet (WSL)": [{ address: "172.24.16.1", netmask: "255.255.240.0", family: "IPv4", mac: "00:15:5d:00:00:01", internal: false, cidr: "172.24.16.1/20" }],
			"VirtualBox Host-Only Network": [{ address: "192.168.56.1", netmask: "255.255.255.0", family: "IPv4", mac: "0a:00:27:00:00:00", internal: false, cidr: "192.168.56.1/24" }],
			Tailscale: [{ address: "100.80.1.2", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.80.1.2/10" }],
			"APIPA": [{ address: "169.254.10.20", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "169.254.10.20/16" }],
			"Wi-Fi": [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.42/24" }],
		});
		assert.equal(ranked[0]?.address, "192.168.1.42");
		assert.equal(ranked[0]?.recommended, true);
		assert.ok(!ranked.some((c) => c.address.startsWith("127.") || c.address.startsWith("169.254.")));
	});

	it("serves tokenized camera HTML, rejects wrong tokens, saves valid images, and closes cleanly", async () => {
		const dir = makeTempDir();
		const session = await createPhoneUploadSession({ host: "127.0.0.1", attachmentsDir: dir });
		assert.ok(session.port > 0);

		const badRes = await fetch(`http://127.0.0.1:${session.port}/p/wrong-token`);
		assert.equal(badRes.status, 404);

		const pageRes = await fetch(`http://127.0.0.1:${session.port}/p/${session.token}`);
		assert.equal(pageRes.status, 200);
		const html = await pageRes.text();
		assert.match(html, /capture="environment"/);
		assert.match(html, /multiple/);
		assert.match(html, /id="hd"/);
		assert.match(html, /XMLHttpRequest/);
		assert.ok(!html.includes("https://"), "mobile upload page must stay 100% offline/self-contained");
		assert.match(html, /id="tab-voice"/);
		assert.match(html, /id="reader-voice"/);
		const phoneBase = `http://127.0.0.1:${session.port}/p/${session.token}`;
		const worklet = await fetch(`${phoneBase}/assets/pcm-capture.js`);
		assert.equal(worklet.status, 200);
		assert.match(await worklet.text(), /registerProcessor/);
		assert.equal((await fetch(`${phoneBase}/voice/api/models`)).status, 200);
		assert.equal((await fetch(`${phoneBase}/voice/api/settings`)).status, 404);
		assert.equal((await fetch(`http://127.0.0.1:${session.port}/p/wrong-token/voice/api/models`)).status, 404);

		const pingRes = await fetch(`http://127.0.0.1:${session.port}/p/${session.token}/ping`);
		assert.equal(pingRes.status, 200);
		assert.equal(await pingRes.text(), "ok");

		const badUpload = await fetch(`http://127.0.0.1:${session.port}/p/${session.token}/upload`, {
			method: "POST",
			body: Buffer.from("not an image"),
		});
		assert.equal(badUpload.status, 415);

		const okUpload = await fetch(`http://127.0.0.1:${session.port}/p/${session.token}/upload`, {
			method: "POST",
			headers: { "Content-Type": "image/png" },
			body: VALID_PNG,
		});
		assert.equal(okUpload.status, 200);
		const uploadJson = await okUpload.json() as { ok: boolean; filename: string; mimeType: string };
		assert.equal(uploadJson.ok, true);
		assert.equal(uploadJson.mimeType, "image/png");

		const poll1 = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(poll1.active, true);
		assert.equal(poll1.uploads.length, 1);
		assert.equal(poll1.nextIndex, 1);
		assert.equal(fs.existsSync(poll1.uploads[0]!.path), true);

		const poll2 = pollPhoneUploadSession(session.sessionId, poll1.nextIndex);
		assert.equal(poll2.uploads.length, 0);
		assert.equal(poll2.nextIndex, 1);

		assert.equal(await closePhoneUploadSession(session.sessionId), true);
		assert.equal(pollPhoneUploadSession(session.sessionId, 0).active, false);
		await assert.rejects(() => fetch(`http://127.0.0.1:${session.port}/p/${session.token}`));
	});
});

describe("attachment Next API route handlers", () => {
	it("rejects invalid /api/attachments payload and manages /api/attachments/phone lifecycle", async () => {
		const badAttach = await postAttachmentRoute(new Request("http://localhost/api/attachments", {
			method: "POST",
			body: Buffer.from("plain text"),
		}));
		assert.equal(badAttach.status, 415);

		const startRes = await postPhoneRoute();
		assert.equal(startRes.status, 200);
		const session = await startRes.json() as { sessionId: string; token: string; port: number };
		assert.ok(session.sessionId && session.token && session.port > 0);

		const pollRes = await getPhoneRoute(new Request(`http://localhost/api/attachments/phone?sessionId=${session.sessionId}&since=0`));
		assert.equal(pollRes.status, 200);
		const pollJson = await pollRes.json() as { active: boolean; uploads: unknown[] };
		assert.equal(pollJson.active, true);
		assert.deepEqual(pollJson.uploads, []);

		const delRes = await deletePhoneRoute(new Request(`http://localhost/api/attachments/phone?sessionId=${session.sessionId}`, { method: "DELETE" }));
		assert.equal(delRes.status, 200);
		const delJson = await delRes.json() as { closed: boolean };
		assert.equal(delJson.closed, true);
	});
});


describe("phone upload cross-network tunnel support", () => {
	it("builds clean HTTPS tunnel URLs", () => {
		assert.equal(
			buildPhoneTunnelUploadUrl("https://abc123.lhr.life/", "tok+1/2"),
			"https://abc123.lhr.life/p/tok%2B1%2F2",
		);
	});

	it("manages tunnel spawner starting -> ready -> error transitions and closes tunnel handle on teardown", async () => {
		let capturedPort = 0;
		let callbacksRef: Parameters<PhoneTunnelSpawner>[1] | null = null;
		let tunnelClosed = false;
		const spawner: PhoneTunnelSpawner = (port, callbacks) => {
			capturedPort = port;
			callbacksRef = callbacks;
			return {
				close() {
					tunnelClosed = true;
				},
			};
		};

		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			tunnelSpawner: spawner,
		});
		assert.equal(capturedPort, session.port);
		assert.equal(session.tunnelStatus, "starting");
		assert.equal(session.tunnelUrl, null);

		callbacksRef!.onReady("https://demo-test.lhr.life");
		const readyPoll = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(readyPoll.tunnelStatus, "ready");
		assert.equal(readyPoll.tunnelUrl, "https://demo-test.lhr.life");
		assert.equal(readyPoll.tunnelError, null);

		callbacksRef!.onError("Tunnel dropped");
		const errPoll = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(errPoll.tunnelStatus, "error");
		assert.equal(errPoll.tunnelUrl, null);
		assert.equal(errPoll.tunnelError, "Tunnel dropped");

		assert.equal(await closePhoneUploadSession(session.sessionId), true);
		assert.equal(tunnelClosed, true);
	});

	it("keeps tunnel off under NODE_ENV=test route calls", async () => {
		const startRes = await postPhoneRoute();
		assert.equal(startRes.status, 200);
		const session = await startRes.json() as { sessionId: string; tunnelStatus?: string };
		assert.equal(session.tunnelStatus, "off");
		await deletePhoneRoute(new Request(`http://localhost/api/attachments/phone?sessionId=${session.sessionId}`, { method: "DELETE" }));
	});

	it("passes pingPath to tunnel spawner and resolves/locates cloudflared binary", async () => {
		let capturedPingPath: string | undefined;
		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			tunnelSpawner: (_port, callbacks) => {
				capturedPingPath = callbacks.pingPath;
				callbacks.onReady("https://fast-demo.trycloudflare.com");
				return { close() {} };
			},
		});
		assert.equal(capturedPingPath, `/p/${encodeURIComponent(session.token)}/ping`);
		assert.equal(session.tunnelStatus, "ready");
		assert.equal(session.tunnelUrl, "https://fast-demo.trycloudflare.com");
		await closePhoneUploadSession(session.sessionId);

		assert.deepEqual(resolveCloudflaredAsset("win32", "x64"), {
			assetName: "cloudflared-windows-amd64.exe",
			binaryName: "cloudflared.exe",
			archive: "none",
		});
		assert.deepEqual(resolveCloudflaredAsset("darwin", "arm64"), {
			assetName: "cloudflared-darwin-arm64.tgz",
			binaryName: "cloudflared",
			archive: "tgz",
		});
		assert.equal(resolveCloudflaredAsset("freebsd", "x64"), null);

		const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-find-test-"));
		try {
			const binName = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
			const binFile = path.join(tmpBinDir, binName);
			fs.writeFileSync(binFile, "stub");
			assert.equal(findInstalledCloudflared(tmpBinDir, { PATH: "" }), binFile);
		} finally {
			fs.rmSync(tmpBinDir, { recursive: true, force: true });
		}
	});

	it("pre-warms standby tunnel gateway safely and reuses it across sessions", async () => {
		let gatewayPort = 0;
		let probePath = "";
		let spawnCount = 0;
		await warmPhoneUploadTunnel({
			tunnelSpawner: (port, callbacks) => {
				spawnCount++;
				gatewayPort = port;
				probePath = callbacks.pingPath ?? "";
				callbacks.onReady("https://warm-demo.trycloudflare.com");
				return { close() {} };
			},
		});
		assert.equal(spawnCount, 1);
		assert.ok(gatewayPort > 0);
		assert.match(probePath, /^\/__probe\//);

		const probeRes = await fetch(`http://127.0.0.1:${gatewayPort}${probePath}`);
		assert.equal(probeRes.status, 200);
		assert.equal(await probeRes.text(), "ok");

		const noSessionRes = await fetch(`http://127.0.0.1:${gatewayPort}/p/fake-token`);
		assert.equal(noSessionRes.status, 404);

		// Creating a session reuses the warm standby tunnel immediately and rejects old tokens after close.
		const s1 = await createPhoneUploadSession({ host: "127.0.0.1", enableTunnel: true });
		assert.equal(s1.tunnelStatus, "ready");
		assert.equal(s1.tunnelUrl, "https://warm-demo.trycloudflare.com");

		// Warm POST route returns 200 and does not tear down an active session.
		const warmRes = await postPhoneRoute(new Request("http://localhost/api/attachments/phone", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ warm: true }),
		}));
		assert.equal(warmRes.status, 200);
		assert.equal(pollPhoneUploadSession(s1.sessionId, 0).active, true);

		const livePageRes = await fetch(`http://127.0.0.1:${gatewayPort}/p/${encodeURIComponent(s1.token)}`);
		assert.equal(livePageRes.status, 200);

		await closePhoneUploadSession(s1.sessionId);
		const afterCloseRes = await fetch(`http://127.0.0.1:${gatewayPort}/p/${encodeURIComponent(s1.token)}`);
		assert.equal(afterCloseRes.status, 404);

		const s2 = await createPhoneUploadSession({ host: "127.0.0.1", enableTunnel: true });
		assert.equal(s2.tunnelStatus, "ready");
		assert.equal(s2.tunnelUrl, "https://warm-demo.trycloudflare.com");
		// Reusing an active session returns the same sessionId/token/port instead of returning 404 on phone.
		const reused = await createPhoneUploadSession({ host: "127.0.0.1", enableTunnel: true, reuseExisting: true });
		assert.equal(reused.sessionId, s2.sessionId);
		assert.equal(reused.token, s2.token);
		assert.equal(reused.port, s2.port);
		await closePhoneUploadSession(s2.sessionId);
	});

	it("falls back to OS DNS in waitForTunnelReadiness when public DNS port 53 is blocked", async () => {
		let osCalls = 0;
		let fetchCalls = 0;
		const ok = await waitForTunnelReadiness(
			"https://demo-fallback.trycloudflare.com",
			"/__probe/test",
			() => false,
			500,
			{
				pollIntervalMs: 5,
				resolvePublic: async () => {
					throw Object.assign(new Error("queryA ETIMEOUT"), { code: "ETIMEOUT" });
				},
				lookupOs: async () => {
					osCalls++;
					return "104.16.231.132";
				},
				fetchFn: async () => {
					fetchCalls++;
					if (fetchCalls < 2) {
						throw new Error("OS DNS lag");
					}
					return new Response("ok", { status: 200 });
				},
			},
		);
		assert.equal(ok, true);
		assert.equal(osCalls, 1);
		assert.equal(fetchCalls, 2);

		const cancelled = await waitForTunnelReadiness(
			"https://demo-cancelled.trycloudflare.com",
			"/__probe/test",
			() => true,
			500,
			{
				pollIntervalMs: 5,
				resolvePublic: async () => ["104.16.231.132"],
				lookupOs: async () => "104.16.231.132",
				fetchFn: async () => new Response("ok", { status: 200 }),
			},
		);
		assert.equal(cancelled, false);
	});

	it("restarts standby tunnel when host switches Wi-Fi networks", async () => {
		const wifiA: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
			"Wi-Fi": [
				{
					address: "192.168.1.42",
					netmask: "255.255.255.0",
					family: "IPv4",
					mac: "00:11:22:33:44:55",
					internal: false,
					cidr: "192.168.1.42/24",
				},
			],
		};
		const wifiB: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
			"Wi-Fi": [
				{
					address: "10.20.30.40",
					netmask: "255.255.255.0",
					family: "IPv4",
					mac: "00:11:22:33:44:55",
					internal: false,
					cidr: "10.20.30.40/24",
				},
			],
		};

		let spawnCount = 0;
		let closedCount = 0;
		const spawner: PhoneTunnelSpawner = (_port, callbacks) => {
			const idx = ++spawnCount;
			callbacks.onReady(`https://switch-${idx}.trycloudflare.com`);
			return {
				close() {
					closedCount++;
				},
			};
		};

		await warmPhoneUploadTunnel({ interfaces: wifiA, tunnelSpawner: spawner });
		assert.equal(spawnCount, 1);

		// Same Wi-Fi signature keeps warm tunnel alive.
		await warmPhoneUploadTunnel({ interfaces: wifiA, tunnelSpawner: spawner });
		assert.equal(spawnCount, 1);
		assert.equal(closedCount, 0);

		// Virtual/VPN adapter churn (WSL, Tailscale) keeps the live tunnel running.
		const wifiAWithVirtual: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
			...wifiA,
			"vEthernet (WSL)": [
				{
					address: "172.24.128.1",
					netmask: "255.255.240.0",
					family: "IPv4",
					mac: "00:15:5d:00:00:01",
					internal: false,
					cidr: "172.24.128.1/20",
				},
			],
			Tailscale: [
				{
					address: "100.88.12.34",
					netmask: "255.255.255.255",
					family: "IPv4",
					mac: "00:00:00:00:00:00",
					internal: false,
					cidr: "100.88.12.34/32",
				},
			],
		};
		await warmPhoneUploadTunnel({ interfaces: wifiAWithVirtual, tunnelSpawner: spawner });
		assert.equal(spawnCount, 1);
		assert.equal(closedCount, 0);

		// Different Wi-Fi subnet invalidates stale handle and spawns fresh tunnel.
		await warmPhoneUploadTunnel({ interfaces: wifiB, tunnelSpawner: spawner });
		assert.equal(spawnCount, 2);
		assert.equal(closedCount, 1);
	});

	it("keeps sessions alive for 12 hours and skips redundant warm probes while active", async () => {
		await stopPhoneUploadTunnel();
		let spawnCount = 0;
		const spawner: PhoneTunnelSpawner = (_port, cb) => {
			spawnCount++;
			cb.onReady(`https://sticky-${spawnCount}.trycloudflare.com`);
			return { close() {} };
		};
		await warmPhoneUploadTunnel({ tunnelSpawner: spawner });
		const session = await createPhoneUploadSession({ host: "127.0.0.1", enableTunnel: true });
		assert.ok(session.expiresAt - Date.now() >= 11.5 * 60 * 60 * 1000, "expected 12h session TTL");
		await warmPhoneUploadTunnel();
		assert.equal(spawnCount, 1);
		assert.equal(pollPhoneUploadSession(session.sessionId, 0).tunnelUrl, "https://sticky-1.trycloudflare.com");
		await closePhoneUploadSession(session.sessionId);
		await stopPhoneUploadTunnel();
	});

	it("extracts latest rotated *.lhr.life URL and ignores localhost.run admin links", () => {
		const banner = [
			"\x1b[32me022677bffd8a6.app.lhr.life tunneled with tls termination, https://e022677bffd8a6.app.lhr.life\x1b[0m",
			"For a long-lived, stable domain, get a custom domain plan at https://admin.localhost.run/",
			"This domain periodically rotates to a new one.",
			"fresh9988aabb11.app.lhr.life tunneled with tls termination, https://fresh9988aabb11.app.lhr.life",
		].join("\n");
		assert.equal(extractLatestLhrUrl(banner), "https://fresh9988aabb11.app.lhr.life");
		assert.equal(extractLatestLhrUrl("Visit https://admin.localhost.run/ for plans"), null);
	});

	it("rejects HTTP 200 HTML error pages in probeTunnelUrl and waitForTunnelReadiness", async () => {
		const fakeNoTunnelHtml = "<html><body><h1>No tunnel here</h1></body></html>";
		assert.equal(
			await probeTunnelUrl(
				"https://stale.app.lhr.life",
				"/__probe/test",
				500,
				async () => new Response(fakeNoTunnelHtml, { status: 200, headers: { "Content-Type": "text/html" } }),
			),
			false,
		);
		assert.equal(
			await probeTunnelUrl(
				"https://alive.trycloudflare.com",
				"/__probe/test",
				500,
				async () => new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } }),
			),
			true,
		);

		let attempt = 0;
		const readyAfterRealOk = await waitForTunnelReadiness(
			"https://demo-probe-body.trycloudflare.com",
			"/__probe/test",
			() => false,
			300,
			{
				pollIntervalMs: 5,
				resolvePublic: async () => ["104.16.231.132"],
				lookupOs: async () => "104.16.231.132",
				fetchFn: async () => {
					attempt++;
					return attempt === 1
						? new Response(fakeNoTunnelHtml, { status: 200 })
						: new Response("ok", { status: 200 });
				},
			},
		);
		assert.equal(readyAfterRealOk, true);
		assert.equal(attempt, 2);

		const stuckHtml = await waitForTunnelReadiness(
			"https://demo-stuck-html.trycloudflare.com",
			"/__probe/test",
			() => false,
			80,
			{
				pollIntervalMs: 5,
				resolvePublic: async () => ["104.16.231.132"],
				lookupOs: async () => "104.16.231.132",
				fetchFn: async () => new Response(fakeNoTunnelHtml, { status: 200 }),
			},
		);
		assert.equal(stuckHtml, false);
	});

	it("replaces dead standby tunnel when healthCheck returns false and reuses healthy standby", async () => {
		let staleClosed = 0;
		const staleSpawner: PhoneTunnelSpawner = (_port, callbacks) => {
			callbacks.onReady("https://dead-old.lhr.life");
			return {
				close() {
					staleClosed++;
				},
			};
		};
		const freshSpawner: PhoneTunnelSpawner = (_port, callbacks) => {
			callbacks.onReady("https://fresh-ok.trycloudflare.com");
			return { close() {} };
		};

		await warmPhoneUploadTunnel({ tunnelSpawner: staleSpawner });
		// Failing healthCheck closes stale handle and starts freshSpawner.
		await warmPhoneUploadTunnel({
			tunnelSpawner: freshSpawner,
			healthCheck: async () => false,
		});
		assert.equal(staleClosed, 1);

		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			healthCheck: async (url, pingPath) => {
				assert.equal(url, "https://fresh-ok.trycloudflare.com");
				assert.match(pingPath, /^\/__probe\//);
				return true;
			},
		});
		assert.equal(session.tunnelStatus, "ready");
		assert.equal(session.tunnelUrl, "https://fresh-ok.trycloudflare.com");
		await closePhoneUploadSession(session.sessionId);
	});

	it("auto-reconnects standby tunnel when active session's tunnel drops unexpectedly", async () => {
		await stopPhoneUploadTunnel();
		let spawnCount = 0;
		let latestCb: Parameters<PhoneTunnelSpawner>[1] | null = null;
		const spawner: PhoneTunnelSpawner = (_port, cb) => {
			const idx = ++spawnCount;
			latestCb = cb;
			cb.onReady(`https://reconnect-${idx}.lhr.life`);
			return { close() {} };
		};

		await warmPhoneUploadTunnel({ tunnelSpawner: spawner, reconnectDelayMs: 25 });
		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			reconnectDelayMs: 25,
		});
		assert.equal(session.tunnelStatus, "ready");
		assert.equal(session.tunnelUrl, "https://reconnect-1.lhr.life");

		// Simulate tunnel dropping unexpectedly while session is active -> auto-reconnects
		latestCb!.onError("Cross-network tunnel disconnected");
		const midPoll = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(midPoll.tunnelStatus, "starting");

		await new Promise((resolve) => setTimeout(resolve, 90));
		assert.equal(spawnCount, 2);
		const recovered = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(recovered.tunnelStatus, "ready");
		assert.equal(recovered.tunnelUrl, "https://reconnect-2.lhr.life");

		await closePhoneUploadSession(session.sessionId);
		await stopPhoneUploadTunnel();
	});

	it("reuses active Named Tunnel provider without spawning Quick Tunnel or hitting 429", async () => {
		registerNamedTunnelProvider(() => ({ url: "https://study.example.com", status: "ready", passwordLoginActive: true }));
		try {
			const session = await createPhoneUploadSession({
				host: "127.0.0.1",
				enableTunnel: true,
			});
			assert.equal(session.tunnelStatus, "ready");
			assert.equal(session.tunnelUrl, "https://study.example.com");
			assert.equal(session.namedTunnelUrl, "https://study.example.com");
			assert.equal(session.passwordLoginActive, true);
			assert.equal(session.quickTunnelStatus, undefined);

			// Opt-in Quick HTTPS fallback starts standby tunnel while keeping sessionId/token & Named Tunnel intact.
			await stopPhoneUploadTunnel();
			let fallbackSpawns = 0;
			const fallbackSpawner: PhoneTunnelSpawner = (_port, cb) => {
				fallbackSpawns++;
				cb.onReady(`https://backup-${fallbackSpawns}.trycloudflare.com`);
				return { close() {} };
			};
			const withFallback = await createPhoneUploadSession({
				host: "127.0.0.1",
				enableTunnel: true,
				reuseExisting: true,
				forceQuickTunnel: true,
				tunnelSpawner: fallbackSpawner,
			});
			assert.equal(withFallback.sessionId, session.sessionId);
			assert.equal(withFallback.token, session.token);
			assert.equal(withFallback.namedTunnelUrl, "https://study.example.com");
			assert.equal(withFallback.quickTunnelStatus, "ready");
			assert.equal(withFallback.quickTunnelUrl, "https://backup-1.trycloudflare.com");

			const polled = pollPhoneUploadSession(session.sessionId, 0);
			assert.equal(polled.tunnelStatus, "ready");
			assert.equal(polled.tunnelUrl, "https://study.example.com");
			assert.equal(polled.quickTunnelStatus, "ready");
			assert.equal(polled.quickTunnelUrl, "https://backup-1.trycloudflare.com");

			// Refreshing fallback Quick HTTPS rotates only the standby tunnel, preserving sessionId/token and Named Tunnel.
			const refreshed = await createPhoneUploadSession({
				host: "127.0.0.1",
				enableTunnel: true,
				reuseExisting: true,
				forceQuickTunnel: true,
				refreshTunnel: true,
				tunnelSpawner: fallbackSpawner,
			});
			assert.equal(refreshed.sessionId, session.sessionId);
			assert.equal(refreshed.token, session.token);
			assert.equal(refreshed.namedTunnelUrl, "https://study.example.com");
			assert.equal(refreshed.quickTunnelUrl, "https://backup-2.trycloudflare.com");
			assert.equal(fallbackSpawns, 2);

			await closePhoneUploadSession(session.sessionId);
			await stopPhoneUploadTunnel();
		} finally {
			registerNamedTunnelProvider(null);
		}
	});
});

describe("mobile companion Markdown tables and flashcard rating safeguards", () => {
	it("parses mobile HTML script cleanly and renders Markdown tables, inline code, math, and ordered lists", () => {
		const html = buildMobileHtml("/p/tok/upload");
		const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
		assert.equal(scriptMatches.length, 1);
		const scriptBody = scriptMatches[0]![1]!;
		assert.doesNotThrow(() => new Function(scriptBody), "mobile script must stay syntactically valid ES5");

		for (const marker of ["pollGen", "companionSeq", "ratingInFlight", "forceCollapse", ".table-wrap", ".rate-btn:disabled"]) {
			assert.ok(html.includes(marker), `expected mobile HTML to include safeguard ${marker}`);
		}

		// Extract escapeHtml through renderRichMath cleanly to exercise the exact mobile parser.
		const fnStart = scriptBody.indexOf("function escapeHtml(");
		const fnEnd = scriptBody.indexOf("function fetchWithTimeout(");
		assert.ok(fnStart >= 0 && fnEnd > fnStart);
		const parserChunk = scriptBody.slice(fnStart, fnEnd);
		const sandbox = { window: {} as Record<string, unknown>, katexFallbackUsed: false };
		const renderRichMath = vm.runInNewContext(
			`(function () {\n${parserChunk}\nreturn renderRichMath;\n})()`,
			sandbox,
		) as (raw: string) => string;

		const tableMd = [
			"Có hai dòng đều dùng `.resolve()`, song **thứ được resolve khác nhau**:",
			"",
			"| Biểu thức | Nó bắt đầu từ đâu? |",
			"|---|---|",
			"| `args.config.resolve()` | Đường dẫn bạn gõ; nếu tương đối thì tính từ thư mục đang đứng. |",
			"| `Path(__file__).resolve().parents[1]` | Đường dẫn của chính `common.py`; lấy thư mục `src`, rồi lên gốc repo. |",
		].join("\n");
		const renderedTable = renderRichMath(tableMd);
		assert.match(renderedTable, /<div class='table-wrap'><table><thead><tr><th>Biểu thức<\/th><th>Nó bắt đầu từ đâu\?<\/th><\/tr><\/thead><tbody>/);
		assert.match(renderedTable, /<td><code>args\.config\.resolve\(\)<\/code><\/td>/);
		assert.match(renderedTable, /<td><code>Path\(__file__\)\.resolve\(\)\.parents\[1\]<\/code><\/td>/);
		assert.ok(!renderedTable.includes("|---|"), "table separator must not leak into raw text");
		assert.ok(!renderedTable.includes("<em>"), "underscores inside inline code must not turn into <em>");

		const richFeatures = renderRichMath([
			"| Col A | Col B | Col C |",
			"|:---|:---:|---:|",
			"| left \\| pipe | `$|x|$` | right |",
			"",
			"1. Bước một",
			"2. Bước hai",
			"",
			"---",
			"",
			"```python\r\nprint(1)\r\n```",
		].join("\r\n"));
		assert.match(richFeatures, /<th style='text-align:center'>Col B<\/th>/);
		assert.match(richFeatures, /<th style='text-align:right'>Col C<\/th>/);
		assert.match(richFeatures, /<td style='text-align:left'>left \| pipe<\/td>/);
		assert.match(richFeatures, /<td style='text-align:center'><code>\$\|x\|\$<\/code><\/td>/);
		assert.match(richFeatures, /<ol><li>Bước một<\/li><li>Bước hai<\/li><\/ol>/);
		assert.match(richFeatures, /<hr class='rich-hr' \/>/);
		assert.match(richFeatures, /<pre>print\(1\)<\/pre>/);
	});

	it("wraps bare math statements and advances flashcards cleanly via HTTP POST /companion/rate", async () => {
		const dir = makeTempDir();
		const fcFile = path.join(dir, "flashcards.json");
		const examPrepFile = path.join(dir, "exam-prep.json");
		const plannerFile = path.join(dir, "planner.json");
		const chatsDir = path.join(dir, "chats");
		fs.mkdirSync(chatsDir, { recursive: true });

		const pastDue = Date.now() - 3600_000;
		fs.writeFileSync(
			fcFile,
			JSON.stringify({
				version: 1,
				revision: 1,
				settings: { dayStart: 4 },
				decks: [],
				propositions: {
					prop_due: {
						id: "prop_due",
						name: "Inverse Adjugate",
						statement: "Cho ma trận A, ta có C^T = D A^(-1).",
						cues: [{ id: "cue_1", question: "Tích bằng $C^T$?", answer: "$D A^{-1}$", latestRating: 1 }],
						schedule: {
							due: pastDue,
							stability: 0.2,
							difficulty: 6.4,
							elapsed_days: 0,
							scheduled_days: 0,
							reps: 1,
							lapses: 0,
							learning_steps: 0,
							state: 1,
							last_review: pastDue - 60_000,
						},
						learningCueId: "cue_1",
						firstReviewedAt: pastDue - 60_000,
						version: 1,
					},
					prop_new: {
						id: "prop_new",
						name: "Next Card",
						statement: "Next statement",
						cues: [{ id: "cue_2", question: "Next Q?", answer: "Next A", latestRating: null }],
						schedule: { due: 0, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, reps: 0, lapses: 0, state: 0 },
						version: 1,
					},
				},
				reviews: [],
			}),
			"utf8",
		);

		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			attachmentsDir: dir,
			flashcardsFile: fcFile,
			examPrepFile,
			plannerFile,
			chatsDir,
		});
		const base = `http://127.0.0.1:${session.port}/p/${encodeURIComponent(session.token)}`;

		const stateRes = await fetch(`${base}/companion`);
		assert.equal(stateRes.status, 200);
		const stateJson = (await stateRes.json()) as {
			totalDue: number;
			dueCards: Array<{ propositionId: string; cueId: string; statement: string }>;
		};
		assert.equal(stateJson.totalDue, 1);
		assert.equal(stateJson.dueCards[0]?.propositionId, "prop_due");
		assert.match(stateJson.dueCards[0]?.statement ?? "", /\$/);

		const badJsonRes = await fetch(`${base}/companion/rate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{not-json",
		});
		assert.equal(badJsonRes.status, 400);

		const badRatingRes = await fetch(`${base}/companion/rate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ propositionId: "prop_due", cueId: "cue_1", rating: 9 }),
		});
		assert.equal(badRatingRes.status, 400);

		const rateRes = await fetch(`${base}/companion/rate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ propositionId: "prop_due", cueId: "cue_1", rating: 3 }),
		});
		assert.equal(rateRes.status, 200);
		const rateJson = (await rateRes.json()) as {
			ok: boolean;
			state: { totalDue: number; dueCards: Array<{ propositionId: string }> };
		};
		assert.equal(rateJson.ok, true);
		assert.equal(rateJson.state.totalDue, 0);
		assert.equal(rateJson.state.dueCards[0]?.propositionId, "prop_new");

		const persisted = JSON.parse(fs.readFileSync(fcFile, "utf8")) as {
			revision: number;
			reviews: Array<{ source: string; propositionId: string; rating: number }>;
		};
		assert.equal(persisted.revision, 2);
		assert.equal(persisted.reviews.length, 1);
		assert.equal(persisted.reviews[0]?.source, "mobile-companion");
		assert.equal(persisted.reviews[0]?.propositionId, "prop_due");
		assert.equal(persisted.reviews[0]?.rating, 3);
	});

	it("keeps auto-reconnecting standby tunnel past 6 drops while active session is open", async () => {
		await stopPhoneUploadTunnel();
		let spawnCount = 0;
		let latestCb: Parameters<PhoneTunnelSpawner>[1] | null = null;
		const spawner: PhoneTunnelSpawner = (_port, cb) => {
			const idx = ++spawnCount;
			latestCb = cb;
			cb.onReady(`https://longrun-${idx}.trycloudflare.com`);
			return { close() {} };
		};

		await warmPhoneUploadTunnel({ tunnelSpawner: spawner, reconnectDelayMs: 10 });
		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			reconnectDelayMs: 10,
		});
		assert.equal(session.tunnelStatus, "ready");

		for (let drop = 1; drop <= 7; drop++) {
			latestCb!.onError("Cross-network tunnel disconnected");
			await new Promise((resolve) => setTimeout(resolve, 35));
		}

		assert.equal(spawnCount, 8);
		const recovered = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(recovered.tunnelStatus, "ready");
		assert.equal(recovered.tunnelUrl, "https://longrun-8.trycloudflare.com");

		await closePhoneUploadSession(session.sessionId);
		await stopPhoneUploadTunnel();
	});

	it("self-heals standby tunnel from error state during pollPhoneUploadSession", async () => {
		await stopPhoneUploadTunnel();
		let spawnCount = 0;
		let latestCb: Parameters<PhoneTunnelSpawner>[1] | null = null;
		const spawner: PhoneTunnelSpawner = (_port, cb) => {
			const idx = ++spawnCount;
			latestCb = cb;
			cb.onReady(`https://pollheal-${idx}.trycloudflare.com`);
			return { close() {} };
		};

		await warmPhoneUploadTunnel({ tunnelSpawner: spawner, reconnectDelayMs: 10, autoReconnect: false });
		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			enableTunnel: true,
			reconnectDelayMs: 10,
		});
		assert.equal(session.tunnelStatus, "ready");

		latestCb!.onError("Cross-network tunnel disconnected");
		const firstPoll = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(firstPoll.tunnelStatus, "starting");

		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(spawnCount, 2);
		const recovered = pollPhoneUploadSession(session.sessionId, 0);
		assert.equal(recovered.tunnelStatus, "ready");
		assert.equal(recovered.tunnelUrl, "https://pollheal-2.trycloudflare.com");

		await closePhoneUploadSession(session.sessionId);
		await stopPhoneUploadTunnel();
	});

	it("bridges legacy chat notes, session-notes markdown files, Mobile Companion, and backup", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-bridge-"));
		const chatsDir = path.join(tmpDir, "chats");
		const notesDir = path.join(tmpDir, "core-plugin-data", "session-notes");
		fs.mkdirSync(chatsDir, { recursive: true });
		const chatId = "chat_notes_bridge_1";
		const chatPath = path.join(chatsDir, `${chatId}.json`);
		fs.writeFileSync(
			chatPath,
			JSON.stringify({
				id: chatId,
				title: "Linear Algebra",
				kind: "teach",
				notes: "Legacy note line",
				messages: [],
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
			"utf8",
		);

		try {
			seedSessionNoteFromLegacyChat({ id: chatId, kind: "teach", notes: "Legacy note line" }, { chatsDir });
			const mdPath = path.join(notesDir, `${chatId}.md`);
			assert.equal(fs.readFileSync(mdPath, "utf8"), "Legacy note line");

			// Desktop Session Notes update takes precedence when read from Mobile Companion
			fs.writeFileSync(mdPath, "Updated on desktop", "utf8");
			const detail = getMobileCompanionSessionDetail(chatId, { chatsDir });
			assert.equal(detail.notes, "Updated on desktop");

			// Mobile Companion update syncs both .md and chat.notes
			const writeRes = await appendMobileCompanionSessionNoteOrReply(
				{ chatId, note: "Edited from mobile" },
				{ chatsDir },
			);
			assert.equal(writeRes.session.notes, "Edited from mobile");
			assert.equal(fs.readFileSync(mdPath, "utf8"), "Edited from mobile");
			const updatedRecord = JSON.parse(fs.readFileSync(chatPath, "utf8")) as { notes?: string };
			assert.equal(updatedRecord.notes, "Edited from mobile");

			// Backup & restore preserve core-plugin-data/session-notes/*.md
			const bundle = exportLearningBackup(tmpDir);
			assert.equal(bundle.files[`core-plugin-data/session-notes/${chatId}.md`], "Edited from mobile");

			const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notes-restore-"));
			try {
				importLearningBackup(bundle, restoreDir);
				assert.equal(
					fs.readFileSync(path.join(restoreDir, "core-plugin-data", "session-notes", `${chatId}.md`), "utf8"),
					"Edited from mobile",
				);
			} finally {
				fs.rmSync(restoreDir, { recursive: true, force: true });
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("continues to retry and SSH fallback when Cloudflare readiness failure kills child and emits close", async () => {
		const makeFakeChild = () => {
			const child = new EventEmitter() as EventEmitter & {
				stdout: EventEmitter;
				stderr: EventEmitter;
				killed: boolean;
				kill: () => boolean;
			};
			child.stdout = new EventEmitter();
			child.stderr = new EventEmitter();
			child.killed = false;
			child.kill = () => {
				if (!child.killed) {
					child.killed = true;
					queueMicrotask(() => child.emit("close", null));
				}
				return true;
			};
			return child;
		};

		const spawnedKinds: string[] = [];
		const readyUrls: string[] = [];
		const errorMessages: string[] = [];
		let readinessCalls = 0;

		const handle = defaultPhoneTunnelSpawner(
			4567,
			{
				pingPath: "/__probe/test",
				onReady: (url) => readyUrls.push(url),
				onError: (msg) => errorMessages.push(msg),
			},
			{
				cfRetryDelayMs: 5,
				ensureBinaryFn: async () => "mock-cloudflared",
				waitForReadinessFn: async () => {
					readinessCalls++;
					// Fail Cloudflare attempts 1 & 2, succeed on SSH fallback attempt 3
					return readinessCalls >= 3;
				},
				spawnFn: ((command: string) => {
					const child = makeFakeChild();
					const kind = command.includes("cloudflared") ? "cf" : "ssh";
					spawnedKinds.push(kind);
					queueMicrotask(() => {
						if (kind === "cf") {
							const idx = spawnedKinds.filter((k) => k === "cf").length;
							child.stderr.emit(
								"data",
								`https://cf-attempt-${idx}.trycloudflare.com\nRegistered tunnel connection\n`,
							);
						} else {
							child.stdout.emit(
								"data",
								"fallback.app.lhr.life tunneled with tls termination, https://fallback.app.lhr.life\n",
							);
						}
					});
					return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
				}) as typeof import("node:child_process").spawn,
			},
		);

		try {
			await new Promise((r) => setTimeout(r, 80));
			assert.deepEqual(spawnedKinds, ["cf", "cf", "ssh"]);
			assert.deepEqual(errorMessages, []);
			assert.deepEqual(readyUrls, ["https://fallback.app.lhr.life"]);
		} finally {
			handle.close();
		}
	});

	it("avoids poisoning OS DNS cache during initial ENOTFOUND propagation window", async () => {
		let publicCalls = 0;
		let osCallsAtResolve = 0;
		let osCallsTotal = 0;

		const ok = await waitForTunnelReadiness(
			"https://demo-propagation.trycloudflare.com",
			"/__probe/test",
			() => false,
			300,
			{
				pollIntervalMs: 10,
				resolvePublic: async () => {
					publicCalls++;
					if (publicCalls < 3) {
						throw Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" });
					}
					osCallsAtResolve = osCallsTotal;
					return ["104.16.230.132"];
				},
				lookupOs: async () => {
					osCallsTotal++;
					return "104.16.230.132";
				},
				fetchFn: async () => new Response("ok", { status: 200 }),
			},
		);

		assert.equal(ok, true);
		assert.equal(osCallsAtResolve, 0);
		assert.doesNotThrow(() => findInstalledCloudflared());
	});

	it("compresses mobile companion HTML/JSON, embeds initial state, lazy-loads KaTeX/voice, and honors ETag 304", async () => {
		const dir = makeTempDir();
		const chatsDir = path.join(dir, "chats");
		fs.mkdirSync(chatsDir, { recursive: true });
		const fcFile = path.join(dir, "flashcards.json");
		fs.writeFileSync(fcFile, JSON.stringify({ version: 1, propositions: {}, reviews: [] }), "utf8");

		const session = await createPhoneUploadSession({
			host: "127.0.0.1",
			attachmentsDir: dir,
			flashcardsFile: fcFile,
			examPrepFile: path.join(dir, "exam-prep.json"),
			plannerFile: path.join(dir, "planner.json"),
			chatsDir,
			enableTunnel: false,
		});

		try {
			const base = `http://127.0.0.1:${session.port}/p/${session.token}`;

			const htmlRes = await fetch(base, { headers: { "Accept-Encoding": "gzip" } });
			assert.equal(htmlRes.status, 200);
			assert.equal(htmlRes.headers.get("content-encoding"), "gzip");
			const html = await htmlRes.text();
			assert.ok(html.includes("var INITIAL_COMPANION_STATE = {"));
			assert.ok(!/<link\b[^>]*rel=["']stylesheet["'][^>]*katex\.min\.css/i.test(html));
			assert.ok(!/<script\b[^>]*src=["'][^"']*phone-voice\.js["']/i.test(html));
			assert.ok(!/<script\b[^>]*src=["'][^"']*katex\.min\.js["']/i.test(html));

			const stateRes = await fetch(`${base}/companion`, { headers: { "Accept-Encoding": "gzip" } });
			assert.equal(stateRes.status, 200);
			assert.ok(stateRes.headers.get("content-type")?.includes("application/json"));

			const assetRes = await fetch(`${base}/assets/katex.min.js`, { headers: { "Accept-Encoding": "gzip" } });
			assert.equal(assetRes.status, 200);
			assert.equal(assetRes.headers.get("content-encoding"), "gzip");
			const etag = assetRes.headers.get("etag");
			assert.ok(etag);
			await assetRes.arrayBuffer();

			const cachedRes = await fetch(`${base}/assets/katex.min.js`, {
				headers: { "If-None-Match": etag! },
			});
			assert.equal(cachedRes.status, 304);
		} finally {
			await closePhoneUploadSession(session.sessionId);
		}
	});

	it("respects custom requestTimeoutMs in waitForTunnelReadiness for slow free-tier tunnels", async () => {
		let attempts = 0;
		const ok = await waitForTunnelReadiness(
			"https://slow-ssh-demo.app.lhr.life",
			"/__probe/test",
			() => false,
			1_200,
			{
				pollIntervalMs: 10,
				requestTimeoutMs: 500,
				resolvePublic: async () => ["54.172.225.3"],
				lookupOs: async () => "54.172.225.3",
				fetchFn: async (_url, init) => {
					attempts++;
					return await new Promise<Response>((resolve, reject) => {
						const t = setTimeout(() => resolve(new Response("ok", { status: 200 })), 120);
						init?.signal?.addEventListener("abort", () => {
							clearTimeout(t);
							reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
						});
					});
				},
			},
		);

		assert.equal(ok, true);
		assert.equal(attempts, 1);
	});

	it("launches parallel SSH fallback when Cloudflare readiness stalls past headstart and closes stalled Cloudflare", async () => {
		const spawnedKinds: string[] = [];
		let cfKilled = false;
		const readyUrls: string[] = [];
		const errors: string[] = [];

		const handle = defaultPhoneTunnelSpawner(
			4567,
			{
				pingPath: "/__probe/test",
				onReady: (url) => readyUrls.push(url),
				onError: (msg) => errors.push(msg),
			},
			{
				cfParallelSshHeadstartMs: 30,
				cfStartupTimeoutMs: 5_000,
				cfReadinessTimeoutMs: 5_000,
				ensureBinaryFn: async () => "mock-cloudflared",
				waitForReadinessFn: async (url) => {
					if (url.includes("trycloudflare")) {
						await new Promise((r) => setTimeout(r, 500));
						return false;
					}
					return true;
				},
				spawnFn: ((command: string) => {
					const child = new EventEmitter() as EventEmitter & {
						stdout: EventEmitter;
						stderr: EventEmitter;
						kill: () => boolean;
					};
					child.stdout = new EventEmitter();
					child.stderr = new EventEmitter();
					const kind = command.includes("cloudflared") ? "cf" : "ssh";
					spawnedKinds.push(kind);
					child.kill = () => {
						if (kind === "cf") cfKilled = true;
						queueMicrotask(() => child.emit("close", null));
						return true;
					};
					queueMicrotask(() => {
						if (kind === "cf") {
							child.stderr.emit("data", "https://stalled-dns.trycloudflare.com\nRegistered tunnel connection\n");
						} else {
							child.stdout.emit("data", "https://fast-race.app.lhr.life\n");
						}
					});
					return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
				}) as typeof import("node:child_process").spawn,
			},
		);

		try {
			await new Promise((r) => setTimeout(r, 150));
			assert.deepEqual(spawnedKinds, ["cf", "ssh"]);
			assert.deepEqual(readyUrls, ["https://fast-race.app.lhr.life"]);
			assert.deepEqual(errors, []);
			assert.equal(cfKilled, true);
		} finally {
			handle.close();
		}
	});

	it("claims free Tailscale Funnel port without disturbing existing port 443 and disables on close", async () => {
		const dir = makeTempDir();
		const claimsFile = path.join(dir, "tailscale-funnel-claims.json");
		const executedArgs: string[][] = [];
		const readyUrls: string[] = [];

		const handle = await startTailscaleFunnelTunnel(
			5123,
			{
				pingPath: "/__probe/ts",
				onReady: (url) => readyUrls.push(url),
				onError: (msg) => assert.fail(`Unexpected error: ${msg}`),
			},
			{
				findBinaryFn: () => "mock-tailscale",
				claimsFilePath: claimsFile,
				waitForReadinessFn: async (url) => url === "https://qmh.tail4c075b.ts.net:8443",
				execFn: async (_bin, args) => {
					executedArgs.push(args);
					if (args[0] === "status") {
						return {
							stdout: JSON.stringify({
								BackendState: "Running",
								Self: {
									DNSName: "qmh.tail4c075b.ts.net.",
									Capabilities: ["funnel", "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000"],
								},
							}),
							stderr: "",
						};
					}
					if (args[0] === "serve" && args[1] === "status") {
						return {
							stdout: JSON.stringify({
								TCP: { "443": { HTTPS: true } },
								Web: {
									"qmh.tail4c075b.ts.net:443": {
										Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } },
									},
								},
							}),
							stderr: "",
						};
					}
					return { stdout: "", stderr: "" };
				},
			},
		);

		assert.ok(handle);
		assert.deepEqual(readyUrls, ["https://qmh.tail4c075b.ts.net:8443"]);
		assert.ok(
			executedArgs.some(
				(args) =>
					args[0] === "funnel" &&
					args.includes("--https=8443") &&
					args.includes("http://127.0.0.1:5123"),
			),
		);
		assert.equal(fs.existsSync(claimsFile), true);

		handle.close();
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(
			executedArgs.some((args) => args[0] === "funnel" && args[1] === "--https=8443" && args[2] === "off"),
		);
		assert.equal(fs.existsSync(claimsFile), false);
	});

	it("falls back cleanly from unavailable Tailscale Funnel to Cloudflare/SSH spawner", async () => {
		const readyUrls: string[] = [];
		const handle = defaultPhoneTunnelSpawner(
			4567,
			{
				pingPath: "/__probe/fallback",
				onReady: (url) => readyUrls.push(url),
				onError: (msg) => assert.fail(`Unexpected error: ${msg}`),
			},
			{
				tryTailscaleFunnelFn: async () => null,
				ensureBinaryFn: async () => null,
				waitForReadinessFn: async () => true,
				spawnFn: (() => {
					const child = new EventEmitter() as EventEmitter & {
						stdout: EventEmitter;
						stderr: EventEmitter;
						kill: () => boolean;
					};
					child.stdout = new EventEmitter();
					child.stderr = new EventEmitter();
					child.kill = () => {
						queueMicrotask(() => child.emit("close", null));
						return true;
					};
					queueMicrotask(() => {
						child.stdout.emit("data", "https://fallback-after-ts.app.lhr.life\n");
					});
					return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
				}) as typeof import("node:child_process").spawn,
			},
		);

		try {
			await new Promise((r) => setTimeout(r, 80));
			assert.deepEqual(readyUrls, ["https://fallback-after-ts.app.lhr.life"]);
		} finally {
			handle.close();
		}
	});
});
