import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import type {
	LanAddressCandidate,
	PhoneTunnelStatus,
	PhoneUploadEntry,
	PhoneUploadPollResponse,
	PhoneUploadSessionInfo,
} from "../core/attachments.ts";
import type { ExamPrepPatch } from "../core/exam-prep.ts";
import type { MobilePlannerCheckInRequest } from "./phone-companion.ts";
import { subscribe } from "../core/events.ts";
import { quoteFilePath } from "../core/file-paths.ts";
import {
	AttachmentError,
	MAX_ATTACHMENT_FILE_BYTES,
	MAX_ATTACHMENT_IMAGE_BYTES,
	saveAttachmentFile,
	saveAttachmentImage,
} from "./attachments.ts";
import {
	appendMobileCompanionSessionNoteOrReply,
	getMobileCompanionSessionDetailAsync,
	getMobileCompanionState,
	MobileCompanionError,
	rateMobileCompanionCard,
	startMobileCompanionSession,
	updateMobileCompanionExamPrep,
	updateMobileCompanionPlannerCheckIn,
} from "./phone-companion.ts";
import { buildMobileHtml, resolveMobileAsset } from "./phone-mobile-ui.ts";
import { sendCompressedPayload } from "./http-compression.ts";
import {
	addPhoneCaptureItem,
	getPhoneCapture,
	listOpenPhoneCaptures,
	removePhoneCaptureItem,
	subscribePhoneCapture,
	subscribePhoneCaptureList,
} from "./phone-capture.ts";
import {
	attachRemotePresenceStream,
	getActivePresenceStreamCount,
	inferMobileTabActivity,
	recordRemotePresence,
	setRemotePresenceLeaveState,
} from "./remote-presence.ts";
import { startTailscaleFunnelTunnel } from "./tailscale-tunnel.ts";
import { ensureCloudflaredBinary, probeTunnelUrl, waitForTunnelReadiness } from "./tunnel-binary.ts";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TUNNEL_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const STANDBY_HEALTH_RECHECK_MS = 60_000;
const STANDBY_LHR_RECHECK_MS = 60_000;
const STANDBY_PROBE_FAILURE_THRESHOLD = 3;
const CF_RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000;
const CF_DEGRADED_COOLDOWN_MS = 60 * 1000;
const CF_PARALLEL_SSH_HEADSTART_MS = 22_000;
const SSH_TUNNEL_STARTUP_TIMEOUT_MS = 25_000;
const CF_TUNNEL_STARTUP_TIMEOUT_MS = 25_000;
const CF_TUNNEL_READINESS_TIMEOUT_MS = 28_000;
const CF_TUNNEL_MAX_ATTEMPTS = 2;
const CF_TUNNEL_RETRY_DELAY_MS = 1_500;
const ANSI_CSI_RE = new RegExp("\\x1b\\[[0-9;]*[A-Za-z]", "g");
const LHR_URL_GLOBAL_RE = /https:\/\/[a-z0-9.-]+\.lhr\.life\b/gi;
const CF_URL_RE = /https:\/\/[a-z0-9.-]+\.trycloudflare\.com\b/i;
const CF_RATE_LIMIT_RE = /\b429\b|too many requests|tunnelstore request failed/i;

export type NamedTunnelProvider = () => {
	url: string;
	status?: "idle" | "starting" | "reconnecting" | "ready" | "error";
	passwordLoginActive?: boolean;
} | null;

let cfQuickRateLimitedUntil = 0;
let cfQuickDegradedUntil = 0;
let namedTunnelProvider: NamedTunnelProvider | null = null;

/** Register a provider (e.g. Web Share Named Tunnel) that Mobile Companion can reuse to bypass Quick Tunnel 429 limits. */
export function registerNamedTunnelProvider(provider: NamedTunnelProvider | null): void {
	namedTunnelProvider = provider;
}

/** Test hook to clear cached Cloudflare cooldown state. */
export function resetCloudflareQuickCooldownForTests(): void {
	cfQuickRateLimitedUntil = 0;
	cfQuickDegradedUntil = 0;
}

/** Extract the latest `*.lhr.life` URL emitted by `localhost.run` (handles periodic domain rotation). */
export function extractLatestLhrUrl(text: string): string | null {
	const clean = text.replace(ANSI_CSI_RE, "");
	const matches = clean.match(LHR_URL_GLOBAL_RE);
	return matches && matches.length > 0 ? matches[matches.length - 1]! : null;
}

export interface TunnelSpawnerCallbacks {
	onReady: (url: string) => void;
	onError: (message: string) => void;
	pingPath?: string;
}

export type PhoneTunnelSpawner = (
	port: number,
	callbacks: TunnelSpawnerCallbacks,
) => { close: () => void };

export interface DefaultPhoneTunnelSpawnerDeps {
	spawnFn?: typeof spawn;
	ensureBinaryFn?: () => Promise<string | null>;
	waitForReadinessFn?: typeof waitForTunnelReadiness;
	tryTailscaleFunnelFn?: typeof startTailscaleFunnelTunnel | null;
	cfStartupTimeoutMs?: number;
	cfReadinessTimeoutMs?: number;
	cfParallelSshHeadstartMs?: number;
	sshStartupTimeoutMs?: number;
	sshReadinessTimeoutMs?: number;
	cfRetryDelayMs?: number;
}

function startSshTunnel(
	port: number,
	callbacks: TunnelSpawnerCallbacks,
	deps?: DefaultPhoneTunnelSpawnerDeps,
): { close: () => void } {
	const spawnFn = deps?.spawnFn ?? spawn;
	const waitFn = deps?.waitForReadinessFn ?? waitForTunnelReadiness;
	const startupTimeoutMs = deps?.sshStartupTimeoutMs ?? SSH_TUNNEL_STARTUP_TIMEOUT_MS;
	const readinessTimeoutMs = deps?.sshReadinessTimeoutMs ?? 20_000;
	const child = spawnFn(
		/* turbopackIgnore: true */ "ssh",
		[
			"-o", "StrictHostKeyChecking=no",
			"-o", `UserKnownHostsFile=${os.devNull}`,
			"-o", "BatchMode=yes",
			"-o", "ExitOnForwardFailure=yes",
			"-o", "TCPKeepAlive=yes",
			"-o", "ServerAliveInterval=20",
			"-o", "ServerAliveCountMax=3",
			"-o", "ConnectTimeout=10",
			"-T",
			"-R", `80:127.0.0.1:${port}`,
			"nokey@localhost.run",
		],
		{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
	);

	let settled = false;
	let closed = false;
	let stdoutBuf = "";
	let stderrTail = "";
	let currentUrl: string | null = null;
	let verifyGen = 0;

	const killChild = () => {
		try {
			child.kill();
		} catch {
			// ignore child kill errors
		}
	};

	const failTerminal = (message: string) => {
		if (closed) return;
		closed = true;
		settled = true;
		verifyGen++;
		clearTimeout(timer);
		killChild();
		callbacks.onError(message);
	};

	const timer = setTimeout(() => {
		if (settled || closed) return;
		failTerminal("Cross-network tunnel timed out while starting");
	}, startupTimeoutMs);
	timer.unref?.();

	const handleOutput = (chunk: Buffer | string, isStderr: boolean) => {
		if (closed) return;
		const clean = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).replace(ANSI_CSI_RE, "");
		if (isStderr) {
			stderrTail = (stderrTail + clean).slice(-512);
			return;
		}
		stdoutBuf = (stdoutBuf + clean).slice(-8192);
		const candidate = extractLatestLhrUrl(stdoutBuf);
		if (candidate && candidate !== currentUrl) {
			currentUrl = candidate;
			const myGen = ++verifyGen;
			clearTimeout(timer);
			void waitFn(
				candidate,
				callbacks.pingPath || "/",
				() => closed || myGen !== verifyGen,
				readinessTimeoutMs,
			).then((live) => {
				if (closed || myGen !== verifyGen) return;
				if (live) {
					settled = true;
					callbacks.onReady(candidate);
				} else {
					const wasSettled = settled;
					failTerminal(
						wasSettled
							? "localhost.run tunnel rotated and became unreachable"
							: "localhost.run tunnel URL failed readiness check",
					);
				}
			});
		}
	};

	child.stdout?.on("data", (d) => handleOutput(d, false));
	child.stderr?.on("data", (d) => handleOutput(d, true));
	child.on("error", (err) => {
		if (closed || settled) return;
		failTerminal(err.message || "Failed to launch SSH tunnel");
	});
	child.on("close", (code) => {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		verifyGen++;
		if (!settled) {
			settled = true;
			const detail = stderrTail.trim().split(/\r?\n/).pop();
			callbacks.onError(detail || `SSH tunnel exited (${code ?? "unknown"})`);
		} else {
			callbacks.onError("Cross-network tunnel disconnected");
		}
	});

	return {
		close() {
			if (closed) return;
			closed = true;
			verifyGen++;
			clearTimeout(timer);
			killChild();
		},
	};
}

export { waitForTunnelReadiness };

export function extractCloudflareDiagnostic(text: string): string | null {
	const cleaned = text.replace(ANSI_CSI_RE, "");
	const lines = cleaned
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line && /\bERR\b|error|failed|lookup|timeout|refused/i.test(line)) {
			return line.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+(?:ERR|WRN|INF)\s+/i, "").slice(0, 140);
		}
	}
	return null;
}

