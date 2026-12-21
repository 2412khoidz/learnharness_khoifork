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

export const PRESENCE_ACTIVE_WINDOW_MS = 35_000;
export const PRESENCE_IDLE_WINDOW_MS = 5 * 60_000;
export const PRESENCE_MAX_CREDIT_GAP_MS = 2 * 60_000;
const OFFLINE_STREAM_GRACE_MS = 1_500;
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
	forcedStatus?: "idle" | "offline" | null;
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

interface CacheEntry {
	data: StoredPresenceFile;
	dirty: boolean;
	lastFlushAt: number;
	fileMtimeMs: number;
}

interface GlobalPresenceBus {
	cache: Map<string, CacheEntry>;
	listeners: Map<string, Set<() => void>>;
	activeStreams: Map<string, number>;
	offlineTimers: Map<string, ReturnType<typeof setTimeout>>;
}

const GLOBAL_PRESENCE_KEY = Symbol.for("learnharness.remotePresence.v1");

function getGlobalBus(): GlobalPresenceBus {
	const g = globalThis as Record<symbol, unknown>;
	let bus = g[GLOBAL_PRESENCE_KEY] as GlobalPresenceBus | undefined;
	if (!bus) {
		bus = {
			cache: new Map(),
			listeners: new Map(),
			activeStreams: new Map(),
			offlineTimers: new Map(),
		};
		g[GLOBAL_PRESENCE_KEY] = bus;
	}
	return bus;
}

function canonicalPath(filePath: string): string {
	return path.resolve(filePath);
}

function accountStreamKey(filePath: string, accountId: string): string {
	return `${canonicalPath(filePath)}::${accountId.trim()}`;
}

function notifyListeners(filePath: string): void {
	const key = canonicalPath(filePath);
	const set = getGlobalBus().listeners.get(key);
	if (!set || set.size === 0) return;
	for (const fn of set) {
		try {
			fn();
		} catch {
			// Ignore individual subscriber errors
		}
	}
}

export function subscribeRemotePresence(
	listener: () => void,
	filePath = getDefaultRemotePresencePath(),
): () => void {
	const key = canonicalPath(filePath);
	const bus = getGlobalBus();
	let set = bus.listeners.get(key);
	if (!set) {
		set = new Set();
		bus.listeners.set(key, set);
	}
	set.add(listener);
	return () => {
		const current = bus.listeners.get(key);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) bus.listeners.delete(key);
	};
}

export function getActivePresenceStreamCount(
	accountId: string,
	filePath = getDefaultRemotePresencePath(),
): number {
	return getGlobalBus().activeStreams.get(accountStreamKey(filePath, accountId)) ?? 0;
}

function clearOfflineTimer(filePath: string, accountId: string): void {
	const key = accountStreamKey(filePath, accountId);
	const bus = getGlobalBus();
	const existing = bus.offlineTimers.get(key);
	if (existing) {
		clearTimeout(existing);
		bus.offlineTimers.delete(key);
	}
}

export function attachRemotePresenceStream(
	accountId: string,
	filePath = getDefaultRemotePresencePath(),
	graceMs = OFFLINE_STREAM_GRACE_MS,
): () => void {
	const trimmed = accountId.trim();
	if (!trimmed) return () => {};
	const key = accountStreamKey(filePath, trimmed);
	const bus = getGlobalBus();
	clearOfflineTimer(filePath, trimmed);
	bus.activeStreams.set(key, (bus.activeStreams.get(key) ?? 0) + 1);

	let detached = false;
	return () => {
		if (detached) return;
		detached = true;
		const next = Math.max(0, (bus.activeStreams.get(key) ?? 0) - 1);
		if (next > 0) {
			bus.activeStreams.set(key, next);
			return;
		}
		bus.activeStreams.delete(key);
		clearOfflineTimer(filePath, trimmed);
		const timer = setTimeout(() => {
			bus.offlineTimers.delete(key);
			if ((bus.activeStreams.get(key) ?? 0) > 0) return;
			setRemotePresenceLeaveState({
				accountId: trimmed,
				state: "offline",
				filePath,
				onlyIfNoStreams: true,
			});
		}, graceMs);
		timer.unref?.();
		bus.offlineTimers.set(key, timer);
	};
}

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

function statMtimeMs(filePath: string): number {
	try {
		return fs.statSync(/* turbopackIgnore: true */ filePath).mtimeMs;
	} catch {
		return 0;
	}
}

