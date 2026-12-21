import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export const WEB_AUTH_COOKIE = "lh_web_auth";
export const REMEMBER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const EPHEMERAL_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 5;
const MIN_PASSWORD_LENGTH = 4;

export interface StoredAuthAccount {
	id: string;
	name: string;
	emoji: string;
	passwordHash: string | null;
	updatedAt: number;
}

export interface StoredAuthSession {
	id: string;
	accountId: string;
	tokenHash: string;
	deviceLabel: string;
	userAgent: string;
	rememberDevice: boolean;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
}

export interface StoredWebShareAuth {
	version: 1;
	enabled: boolean;
	accounts: StoredAuthAccount[];
	sessions: StoredAuthSession[];
}

export interface PublicAuthAccount {
	id: string;
	name: string;
	emoji: string;
	hasPassword: boolean;
	updatedAt: number;
}

export interface PublicAuthSession {
	id: string;
	accountId: string;
	accountName: string;
	accountEmoji: string;
	deviceLabel: string;
	rememberDevice: boolean;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
}

export interface WebShareAuthSummary {
	enabled: boolean;
	active: boolean;
	accounts: PublicAuthAccount[];
	sessions: PublicAuthSession[];
}

export interface VerifiedWebAuthSession {
	sessionId: string;
	accountId: string;
	accountName: string;
	accountEmoji: string;
	rememberDevice: boolean;
	expiresAt: number;
	shouldRefreshCookie: boolean;
}

export interface LoginAttemptResult {
	ok: boolean;
	status: number;
	error?: string;
	retryAfterSec?: number;
	token?: string;
	session?: PublicAuthSession;
	maxAgeSec?: number | null;
}

interface RateLimitEntry {
	failures: number;
	firstFailureAt: number;
	lockedUntil: number;
}

const rateLimitMap = new Map<string, RateLimitEntry>();

export function getDefaultWebShareAuthPath(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "web-share-auth.json");
}

function defaultAuthStore(): StoredWebShareAuth {
	const now = Date.now();
	return {
		version: 1,
		enabled: true,
		accounts: [
			{ id: "may", name: "Mây", emoji: "☁️", passwordHash: null, updatedAt: now },
			{ id: "nang", name: "Nắng", emoji: "☀️", passwordHash: null, updatedAt: now },
		],
		sessions: [],
	};
}