function startCloudflareTunnel(
	port: number,
	binaryPath: string,
	callbacks: TunnelSpawnerCallbacks,
	onPreReadyFailure: (reason?: string) => void,
	deps?: DefaultPhoneTunnelSpawnerDeps,
): { close: () => void } {
	const spawnFn = deps?.spawnFn ?? spawn;
	const waitFn = deps?.waitForReadinessFn ?? waitForTunnelReadiness;
	const startupTimeoutMs = deps?.cfStartupTimeoutMs ?? CF_TUNNEL_STARTUP_TIMEOUT_MS;
	const readinessTimeoutMs = deps?.cfReadinessTimeoutMs ?? CF_TUNNEL_READINESS_TIMEOUT_MS;
	const child = spawnFn(
		/* turbopackIgnore: true */ binaryPath,
		[
			"tunnel",
			"--no-autoupdate",
			"--edge-ip-version", "4",
			"--protocol", "http2",
			"--retries", "15",
			"--url", `http://127.0.0.1:${port}`,
		],
		{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
	);

	let closed = false;
	let settled = false;
	let verifying = false;
	let tunnelUrl: string | null = null;
	let registered = false;
	let lastErrorDetail: string | null = null;

	const killChild = () => {
		try {
			child.kill();
		} catch {
			// ignore child kill errors
		}
	};

	const failStartup = (message?: string) => {
		if (closed || settled) return;
		// Mark closed before killing the child so its close event never emits a false post-ready disconnect.
		closed = true;
		settled = true;
		clearTimeout(timer);
		killChild();
		const reason = message
			? (lastErrorDetail ? `${message}: ${lastErrorDetail}` : message)
			: (lastErrorDetail ?? undefined);
		onPreReadyFailure(reason);
	};

	const timer = setTimeout(() => {
		failStartup("Cloudflare tunnel startup timed out");
	}, startupTimeoutMs);
	timer.unref?.();

	const maybeVerifyAndReady = () => {
		if (closed || settled || verifying || !tunnelUrl || !registered) return;
		verifying = true;
		clearTimeout(timer);
		const candidateUrl = tunnelUrl;
		void waitFn(candidateUrl, callbacks.pingPath || "/", () => closed || settled, readinessTimeoutMs).then((live) => {
			if (closed || settled) return;
			if (live) {
				settled = true;
				callbacks.onReady(candidateUrl);
			} else {
				failStartup("Cloudflare tunnel URL failed readiness check");
			}
		});
	};

	const handleOutput = (chunk: Buffer | string) => {
		if (closed) return;
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		const diagnostic = extractCloudflareDiagnostic(text);
		if (diagnostic) lastErrorDetail = diagnostic;
		if (settled) return;
		if (!tunnelUrl) {
			const match = CF_URL_RE.exec(text);
			if (match) tunnelUrl = match[0];
		}
		if (!registered && /Registered tunnel connection/i.test(text)) {
			registered = true;
		}
		maybeVerifyAndReady();
	};

	child.stdout?.on("data", handleOutput);
	child.stderr?.on("data", handleOutput);
	child.on("error", (err) => {
		if (!lastErrorDetail && err?.message) lastErrorDetail = err.message;
		failStartup("Failed to launch cloudflared");
	});
	child.on("close", () => {
		if (closed) return;
		clearTimeout(timer);
		if (!settled) {
			failStartup("Cloudflare tunnel exited unexpectedly");
		} else {
			closed = true;
			callbacks.onError(
				lastErrorDetail
					? `Cross-network tunnel disconnected (${lastErrorDetail})`
					: "Cross-network tunnel disconnected",
			);
		}
	});

	return {
		close() {
			if (closed) return;
			closed = true;
			clearTimeout(timer);
			killChild();
		},
	};
}

export function defaultPhoneTunnelSpawner(
	port: number,
	callbacks: TunnelSpawnerCallbacks,
	deps?: DefaultPhoneTunnelSpawnerDeps,
): { close: () => void } {
	let closed = false;
	let winnerSelected = false;
	let tsHandle: { close: () => void } | null = null;
	let cfHandle: { close: () => void } | null = null;
	let sshHandle: { close: () => void } | null = null;
	let retryTimer: ReturnType<typeof setTimeout> | null = null;
	let raceTimer: ReturnType<typeof setTimeout> | null = null;
	let lastCfError: string | undefined;
	let sshFailureMessage: string | null = null;
	let sshAttempted = false;
	const ensureBinaryFn = deps?.ensureBinaryFn ?? ensureCloudflaredBinary;
	const retryDelayMs = deps?.cfRetryDelayMs ?? CF_TUNNEL_RETRY_DELAY_MS;
	const parallelHeadstartMs = deps?.cfParallelSshHeadstartMs ?? CF_PARALLEL_SSH_HEADSTART_MS;
	const trackSharedCooldown = !deps?.spawnFn && !deps?.waitForReadinessFn && !deps?.ensureBinaryFn;
	const tryTailscaleFn =
		deps?.tryTailscaleFunnelFn !== undefined
			? deps.tryTailscaleFunnelFn
			: process.env.NODE_ENV !== "test" && !deps?.spawnFn && !deps?.waitForReadinessFn && !deps?.ensureBinaryFn
				? startTailscaleFunnelTunnel
				: null;

	const clearTimers = () => {
		if (retryTimer) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		if (raceTimer) {
			clearTimeout(raceTimer);
			raceTimer = null;
		}
	};

	const closeHandle = (handle: { close: () => void } | null) => {
		if (!handle) return;
		try {
			handle.close();
		} catch {
			// ignore close errors
		}
	};

	const reportCombinedFailure = (sshMessage: string) => {
		const combined =
			lastCfError && !sshMessage.includes(lastCfError)
				? `${sshMessage} — Cloudflare: ${lastCfError}`
				: sshMessage;
		callbacks.onError(combined);
	};

	const startFallback = () => {
		if (closed || sshHandle || winnerSelected) return;
		if (sshAttempted) {
			if (sshFailureMessage) reportCombinedFailure(sshFailureMessage);
			return;
		}
		sshAttempted = true;
		const handle = startSshTunnel(port, {
			pingPath: callbacks.pingPath,
			onReady: (url) => {
				if (closed) return;
				if (!winnerSelected) {
					winnerSelected = true;
					clearTimers();
					if (cfHandle) {
						const losingCf = cfHandle;
						cfHandle = null;
						closeHandle(losingCf);
					}
				} else if (sshHandle !== handle) {
					return;
				}
				callbacks.onReady(url);
			},
			onError: (sshMessage) => {
				if (closed || sshHandle !== handle) return;
				sshHandle = null;
				if (winnerSelected) {
					callbacks.onError(sshMessage);
					return;
				}
				sshFailureMessage = sshMessage;
				// Wait if Cloudflare is still racing; only report terminal error once both have failed.
				if (cfHandle || retryTimer) return;
				reportCombinedFailure(sshMessage);
			},
		}, deps);
		sshHandle = handle;
	};

	const launchCloudflareAttempt = (binaryPath: string, attempt: number) => {
		if (closed || winnerSelected) return;
		const startedAt = Date.now();
		if (attempt === 1 && parallelHeadstartMs > 0 && !raceTimer && !sshHandle) {
			raceTimer = setTimeout(() => {
				raceTimer = null;
				if (!closed && !winnerSelected && !sshHandle) {
					startFallback();
				}
			}, parallelHeadstartMs);
			raceTimer.unref?.();
		}
		const handle = startCloudflareTunnel(
			port,
			binaryPath,
			{
				pingPath: callbacks.pingPath,
				onReady: (url) => {
					if (closed) return;
					if (!winnerSelected) {
						winnerSelected = true;
						clearTimers();
						if (sshHandle) {
							const losingSsh = sshHandle;
							sshHandle = null;
							closeHandle(losingSsh);
						}
					} else if (cfHandle !== handle) {
						return;
					}
					callbacks.onReady(url);
				},
				onError: (message) => {
					if (closed || cfHandle !== handle) return;
					cfHandle = null;
					callbacks.onError(message);
				},
			},
			(reason) => {
				if (closed || cfHandle !== handle) return;
				cfHandle = null;
				if (winnerSelected) return;
				if (reason) lastCfError = reason;
				if (reason && CF_RATE_LIMIT_RE.test(reason)) {
					if (trackSharedCooldown) {
						cfQuickRateLimitedUntil = Date.now() + CF_RATE_LIMIT_COOLDOWN_MS;
					}
					clearTimers();
					startFallback();
					return;
				}
				// If a full DNS/startup readiness window already timed out (~25s+), go straight to SSH fallback
				// instead of burning another 30+ seconds retrying the same degraded quick-tunnel registrar.
				if (attempt === 1 && Date.now() - startedAt >= 25_000 && reason && /readiness|timed out/i.test(reason)) {
					if (trackSharedCooldown) {
						cfQuickDegradedUntil = Date.now() + CF_DEGRADED_COOLDOWN_MS;
					}
					clearTimers();
					startFallback();
					return;
				}
				if (attempt < CF_TUNNEL_MAX_ATTEMPTS && !sshHandle) {
					retryTimer = setTimeout(() => {
						retryTimer = null;
						launchCloudflareAttempt(binaryPath, attempt + 1);
					}, retryDelayMs);
					retryTimer.unref?.();
					return;
				}
				if (trackSharedCooldown && reason && /readiness|timed out|exited/i.test(reason)) {
					cfQuickDegradedUntil = Date.now() + CF_DEGRADED_COOLDOWN_MS;
				}
				clearTimers();
				startFallback();
			},
			deps,
		);
		cfHandle = handle;
	};

	const startPublicProviders = () => {
		if (closed || winnerSelected) return;
		const now = Date.now();
		if (now < cfQuickRateLimitedUntil) {
			lastCfError = "Cloudflare Quick Tunnel temporarily rate-limited (429 cooldown)";
			startFallback();
		} else if (now < cfQuickDegradedUntil) {
			lastCfError = "Cloudflare Quick Tunnel temporarily skipped after DNS/readiness timeout";
			startFallback();
		} else {
			void ensureBinaryFn()
				.catch(() => null)
				.then((binaryPath) => {
					if (closed || winnerSelected) return;
					if (!binaryPath) {
						lastCfError = "cloudflared binary unavailable";
						startFallback();
						return;
					}
					launchCloudflareAttempt(binaryPath, 1);
				});
		}
	};

	if (tryTailscaleFn) {
		void tryTailscaleFn(port, {
			pingPath: callbacks.pingPath,
			onReady: (url) => {
				if (closed || winnerSelected) return;
				winnerSelected = true;
				clearTimers();
				callbacks.onReady(url);
			},
			onError: (msg) => {
				if (closed) return;
				tsHandle = null;
				callbacks.onError(msg);
			},
		})
			.catch(() => null)
			.then((handle) => {
				if (closed) {
					closeHandle(handle);
					return;
				}
				if (handle) {
					tsHandle = handle;
					return;
				}
				startPublicProviders();
			});
	} else {
		startPublicProviders();
	}

	return {
		close() {
			if (closed) return;
			closed = true;
			clearTimers();
			closeHandle(tsHandle);
			tsHandle = null;
			closeHandle(cfHandle);
			cfHandle = null;
			closeHandle(sshHandle);
			sshHandle = null;
		},
	};
}

export interface NamedCloudflareTunnelOptions {
	port: number;
	token: string;
	publicUrl: string;
	callbacks: TunnelSpawnerCallbacks;
}

/** Spawn a Cloudflare Named Tunnel using HTTP/2 over IPv4 and TUNNEL_TOKEN in env (never argv). */
export function startCloudflareNamedTunnel(options: NamedCloudflareTunnelOptions): { close: () => void } {
	let closed = false;
	let child: ReturnType<typeof spawn> | null = null;
	let startupTimer: ReturnType<typeof setTimeout> | null = null;

	const killChild = () => {
		if (!child) return;
		try {
			child.kill();
		} catch {
			// ignore child kill errors
		}
		child = null;
	};

	const clearTimer = () => {
		if (startupTimer) {
			clearTimeout(startupTimer);
			startupTimer = null;
		}
	};

	void ensureCloudflaredBinary()
		.catch(() => null)
		.then((binaryPath) => {
			if (closed) return;
			if (!binaryPath) {
				options.callbacks.onError("cloudflared binary unavailable");
				return;
			}

			const spawned = spawn(
				/* turbopackIgnore: true */ binaryPath,
				[
					"tunnel",
					"--no-autoupdate",
					"--edge-ip-version", "4",
					"--protocol", "http2",
					"--retries", "15",
					"run",
				],
				{
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					env: { ...process.env, TUNNEL_TOKEN: options.token },
				},
			);
			child = spawned;

			let settled = false;
			let verifying = false;
			let lastErrorDetail: string | null = null;

			const failTunnel = (message: string) => {
				if (closed) return;
				closed = true;
				settled = true;
				clearTimer();
				killChild();
				const reason = lastErrorDetail && !message.includes(lastErrorDetail) ? `${message}: ${lastErrorDetail}` : message;
				options.callbacks.onError(reason);
			};

			startupTimer = setTimeout(() => {
				if (!settled && !closed) {
					failTunnel("Cloudflare Named Tunnel startup timed out");
				}
			}, CF_TUNNEL_STARTUP_TIMEOUT_MS);
			startupTimer.unref?.();

			const handleOutput = (chunk: Buffer | string) => {
				if (closed) return;
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				const diagnostic = extractCloudflareDiagnostic(text);
				if (diagnostic) lastErrorDetail = diagnostic;
				if (!settled && !verifying && /Registered tunnel connection/i.test(text)) {
					verifying = true;
					clearTimer();
					void waitForTunnelReadiness(options.publicUrl, options.callbacks.pingPath || "/", () => closed || settled).then(
						(live) => {
							if (closed || settled) return;
							if (live) {
								settled = true;
								options.callbacks.onReady(options.publicUrl);
							} else {
								failTunnel(
									`Tunnel connected, but ${options.publicUrl} did not reach local port ${options.port}. Verify Cloudflare Zero Trust Public Hostname points to http://127.0.0.1:${options.port}.`,
								);
							}
						},
					);
				}
			};

			spawned.stdout?.on("data", handleOutput);
			spawned.stderr?.on("data", handleOutput);
			spawned.on("error", (err) => {
				if (closed) return;
				if (!lastErrorDetail && err?.message) lastErrorDetail = err.message;
				failTunnel("Failed to launch cloudflared Named Tunnel");
			});
			spawned.on("close", (code) => {
				if (closed) return;
				clearTimer();
				if (child === spawned) child = null;
				if (!settled) {
					failTunnel(`Cloudflare Named Tunnel exited unexpectedly (${code ?? "unknown"})`);
				} else {
					closed = true;
					const msg = lastErrorDetail
						? `Cloudflare Named Tunnel disconnected (${lastErrorDetail})`
						: `Cloudflare Named Tunnel disconnected (${code ?? "unknown"})`;
					options.callbacks.onError(msg);
				}
			});
		});

	return {
		close() {
			if (closed) return;
			closed = true;
			clearTimer();
			killChild();
		},
	};
}
const VIRTUAL_IFACE_RE = /vethernet|wsl|hyper-v|docker|br-|veth|vmware|virtualbox|vbox|tailscale|zerotier|utun|\btun\b|\btap\b|\bwg\b|hamachi|radmin|loopback/i;
const PHYSICAL_IFACE_RE = /wi-fi|wifi|wlan|wireless|ethernet|\beth\d*\b|\ben\d+\b/i;

function ipv4Octets(address: string): [number, number, number, number] | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const nums = parts.map((p) => Number.parseInt(p, 10));
	if (nums.some((n, i) => !Number.isInteger(n) || n < 0 || n > 255 || String(n) !== parts[i])) return null;
	return nums as [number, number, number, number];
}