function readStoreFromDisk(filePath: string): { data: StoredPresenceFile; mtimeMs: number } {
	const mtimeMs = statMtimeMs(filePath);
	if (!mtimeMs) return { data: emptyStore(), mtimeMs: 0 };
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<StoredPresenceFile>;
		if (parsed && typeof parsed === "object") {
			return {
				mtimeMs,
				data: {
					version: 1,
					notifyOnOnline: typeof parsed.notifyOnOnline === "boolean" ? parsed.notifyOnOnline : true,
					accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
				},
			};
		}
	} catch {
		// Fall through to empty store
	}
	return { data: emptyStore(), mtimeMs: 0 };
}

function loadStoreEntry(filePath: string): CacheEntry {
	const key = canonicalPath(filePath);
	const bus = getGlobalBus();
	const existing = bus.cache.get(key);
	if (existing) {
		// Cross-process safety net: reload if another process updated the file on disk.
		if (!existing.dirty) {
			const diskMtime = statMtimeMs(key);
			if (diskMtime > 0 && diskMtime !== existing.fileMtimeMs) {
				const reloaded = readStoreFromDisk(key);
				existing.data = reloaded.data;
				existing.fileMtimeMs = reloaded.mtimeMs;
			}
		}
		return existing;
	}
	const loaded = readStoreFromDisk(key);
	const entry: CacheEntry = {
		data: loaded.data,
		dirty: false,
		lastFlushAt: 0,
		fileMtimeMs: loaded.mtimeMs,
	};
	bus.cache.set(key, entry);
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

function flushStore(filePath: string, entry: CacheEntry, force = false): void {
	if (!entry.dirty && !force) return;
	const now = Date.now();
	if (!force && entry.lastFlushAt > 0 && now - entry.lastFlushAt < DISK_FLUSH_INTERVAL_MS) return;
	const target = canonicalPath(filePath);
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		writeFileAtomicSync(target, JSON.stringify(entry.data, null, "\t"), {
			mode: 0o600,
			allowInPlaceFallback: true,
		});
		try {
			fs.chmodSync(target, 0o600);
		} catch {
			// Ignore chmod errors on non-POSIX filesystems
		}
		entry.dirty = false;
		entry.lastFlushAt = now;
		entry.fileMtimeMs = statMtimeMs(target);
	} catch {
		// Non-fatal; presence stays in memory and retries on next flush
	}
}

