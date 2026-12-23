import crypto from "node:crypto";
import type {
	AttachmentUploadResult,
	PhoneCaptureDockKind,
	PhoneCaptureInfo,
	PhoneCaptureItem,
	PhoneCaptureState,
	PhoneCaptureTargetMeta,
} from "../core/attachments.ts";

export const PHONE_CAPTURE_TTL_MS = 10 * 60 * 1000;
const CLOSED_TOMBSTONE_MS = 60 * 1000;
const MAX_CAPTURE_ITEMS = 24;
const MAX_OPEN_CAPTURES = 32;

interface InternalPhoneCapture {
	captureId: string;
	label: string;
	deviceLabel: string;
	chatId: string | null;
	dockKind: PhoneCaptureDockKind;
	state: PhoneCaptureState;
	createdAt: number;
	expiresAt: number;
	closedAt: number | null;
	items: PhoneCaptureItem[];
}

interface GlobalCaptureStore {
	captures: Map<string, InternalPhoneCapture>;
	captureListeners: Map<string, Set<() => void>>;
	listListeners: Set<() => void>;
}

const GLOBAL_CAPTURE_KEY = Symbol.for("learnharness.phoneCaptures.v1");

function getStore(): GlobalCaptureStore {
	const g = globalThis as Record<symbol, unknown>;
	let store = g[GLOBAL_CAPTURE_KEY] as GlobalCaptureStore | undefined;
	if (!store) {
		store = {
			captures: new Map(),
			captureListeners: new Map(),
			listListeners: new Set(),
		};
		g[GLOBAL_CAPTURE_KEY] = store;
	}
	return store;
}

function toPublicCapture(record: InternalPhoneCapture): PhoneCaptureInfo {
	return {
		captureId: record.captureId,
		label: record.label,
		deviceLabel: record.deviceLabel,
		chatId: record.chatId,
		dockKind: record.dockKind,
		state: record.state,
		createdAt: record.createdAt,
		expiresAt: record.expiresAt,
		items: record.items.map((item) => ({ ...item })),
	};
}

function notifyCapture(captureId: string): void {
	const store = getStore();
	const set = store.captureListeners.get(captureId);
	if (set) {
		for (const fn of set) {
			try {
				fn();
			} catch {
				// Ignore subscriber errors
			}
		}
	}
	for (const fn of store.listListeners) {
		try {
			fn();
		} catch {
			// Ignore subscriber errors
		}
	}
}

function pruneCaptures(now = Date.now()): void {
	const store = getStore();
	for (const [id, record] of [...store.captures.entries()]) {
		if (record.state === "open" && record.expiresAt <= now) {
			record.state = "expired";
			record.closedAt = now;
			record.items = [];
			notifyCapture(id);
			continue;
		}
		if (record.state !== "open" && record.closedAt !== null && now - record.closedAt >= CLOSED_TOMBSTONE_MS) {
			store.captures.delete(id);
			store.captureListeners.delete(id);
		}
	}
}

function normalizeDockKind(raw: unknown): PhoneCaptureDockKind {
	if (raw === "question" || raw === "practice") return raw;
	return "composer";
}

function sanitizeLabel(raw: string | undefined, dockKind: PhoneCaptureDockKind): string {
	const cleaned = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 72);
	if (cleaned) return cleaned;
	if (dockKind === "practice") return "Bài luyện tập";
	if (dockKind === "question") return "Câu hỏi hiện tại";
	return "Khung chat";
}

function sanitizeDeviceLabel(raw: string | undefined): string {
	const cleaned = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
	return cleaned || "Máy tính";
}

export function createPhoneCapture(meta?: PhoneCaptureTargetMeta, now = Date.now()): PhoneCaptureInfo {
	pruneCaptures(now);
	const store = getStore();
	const dockKind = normalizeDockKind(meta?.dockKind);
	const chatId = meta?.chatId && /^[A-Za-z0-9_-]+$/.test(meta.chatId) ? meta.chatId : null;
	const label = sanitizeLabel(meta?.label, dockKind);
	const deviceLabel = sanitizeDeviceLabel(meta?.deviceLabel);

	// Deduplicate: reuse an existing open capture for the same lesson box on the same device
	// so repeated clicks or remounts never spawn duplicate banners on /mobile.
	if (!meta?.forceNew) {
		for (const existing of store.captures.values()) {
			if (existing.state !== "open") continue;
			if (
				existing.dockKind === dockKind &&
				existing.deviceLabel === deviceLabel &&
				(chatId ? existing.chatId === chatId : existing.chatId === null && existing.label === label)
			) {
				existing.label = label;
				existing.expiresAt = now + PHONE_CAPTURE_TTL_MS;
				notifyCapture(existing.captureId);
				return toPublicCapture(existing);
			}
		}
	}

	// Keep memory bounded if many captures are opened without closing.
	const openRecords = [...store.captures.values()].filter((c) => c.state === "open");
	if (openRecords.length >= MAX_OPEN_CAPTURES) {
		openRecords.sort((a, b) => a.createdAt - b.createdAt);
		for (const oldest of openRecords.slice(0, openRecords.length - MAX_OPEN_CAPTURES + 1)) {
			oldest.state = "expired";
			oldest.closedAt = now;
			oldest.items = [];
			notifyCapture(oldest.captureId);
		}
	}
	const captureId = crypto.randomBytes(9).toString("base64url");
	const record: InternalPhoneCapture = {
		captureId,
		label,
		deviceLabel,
		chatId,
		dockKind,
		state: "open",
		createdAt: now,
		expiresAt: now + PHONE_CAPTURE_TTL_MS,
		closedAt: null,
		items: [],
	};
	store.captures.set(captureId, record);
	notifyCapture(captureId);
	return toPublicCapture(record);
}