function scoreCandidate(interfaceName: string, octets: [number, number, number, number]): number {
	const [a, b, c] = octets;
	let score = 0;
	if (VIRTUAL_IFACE_RE.test(interfaceName)) score -= 100;
	else if (PHYSICAL_IFACE_RE.test(interfaceName)) score += 30;

	if (a === 192 && b === 168 && c === 56) score -= 60; // VirtualBox Host-Only default subnet
	else if (a === 192 && b === 168) score += 40;
	else if (a === 10) score += 30;
	else if (a === 172 && b >= 16 && b <= 31) score += 10;
	else if (a === 100 && b >= 64 && b <= 127) score -= 40; // CGNAT / Tailscale
	return score;
}

/** Rank host LAN IPv4 addresses so real Wi-Fi/Ethernet adapters come before virtual NICs. */
export function rankLanAddresses(
	interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanAddressCandidate[] {
	const bestByAddr = new Map<string, { interfaceName: string; score: number }>();
	for (const [interfaceName, entries] of Object.entries(interfaces)) {
		if (!entries) continue;
		for (const entry of entries) {
			const family = entry.family as string | number;
			if ((family !== "IPv4" && family !== 4) || entry.internal) continue;
			const octets = ipv4Octets(entry.address);
			if (!octets) continue;
			const [a, b] = octets;
			if (a === 127 || (a === 169 && b === 254)) continue;
			const score = scoreCandidate(interfaceName, octets);
			const existing = bestByAddr.get(entry.address);
			if (!existing || score > existing.score) {
				bestByAddr.set(entry.address, { interfaceName, score });
			}
		}
	}
	return Array.from(bestByAddr.entries())
		.sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
		.map(([address, meta], index) => ({
			address,
			interfaceName: meta.interfaceName,
			recommended: index === 0,
		}));
}

interface InternalPhoneSession {
	id: string;
	token: string;
	tokenBuf: Buffer;
	port: number;
	addresses: LanAddressCandidate[];
	defaultAddress: string | null;
	expiresAt: number;
	uploads: PhoneUploadEntry[];
	voiceExamIds?: Set<string>;
	attachmentsDir?: string;
	flashcardsFile?: string;
	examPrepFile?: string;
	plannerFile?: string;
	chatsDir?: string;
	server: http.Server;
	timer: ReturnType<typeof setTimeout> | null;
	closed: boolean;
	tunnelStatus: PhoneTunnelStatus;
	tunnelUrl: string | null;
	tunnelError: string | null;
	tunnelHandle: { close: () => void } | null;
	usesStandbyTunnel: boolean;
	usesNamedTunnel: boolean;
}

function formatLanSignature(addresses: LanAddressCandidate[]): string {
	// Track only the primary physical adapter (Wi-Fi/Ethernet) so virtual/VPN NIC churn
	// (Tailscale, WSL, Hyper-V, VirtualBox) never tears down a live Cloudflare tunnel.
	const physical = addresses.find((a) => !VIRTUAL_IFACE_RE.test(a.interfaceName));
	const primary = physical ?? addresses[0];
	return primary ? `${primary.interfaceName}:${primary.address}` : "";
}

interface StandbyTunnelState {
	server: http.Server | null;
	port: number;
	probeToken: string;
	handle: { close: () => void } | null;
	status: PhoneTunnelStatus;
	url: string | null;
	error: string | null;
	lanSignature: string | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	serverPromise: Promise<number> | null;
	generation: number;
	exitHookRegistered: boolean;
	lastVerifiedAt: number;
	consecutiveProbeFailures: number;
	usesDefaultSpawner: boolean;
	everReady: boolean;
	reconnectAttempts: number;
	spawner: PhoneTunnelSpawner | null;
	reconnectDelayMs?: number;
}

const ACTIVE_SESSION_KEY = Symbol.for("learnharness.phoneUploadSession");
const STANDBY_TUNNEL_KEY = Symbol.for("learnharness.phoneTunnelStandby");

function getActiveSession(): InternalPhoneSession | null {
	return ((globalThis as Record<symbol, unknown>)[ACTIVE_SESSION_KEY] as InternalPhoneSession | null | undefined) ?? null;
}

function setActiveSession(session: InternalPhoneSession | null): void {
	(globalThis as Record<symbol, unknown>)[ACTIVE_SESSION_KEY] = session;
}

/** Route an HTTP request directly to the active Mobile Companion session (used by Web Share Named Tunnel forwarding). */
export function handleActivePhoneCompanionRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
	const active = getActiveSession();
	if (!active || active.closed || active.expiresAt <= Date.now()) {
		return false;
	}
	handlePhoneRequest(active, req, res);
	return true;
}

const AUTH_MOBILE_SESSION_KEY = Symbol.for("learnharness.authMobileSession");

function getOrCreateAuthMobileSession(): InternalPhoneSession {
	const active = getActiveSession();
	if (active && !active.closed && active.expiresAt > Date.now()) {
		return active;
	}
	const store = globalThis as Record<symbol, unknown>;
	let virtual = store[AUTH_MOBILE_SESSION_KEY] as InternalPhoneSession | undefined;
	if (!virtual) {
		virtual = {
			id: "auth-mobile",
			token: "auth-mobile",
			tokenBuf: Buffer.from("auth-mobile", "utf8"),
			port: 0,
			addresses: [],
			defaultAddress: null,
			expiresAt: Date.now() + SESSION_TTL_MS,
			uploads: [],
			server: null as unknown as http.Server,
			timer: null,
			closed: false,
			tunnelStatus: "off",
			tunnelUrl: null,
			tunnelError: null,
			tunnelHandle: null,
			usesStandbyTunnel: false,
			usesNamedTunnel: false,
		};
		store[AUTH_MOBILE_SESSION_KEY] = virtual;
	}
	virtual.expiresAt = Date.now() + SESSION_TTL_MS;
	return virtual;
}

export interface MobilePresenceAccountMeta {
	accountId: string;
	name: string;
	emoji: string;
	filePath?: string;
}

/** Route an already-authenticated `/mobile` Web Share request directly into Mobile Companion (no `/p/<token>` needed). */
export function handleAuthenticatedMobileCompanionRequest(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	accountBadge?: { name: string; emoji: string } | null,
	presenceMeta?: MobilePresenceAccountMeta | null,
): void {
	let url: URL;
	try {
		url = new URL(req.url ?? "/mobile", "http://127.0.0.1");
	} catch {
		sendJson(res, 400, { error: "Bad request URL" });
		return;
	}
	const segments = url.pathname.split("/").filter(Boolean);
	if (segments[0] !== "mobile") {
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Not found");
		return;
	}
	const session = getOrCreateAuthMobileSession();
	dispatchPhoneCompanionRoutes(session, req, res, url, segments.slice(1), "/mobile", {
		accountBadge: accountBadge ?? null,
		logoutUrl: "/__auth/logout",
		presenceMeta: presenceMeta ?? null,
	});
}

