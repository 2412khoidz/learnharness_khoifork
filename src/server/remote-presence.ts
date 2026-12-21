import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type {
	PresenceStatus,
	PresenceSurface,
	PublicPresenceAccount,
	PublicPresenceDay,
	PublicPresenceSession,
	RemotePresenceSnapshot,
} from "../core/web-share.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { parseDeviceLabel } from "./web-share-auth.ts";

export type {
	PresenceStatus,
	PresenceSurface,
	PublicPresenceAccount,
	PublicPresenceDay,
	PublicPresenceSession,
	RemotePresenceSnapshot,
};

export const PRESENCE_ACTIVE_WINDOW_MS = 90_000;
export const PRESENCE_IDLE_WINDOW_MS = 5 * 60_000;
export const PRESENCE_MAX_CREDIT_GAP_MS = 2 * 60_000;
const DISK_FLUSH_INTERVAL_MS = 15_000;
const MAX_STORED_DAYS = 14;
const MAX_DAILY_SESSIONS = 20;

interface StoredDailySession {
	title: string;
	activeMs: number;
	lastAt: number;
}

interface StoredDailyEntry {
	activeMs: number;
	firstSeenAt: number;
	lastSeenAt: number;
	sessions: StoredDailySession[];
}

interface StoredPresenceAccount {
	accountId: string;
	name: string;
	emoji: string;
	surface: PresenceSurface;
	deviceLabel: string;
	activity: string;
	chatId: string | null;
	chatTitle: string | null;
	lastSeenAt: number;
	lastActionAt: number;
	currentStreakStartedAt: number | null;
	daily: Record<string, StoredDailyEntry>;
}

interface StoredPresenceFile {
	version: 1;
	notifyOnOnline: boolean;
	accounts: Record<string, StoredPresenceAccount>;
}

export interface PresenceBeatInput {
	accountId: string;
	name: string;
	emoji: string;
	surface: PresenceSurface;
	userAgent?: string;
	activity?: string;
	chatId?: string | null;
	chatTitle?: string | null;
	now?: number;
	filePath?: string;
}

const memoryCache = new Map<string, { data: StoredPresenceFile; dirty: boolean; lastFlushAt: number }>();

export function getDefaultRemotePresencePath(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "remote-presence.json");
}

function localDateKey(ms: number): string {
	const d = new Date(ms);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function emptyStore(): StoredPresenceFile {
	return { version: 1, notifyOnOnline: true, accounts: {} };
}

function loadStoreEntry(filePath: string): { data: StoredPresenceFile; dirty: boolean; lastFlushAt: number } {
	const existing = memoryCache.get(filePath);
	if (existing) return existing;
	let loaded = emptyStore();
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<StoredPresenceFile>;
		if (parsed && typeof parsed === "object") {
			loaded = {
				version: 1,
				notifyOnOnline: typeof parsed.notifyOnOnline === "boolean" ? parsed.notifyOnOnline : true,
				accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
			};
		}
	} catch {
		loaded = emptyStore();
	}
	const entry = { data: loaded, dirty: false, lastFlushAt: Date.now() };
	memoryCache.set(filePath, entry);
	return entry;
}

function pruneOldDays(account: StoredPresenceAccount, nowMs: number): void {
	const keys = Object.keys(account.daily).sort();
	if (keys.length <= MAX_STORED_DAYS) return;
	const cutoff = localDateKey(nowMs - MAX_STORED_DAYS * 24 * 60 * 60 * 1000);
	for (const k of keys) {
		if (k < cutoff && Object.keys(account.daily).length > MAX_STORED_DAYS) {
			delete account.daily[k];
		}
	}
}

function flushStore(filePath: string, entry: { data: StoredPresenceFile; dirty: boolean; lastFlushAt: number }, force = false): void {
	if (!entry.dirty && !force) return;
	const now = Date.now();
	if (!force && now - entry.lastFlushAt < DISK_FLUSH_INTERVAL_MS) return;
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		writeFileAtomicSync(filePath, JSON.stringify(entry.data, null, "\t"), {
			mode: 0o600,
			allowInPlaceFallback: true,
		});
		try {
			fs.chmodSync(filePath, 0o600);
		} catch {
			// Ignore chmod errors on non-POSIX filesystems
		}
		entry.dirty = false;
		entry.lastFlushAt = now;
	} catch {
		// Non-fatal; presence stays in memory and retries on next flush
	}
}

