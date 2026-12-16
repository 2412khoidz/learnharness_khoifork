import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { PATHS } from "../../config.ts";
import { waitForTunnelReadiness } from "./tunnel-binary.ts";

const execFileAsync = promisify(execFile);

const TAILSCALE_CLAIMS_FILE = "tailscale-funnel-claims.json";
const PREFERRED_FUNNEL_PORTS = [8443, 10000, 443] as const;
const IN_PROCESS_KEY = "__lhTailscaleFunnelPorts";

interface TailscaleClaimRecord {
	claims: Array<{
		httpsPort: number;
		targetPort: number;
		updatedAt: number;
	}>;
}

export interface TailscaleTunnelCallbacks {
	onReady: (url: string) => void;
	onError: (message: string) => void;
	pingPath?: string;
}

export interface TailscaleFunnelDeps {
	findBinaryFn?: () => string | null;
	execFn?: (binary: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
	waitForReadinessFn?: typeof waitForTunnelReadiness;
	isPortAliveFn?: (port: number) => Promise<boolean>;
	claimsFilePath?: string;
}

function inProcessPorts(): Set<number> {
	const g = globalThis as typeof globalThis & { [IN_PROCESS_KEY]?: Set<number> };
	return (g[IN_PROCESS_KEY] ??= new Set<number>());
}

function isUsableBinary(filePath: string): boolean {
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ filePath);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

/** Locate an installed tailscale CLI executable from env override, PATH, or standard install folders. */
export function findTailscaleBinary(
	env: Record<string, string | undefined> = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const override = env.TAILSCALE_PATH?.trim();
	if (override && isUsableBinary(override)) return override;

	const binaryName = platform === "win32" ? "tailscale.exe" : "tailscale";
	const knownCandidates: string[] =
		platform === "win32"
			? [
					path.join(/* turbopackIgnore: true */ env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe"),
					path.join(/* turbopackIgnore: true */ env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Tailscale", "tailscale.exe"),
				]
			: platform === "darwin"
				? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
				: ["/usr/bin/tailscale", "/usr/local/bin/tailscale"];

	const pathVar = env.PATH ?? env.Path ?? "";
	for (const entry of pathVar.split(path.delimiter)) {
		const trimmed = entry.trim().replace(/^"+|"+$/g, "");
		if (!trimmed) continue;
		knownCandidates.push(path.join(/* turbopackIgnore: true */ trimmed, binaryName));
	}

	for (const candidate of knownCandidates) {
		if (isUsableBinary(candidate)) return candidate;
	}
	return null;
}

async function defaultExec(binary: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
	const res = await execFileAsync(/* turbopackIgnore: true */ binary, args, {
		timeout: timeoutMs,
		windowsHide: true,
		maxBuffer: 1024 * 1024,
	});
	return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
}

async function defaultIsPortAlive(port: number): Promise<boolean> {
	return await new Promise<boolean>((resolve) => {
		const socket = net.createConnection({ host: "127.0.0.1", port });
		const done = (alive: boolean) => {
			socket.destroy();
			resolve(alive);
		};
		socket.setTimeout(250);
		socket.once("connect", () => done(true));
		socket.once("timeout", () => done(false));
		socket.once("error", () => done(false));
	});
}

function readClaims(filePath: string): TailscaleClaimRecord {
	try {
		const raw = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8")) as Partial<TailscaleClaimRecord>;
		if (Array.isArray(raw.claims)) {
			return {
				claims: raw.claims.filter(
					(c): c is { httpsPort: number; targetPort: number; updatedAt: number } =>
						Boolean(c && Number.isInteger(c.httpsPort) && Number.isInteger(c.targetPort) && Number.isFinite(c.updatedAt)),
				),
			};
		}
	} catch {
		// absent or malformed claims file
	}
	return { claims: [] };
}

function writeClaims(filePath: string, record: TailscaleClaimRecord): void {
	try {
		fs.mkdirSync(path.dirname(/* turbopackIgnore: true */ filePath), { recursive: true });
		if (record.claims.length === 0) {
			try {
				fs.unlinkSync(/* turbopackIgnore: true */ filePath);
			} catch {
				// already gone
			}
			return;
		}
		fs.writeFileSync(/* turbopackIgnore: true */ filePath, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// best-effort tracking only
	}
}

function upsertClaim(filePath: string, httpsPort: number, targetPort: number): void {
	const cur = readClaims(filePath);
	const claims = cur.claims.filter((c) => c.httpsPort !== httpsPort);
	claims.push({ httpsPort, targetPort, updatedAt: Date.now() });
	writeClaims(filePath, { claims });
}

function removeClaim(filePath: string, httpsPort: number): void {
	const cur = readClaims(filePath);
	const claims = cur.claims.filter((c) => c.httpsPort !== httpsPort);
	writeClaims(filePath, { claims });
}

export function parseAllowedFunnelPorts(capabilities: readonly unknown[]): number[] {
	const strCaps = capabilities.filter((c): c is string => typeof c === "string");
	if (!strCaps.includes("funnel")) return [];

	const allowed = new Set<number>();
	for (const cap of strCaps) {
		const idx = cap.indexOf("ports=");
		if (idx === -1) continue;
		const list = cap.slice(idx + 6).split(",");
		for (const item of list) {
			const parsed = Number.parseInt(item.trim(), 10);
			if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535) {
				allowed.add(parsed);
			}
		}
	}
	const pool = allowed.size > 0 ? [...allowed] : [...PREFERRED_FUNNEL_PORTS];
	const ordered: number[] = [];
	for (const p of PREFERRED_FUNNEL_PORTS) {
		if (pool.includes(p)) ordered.push(p);
	}
	for (const p of pool) {
		if (!ordered.includes(p)) ordered.push(p);
	}
	return ordered;
}

interface ServeStatusShape {
	TCP?: Record<string, unknown>;
	Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
}

function servePortProxyTarget(serveStatus: ServeStatusShape, dnsName: string, port: number): string | null {
	const key = `${dnsName}:${port}`;
	const entry = serveStatus.Web?.[key];
	const proxy = entry?.Handlers?.["/"]?.Proxy;
	if (typeof proxy === "string") return proxy;
	for (const [webKey, webVal] of Object.entries(serveStatus.Web ?? {})) {
		if (webKey.endsWith(`:${port}`)) {
			return webVal?.Handlers?.["/"]?.Proxy ?? "";
		}
	}
	return serveStatus.TCP?.[String(port)] ? "" : null;
}

/**
 * Attempt to expose localPort via the host's active Tailscale Funnel on a free port (preferring 8443/10000
 * ahead of 443 so existing user services remain untouched). Returns null quickly if Tailscale Funnel is unavailable.
 */
export async function startTailscaleFunnelTunnel(
	localPort: number,
	callbacks: TailscaleTunnelCallbacks,
	deps?: TailscaleFunnelDeps,
): Promise<{ close: () => void } | null> {
	const findBin = deps?.findBinaryFn ?? (() => findTailscaleBinary());
	const execFn = deps?.execFn ?? defaultExec;
	const waitFn = deps?.waitForReadinessFn ?? waitForTunnelReadiness;
	const isPortAliveFn = deps?.isPortAliveFn ?? defaultIsPortAlive;
	const claimsFilePath = deps?.claimsFilePath ?? path.join(/* turbopackIgnore: true */ PATHS.data, TAILSCALE_CLAIMS_FILE);

	const binary = findBin();
	if (!binary) return null;

	let statusJson: { BackendState?: string; Self?: { DNSName?: string; Capabilities?: unknown[] } };
	try {
		const { stdout } = await execFn(binary, ["status", "--json"], 3_000);
		statusJson = JSON.parse(stdout) as typeof statusJson;
	} catch {
		return null;
	}

	if (statusJson?.BackendState !== "Running") return null;
	const dnsName = typeof statusJson.Self?.DNSName === "string" ? statusJson.Self.DNSName.replace(/\.+$/, "") : "";
	if (!dnsName) return null;

	const candidatePorts = parseAllowedFunnelPorts(Array.isArray(statusJson.Self?.Capabilities) ? statusJson.Self.Capabilities : []);
	if (candidatePorts.length === 0) return null;

	let serveStatus: ServeStatusShape = {};
	try {
		const { stdout } = await execFn(binary, ["serve", "status", "--json"], 3_000);
		if (stdout.trim()) {
			serveStatus = JSON.parse(stdout) as ServeStatusShape;
		}
	} catch {
		serveStatus = {};
	}

	const activePorts = inProcessPorts();
	const savedClaims = readClaims(claimsFilePath);
	let chosenPort: number | null = null;

	for (const candidate of candidatePorts) {
		if (activePorts.has(candidate)) continue;
		const existingProxy = servePortProxyTarget(serveStatus, dnsName, candidate);
		if (existingProxy === null) {
			chosenPort = candidate;
			break;
		}
		const claim = savedClaims.claims.find((c) => c.httpsPort === candidate);
		if (claim && existingProxy === `http://127.0.0.1:${claim.targetPort}`) {
			const stillAlive = await isPortAliveFn(claim.targetPort);
			if (!stillAlive) {
				chosenPort = candidate;
				break;
			}
		}
	}

	if (chosenPort === null) return null;

	const claimedPort = chosenPort;
	activePorts.add(claimedPort);
	upsertClaim(claimsFilePath, claimedPort, localPort);

	let closed = false;
	const releasePort = () => {
		activePorts.delete(claimedPort);
		removeClaim(claimsFilePath, claimedPort);
		void execFn(binary, ["funnel", `--https=${claimedPort}`, "off"], 5_000).catch(() => {});
	};

	try {
		await execFn(binary, ["funnel", "--bg", "--yes", `--https=${claimedPort}`, `http://127.0.0.1:${localPort}`], 8_000);
	} catch {
		releasePort();
		return null;
	}

	const publicUrl = claimedPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${claimedPort}`;
	const pingPath = callbacks.pingPath || "/";
	const ready = await waitFn(publicUrl, pingPath, () => closed, 10_000, {
		requestTimeoutMs: 5_000,
		pollIntervalMs: 250,
	}).catch(() => false);

	if (closed) {
		releasePort();
		return null;
	}
	if (!ready) {
		releasePort();
		return null;
	}

	callbacks.onReady(publicUrl);

	return {
		close() {
			if (closed) return;
			closed = true;
			releasePort();
		},
	};
}