function getStandbyTunnel(): StandbyTunnelState {
	const store = globalThis as Record<symbol, unknown>;
	let state = store[STANDBY_TUNNEL_KEY] as StandbyTunnelState | undefined;
	if (!state) {
		state = {
			server: null,
			port: 0,
			probeToken: crypto.randomBytes(12).toString("base64url"),
			handle: null,
			status: "off",
			url: null,
			error: null,
			lanSignature: null,
			idleTimer: null,
			reconnectTimer: null,
			serverPromise: null,
			generation: 0,
			exitHookRegistered: false,
			lastVerifiedAt: 0,
			consecutiveProbeFailures: 0,
			usesDefaultSpawner: false,
			everReady: false,
			reconnectAttempts: 0,
			spawner: null,
		};
		store[STANDBY_TUNNEL_KEY] = state;
	}
	if (!state.exitHookRegistered) {
		state.exitHookRegistered = true;
		process.once("exit", () => {
			if (state?.handle) {
				try {
					state.handle.close();
				} catch {
					// ignore shutdown errors
				}
				state.handle = null;
			}
		});
	}
	return state;
}

function syncStandbyToActiveSession(standby: StandbyTunnelState): void {
	const active = getActiveSession();
	if (!active || active.closed || !active.usesStandbyTunnel) return;
	active.tunnelStatus = standby.status;
	active.tunnelUrl = standby.url;
	active.tunnelError = standby.error;
}

function resetStandbyIdleTimer(standby: StandbyTunnelState): void {
	if (standby.idleTimer) clearTimeout(standby.idleTimer);
	standby.idleTimer = setTimeout(() => {
		if (!getActiveSession()) {
			void stopPhoneUploadTunnel();
		} else {
			resetStandbyIdleTimer(standby);
		}
	}, TUNNEL_IDLE_TTL_MS);
	standby.idleTimer.unref?.();
}