export function resetRemotePresenceCacheForTests(filePath?: string): void {
	const bus = getGlobalBus();
	if (filePath) {
		const key = canonicalPath(filePath);
		bus.cache.delete(key);
		bus.listeners.delete(key);
		for (const k of [...bus.activeStreams.keys()]) {
			if (k.startsWith(`${key}::`)) bus.activeStreams.delete(k);
		}
		for (const [k, timer] of [...bus.offlineTimers.entries()]) {
			if (k.startsWith(`${key}::`)) {
				clearTimeout(timer);
				bus.offlineTimers.delete(k);
			}
		}
	} else {
		for (const timer of bus.offlineTimers.values()) clearTimeout(timer);
		bus.cache.clear();
		bus.listeners.clear();
		bus.activeStreams.clear();
		bus.offlineTimers.clear();
	}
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

function statusFromAge(ageMs: number): PresenceStatus {
	if (ageMs <= PRESENCE_ACTIVE_WINDOW_MS) return "active";
	if (ageMs <= PRESENCE_IDLE_WINDOW_MS) return "idle";
	return "offline";
}

function statusFromAccount(acc: StoredPresenceAccount, now: number): PresenceStatus {
	const age = Math.max(0, now - acc.lastSeenAt);
	if (acc.forcedStatus === "offline") return "offline";
	if (acc.forcedStatus === "idle") {
		return age > PRESENCE_IDLE_WINDOW_MS ? "offline" : "idle";
	}
	return statusFromAge(age);
}

function creditActiveTime(
	acc: StoredPresenceAccount,
	todayKey: string,
	now: number,
	creditMs: number,
): void {
	if (creditMs <= 0) return;
	let day = acc.daily[todayKey];
	if (!day) {
		day = { activeMs: 0, firstSeenAt: now, lastSeenAt: now, sessions: [] };
		acc.daily[todayKey] = day;
	}
	day.activeMs += creditMs;
	day.lastSeenAt = now;
	const sessionTitle = acc.chatTitle || acc.activity;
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

export function recordRemotePresence(input: PresenceBeatInput): void {
	const accountId = input.accountId.trim();
	if (!accountId) return;
	const filePath = input.filePath ?? getDefaultRemotePresencePath();
	clearOfflineTimer(filePath, accountId);
	const now = input.now ?? Date.now();
	const entry = loadStoreEntry(filePath);
	const todayKey = localDateKey(now);
	const deviceLabel = parseDeviceLabel(input.userAgent);
	const activity = (input.activity?.trim() || (input.surface === "web" ? "Đang học" : "Mobile Companion")).slice(0, 64);
	const chatId = input.chatId && /^[A-Za-z0-9_-]+$/.test(input.chatId) ? input.chatId : null;
	const chatTitle = input.chatTitle?.trim() ? input.chatTitle.trim().slice(0, 80) : null;

	let acc = entry.data.accounts[accountId];
	let importantChange = false;
	if (!acc) {
		importantChange = true;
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
			forcedStatus: null,
			daily: {},
		};
		entry.data.accounts[accountId] = acc;
	} else {
		const prevStatus = statusFromAccount(acc, now);
		const wasForcedAway = acc.forcedStatus === "idle" || acc.forcedStatus === "offline";
		const gap = now - acc.lastSeenAt;
		const creditMs = !wasForcedAway && gap > 0 && gap <= PRESENCE_MAX_CREDIT_GAP_MS ? gap : 0;

		if (
			prevStatus !== "active" ||
			wasForcedAway ||
			acc.surface !== input.surface ||
			acc.activity !== activity ||
			(input.chatId !== undefined && acc.chatId !== chatId) ||
			(input.chatTitle !== undefined && acc.chatTitle !== chatTitle)
		) {
			importantChange = true;
		}

		// Credit elapsed time under the lesson that was open during that gap.
		creditActiveTime(acc, todayKey, now, creditMs);

		if (creditMs === 0 || !acc.currentStreakStartedAt || prevStatus === "offline") {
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
		acc.forcedStatus = null;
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
	flushStore(filePath, entry, importantChange);
	notifyListeners(filePath);
}

export function setRemotePresenceLeaveState(input: {
	accountId: string;
	state: "idle" | "offline";
	filePath?: string;
	now?: number;
	onlyIfNoStreams?: boolean;
}): boolean {
	const accountId = input.accountId.trim();
	if (!accountId) return false;
	const filePath = input.filePath ?? getDefaultRemotePresencePath();
	if (input.onlyIfNoStreams && getActivePresenceStreamCount(accountId, filePath) > 0) {
		return false;
	}
	clearOfflineTimer(filePath, accountId);
	const entry = loadStoreEntry(filePath);
	const acc = entry.data.accounts[accountId];
	if (!acc) return false;

	const now = input.now ?? Date.now();
	const todayKey = localDateKey(now);
	const wasActive = !acc.forcedStatus;
	if (wasActive) {
		const gap = now - acc.lastSeenAt;
		const creditMs = gap > 0 && gap <= PRESENCE_MAX_CREDIT_GAP_MS ? gap : 0;
		creditActiveTime(acc, todayKey, now, creditMs);
	}

	const changed = acc.forcedStatus !== input.state;
	acc.forcedStatus = input.state;
	acc.lastSeenAt = now;
	if (input.state === "offline") {
		acc.currentStreakStartedAt = null;
	}
	if (!acc.daily[todayKey]) {
		acc.daily[todayKey] = {
			activeMs: 0,
			firstSeenAt: now,
			lastSeenAt: now,
			sessions: [{ title: acc.chatTitle || acc.activity, activeMs: 0, lastAt: now }],
		};
	} else {
		acc.daily[todayKey]!.lastSeenAt = now;
	}

	entry.dirty = true;
	flushStore(filePath, entry, true);
	if (changed || wasActive) {
		notifyListeners(filePath);
	}
	return true;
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
			const status = statusFromAccount(acc, now);
			const today = acc.daily[todayKey];
			const currentStreakMs =
				status !== "offline" && acc.currentStreakStartedAt
					? Math.max(0, (status === "active" ? now : acc.lastSeenAt) - acc.currentStreakStartedAt)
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
	notifyListeners(filePath);
	return getRemotePresenceSnapshot({ filePath });
}

export function clearRemotePresenceHistory(filePath = getDefaultRemotePresencePath()): RemotePresenceSnapshot {
	const entry = loadStoreEntry(filePath);
	entry.data.accounts = {};
	entry.dirty = true;
	flushStore(filePath, entry, true);
	notifyListeners(filePath);
	return getRemotePresenceSnapshot({ filePath });
}

export function flushRemotePresenceSync(filePath = getDefaultRemotePresencePath()): void {
	const entry = getGlobalBus().cache.get(canonicalPath(filePath));
	if (entry?.dirty) flushStore(filePath, entry, true);
}