function hashToken(rawToken: string): string {
	return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function hashPassword(password: string): string {
	const salt = crypto.randomBytes(16).toString("hex");
	const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
	return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string | null): boolean {
	if (!storedHash || typeof storedHash !== "string") return false;
	const parts = storedHash.split("$");
	if (parts.length !== 3 || parts[0] !== "scrypt") return false;
	const [, salt, expectedHex] = parts;
	if (!salt || !expectedHex) return false;
	try {
		const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
		const expected = Buffer.from(expectedHex, "hex");
		if (derived.length !== expected.length) return false;
		return crypto.timingSafeEqual(derived, expected);
	} catch {
		return false;
	}
}

export function parseDeviceLabel(userAgent: string | undefined): string {
	const ua = (userAgent ?? "").trim();
	if (!ua) return "Trình duyệt không rõ";
	let os = "Thiết bị";
	if (/iPhone/i.test(ua)) os = "iPhone";
	else if (/iPad/i.test(ua)) os = "iPad";
	else if (/Android/i.test(ua)) os = "Android";
	else if (/Macintosh|Mac OS X/i.test(ua)) os = "Mac";
	else if (/Windows NT/i.test(ua)) os = "Windows";
	else if (/Linux/i.test(ua)) os = "Linux";

	let browser = "Browser";
	if (/Edg\//i.test(ua)) browser = "Edge";
	else if (/Firefox\/|FxiOS\//i.test(ua)) browser = "Firefox";
	else if (/CriOS\/|Chrome\//i.test(ua)) browser = "Chrome";
	else if (/Safari\//i.test(ua)) browser = "Safari";

	return `${os} · ${browser}`;
}

function loadStore(authFilePath = getDefaultWebShareAuthPath()): StoredWebShareAuth {
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ authFilePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<StoredWebShareAuth>;
		const defaults = defaultAuthStore();
		const accounts: StoredAuthAccount[] =
			Array.isArray(parsed.accounts) && parsed.accounts.length > 0
				? parsed.accounts
						.filter((a): a is StoredAuthAccount => Boolean(a && typeof a.id === "string" && a.id.trim()))
						.slice(0, 4)
						.map((a) => ({
							id: a.id.trim(),
							name: typeof a.name === "string" && a.name.trim() ? a.name.trim().slice(0, 32) : a.id.trim(),
							emoji: typeof a.emoji === "string" && a.emoji.trim() ? a.emoji.trim().slice(0, 8) : "✨",
							passwordHash: typeof a.passwordHash === "string" && a.passwordHash.startsWith("scrypt$") ? a.passwordHash : null,
							updatedAt: typeof a.updatedAt === "number" && Number.isFinite(a.updatedAt) ? a.updatedAt : Date.now(),
						}))
				: defaults.accounts;

		const now = Date.now();
		const sessions: StoredAuthSession[] = Array.isArray(parsed.sessions)
			? parsed.sessions
					.filter(
						(s): s is StoredAuthSession =>
							Boolean(
								s &&
									typeof s.id === "string" &&
									typeof s.accountId === "string" &&
									typeof s.tokenHash === "string" &&
									typeof s.expiresAt === "number" &&
									s.expiresAt > now,
							),
					)
					.map((s) => ({
						id: s.id,
						accountId: s.accountId,
						tokenHash: s.tokenHash,
						deviceLabel: typeof s.deviceLabel === "string" && s.deviceLabel ? s.deviceLabel : parseDeviceLabel(s.userAgent),
						userAgent: typeof s.userAgent === "string" ? s.userAgent.slice(0, 240) : "",
						rememberDevice: s.rememberDevice !== false,
						createdAt: typeof s.createdAt === "number" ? s.createdAt : now,
						lastSeenAt: typeof s.lastSeenAt === "number" ? s.lastSeenAt : now,
						expiresAt: s.expiresAt,
					}))
			: [];

		return {
			version: 1,
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
			accounts,
			sessions,
		};
	} catch {
		return defaultAuthStore();
	}
}

function persistStore(store: StoredWebShareAuth, authFilePath = getDefaultWebShareAuthPath()): void {
	fs.mkdirSync(path.dirname(authFilePath), { recursive: true });
	writeFileAtomicSync(authFilePath, JSON.stringify(store, null, "\t"), {
		mode: 0o600,
		allowInPlaceFallback: true,
	});
	try {
		fs.chmodSync(authFilePath, 0o600);
	} catch {
		// Ignore permission adjust errors on non-POSIX filesystems
	}
}

function toSummary(store: StoredWebShareAuth): WebShareAuthSummary {
	const accountById = new Map(store.accounts.map((a) => [a.id, a]));
	const now = Date.now();
	const activeSessions = store.sessions
		.filter((s) => s.expiresAt > now && accountById.has(s.accountId))
		.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
	const hasAnyPassword = store.accounts.some((a) => Boolean(a.passwordHash));
	return {
		enabled: store.enabled,
		active: store.enabled && hasAnyPassword,
		accounts: store.accounts.map((a) => ({
			id: a.id,
			name: a.name,
			emoji: a.emoji,
			hasPassword: Boolean(a.passwordHash),
			updatedAt: a.updatedAt,
		})),
		sessions: activeSessions.map((s) => {
			const acc = accountById.get(s.accountId)!;
			return {
				id: s.id,
				accountId: s.accountId,
				accountName: acc.name,
				accountEmoji: acc.emoji,
				deviceLabel: s.deviceLabel,
				rememberDevice: s.rememberDevice,
				createdAt: s.createdAt,
				lastSeenAt: s.lastSeenAt,
				expiresAt: s.expiresAt,
			};
		}),
	};
}

export function getWebShareAuthSummary(authFilePath = getDefaultWebShareAuthPath()): WebShareAuthSummary {
	return toSummary(loadStore(authFilePath));
}

export function isWebSharePasswordLoginActive(authFilePath = getDefaultWebShareAuthPath()): boolean {
	const store = loadStore(authFilePath);
	return store.enabled && store.accounts.some((a) => Boolean(a.passwordHash));
}

export function setWebShareAuthEnabled(
	enabled: boolean,
	authFilePath = getDefaultWebShareAuthPath(),
): WebShareAuthSummary {
	const store = loadStore(authFilePath);
	store.enabled = Boolean(enabled);
	persistStore(store, authFilePath);
	return toSummary(store);
}

export function updateWebShareAuthAccount(
	input: {
		accountId: string;
		name?: string;
		emoji?: string;
		password?: string;
		clearPassword?: boolean;
		revokeSessions?: boolean;
	},
	authFilePath = getDefaultWebShareAuthPath(),
): WebShareAuthSummary {
	const store = loadStore(authFilePath);
	const accountId = input.accountId.trim();
	const account = store.accounts.find((a) => a.id === accountId);
	if (!account) {
		throw new Error(`Account not found: ${accountId}`);
	}
	if (typeof input.name === "string") {
		const trimmed = input.name.trim().slice(0, 32);
		if (!trimmed) throw new Error("Tên hiển thị không được để trống.");
		account.name = trimmed;
	}
	if (typeof input.emoji === "string" && input.emoji.trim()) {
		account.emoji = input.emoji.trim().slice(0, 8);
	}
	if (input.clearPassword) {
		account.passwordHash = null;
		store.sessions = store.sessions.filter((s) => s.accountId !== account.id);
	} else if (typeof input.password === "string" && input.password.length > 0) {
		if (input.password.length < MIN_PASSWORD_LENGTH) {
			throw new Error(`Mật khẩu cần ít nhất ${MIN_PASSWORD_LENGTH} ký tự.`);
		}
		account.passwordHash = hashPassword(input.password);
		if (!store.enabled) store.enabled = true;
	}
	if (input.revokeSessions) {
		store.sessions = store.sessions.filter((s) => s.accountId !== account.id);
	}
	account.updatedAt = Date.now();
	persistStore(store, authFilePath);
	return toSummary(store);
}

export function revokeWebShareAuthSession(
	sessionId: string,
	authFilePath = getDefaultWebShareAuthPath(),
): WebShareAuthSummary {
	const store = loadStore(authFilePath);
	store.sessions = store.sessions.filter((s) => s.id !== sessionId);
	persistStore(store, authFilePath);
	return toSummary(store);
}

export function revokeAllWebShareAuthSessions(
	authFilePath = getDefaultWebShareAuthPath(),
): WebShareAuthSummary {
	const store = loadStore(authFilePath);
	store.sessions = [];
	persistStore(store, authFilePath);
	return toSummary(store);
}

export function revokeWebShareAuthToken(
	rawToken: string | null | undefined,
	authFilePath = getDefaultWebShareAuthPath(),
): boolean {
	if (!rawToken) return false;
	const store = loadStore(authFilePath);
	const targetHash = hashToken(rawToken);
	const before = store.sessions.length;
	store.sessions = store.sessions.filter((s) => s.tokenHash !== targetHash);
	if (store.sessions.length !== before) {
		persistStore(store, authFilePath);
		return true;
	}
	return false;
}

export function resetWebShareAuthRateLimitForTests(): void {
	rateLimitMap.clear();
}

export function attemptWebShareLogin(
	input: {
		accountId: string;
		password: string;
		rememberDevice?: boolean;
		userAgent?: string;
		clientKey?: string;
	},
	authFilePath = getDefaultWebShareAuthPath(),
): LoginAttemptResult {
	const now = Date.now();
	const clientKey = (input.clientKey ?? "unknown").trim() || "unknown";
	const rl = rateLimitMap.get(clientKey);
	if (rl && rl.lockedUntil > now) {
		const retryAfterSec = Math.max(1, Math.ceil((rl.lockedUntil - now) / 1000));
		const mins = Math.max(1, Math.ceil(retryAfterSec / 60));
		return {
			ok: false,
			status: 429,
			retryAfterSec,
			error: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${mins} phút.`,
		};
	}
	if (rl && now - rl.firstFailureAt > RATE_LIMIT_WINDOW_MS) {
		rateLimitMap.delete(clientKey);
	}

	const store = loadStore(authFilePath);
	if (!store.enabled || !store.accounts.some((a) => Boolean(a.passwordHash))) {
		return {
			ok: false,
			status: 403,
			error: "Đăng nhập bằng mật khẩu chưa được bật trên máy chủ ChronoHarness.",
		};
	}

	const account = store.accounts.find((a) => a.id === input.accountId.trim());
	const passwordOk = Boolean(account && account.passwordHash && verifyPassword(input.password, account.passwordHash));
	if (!passwordOk || !account) {
		const existing = rateLimitMap.get(clientKey);
		const nextFailures = existing && now - existing.firstFailureAt <= RATE_LIMIT_WINDOW_MS ? existing.failures + 1 : 1;
		const firstFailureAt = existing && now - existing.firstFailureAt <= RATE_LIMIT_WINDOW_MS ? existing.firstFailureAt : now;
		const lockedUntil = nextFailures >= RATE_LIMIT_MAX_FAILURES ? now + RATE_LIMIT_WINDOW_MS : 0;
		rateLimitMap.set(clientKey, { failures: nextFailures, firstFailureAt, lockedUntil });
		if (lockedUntil > now) {
			const retryAfterSec = Math.ceil(RATE_LIMIT_WINDOW_MS / 1000);
			return {
				ok: false,
				status: 429,
				retryAfterSec,
				error: "Nhập sai mật khẩu quá 5 lần. Tạm khóa 15 phút để bảo vệ không gian học tập.",
			};
		}
		return {
			ok: false,
			status: 401,
			error: "Sai mật khẩu hoặc tài khoản chưa đặt mật khẩu.",
		};
	}

	rateLimitMap.delete(clientKey);

	const rememberDevice = input.rememberDevice !== false;
	const ttlMs = rememberDevice ? REMEMBER_SESSION_TTL_MS : EPHEMERAL_SESSION_TTL_MS;
	const rawToken = crypto.randomBytes(32).toString("base64url");
	const session: StoredAuthSession = {
		id: crypto.randomUUID(),
		accountId: account.id,
		tokenHash: hashToken(rawToken),
		deviceLabel: parseDeviceLabel(input.userAgent),
		userAgent: (input.userAgent ?? "").slice(0, 240),
		rememberDevice,
		createdAt: now,
		lastSeenAt: now,
		expiresAt: now + ttlMs,
	};

	// Prune expired sessions and cap total stored sessions per store to 40 (oldest evicted).
	store.sessions = store.sessions.filter((s) => s.expiresAt > now);
	store.sessions.push(session);
	if (store.sessions.length > 40) {
		store.sessions = store.sessions
			.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
			.slice(0, 40);
	}
	persistStore(store, authFilePath);

	return {
		ok: true,
		status: 200,
		token: rawToken,
		maxAgeSec: rememberDevice ? Math.floor(REMEMBER_SESSION_TTL_MS / 1000) : null,
		session: {
			id: session.id,
			accountId: account.id,
			accountName: account.name,
			accountEmoji: account.emoji,
			deviceLabel: session.deviceLabel,
			rememberDevice: session.rememberDevice,
			createdAt: session.createdAt,
			lastSeenAt: session.lastSeenAt,
			expiresAt: session.expiresAt,
		},
	};
}

export function verifyWebShareAuthToken(
	rawToken: string | null | undefined,
	authFilePath = getDefaultWebShareAuthPath(),
): VerifiedWebAuthSession | null {
	if (!rawToken || rawToken.length < 16) return null;
	const store = loadStore(authFilePath);
	if (!store.enabled) return null;
	const now = Date.now();
	const candidateHash = hashToken(rawToken);
	const candidateBuf = Buffer.from(candidateHash, "hex");
	let matched: StoredAuthSession | null = null;
	for (const session of store.sessions) {
		if (session.expiresAt <= now) continue;
		const expectedBuf = Buffer.from(session.tokenHash, "hex");
		if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
			matched = session;
			break;
		}
	}
	if (!matched) return null;
	const account = store.accounts.find((a) => a.id === matched.accountId && Boolean(a.passwordHash));
	if (!account) return null;

	let shouldRefreshCookie = false;
	if (now - matched.lastSeenAt >= LAST_SEEN_TOUCH_INTERVAL_MS) {
		matched.lastSeenAt = now;
		if (matched.rememberDevice) {
			const nextExpiry = now + REMEMBER_SESSION_TTL_MS;
			if (nextExpiry - matched.expiresAt >= 24 * 60 * 60 * 1000) {
				matched.expiresAt = nextExpiry;
				shouldRefreshCookie = true;
			}
		}
		try {
			persistStore(store, authFilePath);
		} catch {
			// Non-fatal if concurrent read/write collides
		}
	}

	return {
		sessionId: matched.id,
		accountId: account.id,
		accountName: account.name,
		accountEmoji: account.emoji,
		rememberDevice: matched.rememberDevice,
		expiresAt: matched.expiresAt,
		shouldRefreshCookie,
	};
}

export function sanitizeRedirectPath(rawNext: string | null | undefined): string {
	if (!rawNext || typeof rawNext !== "string") return "/";
	const trimmed = rawNext.trim();
	if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("/__auth/")) {
		return "/";
	}
	return trimmed;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Render the standalone two-person ChronoHarness login page (works on older Mac browsers & mobile). */
export function buildWebShareLoginHtml(options: {
	accounts: PublicAuthAccount[];
	nextPath?: string;
	errorMessage?: string;
	selectedAccountId?: string;
}): string {
	const available = options.accounts.filter((a) => a.hasPassword);
	const displayAccounts = available.length > 0 ? available : options.accounts;
	const selectedId =
		options.selectedAccountId && displayAccounts.some((a) => a.id === options.selectedAccountId)
			? options.selectedAccountId
			: (displayAccounts[0]?.id ?? "may");
	const nextPath = sanitizeRedirectPath(options.nextPath);

	const accountCards = displayAccounts
		.map((acc) => {
			const checked = acc.id === selectedId ? "checked" : "";
			const activeClass = acc.id === selectedId ? " is-selected" : "";
			return `<label class="acc-card${activeClass}" data-acc="${escapeHtml(acc.id)}">
				<input type="radio" name="accountId" value="${escapeHtml(acc.id)}" ${checked} />
				<span class="acc-emoji" aria-hidden="true">${escapeHtml(acc.emoji)}</span>
				<span class="acc-name">${escapeHtml(acc.name)}</span>
			</label>`;
		})
		.join("\n");

	const errorHtml = options.errorMessage
		? `<div class="err-box" role="alert">${escapeHtml(options.errorMessage)}</div>`
		: `<div class="err-box hidden" id="err-box" role="alert"></div>`;

	return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ChronoHarness · Đăng nhập</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: #f6f3ec;
    color: #26231d;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 400px;
    background: #ffffff;
    border: 1px solid #e3dcd0;
    border-radius: 18px;
    padding: 28px 24px 24px;
    box-shadow: 0 10px 30px rgba(38, 35, 29, 0.07);
  }
  .brand {
    text-align: center;
    margin-bottom: 22px;
  }
  .brand h1 {
    margin: 0;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #1f1d18;
  }
  .brand p {
    margin: 6px 0 0;
    font-size: 13px;
    color: #6b6459;
  }
  .section-label {
    display: block;
    font-size: 12px;
    font-weight: 600;
    color: #5a5349;
    margin-bottom: 8px;
  }
  .acc-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 18px;
  }
  .acc-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 14px 10px;
    border-radius: 12px;
    border: 1.5px solid #e3dcd0;
    background: #faf8f4;
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
    user-select: none;
  }
  .acc-card input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .acc-card:hover {
    border-color: #c5baaa;
  }
  .acc-card.is-selected {
    border-color: #26231d;
    background: #f2ede3;
    box-shadow: 0 0 0 2px rgba(38, 35, 29, 0.08);
  }
  .acc-emoji {
    font-size: 26px;
    line-height: 1;
  }
  .acc-name {
    font-size: 14px;
    font-weight: 600;
    color: #1f1d18;
  }
  .pw-wrap {
    position: relative;
    margin-bottom: 14px;
  }
  .pw-input {
    width: 100%;
    height: 42px;
    padding: 0 42px 0 12px;
    border: 1.5px solid #ddd6c9;
    border-radius: 10px;
    background: #fff;
    color: #1f1d18;
    font-size: 15px;
    outline: none;
  }
  .pw-input:focus {
    border-color: #26231d;
  }
  .pw-toggle {
    position: absolute;
    right: 6px;
    top: 50%;
    transform: translateY(-50%);
    border: 0;
    background: transparent;
    color: #6b6459;
    cursor: pointer;
    padding: 6px;
    font-size: 14px;
  }
  .remember-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: #4f493f;
    margin-bottom: 18px;
    cursor: pointer;
  }
  .remember-row input {
    width: 16px;
    height: 16px;
    accent-color: #26231d;
  }
  .submit-btn {
    width: 100%;
    height: 44px;
    border: 0;
    border-radius: 10px;
    background: #26231d;
    color: #ffffff;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s ease;
  }
  .submit-btn:hover { opacity: 0.92; }
  .submit-btn:disabled { opacity: 0.6; cursor: default; }
  .err-box {
    margin-bottom: 14px;
    padding: 10px 12px;
    border-radius: 10px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
    font-size: 13px;
    line-height: 1.4;
  }
  .hidden { display: none; }
  .foot-links {
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid #eee8de;
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: #7b7366;
  }
  .foot-links a {
    color: #4f493f;
    text-decoration: underline;
  }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <h1>ChronoHarness</h1>
      <p>Không gian học tập riêng của hai bạn</p>
    </div>
    ${errorHtml}
    <form method="POST" action="/__auth/login" id="login-form">
      <input type="hidden" name="next" value="${escapeHtml(nextPath)}" />
      <span class="section-label">Tài khoản</span>
      <div class="acc-grid" id="acc-grid">
        ${accountCards}
      </div>
      <label class="section-label" for="pw-input">Mật khẩu</label>
      <div class="pw-wrap">
        <input class="pw-input" id="pw-input" name="password" type="password" autocomplete="current-password" placeholder="Nhập mật khẩu..." required autofocus />
        <button type="button" class="pw-toggle" id="pw-toggle" aria-label="Hiện mật khẩu">👁</button>
      </div>
      <label class="remember-row">
        <input type="checkbox" name="rememberDevice" value="1" checked />
        <span>Ghi nhớ thiết bị trong 30 ngày</span>
      </label>
      <button type="submit" class="submit-btn" id="submit-btn">Đăng nhập</button>
    </form>
    <div class="foot-links">
      <span>Đăng nhập một lần · Giữ phiên bền vững</span>
      <a href="/__auth/login?next=%2Fmobile">Bản điện thoại</a>
    </div>
  </main>
<script>
(function () {
  var cards = document.querySelectorAll('.acc-card');
  for (var i = 0; i < cards.length; i++) {
    cards[i].addEventListener('click', function () {
      for (var j = 0; j < cards.length; j++) cards[j].classList.remove('is-selected');
      this.classList.add('is-selected');
      var inp = this.querySelector('input[type="radio"]');
      if (inp) inp.checked = true;
      var pw = document.getElementById('pw-input');
      if (pw) pw.focus();
    });
  }
  var toggle = document.getElementById('pw-toggle');
  var pwInput = document.getElementById('pw-input');
  if (toggle && pwInput) {
    toggle.addEventListener('click', function () {
      var show = pwInput.type === 'password';
      pwInput.type = show ? 'text' : 'password';
      toggle.textContent = show ? '🙈' : '👁';
    });
  }
})();
</script>
</body>
</html>`;
}