async function ensureStandbyServer(standby: StandbyTunnelState): Promise<number> {
	if (standby.server && standby.port > 0) return standby.port;
	if (standby.serverPromise) return standby.serverPromise;

	standby.serverPromise = (async () => {
		const server = http.createServer((req, res) => {
			let pathname = "/";
			try {
				pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			} catch {
				sendJson(res, 400, { error: "Bad request URL" });
				return;
			}
			const probePath = `/__probe/${encodeURIComponent(standby.probeToken)}`;
			if ((req.method === "GET" || req.method === "HEAD") && pathname === probePath) {
				res.writeHead(200, {
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.end(req.method === "HEAD" ? undefined : "ok");
				return;
			}
			const active = getActiveSession();
			if (!active || active.closed || active.expiresAt <= Date.now()) {
				res.writeHead(404, {
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.end("No active upload session.");
				return;
			}
			handlePhoneRequest(active, req, res);
		});
		server.requestTimeout = 60_000;
		server.headersTimeout = 20_000;
		server.on("clientError", (_err, socket) => {
			if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		});
		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				server.off("listening", onListening);
				reject(err);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(0, "127.0.0.1");
		});
		server.unref?.();
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			throw new Error("Failed to bind standby phone tunnel gateway");
		}
		standby.server = server;
		standby.port = addr.port;
		return addr.port;
	})().finally(() => {
		standby.serverPromise = null;
	});

	return standby.serverPromise;
}

async function ensureStandbyTunnel(options?: {
	forceRestart?: boolean;
	tunnelSpawner?: PhoneTunnelSpawner;
	lanSignature?: string;
	healthCheck?: (url: string, pingPath: string) => Promise<boolean>;
	reconnectDelayMs?: number;
	autoReconnect?: boolean;
	preserveReconnectCount?: boolean;
}): Promise<StandbyTunnelState> {
	const standby = getStandbyTunnel();
	const forceRestart = Boolean(options?.forceRestart);
	const lanSignature = options?.lanSignature ?? formatLanSignature(rankLanAddresses());
	const networkChanged = standby.lanSignature !== null && standby.lanSignature !== lanSignature;

	if (!forceRestart && !networkChanged && standby.handle) {
		if (standby.status === "starting") {
			resetStandbyIdleTimer(standby);
			return standby;
		}
		if (standby.status === "ready" && standby.url) {
			const probePath = `/__probe/${encodeURIComponent(standby.probeToken)}`;
			const maxAge = standby.url.includes(".lhr.life") ? STANDBY_LHR_RECHECK_MS : STANDBY_HEALTH_RECHECK_MS;
			const shouldVerify =
				Boolean(options?.healthCheck) ||
				(standby.usesDefaultSpawner && Date.now() - standby.lastVerifiedAt >= maxAge);
			if (!shouldVerify) {
				resetStandbyIdleTimer(standby);
				return standby;
			}
			const checker = options?.healthCheck ?? ((url: string, p: string) => probeTunnelUrl(url, p));
			const alive = await checker(standby.url, probePath).catch(() => false);
			if (alive) {
				standby.lastVerifiedAt = Date.now();
				standby.consecutiveProbeFailures = 0;
				resetStandbyIdleTimer(standby);
				return standby;
			}
			standby.consecutiveProbeFailures += 1;
			const failureThreshold = options?.healthCheck ? 1 : STANDBY_PROBE_FAILURE_THRESHOLD;
			if (standby.consecutiveProbeFailures < failureThreshold) {
				// Avoid killing a healthy tunnel on a single transient Wi-Fi/edge probe timeout.
				standby.lastVerifiedAt = Date.now();
				resetStandbyIdleTimer(standby);
				return standby;
			}
			// Confirmed dead after repeated probe failures: fall through to restart cleanly.
		}
	}

	const port = await ensureStandbyServer(standby);
	const gen = ++standby.generation;

	if (standby.reconnectTimer) {
		clearTimeout(standby.reconnectTimer);
		standby.reconnectTimer = null;
	}
	if (standby.handle) {
		try {
			standby.handle.close();
		} catch {
			// ignore tunnel shutdown errors
		}
		standby.handle = null;
	}

	if (!options?.preserveReconnectCount) {
		standby.everReady = false;
		standby.reconnectAttempts = 0;
	}
	const spawner = options?.tunnelSpawner ?? defaultPhoneTunnelSpawner;
	standby.spawner = spawner;
	standby.reconnectDelayMs = options?.reconnectDelayMs;
	standby.status = "starting";
	standby.url = null;
	standby.error = null;
	standby.lastVerifiedAt = 0;
	standby.consecutiveProbeFailures = 0;
	standby.usesDefaultSpawner = !options?.tunnelSpawner;
	standby.lanSignature = lanSignature;
	syncStandbyToActiveSession(standby);
	resetStandbyIdleTimer(standby);

	const pingPath = `/__probe/${encodeURIComponent(standby.probeToken)}`;
	try {
		const handle = spawner(port, {
			pingPath,
			onReady: (url) => {
				if (standby.generation !== gen) return;
				standby.everReady = true;
				standby.reconnectAttempts = 0;
				standby.status = "ready";
				standby.url = url;
				standby.error = null;
				standby.lastVerifiedAt = Date.now();
				standby.consecutiveProbeFailures = 0;
				syncStandbyToActiveSession(standby);
			},
			onError: (message) => {
				if (standby.generation !== gen) return;
				if (standby.handle) {
					try {
						standby.handle.close();
					} catch {
						// ignore
					}
					standby.handle = null;
				}
				standby.lastVerifiedAt = 0;
				const active = getActiveSession();
				const canReconnect =
					options?.autoReconnect !== false &&
					standby.everReady &&
					Boolean(active && !active.closed && active.usesStandbyTunnel);
				if (canReconnect) {
					standby.reconnectAttempts += 1;
					standby.status = "starting";
					standby.url = null;
					standby.error = message;
					syncStandbyToActiveSession(standby);
					const delay =
						standby.reconnectDelayMs ??
						Math.min(30_000, 2_000 * 2 ** Math.min(4, standby.reconnectAttempts - 1));
					standby.reconnectTimer = setTimeout(() => {
						standby.reconnectTimer = null;
						const currentActive = getActiveSession();
						if (standby.generation === gen && currentActive && !currentActive.closed && currentActive.usesStandbyTunnel) {
							void ensureStandbyTunnel({
								forceRestart: true,
								tunnelSpawner: standby.spawner ?? undefined,
								lanSignature: standby.lanSignature ?? undefined,
								reconnectDelayMs: standby.reconnectDelayMs,
								autoReconnect: options?.autoReconnect,
								preserveReconnectCount: true,
							});
						}
					}, delay);
					standby.reconnectTimer.unref?.();
					return;
				}
				standby.status = "error";
				standby.url = null;
				standby.error = message;
				syncStandbyToActiveSession(standby);
			},
		});
		if (standby.generation !== gen) {
			try {
				handle.close();
			} catch {
				// ignore
			}
		} else {
			standby.handle = handle;
		}
	} catch (err) {
		if (standby.generation === gen) {
			standby.status = "error";
			standby.url = null;
			standby.error = err instanceof Error ? err.message : "Failed to start cross-network tunnel";
			standby.lastVerifiedAt = 0;
			syncStandbyToActiveSession(standby);
		}
	}

	return standby;
}

/** Pre-warm the reusable HTTPS cross-network tunnel in the background with no active upload session. */
export async function warmPhoneUploadTunnel(options?: {
	refresh?: boolean;
	tunnelSpawner?: PhoneTunnelSpawner;
	interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
	healthCheck?: (url: string, pingPath: string) => Promise<boolean>;
	reconnectDelayMs?: number;
	autoReconnect?: boolean;
}): Promise<void> {
	try {
		const active = getActiveSession();
		if (
			!options?.refresh &&
			!options?.tunnelSpawner &&
			!options?.healthCheck &&
			!options?.interfaces &&
			active &&
			!active.closed &&
			active.expiresAt > Date.now() &&
			(active.usesNamedTunnel || (active.usesStandbyTunnel && (active.tunnelStatus === "ready" || active.tunnelStatus === "starting")))
		) {
			return;
		}
		await ensureStandbyTunnel({
			forceRestart: options?.refresh,
			tunnelSpawner: options?.tunnelSpawner,
			lanSignature: options?.interfaces ? formatLanSignature(rankLanAddresses(options.interfaces)) : undefined,
			healthCheck: options?.healthCheck,
			reconnectDelayMs: options?.reconnectDelayMs,
			autoReconnect: options?.autoReconnect,
		});
	} catch {
		// Pre-warm errors are surfaced lazily when opening the upload dialog.
	}
}

/** Tear down the standby cross-network tunnel and its loopback gateway. */
export async function stopPhoneUploadTunnel(): Promise<void> {
	const standby = getStandbyTunnel();
	standby.generation++;
	if (standby.idleTimer) {
		clearTimeout(standby.idleTimer);
		standby.idleTimer = null;
	}
	if (standby.reconnectTimer) {
		clearTimeout(standby.reconnectTimer);
		standby.reconnectTimer = null;
	}
	if (standby.handle) {
		try {
			standby.handle.close();
		} catch {
			// ignore tunnel shutdown errors
		}
		standby.handle = null;
	}
	standby.status = "off";
	standby.url = null;
	standby.error = null;
	standby.lanSignature = null;
	standby.lastVerifiedAt = 0;
	standby.consecutiveProbeFailures = 0;
	standby.usesDefaultSpawner = false;
	standby.everReady = false;
	standby.reconnectAttempts = 0;
	standby.spawner = null;
	standby.reconnectDelayMs = undefined;
	standby.port = 0;
	const server = standby.server;
	standby.server = null;
	if (server) {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	}
}

function tokenMatches(actual: string, expectedBuf: Buffer): boolean {
	const actualBuf = Buffer.from(actual, "utf8");
	if (actualBuf.length !== expectedBuf.length) return false;
	return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

async function readRequestBytes(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
	const declared = req.headers["content-length"];
	if (typeof declared === "string") {
		const len = Number.parseInt(declared, 10);
		if (Number.isFinite(len) && len > maxBytes) {
			throw new AttachmentError("Image exceeds the 25 MB limit", 413);
		}
	}
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > maxBytes) throw new AttachmentError("Image exceeds the 25 MB limit", 413);
		chunks.push(buf);
	}
	return Buffer.concat(chunks, total);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage): void {
	const payload = JSON.stringify(body);
	sendCompressedPayload(
		req,
		res,
		status,
		{
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
		payload,
	);
}

function touchExpiry(session: InternalPhoneSession): void {
	session.expiresAt = Date.now() + SESSION_TTL_MS;
	if (session.id === "auth-mobile") return;
	if (session.timer) clearTimeout(session.timer);
	session.timer = setTimeout(() => {
		void closeSession(session);
	}, SESSION_TTL_MS);
	session.timer.unref?.();
}

async function closeSession(session: InternalPhoneSession | null): Promise<void> {
	if (!session || session.closed) return;
	session.closed = true;
	if (session.timer) {
		clearTimeout(session.timer);
		session.timer = null;
	}
	if (session.tunnelHandle) {
		try {
			session.tunnelHandle.close();
		} catch {
			// ignore tunnel shutdown errors
		}
		session.tunnelHandle = null;
	}
	if (getActiveSession() === session) setActiveSession(null);
	session.server.closeAllConnections?.();
	await new Promise<void>((resolve) => {
		session.server.close(() => resolve());
	});
}

function handlePhoneRequest(session: InternalPhoneSession, req: http.IncomingMessage, res: http.ServerResponse): void {
	let url: URL;
	try {
		url = new URL(req.url ?? "/", "http://127.0.0.1");
	} catch {
		sendJson(res, 400, { error: "Bad request URL" });
		return;
	}
	const segments = url.pathname.split("/").filter(Boolean);
	let rawToken = "";
	try {
		rawToken = segments[1] ? decodeURIComponent(segments[1]) : "";
	} catch {
		res.writeHead(404);
		res.end("Not found");
		return;
	}
	if (segments[0] !== "p" || !tokenMatches(rawToken, session.tokenBuf)) {
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Invalid or expired upload link.");
		return;
	}
	dispatchPhoneCompanionRoutes(session, req, res, url, segments.slice(2), `/p/${encodeURIComponent(session.token)}`);
}

function dispatchPhoneCompanionRoutes(
	session: InternalPhoneSession,
	req: http.IncomingMessage,
	res: http.ServerResponse,
	url: URL,
	subSegments: string[],
	basePath: string,
	uiMeta?: {
		accountBadge?: { name: string; emoji: string } | null;
		logoutUrl?: string | null;
		presenceMeta?: MobilePresenceAccountMeta | null;
	},
): void {
	const segments = ["p", "_tok", ...subSegments];
	const touchIfReal = () => {
		if (session.id !== "auth-mobile") touchExpiry(session);
	};
	const recordMobilePresence = (activity: string, chatId?: string | null, chatTitle?: string | null) => {
		if (session.chatsDir) return; // Skip writing presence to real disk during isolated temp-dir tests.
		const meta = uiMeta?.presenceMeta;
		recordRemotePresence({
			accountId: meta?.accountId ?? "qr-companion",
			name: meta?.name ?? "Mobile (QR)",
			emoji: meta?.emoji ?? "📱",
			surface: meta ? "mobile" : "qr",
			userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
			activity,
			chatId,
			chatTitle,
			filePath: meta?.filePath,
		});
	};

	if (req.method === "GET" && segments.length === 2) {
		touchIfReal();
		recordMobilePresence("Mobile Companion");
		let initialState: unknown = null;
		try {
			initialState = getMobileCompanionState({
				flashcardsFile: session.flashcardsFile,
				examPrepFile: session.examPrepFile,
				plannerFile: session.plannerFile,
				chatsDir: session.chatsDir,
			});
		} catch {
			// Fall back cleanly to client-side /companion fetch if local preload fails.
		}
		const html = buildMobileHtml(`${basePath}/upload`, {
			initialState,
			accountBadge: uiMeta?.accountBadge,
			logoutUrl: uiMeta?.logoutUrl,
		});
		sendCompressedPayload(
			req,
			res,
			200,
			{
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			},
			html,
		);
		return;
	}

	if (req.method === "GET" && segments.length >= 4 && segments[2] === "assets") {
		const asset = resolveMobileAsset(segments.slice(3));
		if (!asset) {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Asset not found");
			return;
		}
		try {
			const stat = fs.statSync(/* turbopackIgnore: true */ asset.filePath);
			const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
			const noneMatch = typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : "";
			if (noneMatch.includes(etag)) {
				res.writeHead(304, {
					ETag: etag,
					"Cache-Control": "public, max-age=86400",
					"X-Content-Type-Options": "nosniff",
				});
				res.end();
				return;
			}
			const data = fs.readFileSync(/* turbopackIgnore: true */ asset.filePath);
			sendCompressedPayload(
				req,
				res,
				200,
				{
					"Content-Type": asset.contentType,
					ETag: etag,
					"Cache-Control": "public, max-age=86400",
					"X-Content-Type-Options": "nosniff",
				},
				data,
			);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Asset unavailable");
		}
		return;
	}

	if (segments[2] === "voice" && segments[3] === "api") {
		const pathname = "/" + segments.slice(3).join("/");
		const method = req.method ?? "GET";
		if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") {
			sendJson(res, 405, { error: "Phương thức không được hỗ trợ." }, req);
			return;
		}
		touchExpiry(session);
		void (async () => {
			try {
				const headers = new Headers();
				if (typeof req.headers["content-type"] === "string") headers.set("Content-Type", req.headers["content-type"]);
				const bodyLimit =
					pathname === "/api/oral-exam/source" || pathname === "/api/oral-exam/decks"
						? 20 * 1024 * 1024 + 64 * 1024
						: pathname === "/api/oral-exam/speaking-stt"
							? 10 * 1024 * 1024 + 64 * 1024
							: pathname === "/api/oral-exam/speaking-grade"
								? 8 * 1024 * 1024 + 64 * 1024
								: pathname === "/api/oral-exam/speaking-coach"
									? 4 * 1024 * 1024 + 64 * 1024
									: 256 * 1024;
				const body = method === "GET" || method === "DELETE" ? undefined : Uint8Array.from(await readRequestBytes(req, bodyLimit));
				const { dispatchPhoneVoice } = await import("./phone-voice.ts");
				const request = new Request("http://127.0.0.1" + pathname + url.search, { method, headers, body });
				const response = await dispatchPhoneVoice(request, session.voiceExamIds ??= new Set());
				sendCompressedPayload(
					req,
					res,
					response.status,
					{
						"Content-Type": response.headers.get("Content-Type") ?? "application/json",
						"Cache-Control": "no-store",
						"X-Content-Type-Options": "nosniff",
					},
					Buffer.from(await response.arrayBuffer()),
				);
			} catch (error) {
				if (!res.headersSent) sendJson(res, error instanceof AttachmentError ? error.status : 500, {
					error: error instanceof AttachmentError ? error.message : "Chưa xử lý được lượt giọng nói.",
				}, req);
				else res.end();
			}
		})();
		return;
	}

	if (req.method === "GET" && segments.length === 3 && segments[2] === "ping") {
		res.writeHead(200, {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		});
		res.end("ok");
		return;
	}

	if (req.method === "GET" && segments.length === 3 && segments[2] === "companion") {
		try {
			touchExpiry(session);
			const state = getMobileCompanionState({
				flashcardsFile: session.flashcardsFile,
				examPrepFile: session.examPrepFile,
				plannerFile: session.plannerFile,
				chatsDir: session.chatsDir,
			});
			sendJson(res, 200, state, req);
		} catch {
			sendJson(res, 500, { error: "Failed to load mobile companion state" }, req);
		}
		return;
	}

	if (req.method === "GET" && segments.length === 4 && segments[2] === "companion" && segments[3] === "presence-stream") {
		const meta = uiMeta?.presenceMeta;
		const accountId = meta?.accountId ?? "qr-companion";
		res.socket?.setNoDelay?.(true);
		res.socket?.setTimeout?.(0);
		res.setTimeout?.(0);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-store, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		res.flushHeaders?.();
		try {
			res.write("event: connected\ndata: {\"ok\":true}\n\n");
		} catch {
			// Will clean up below
		}

		const detach = session.chatsDir ? () => {} : attachRemotePresenceStream(accountId, meta?.filePath);
		recordMobilePresence("Mobile Companion");

		let closed = false;
		const keepalive = setInterval(() => {
			if (closed || res.writableEnded || res.destroyed) return;
			try {
				res.write(": keepalive\n\n");
			} catch {
				cleanup();
			}
		}, 15_000);
		keepalive.unref?.();

		const cleanup = () => {
			if (closed) return;
			closed = true;
			clearInterval(keepalive);
			detach();
		};
		req.on("close", cleanup);
		res.on("close", cleanup);
		res.on("error", cleanup);
		touchIfReal();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "presence") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, 4 * 1024);
				const body = bytes.length ? (JSON.parse(bytes.toString("utf8")) as Record<string, unknown>) : {};
				if (body.visible !== false) {
					const tab = typeof body.tab === "string" ? body.tab : undefined;
					const chatId = typeof body.chatId === "string" && body.chatId.trim() ? body.chatId.trim() : null;
					const chatTitle = typeof body.chatTitle === "string" && body.chatTitle.trim() ? body.chatTitle.trim() : null;
					recordMobilePresence(inferMobileTabActivity(tab), chatId, chatTitle);
				} else if (!session.chatsDir) {
					const meta = uiMeta?.presenceMeta;
					const accountId = meta?.accountId ?? "qr-companion";
					const leaveState: "idle" | "offline" = body.state === "offline" ? "offline" : "idle";
					if (
						leaveState !== "offline" ||
						getActivePresenceStreamCount(accountId, meta?.filePath) <= 1
					) {
						setRemotePresenceLeaveState({
							accountId,
							state: leaveState,
							filePath: meta?.filePath,
						});
					}
				}
			} catch {
				// Ignore malformed heartbeats
			}
			touchIfReal();
			sendJson(res, 200, { ok: true }, req);
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "rate") {
		void (async () => {
			let body: {
				propositionId?: string;
				cueId?: string;
				rating?: number;
			};
			try {
				const bytes = await readRequestBytes(req, 64 * 1024);
				body = JSON.parse(bytes.toString("utf8")) as {
					propositionId?: string;
					cueId?: string;
					rating?: number;
				};
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 400, { error: "Invalid JSON rating payload" });
				return;
			}
			try {
				const result = rateMobileCompanionCard({
					propositionId: typeof body.propositionId === "string" ? body.propositionId : "",
					cueId: typeof body.cueId === "string" ? body.cueId : undefined,
					rating: body.rating as 1 | 2 | 3 | 4,
					flashcardsFile: session.flashcardsFile,
					examPrepFile: session.examPrepFile,
					plannerFile: session.plannerFile,
					chatsDir: session.chatsDir,
				});
				touchExpiry(session);
				recordMobilePresence("Ôn Flashcards", null, null);
				sendJson(res, 200, result, req);
			} catch (err) {
				if (err instanceof MobileCompanionError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				console.error("[phone-companion] rate failed:", err);
				sendJson(res, 500, {
					error: err instanceof Error ? err.message : "Failed to save flashcard rating",
				});
			}
		})();
		return;
	}

	if ((req.method === "GET" || req.method === "HEAD") && segments.length === 4 && segments[2] === "companion" && segments[3] === "listening-audio") {
		void (async () => {
			const controller = new AbortController();
			const onClose = () => {
				if (!res.writableEnded) controller.abort();
			};
			res.on("close", onClose);
			try {
				const { serveAuthorizedListeningAudio } = await import("./listening-audio.ts");
				const reqHeaders = new Headers();
				if (typeof req.headers.range === "string") reqHeaders.set("range", req.headers.range);
				if (typeof req.headers["if-none-match"] === "string") reqHeaders.set("if-none-match", req.headers["if-none-match"]);
				const webReq = new Request(`http://127.0.0.1/api/listening/audio${url.search}`, {
					method: req.method,
					headers: reqHeaders,
					signal: controller.signal,
				});
				const webRes = await serveAuthorizedListeningAudio(webReq);
				touchExpiry(session);
				const outHeaders: http.OutgoingHttpHeaders = {};
				webRes.headers.forEach((value, key) => {
					outHeaders[key] = value;
				});
				res.writeHead(webRes.status, outHeaders);
				if (req.method === "HEAD" || !webRes.body) {
					res.end();
					return;
				}
				const reader = webRes.body.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done || controller.signal.aborted) break;
						if (!res.write(value)) {
							await new Promise<void>((resolve) => res.once("drain", resolve));
						}
					}
				} finally {
					void reader.cancel().catch(() => {});
					reader.releaseLock();
				}
				if (!res.writableEnded) res.end();
			} catch {
				if (!res.headersSent) {
					sendJson(res, 500, { error: "Failed to stream listening audio" });
				} else if (!res.destroyed) {
					res.destroy();
				}
			} finally {
				res.removeListener("close", onClose);
			}
		})();
		return;
	}

	if (req.method === "GET" && segments.length === 4 && segments[2] === "companion" && segments[3] === "events") {
		const chatId = (url.searchParams.get("chatId") ?? "").trim();
		if (!chatId) {
			sendJson(res, 400, { error: "chatId is required" });
			return;
		}
		res.socket?.setNoDelay?.(true);
		res.socket?.setTimeout?.(0);
		res.setTimeout?.(0);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			"Connection": "keep-alive",
			"X-Accel-Buffering": "no",
		});
		res.flushHeaders?.();
		touchExpiry(session);

		let closed = false;
		let attachedHandle: unknown = null;
		let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
		let lastDeltaKey = "";

		const writeEvent = (eventName: string, payload: unknown) => {
			if (closed || res.writableEnded || res.destroyed) return;
			try {
				res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
			} catch {
				cleanup();
			}
		};

		const pushSessionSnapshot = async () => {
			if (closed) return;
			try {
				const detail = await getMobileCompanionSessionDetailAsync(chatId, {
					chatsDir: session.chatsDir,
				});
				if (closed) return;
				touchExpiry(session);
				lastDeltaKey = "";
				writeEvent("session", detail);
			} catch {
				// Ignore transient read errors while session is updating.
			}
		};

		const extractLiveAssistantSnapshot = (msg: unknown): { text: string; status: string } | null => {
			if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "assistant") return null;
			const content = (msg as { content?: unknown }).content;
			if (!Array.isArray(content)) return null;
			const textParts: string[] = [];
			let hasThinking = false;
			let activeTool: string | null = null;
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				const b = block as { type?: unknown; text?: unknown; name?: unknown };
				if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
					textParts.push(b.text);
				} else if (b.type === "thinking") {
					hasThinking = true;
				} else if (b.type === "toolCall" && typeof b.name === "string") {
					activeTool = b.name;
				}
			}
			const text = textParts.join("\n\n").trim();
			let status = "Tutor đang phản hồi...";
			if (activeTool === "listening_problem" || activeTool === "listening_question" || activeTool === "listening_probe") {
				status = "Đang soạn bài nghe...";
			} else if (activeTool === "listening_load_track" || activeTool === "listening_list_tracks") {
				status = "Đang chọn đoạn audio...";
			} else if (activeTool === "problem") {
				status = "Đang soạn bài tập tiếp theo...";
			} else if (activeTool === "conclude") {
				status = "Đang chốt kết quả bài làm...";
			} else if (text) {
				status = "Tutor đang viết...";
			} else if (hasThinking) {
				status = "Tutor đang suy nghĩ...";
			}
			return { text, status };
		};

		const attachRunningTurn = () => {
			if (closed || session.chatsDir) return;
			void import("./turn-runs.ts")
				.then(({ runningTurn }) => {
					if (closed) return;
					const handle = runningTurn(chatId);
					if (!handle || handle === attachedHandle) return;
					attachedHandle = handle;
					writeEvent("busy", { busy: true });
					const reader = handle.subscribe().getReader();
					activeReader = reader;
					const decoder = new TextDecoder();
					let buf = "";
					void (async () => {
						try {
							for (;;) {
								const { done, value } = await reader.read();
								if (done || closed) break;
								buf += decoder.decode(value, { stream: true });
								const frames = buf.split(/\r?\n\r?\n/);
								buf = frames.pop() ?? "";
								for (const frame of frames) {
									for (const line of frame.split(/\r?\n/)) {
										if (!line.startsWith("data:")) continue;
										const raw = line.slice(5).trim();
										if (!raw || raw === "[DONE]") continue;
										try {
											const ev = JSON.parse(raw) as { type?: string; message?: unknown };
											if (ev.type === "message_update" || ev.type === "message_end") {
												const snap = extractLiveAssistantSnapshot(ev.message);
												if (snap) {
													const key = `${snap.status}\0${snap.text}`;
													if (key !== lastDeltaKey) {
														lastDeltaKey = key;
														writeEvent("delta", snap);
													}
												}
											}
										} catch {
											// Ignore malformed partial SSE frame
										}
									}
								}
							}
						} catch {
							// Stream aborted or disconnected
						} finally {
							if (activeReader === reader) activeReader = null;
							if (attachedHandle === handle) attachedHandle = null;
							try { reader.releaseLock(); } catch { /* ignore */ }
							if (!closed) void pushSessionSnapshot();
						}
					})();
				})
				.catch(() => {});
		};

		const unsubscribeEvents = subscribe((ev) => {
			if (closed) return;
			if ("chatId" in ev && ev.chatId !== chatId) return;
			if (ev.type === "turn-started") {
				writeEvent("busy", { busy: true });
				attachRunningTurn();
			} else if (ev.type === "record-changed" || ev.type === "turn-settled") {
				void pushSessionSnapshot();
				if (ev.type === "record-changed") attachRunningTurn();
			}
		});

		const heartbeat = setInterval(() => {
			if (closed || res.writableEnded || res.destroyed) {
				cleanup();
				return;
			}
			try {
				touchExpiry(session);
				res.write(": ping\n\n");
			} catch {
				cleanup();
			}
		}, 20_000);
		heartbeat.unref?.();

		const cleanup = () => {
			if (closed) return;
			closed = true;
			clearInterval(heartbeat);
			unsubscribeEvents();
			if (activeReader) {
				void activeReader.cancel().catch(() => {});
				activeReader = null;
			}
			attachedHandle = null;
			if (!res.writableEnded && !res.destroyed) {
				try { res.end(); } catch { /* ignore */ }
			}
		};

		req.on("close", cleanup);
		res.on("close", cleanup);
		writeEvent("ready", { chatId });
		attachRunningTurn();
		return;
	}

	if (req.method === "GET" && segments.length === 4 && segments[2] === "companion" && segments[3] === "session") {
		void (async () => {
			try {
				const chatId = url.searchParams.get("chatId") ?? "";
				const detail = await getMobileCompanionSessionDetailAsync(chatId, {
					chatsDir: session.chatsDir,
				});
				touchExpiry(session);
				sendJson(res, 200, detail, req);
			} catch (err) {
				if (err instanceof MobileCompanionError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 500, { error: "Failed to load session" });
			}
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "session") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, 256 * 1024);
				const body = JSON.parse(bytes.toString("utf8")) as {
					chatId?: unknown;
					replyText?: unknown;
					attachmentPaths?: unknown;
					note?: unknown;
					selectedValues?: unknown;
					dontKnow?: unknown;
					nextProblem?: unknown;
					listeningSubmission?: unknown;
				};
				const selectedValues = Array.isArray(body.selectedValues)
					? body.selectedValues.filter((v): v is string => typeof v === "string")
					: undefined;
				const attachmentPaths = Array.isArray(body.attachmentPaths)
					? body.attachmentPaths.filter((v): v is string => typeof v === "string")
					: undefined;
				const listeningSubmission =
					body.listeningSubmission && typeof body.listeningSubmission === "object" && !Array.isArray(body.listeningSubmission)
						? (body.listeningSubmission as Parameters<typeof appendMobileCompanionSessionNoteOrReply>[0]["listeningSubmission"])
						: undefined;
				const result = await appendMobileCompanionSessionNoteOrReply(
					{
						chatId: typeof body.chatId === "string" ? body.chatId : "",
						replyText: typeof body.replyText === "string" ? body.replyText : undefined,
						attachmentPaths,
						note: typeof body.note === "string" ? body.note : undefined,
						selectedValues,
						dontKnow: body.dontKnow === true,
						nextProblem: body.nextProblem === true,
						listeningSubmission,
					},
					{
						flashcardsFile: session.flashcardsFile,
						examPrepFile: session.examPrepFile,
						chatsDir: session.chatsDir,
						attachmentsDir: session.attachmentsDir,
					},
				);
				touchExpiry(session);
				recordMobilePresence("Đang học bài", result.session?.id ?? null, result.session?.title ?? null);
				sendJson(res, 200, result, req);
			} catch (err) {
				if (err instanceof MobileCompanionError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 400, { error: "Invalid session action payload" });
			}
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "new-session") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, 64 * 1024);
				const body = JSON.parse(bytes.toString("utf8")) as {
					mode?: unknown;
					prompt?: unknown;
					attachmentPaths?: unknown;
					drill?: unknown;
				};
				const attachmentPaths = Array.isArray(body.attachmentPaths)
					? body.attachmentPaths.filter((v): v is string => typeof v === "string")
					: undefined;
				const result = await startMobileCompanionSession(
					{
						mode: body.mode === "practice" ? "practice" : "teach",
						prompt: typeof body.prompt === "string" ? body.prompt : undefined,
						attachmentPaths,
						drill: body.drill === true,
					},
					{
						flashcardsFile: session.flashcardsFile,
						examPrepFile: session.examPrepFile,
						chatsDir: session.chatsDir,
						attachmentsDir: session.attachmentsDir,
					},
				);
				touchExpiry(session);
				recordMobilePresence("Đang học bài", result.session?.id ?? null, result.session?.title ?? null);
				sendJson(res, 200, result, req);
			} catch (err) {
				if (err instanceof MobileCompanionError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 400, { error: "Invalid new session payload" });
			}
		})();
		return;
	}

	if (req.method === "GET" && segments.length === 4 && segments[2] === "companion" && segments[3] === "captures") {
		touchIfReal();
		sendJson(res, 200, { captures: listOpenPhoneCaptures() }, req);
		return;
	}

	if (
		req.method === "GET" &&
		segments.length === 5 &&
		segments[2] === "companion" &&
		segments[3] === "captures" &&
		segments[4] === "stream"
	) {
		const watchCaptureId = (url.searchParams.get("captureId") ?? "").trim();
		res.socket?.setNoDelay?.(true);
		res.socket?.setTimeout?.(0);
		res.setTimeout?.(0);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		res.flushHeaders?.();
		touchIfReal();

		let closed = false;
		const pushList = () => {
			if (closed || res.writableEnded || res.destroyed) return;
			try {
				const payload = {
					captures: listOpenPhoneCaptures(),
					...(watchCaptureId ? { watched: getPhoneCapture(watchCaptureId) } : {}),
				};
				res.write(`data: ${JSON.stringify(payload)}\n\n`);
			} catch {
				cleanup();
			}
		};
		const unsubList = subscribePhoneCaptureList(pushList);
		const unsubWatch = watchCaptureId ? subscribePhoneCapture(watchCaptureId, pushList) : () => {};
		const keepalive = setInterval(() => {
			if (closed || res.writableEnded || res.destroyed) return;
			try {
				res.write(": keepalive\n\n");
			} catch {
				cleanup();
			}
		}, 15_000);
		keepalive.unref?.();

		const cleanup = () => {
			if (closed) return;
			closed = true;
			clearInterval(keepalive);
			unsubList();
			unsubWatch();
		};
		pushList();
		req.on("close", cleanup);
		res.on("close", cleanup);
		res.on("error", cleanup);
		return;
	}

	if (
		req.method === "GET" &&
		segments.length === 5 &&
		segments[2] === "companion" &&
		segments[3] === "captures" &&
		segments[4] !== "stream"
	) {
		const captureId = decodeURIComponent(segments[4]!);
		const capture = getPhoneCapture(captureId);
		if (!capture) {
			sendJson(res, 404, { error: "Capture not found" }, req);
			return;
		}
		touchIfReal();
		sendJson(res, 200, { capture }, req);
		return;
	}

	if (
		req.method === "POST" &&
		segments.length === 6 &&
		segments[2] === "companion" &&
		segments[3] === "captures" &&
		segments[5] === "upload"
	) {
		const captureId = decodeURIComponent(segments[4]!);
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, MAX_ATTACHMENT_FILE_BYTES);
				const headerName = typeof req.headers["x-filename"] === "string" ? req.headers["x-filename"] : undefined;
				const originalName = url.searchParams.get("name") ?? headerName;
				const contentType = url.searchParams.get("mime")
					?? (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined);
				const replaceItemId = url.searchParams.get("replace")?.trim() || undefined;
				const existing = getPhoneCapture(captureId);
				if (!existing) {
					sendJson(res, 404, { error: "Lượt chụp này đã đóng hoặc hết hạn." }, req);
					return;
				}
				if (existing.state !== "open") {
					sendJson(res, 410, {
						error: existing.state === "submitted" ? "Bài này đã được nộp." : "Lượt chụp này đã kết thúc.",
					}, req);
					return;
				}
				const saved = saveAttachmentFile(bytes, {
					prefix: "phone",
					attachmentsDir: session.attachmentsDir,
					originalName,
					mimeType: contentType,
				});
				const added = addPhoneCaptureItem(captureId, saved, { replaceItemId });
				if (!added.ok) {
					sendJson(res, added.status, { error: added.error }, req);
					return;
				}
				touchIfReal();
				sendJson(res, 200, {
					ok: true,
					item: added.item,
					capture: added.capture,
				}, req);
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message }, req);
					return;
				}
				sendJson(res, 500, { error: "Failed to save capture photo" }, req);
			}
		})();
		return;
	}

	if (
		req.method === "DELETE" &&
		segments.length === 7 &&
		segments[2] === "companion" &&
		segments[3] === "captures" &&
		segments[5] === "items"
	) {
		const captureId = decodeURIComponent(segments[4]!);
		const itemId = decodeURIComponent(segments[6]!);
		const removed = removePhoneCaptureItem(captureId, itemId);
		if (!removed.ok) {
			sendJson(res, removed.status, { error: removed.error }, req);
			return;
		}
		touchIfReal();
		sendJson(res, 200, { ok: true, capture: removed.capture }, req);
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "upload") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, MAX_ATTACHMENT_FILE_BYTES);
				const headerName = typeof req.headers["x-filename"] === "string" ? req.headers["x-filename"] : undefined;
				const originalName = url.searchParams.get("name") ?? headerName;
				const contentType = url.searchParams.get("mime")
					?? (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined);
				const saved = saveAttachmentFile(bytes, {
					prefix: "phone",
					attachmentsDir: session.attachmentsDir,
					originalName,
					mimeType: contentType,
				});
				touchExpiry(session);
				sendJson(res, 200, {
					ok: true,
					path: saved.path,
					filename: saved.filename,
					mimeType: saved.mimeType,
					size: saved.size,
					quotedPath: quoteFilePath(saved.path),
					...(saved.warning ? { warning: saved.warning } : {}),
				}, req);
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 500, { error: "Failed to save attachment" });
			}
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "exam-prep") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, 64 * 1024);
				const body = JSON.parse(bytes.toString("utf8")) as ExamPrepPatch;
				const result = updateMobileCompanionExamPrep(body, {
					flashcardsFile: session.flashcardsFile,
					examPrepFile: session.examPrepFile,
					plannerFile: session.plannerFile,
					chatsDir: session.chatsDir,
				});
				touchExpiry(session);
				recordMobilePresence("Cài đặt Exam Prep", null, null);
				sendJson(res, 200, result, req);
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 400, { error: "Invalid exam prep payload" });
			}
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 4 && segments[2] === "companion" && segments[3] === "planner-checkin") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, 64 * 1024);
				const body = JSON.parse(bytes.toString("utf8")) as MobilePlannerCheckInRequest;
				const result = await updateMobileCompanionPlannerCheckIn(body, {
					flashcardsFile: session.flashcardsFile,
					examPrepFile: session.examPrepFile,
					plannerFile: session.plannerFile,
					chatsDir: session.chatsDir,
				});
				touchExpiry(session);
				recordMobilePresence("Ghi 24h Log", null, null);
				sendJson(res, 200, result, req);
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 400, { error: "Invalid planner check-in payload" });
			}
		})();
		return;
	}

	if (req.method === "POST" && segments.length === 3 && segments[2] === "upload") {
		void (async () => {
			try {
				const bytes = await readRequestBytes(req, MAX_ATTACHMENT_IMAGE_BYTES);
				const saved = saveAttachmentImage(bytes, {
					prefix: "phone",
					attachmentsDir: session.attachmentsDir,
				});
				const entry: PhoneUploadEntry = {
					...saved,
					index: session.uploads.length,
					receivedAt: Date.now(),
				};
				session.uploads.push(entry);
				touchExpiry(session);
				sendJson(res, 200, {
					ok: true,
					filename: entry.filename,
					mimeType: entry.mimeType,
					size: entry.size,
				}, req);
			} catch (err) {
				if (err instanceof AttachmentError) {
					sendJson(res, err.status, { error: err.message });
					return;
				}
				sendJson(res, 500, { error: "Failed to save image" });
			}
		})();
		return;
	}

	res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
	res.end("Not found");
}