export function resetRemotePresenceCacheForTests(filePath?: string): void {
	if (filePath) memoryCache.delete(filePath);
	else memoryCache.clear();
}

export function inferWebActivity(pathname: string): { activity: string; chatId: string | null } {
	const p = (pathname || "/").split("?")[0] || "/";
	const chatMatch = /^\/chat\/([A-Za-z0-9_-]+)/.exec(p);
	if (chatMatch?.[1]) {
		const id = chatMatch[1];
		if (id === "new") return { activity: "Bắt đầu bài mới", chatId: null };
		return { activity: "Đang học bài", chatId: id };
	}
	if (p.startsWith("/oral-exam")) return { activity: "Ôn vấn đáp", chatId: null };
	if (p.startsWith("/flashcards")) return { activity: "Ôn Flashcards", chatId: null };
	if (p.startsWith("/planner")) return { activity: "Xem Planner", chatId: null };
	if (p.startsWith("/mistakes")) return { activity: "Xem lỗi sai", chatId: null };
	if (p.startsWith("/mobile")) return { activity: "Mobile Companion", chatId: null };
	if (p === "/") return { activity: "Knowledge Graph", chatId: null };
	return { activity: "Đang mở ChronoHarness", chatId: null };
}

export function inferMobileTabActivity(tab: string | undefined): string {
	switch ((tab ?? "").toLowerCase()) {
		case "cards":
			return "Ôn Flashcards";
		case "plan":
			return "Xem Planner";
		case "log":
			return "Ghi 24h Log";
		case "exam":
		case "chat":
			return "Chat / Bài học";
		case "voice":
			return "Học bằng giọng nói";
		case "photo":
			return "Chụp bài tập";
		default:
			return "Mobile Companion";
	}
}

export function recordRemotePresence(input: PresenceBeatInput): void {
	const accountId = input.accountId.trim();
	if (!accountId) return;
	const filePath = input.filePath ?? getDefaultRemotePresencePath();
	const now = input.now ?? Date.now();
	const entry = loadStoreEntry(filePath);
	const todayKey = localDateKey(now);
	const deviceLabel = parseDeviceLabel(input.userAgent);
	const activity = (input.activity?.trim() || (input.surface === "web" ? "Đang học" : "Mobile Companion")).slice(0, 64);
	const chatId = input.chatId && /^[A-Za-z0-9_-]+$/.test(input.chatId) ? input.chatId : null;
	const chatTitle = input.chatTitle?.trim() ? input.chatTitle.trim().slice(0, 80) : null;

	let acc = entry.data.accounts[accountId];
	if (!acc) {
		acc = {
			accountId,
			name: input.name.trim().slice(0, 32) || accountId,
			emoji: input.emoji.trim().slice(0, 8) || "✨",
			surface: input.surface,
			deviceLabel,
			activity,
			chatId,
			chatTitle,
			lastSeenAt: now,
			lastActionAt: now,
			currentStreakStartedAt: now,
			daily: {},
		};
		entry.data.accounts[accountId] = acc;
	} else {
		const gap = now - acc.lastSeenAt;
		const creditMs = gap > 0 && gap <= PRESENCE_MAX_CREDIT_GAP_MS ? gap : 0;
		if (creditMs === 0 || !acc.currentStreakStartedAt) {
			acc.currentStreakStartedAt = now;
		}
		acc.name = input.name.trim().slice(0, 32) || acc.name;
		acc.emoji = input.emoji.trim().slice(0, 8) || acc.emoji;
		acc.surface = input.surface;
		if (input.userAgent) acc.deviceLabel = deviceLabel;
		acc.activity = activity;
		if (input.chatId !== undefined) acc.chatId = chatId;
		if (input.chatTitle !== undefined) acc.chatTitle = chatTitle;
		else if (input.chatId === null) acc.chatTitle = null;
		acc.lastSeenAt = now;
		acc.lastActionAt = now;

		if (creditMs > 0) {
			let day = acc.daily[todayKey];
			if (!day) {
				day = { activeMs: 0, firstSeenAt: now, lastSeenAt: now, sessions: [] };
				acc.daily[todayKey] = day;
			}
			day.activeMs += creditMs;
			day.lastSeenAt = now;
			const sessionTitle = chatTitle || activity;
			const existingSession = day.sessions.find((s) => s.title === sessionTitle);
			if (existingSession) {
				existingSession.activeMs += creditMs;
				existingSession.lastAt = now;
			} else {
				day.sessions.push({ title: sessionTitle, activeMs: creditMs, lastAt: now });
				if (day.sessions.length > MAX_DAILY_SESSIONS) {
					day.sessions.sort((a, b) => b.lastAt - a.lastAt);
					day.sessions = day.sessions.slice(0, MAX_DAILY_SESSIONS);
				}
			}
		}
	}

	if (!acc.daily[todayKey]) {
		acc.daily[todayKey] = {
			activeMs: 0,
			firstSeenAt: now,
			lastSeenAt: now,
			sessions: [{ title: chatTitle || activity, activeMs: 0, lastAt: now }],
		};
	} else {
		acc.daily[todayKey]!.lastSeenAt = now;
	}

	pruneOldDays(acc, now);
	entry.dirty = true;
	flushStore(filePath, entry, false);
}