export function getPhoneCapture(captureId: string, now = Date.now()): PhoneCaptureInfo | null {
	pruneCaptures(now);
	const record = getStore().captures.get(captureId);
	return record ? toPublicCapture(record) : null;
}

export function listOpenPhoneCaptures(now = Date.now()): PhoneCaptureInfo[] {
	pruneCaptures(now);
	return [...getStore().captures.values()]
		.filter((record) => record.state === "open")
		.sort((a, b) => b.createdAt - a.createdAt)
		.map(toPublicCapture);
}

export function addPhoneCaptureItem(
	captureId: string,
	upload: AttachmentUploadResult,
	options?: { replaceItemId?: string | null; now?: number },
): { ok: true; item: PhoneCaptureItem; capture: PhoneCaptureInfo } | { ok: false; status: number; error: string } {
	const now = options?.now ?? Date.now();
	pruneCaptures(now);
	const record = getStore().captures.get(captureId);
	if (!record) {
		return { ok: false, status: 404, error: "Lượt chụp này đã đóng hoặc hết hạn." };
	}
	if (record.state !== "open") {
		return {
			ok: false,
			status: 410,
			error: record.state === "submitted"
				? "Bài này đã được nộp."
				: "Lượt chụp này đã kết thúc.",
		};
	}

	const replaceId = options?.replaceItemId?.trim() || undefined;
	const item: PhoneCaptureItem = {
		id: crypto.randomBytes(6).toString("base64url"),
		path: upload.path,
		filename: upload.filename,
		mimeType: upload.mimeType,
		size: upload.size,
		...(upload.warning ? { warning: upload.warning } : {}),
		addedAt: now,
		...(replaceId ? { replacedItemId: replaceId } : {}),
	};

	if (replaceId) {
		const idx = record.items.findIndex((existing) => existing.id === replaceId);
		if (idx >= 0) {
			record.items[idx] = item;
		} else {
			if (record.items.length >= MAX_CAPTURE_ITEMS) {
				return { ok: false, status: 400, error: "Đã đạt giới hạn số ảnh trong 1 lượt." };
			}
			record.items.push(item);
		}
	} else {
		if (record.items.length >= MAX_CAPTURE_ITEMS) {
			return { ok: false, status: 400, error: "Đã đạt giới hạn số ảnh trong 1 lượt." };
		}
		record.items.push(item);
	}

	record.expiresAt = now + PHONE_CAPTURE_TTL_MS;
	notifyCapture(captureId);
	return { ok: true, item: { ...item }, capture: toPublicCapture(record) };
}

export function removePhoneCaptureItem(
	captureId: string,
	itemId: string,
	now = Date.now(),
): { ok: true; capture: PhoneCaptureInfo } | { ok: false; status: number; error: string } {
	pruneCaptures(now);
	const record = getStore().captures.get(captureId);
	if (!record) {
		return { ok: false, status: 404, error: "Capture not found." };
	}
	if (record.state !== "open") {
		return { ok: true, capture: toPublicCapture(record) };
	}
	const next = record.items.filter((item) => item.id !== itemId);
	if (next.length !== record.items.length) {
		record.items = next;
		record.expiresAt = now + PHONE_CAPTURE_TTL_MS;
		notifyCapture(captureId);
	}
	return { ok: true, capture: toPublicCapture(record) };
}

export function closePhoneCapture(
	captureId: string,
	reason: "submitted" | "cancelled" = "cancelled",
	now = Date.now(),
): PhoneCaptureInfo | null {
	pruneCaptures(now);
	const record = getStore().captures.get(captureId);
	if (!record) return null;
	if (record.state === "open") {
		record.state = reason;
		record.closedAt = now;
		record.items = [];
		notifyCapture(captureId);
	}
	return toPublicCapture(record);
}

export function getPhoneCaptureItemFile(captureId: string, itemId: string, now = Date.now()): PhoneCaptureItem | null {
	pruneCaptures(now);
	const record = getStore().captures.get(captureId);
	if (!record) return null;
	const found = record.items.find((item) => item.id === itemId);
	return found ? { ...found } : null;
}

export function subscribePhoneCapture(captureId: string, listener: () => void): () => void {
	const store = getStore();
	let set = store.captureListeners.get(captureId);
	if (!set) {
		set = new Set();
		store.captureListeners.set(captureId, set);
	}
	set.add(listener);
	return () => {
		const current = store.captureListeners.get(captureId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) store.captureListeners.delete(captureId);
	};
}

export function subscribePhoneCaptureList(listener: () => void): () => void {
	const store = getStore();
	store.listListeners.add(listener);
	return () => {
		store.listListeners.delete(listener);
	};
}

export function resetPhoneCapturesForTests(): void {
	const store = getStore();
	store.captures.clear();
	store.captureListeners.clear();
	store.listListeners.clear();
}