export interface CreatePhoneSessionOptions {
	host?: string;
	attachmentsDir?: string;
	flashcardsFile?: string;
	examPrepFile?: string;
	plannerFile?: string;
	chatsDir?: string;
	interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
	/** Open a public HTTPS reverse tunnel (`trycloudflare.com` / `localhost.run`) so phones work off-Wi-Fi. */
	enableTunnel?: boolean;
	/** Reuse an already-active phone companion session instead of closing it when reopening QR UI. */
	reuseExisting?: boolean;
	/** Force restarting the reusable standby tunnel instead of keeping the warm connection. */
	refreshTunnel?: boolean;
	/** Start/attach the standby Quick HTTPS tunnel as a fallback even when Named Tunnel is active. */
	forceQuickTunnel?: boolean;
	tunnelSpawner?: PhoneTunnelSpawner;
	healthCheck?: (url: string, pingPath: string) => Promise<boolean>;
	reconnectDelayMs?: number;
}

function toPhoneSessionInfo(session: InternalPhoneSession): PhoneUploadSessionInfo {
	const named = namedTunnelProvider?.() ?? null;
	const standby = session.usesStandbyTunnel ? getStandbyTunnel() : null;
	return {
		sessionId: session.id,
		token: session.token,
		port: session.port,
		addresses: session.addresses,
		defaultAddress: session.defaultAddress,
		expiresAt: session.expiresAt,
		tunnelStatus: session.tunnelStatus,
		tunnelUrl: session.tunnelUrl,
		tunnelError: session.tunnelError,
		...(standby
			? {
				quickTunnelStatus: standby.status,
				quickTunnelUrl: standby.url,
				quickTunnelError: standby.error,
			}
			: {}),
		...(named
			? {
				namedTunnelUrl: named.url,
				namedTunnelStatus: named.status ?? "ready",
				passwordLoginActive: Boolean(named.passwordLoginActive),
			}
			: {}),
	};
}

