import type { LanAddressCandidate } from "./attachments.ts";

export type WebShareTunnelMode = "quick" | "named";
export type WebShareTunnelStatus = "idle" | "starting" | "reconnecting" | "ready" | "error";

export const DEFAULT_NAMED_TUNNEL_PORT = 3847;

export interface WebShareNamedTunnelSummary {
	configured: boolean;
	hasToken: boolean;
	publicUrl: string | null;
	localPort: number;
}

export interface WebShareSessionInfo {
	active: boolean;
	remoteClient?: boolean;
	remoteAccount?: { id: string; name: string; emoji: string } | null;
	passwordLoginActive?: boolean;
	sessionId?: string;
	token?: string;
	port?: number;
	addresses?: LanAddressCandidate[];
	recommendedAddress?: string | null;
	tunnelMode?: WebShareTunnelMode;
	lowBandwidth?: boolean;
	namedTunnel?: WebShareNamedTunnelSummary;
	reconnectAttempts?: number;
	tunnelStatus: WebShareTunnelStatus;
	tunnelUrl: string | null;
	tunnelError: string | null;
	shareUrl: string | null;
	lanShareUrl: string | null;
	expiresAt?: number;
	lastClientAt?: number | null;
}

export type PresenceStatus = "active" | "idle" | "offline";
export type PresenceSurface = "web" | "mobile" | "qr";

export interface PublicPresenceDay {
	date: string;
	activeMs: number;
}

export interface PublicPresenceSession {
	title: string;
	activeMs: number;
	lastAt: number;
}

export interface PublicPresenceAccount {
	accountId: string;
	name: string;
	emoji: string;
	status: PresenceStatus;
	surface: PresenceSurface;
	deviceLabel: string;
	activity: string;
	chatId: string | null;
	chatTitle: string | null;
	lastSeenAt: number;
	currentStreakMs: number;
	todayActiveMs: number;
	recentDays: PublicPresenceDay[];
	todaySessions: PublicPresenceSession[];
}

export interface RemotePresenceSnapshot {
	notifyOnOnline: boolean;
	now: number;
	accounts: PublicPresenceAccount[];
}

/** Normalize and validate a Cloudflare Named Tunnel public HTTPS URL. */
export function normalizeNamedTunnelPublicUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	let parsed: URL;
	try {
		parsed = new URL(withScheme);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
	if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
	const cleanPath = parsed.pathname.replace(/\/+$/, "");
	return cleanPath && cleanPath !== "/" ? `${parsed.origin}${cleanPath}` : parsed.origin;
}

/** Normalize a local fixed port for Cloudflare Named Tunnel ingress rules (1024–65535). */
export function normalizeNamedTunnelPort(raw: unknown): number {
	const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw.trim(), 10) : Number.NaN;
	if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65_535) {
		return parsed;
	}
	return DEFAULT_NAMED_TUNNEL_PORT;
}

/** Build the public HTTPS Web Share URL from the tunnel base URL and pairing token. */
export function buildWebShareTunnelUrl(tunnelBaseUrl: string, token: string): string {
	return `${tunnelBaseUrl.replace(/\/+$/, "")}/__share/${encodeURIComponent(token)}`;
}

/** Build the same-Wi-Fi LAN Web Share URL from a host IPv4 address, proxy port, and pairing token. */
export function buildWebShareLanUrl(address: string, port: number, token: string): string {
	return `http://${address}:${port}/__share/${encodeURIComponent(token)}`;
}