function statusFromAge(ageMs: number): PresenceStatus {
	if (ageMs <= PRESENCE_ACTIVE_WINDOW_MS) return "active";
	if (ageMs <= PRESENCE_IDLE_WINDOW_MS) return "idle";
	return "offline";
}

function last7DayKeys(nowMs: number): string[] {
	const out: string[] = [];
	const base = new Date(nowMs);
	base.setHours(12, 0, 0, 0);
	for (let i = 6; i >= 0; i--) {
		out.push(localDateKey(base.getTime() - i * 24 * 60 * 60 * 1000));
	}
	return out;
}

export function getRemotePresenceSnapshot(opts?: { filePath?: string; now?: number }): RemotePresenceSnapshot {
	const filePath = opts?.filePath ?? getDefaultRemotePresencePath();
	const now = opts?.now ?? Date.now();
	const entry = loadStoreEntry(filePath);
	const todayKey = localDateKey(now);
	const dayKeys = last7DayKeys(now);

	const statusRank: Record<PresenceStatus, number> = { active: 0, idle: 1, offline: 2 };
	const accounts: PublicPresenceAccount[] = Object.values(entry.data.accounts)
		.map((acc) => {
			const age = Math.max(0, now - acc.lastSeenAt);
			const status = statusFromAge(age);
			const today = acc.daily[todayKey];
			const currentStreakMs =
				status !== "offline" && acc.currentStreakStartedAt
					? Math.max(0, acc.lastSeenAt - acc.currentStreakStartedAt)
					: 0;
			return {
				accountId: acc.accountId,
				name: acc.name,
				emoji: acc.emoji,
				status,
				surface: acc.surface,
				deviceLabel: acc.deviceLabel,
				activity: acc.activity,
				chatId: acc.chatId,
				chatTitle: acc.chatTitle,
				lastSeenAt: acc.lastSeenAt,
				currentStreakMs,
				todayActiveMs: today?.activeMs ?? 0,
				recentDays: dayKeys.map((date) => ({
					date,
					activeMs: acc.daily[date]?.activeMs ?? 0,
				})),
				todaySessions: today
					? [...today.sessions].sort((a, b) => b.lastAt - a.lastAt).slice(0, 8)
					: [],
			};
		})
		.sort((a, b) => statusRank[a.status] - statusRank[b.status] || b.lastSeenAt - a.lastSeenAt);

	return {
		notifyOnOnline: entry.data.notifyOnOnline,
		now,
		accounts,
	};
}

export function setRemotePresenceNotify(enabled: boolean, filePath = getDefaultRemotePresencePath()): RemotePresenceSnapshot {
	const entry = loadStoreEntry(filePath);
	entry.data.notifyOnOnline = Boolean(enabled);
	entry.dirty = true;
	flushStore(filePath, entry, true);
	return getRemotePresenceSnapshot({ filePath });
}

export function clearRemotePresenceHistory(filePath = getDefaultRemotePresencePath()): RemotePresenceSnapshot {
	const entry = loadStoreEntry(filePath);
	entry.data.accounts = {};
	entry.dirty = true;
	flushStore(filePath, entry, true);
	return getRemotePresenceSnapshot({ filePath });
}

export function flushRemotePresenceSync(filePath = getDefaultRemotePresencePath()): void {
	const entry = memoryCache.get(filePath);
	if (entry?.dirty) flushStore(filePath, entry, true);
}