async function attachSessionToStandbyTunnel(
	session: InternalPhoneSession,
	options: {
		forceRestart?: boolean;
		forceQuickTunnel?: boolean;
		tunnelSpawner?: PhoneTunnelSpawner;
		lanSignature: string;
		healthCheck?: (url: string, pingPath: string) => Promise<boolean>;
		reconnectDelayMs?: number;
	},
): Promise<void> {
	const named = namedTunnelProvider?.() ?? null;
	if (!options.forceQuickTunnel) {
		if (named && (named.status ?? "ready") === "ready") {
			session.usesNamedTunnel = true;
			session.tunnelStatus = "ready";
			session.tunnelUrl = named.url;
			session.tunnelError = null;
			return;
		}
		if (named && (named.status === "starting" || named.status === "reconnecting")) {
			session.usesNamedTunnel = true;
			session.tunnelStatus = "starting";
			session.tunnelUrl = null;
			session.tunnelError = null;
			return;
		}
		session.usesNamedTunnel = false;
	} else if (named) {
		session.usesNamedTunnel = true;
		if ((named.status ?? "ready") === "ready") {
			session.tunnelStatus = "ready";
			session.tunnelUrl = named.url;
			session.tunnelError = null;
		} else if (named.status === "starting" || named.status === "reconnecting") {
			session.tunnelStatus = "starting";
			session.tunnelUrl = null;
			session.tunnelError = null;
		}
	}
	try {
		session.usesStandbyTunnel = true;
		const standby = await ensureStandbyTunnel({
			forceRestart: options.forceRestart,
			tunnelSpawner: options.tunnelSpawner,
			lanSignature: options.lanSignature,
			healthCheck: options.healthCheck,
			reconnectDelayMs: options.reconnectDelayMs,
		});
		if (!session.closed && getActiveSession() === session && !(options.forceQuickTunnel && named)) {
			session.tunnelStatus = standby.status;
			session.tunnelUrl = standby.url;
			session.tunnelError = standby.error;
		}
	} catch (err) {
		if (!(options.forceQuickTunnel && named)) {
			session.usesStandbyTunnel = false;
			session.tunnelStatus = "error";
			session.tunnelUrl = null;
			session.tunnelError = err instanceof Error ? err.message : "Failed to start cross-network tunnel";
		}
	}
}

/** Start (or optionally reuse) an ephemeral tokenized LAN HTTP server for the mobile companion. */
export async function createPhoneUploadSession(options: CreatePhoneSessionOptions = {}): Promise<PhoneUploadSessionInfo> {
	const existing = getActiveSession();
	if (existing && !existing.closed && options.reuseExisting && (!options.refreshTunnel || options.forceQuickTunnel)) {
		const freshAddresses = rankLanAddresses(options.interfaces);
		existing.addresses = freshAddresses;
		existing.defaultAddress = freshAddresses[0]?.address ?? null;
		touchExpiry(existing);
		if (options.forceQuickTunnel && options.enableTunnel !== false) {
			await attachSessionToStandbyTunnel(existing, {
				forceRestart: Boolean(options.refreshTunnel),
				forceQuickTunnel: true,
				tunnelSpawner: options.tunnelSpawner,
				lanSignature: formatLanSignature(freshAddresses),
				healthCheck: options.healthCheck,
				reconnectDelayMs: options.reconnectDelayMs,
			});
		} else if (existing.usesStandbyTunnel && options.enableTunnel === false) {
			const standby = getStandbyTunnel();
			existing.tunnelStatus = standby.status;
			existing.tunnelUrl = standby.url;
			existing.tunnelError = standby.error;
		} else if ((existing.usesStandbyTunnel || existing.usesNamedTunnel || options.enableTunnel) && options.enableTunnel !== false && !options.tunnelSpawner) {
			await attachSessionToStandbyTunnel(existing, {
				lanSignature: formatLanSignature(freshAddresses),
				healthCheck: options.healthCheck,
				reconnectDelayMs: options.reconnectDelayMs,
			});
		}
		return toPhoneSessionInfo(existing);
	}
	if (existing) await closeSession(existing);

	const id = crypto.randomBytes(8).toString("hex");
	const token = crypto.randomBytes(18).toString("base64url");
	const tokenBuf = Buffer.from(token, "utf8");
	const addresses = rankLanAddresses(options.interfaces);
	const defaultAddress = addresses[0]?.address ?? null;
	const enableTunnel = options.enableTunnel ?? false;

	const session: InternalPhoneSession = {
		id,
		token,
		tokenBuf,
		port: 0,
		addresses,
		defaultAddress,
		expiresAt: Date.now() + SESSION_TTL_MS,
		uploads: [],
		attachmentsDir: options.attachmentsDir,
		flashcardsFile: options.flashcardsFile,
		examPrepFile: options.examPrepFile,
		plannerFile: options.plannerFile,
		chatsDir: options.chatsDir,
		server: null as unknown as http.Server,
		timer: null,
		closed: false,
		tunnelStatus: enableTunnel ? "starting" : "off",
		tunnelUrl: null,
		tunnelError: null,
		tunnelHandle: null,
		usesStandbyTunnel: false,
		usesNamedTunnel: false,
	};

	const server = http.createServer((req, res) => {
		handlePhoneRequest(session, req, res);
	});
	server.requestTimeout = 60_000;
	server.headersTimeout = 20_000;
	server.on("clientError", (_err, socket) => {
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
	});
	session.server = server;

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, options.host ?? "0.0.0.0");
	});

	const addr = server.address();
	if (!addr || typeof addr === "string") {
		await closeSession(session);
		throw new Error("Failed to bind phone upload listener port");
	}
	session.port = addr.port;
	setActiveSession(session);
	touchExpiry(session);

	if (enableTunnel) {
		if (options.tunnelSpawner && !options.forceQuickTunnel) {
			const spawner = options.tunnelSpawner;
			const pingPath = `/p/${encodeURIComponent(session.token)}/ping`;
			try {
				const handle = spawner(session.port, {
					pingPath,
					onReady: (url) => {
						if (session.closed || getActiveSession() !== session) return;
						session.tunnelStatus = "ready";
						session.tunnelUrl = url;
						session.tunnelError = null;
					},
					onError: (message) => {
						if (session.closed || getActiveSession() !== session) return;
						session.tunnelStatus = "error";
						session.tunnelUrl = null;
						session.tunnelError = message;
					},
				});
				if (session.closed || getActiveSession() !== session) {
					try {
						handle.close();
					} catch {
						// ignore
					}
				} else {
					session.tunnelHandle = handle;
				}
			} catch (err) {
				session.tunnelStatus = "error";
				session.tunnelUrl = null;
				session.tunnelError = err instanceof Error ? err.message : "Failed to start cross-network tunnel";
			}
		} else {
			await attachSessionToStandbyTunnel(session, {
				forceRestart: Boolean(options.refreshTunnel),
				forceQuickTunnel: Boolean(options.forceQuickTunnel),
				tunnelSpawner: options.forceQuickTunnel ? options.tunnelSpawner : undefined,
				lanSignature: formatLanSignature(addresses),
				healthCheck: options.healthCheck,
				reconnectDelayMs: options.reconnectDelayMs,
			});
		}
	}

	return toPhoneSessionInfo(session);
}

export function pollPhoneUploadSession(sessionId: string, since = 0): PhoneUploadPollResponse {
	const session = getActiveSession();
	if (!session || session.closed || session.id !== sessionId) {
		return {
			active: false,
			expiresAt: 0,
			uploads: [],
			nextIndex: since,
			tunnelStatus: "off",
			tunnelUrl: null,
			tunnelError: null,
		};
	}
	const named = namedTunnelProvider?.() ?? null;
	const standby = session.usesStandbyTunnel ? getStandbyTunnel() : null;
	let standbyHealing = false;
	if (standby && standby.everReady && standby.status === "error" && !standby.reconnectTimer) {
		standbyHealing = true;
		void ensureStandbyTunnel({
			forceRestart: true,
			tunnelSpawner: standby.spawner ?? undefined,
			lanSignature: standby.lanSignature ?? undefined,
			reconnectDelayMs: standby.reconnectDelayMs,
			preserveReconnectCount: true,
		});
	}
	const standbyStatus = standby ? (standbyHealing ? "starting" : standby.status) : undefined;
	const standbyUrl = standby ? (standbyHealing ? null : standby.url) : undefined;
	const standbyError = standby ? standby.error : undefined;
	if (session.usesNamedTunnel || (named && (named.status ?? "ready") === "ready")) {
		if (named && (named.status ?? "ready") === "ready") {
			session.usesNamedTunnel = true;
			session.tunnelStatus = "ready";
			session.tunnelUrl = named.url;
			session.tunnelError = null;
		} else if (named && (named.status === "starting" || named.status === "reconnecting")) {
			session.tunnelStatus = "starting";
			session.tunnelUrl = null;
			session.tunnelError = null;
		} else if (standby) {
			session.tunnelStatus = standbyStatus!;
			session.tunnelUrl = standbyUrl ?? null;
			session.tunnelError = standbyError ?? null;
		} else {
			session.tunnelStatus = "error";
			session.tunnelUrl = null;
			session.tunnelError = "Named Tunnel stopped";
		}
	} else if (standby) {
		session.tunnelStatus = standbyStatus!;
		session.tunnelUrl = standbyUrl ?? null;
		session.tunnelError = standbyError ?? null;
	}
	const start = Number.isFinite(since) && since > 0 ? Math.min(Math.floor(since), session.uploads.length) : 0;
	const uploads = session.uploads.slice(start);
	return {
		active: true,
		expiresAt: session.expiresAt,
		uploads,
		nextIndex: session.uploads.length,
		tunnelStatus: session.tunnelStatus,
		tunnelUrl: session.tunnelUrl,
		tunnelError: session.tunnelError,
		...(standby
			? {
				quickTunnelStatus: standbyStatus!,
				quickTunnelUrl: standbyUrl ?? null,
				quickTunnelError: standbyError ?? null,
			}
			: {}),
		...(named
			? {
				namedTunnelUrl: named.url,
				namedTunnelStatus: named.status ?? "ready",
				passwordLoginActive: Boolean(named.passwordLoginActive),
			}
			: {}),
	};
}

export async function closePhoneUploadSession(sessionId?: string | null): Promise<boolean> {
	const session = getActiveSession();
	if (!session) return false;
	if (sessionId && session.id !== sessionId) return false;
	await closeSession(session);
	return true;
}
