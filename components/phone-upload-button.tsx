"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { CameraIcon, CheckCircle2Icon, CopyIcon, PowerIcon, QrCodeIcon, RefreshCwIcon, SmartphoneIcon, XIcon } from "lucide-react";
import {
	buildPhoneTunnelUploadUrl,
	buildPhoneUploadUrl,
	encodeQrMatrix,
	qrSvgPath,
	type AttachmentUploadResult,
	type PhoneCaptureDockKind,
	type PhoneCaptureInfo,
	type PhoneTunnelStatus,
	type PhoneUploadEntry,
	type PhoneUploadPollResponse,
	type PhoneUploadSessionInfo,
} from "@/src/core";
import { cn } from "@/lib/utils";
import { HostDialog } from "@/components/host-dialog";
import { INSERT_FILE_PATHS_EVENT } from "@/components/path-input";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";
import type { LearnerImageClipboard } from "@/components/learner-image-clipboard";

const POLL_INTERVAL_MS = 700;
const CURSOR_STORAGE_PREFIX = "lh:phone-cursor:";
const ACTIVE_SESSION_STORAGE_KEY = "lh:phone-active-session";

interface PhoneCoordinator {
	activeSessionId: string | null;
	consumedBySession: Map<string, number>;
	historyBySession: Map<string, PhoneUploadEntry[]>;
	inFlightSessions: Set<string>;
	backfilledSessions: Set<string>;
	listeners: Set<() => void>;
}

const coordinator: PhoneCoordinator = {
	activeSessionId: null,
	consumedBySession: new Map(),
	historyBySession: new Map(),
	inFlightSessions: new Set(),
	backfilledSessions: new Set(),
	listeners: new Set(),
};

let globalPrewarmRequested = false;

function notifyCoordinator(): void {
	for (const listener of coordinator.listeners) listener();
}

function readStorage(key: string): string | null {
	try {
		return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
	} catch {
		return null;
	}
}

function writeStorage(key: string, value: string | null): void {
	try {
		if (typeof sessionStorage === "undefined") return;
		if (value === null) sessionStorage.removeItem(key);
		else sessionStorage.setItem(key, value);
	} catch {
		// Ignore unavailable sessionStorage in tests or restricted contexts.
	}
}

function getActiveCoordinatorSession(): string | null {
	if (coordinator.activeSessionId) return coordinator.activeSessionId;
	const stored = readStorage(ACTIVE_SESSION_STORAGE_KEY);
	if (stored) coordinator.activeSessionId = stored;
	return coordinator.activeSessionId;
}

function setActiveCoordinatorSession(sessionId: string | null): void {
	if (coordinator.activeSessionId === sessionId) return;
	coordinator.activeSessionId = sessionId;
	writeStorage(ACTIVE_SESSION_STORAGE_KEY, sessionId);
	notifyCoordinator();
}

function getConsumedCursor(sessionId: string): number {
	const cached = coordinator.consumedBySession.get(sessionId);
	if (cached !== undefined) return cached;
	const raw = readStorage(`${CURSOR_STORAGE_PREFIX}${sessionId}`);
	const parsed = raw ? Number.parseInt(raw, 10) : 0;
	const value = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	coordinator.consumedBySession.set(sessionId, value);
	return value;
}

function setConsumedCursor(sessionId: string, nextIndex: number): void {
	const normalized = Number.isFinite(nextIndex) && nextIndex > 0 ? Math.floor(nextIndex) : 0;
	coordinator.consumedBySession.set(sessionId, normalized);
	writeStorage(`${CURSOR_STORAGE_PREFIX}${sessionId}`, String(normalized));
}

function recordSessionUploads(sessionId: string, entries: readonly PhoneUploadEntry[]): PhoneUploadEntry[] {
	if (entries.length === 0) return coordinator.historyBySession.get(sessionId) ?? [];
	const existing = coordinator.historyBySession.get(sessionId) ?? [];
	const byIndex = new Map<number, PhoneUploadEntry>();
	for (const entry of existing) byIndex.set(entry.index, entry);
	for (const entry of entries) byIndex.set(entry.index, entry);
	const merged = [...byIndex.values()].sort((a, b) => a.index - b.index);
	coordinator.historyBySession.set(sessionId, merged);
	notifyCoordinator();
	return merged;
}

function clearCoordinatorSession(sessionId: string | null | undefined): void {
	if (!sessionId) return;
	coordinator.consumedBySession.delete(sessionId);
	coordinator.historyBySession.delete(sessionId);
	coordinator.inFlightSessions.delete(sessionId);
	coordinator.backfilledSessions.delete(sessionId);
	writeStorage(`${CURSOR_STORAGE_PREFIX}${sessionId}`, null);
	if (getActiveCoordinatorSession() === sessionId) setActiveCoordinatorSession(null);
	else notifyCoordinator();
}

/** Test-only reset for isolated unit runs in Node. */
export function resetPhoneUploadCoordinatorForTests(): void {
	for (const sessionId of [...coordinator.consumedBySession.keys()]) {
		writeStorage(`${CURSOR_STORAGE_PREFIX}${sessionId}`, null);
	}
	coordinator.activeSessionId = null;
	coordinator.consumedBySession.clear();
	coordinator.historyBySession.clear();
	coordinator.inFlightSessions.clear();
	coordinator.backfilledSessions.clear();
	globalPrewarmRequested = false;
	writeStorage(ACTIVE_SESSION_STORAGE_KEY, null);
	notifyCoordinator();
}

function insertPathsIntoEditor(editorRef: RefObject<HTMLDivElement | null>, paths: string[]): void {
	if (paths.length === 0) return;
	editorRef.current?.dispatchEvent(
		new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: { paths, focus: false } }),
	);
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function stopSessionRequest(sessionId: string): void {
	if (!sessionId || typeof fetch !== "function") return;
	void fetch(`/api/attachments/phone?sessionId=${encodeURIComponent(sessionId)}`, {
		method: "DELETE",
		keepalive: true,
	}).catch(() => {});
}

function appendCaptureParam(url: string, captureId: string | null): string {
	if (!url || !captureId) return url;
	return `${url}${url.includes("?") ? "&" : "?"}capture=${encodeURIComponent(captureId)}`;
}

function isImageMime(mimeType: string | undefined): boolean {
	return Boolean(mimeType && /^image\/(?:png|jpe?g|webp|gif)$/i.test(mimeType.trim()));
}

function closeCaptureRequest(captureId: string, reason: "submitted" | "cancelled"): void {
	if (!captureId || typeof fetch !== "function") return;
	void fetch(`/api/attachments/phone/capture/${encodeURIComponent(captureId)}?reason=${reason}`, {
		method: "DELETE",
		keepalive: true,
	}).catch(() => {});
}

function removeCaptureItemRequest(captureId: string, itemId: string): void {
	if (!captureId || !itemId || typeof fetch !== "function") return;
	void fetch(
		`/api/attachments/phone/capture/${encodeURIComponent(captureId)}?itemId=${encodeURIComponent(itemId)}`,
		{ method: "DELETE", keepalive: true },
	).catch(() => {});
}

export function PhoneUploadButton({
	editorRef,
	clipboard,
	chatId = null,
	sessionLabel,
	dockKind = "composer",
	compact = false,
	disabled = false,
}: {
	editorRef: RefObject<HTMLDivElement | null>;
	clipboard?: LearnerImageClipboard;
	chatId?: string | null;
	sessionLabel?: string;
	dockKind?: PhoneCaptureDockKind;
	compact?: boolean;
	disabled?: boolean;
}) {
	const captureMode = Boolean(clipboard);
	const clipboardRef = useRef<LearnerImageClipboard | undefined>(clipboard);
	clipboardRef.current = clipboard;
	const clipboardDraft = clipboard?.draft ?? null;
	const [open, setOpen] = useState(false);
	const [showQrInCapture, setShowQrInCapture] = useState(false);
	const [captureBusy, setCaptureBusy] = useState(false);
	const [bgSessionId, setBgSessionId] = useState<string | null>(() => getActiveCoordinatorSession());
	const [activeCapture, setActiveCapture] = useState<PhoneCaptureInfo | null>(null);
	const activeCaptureIdRef = useRef<string | null>(null);
	const syncedCaptureItemsRef = useRef<Set<string>>(new Set());
	const downloadingCaptureItemsRef = useRef<Set<string>>(new Set());
	const nonImageInsertedRef = useRef<Set<string>>(new Set());
	const prewarmRequestedRef = useRef(false);
	const sessionLabelRef = useRef(sessionLabel);
	sessionLabelRef.current = sessionLabel;
	const chatIdRef = useRef(chatId);
	chatIdRef.current = chatId;
	const dockKindRef = useRef(dockKind);
	dockKindRef.current = dockKind;

	activeCaptureIdRef.current = activeCapture?.state === "open" ? activeCapture.captureId : null;

	const resetCaptureRefs = useCallback(() => {
		syncedCaptureItemsRef.current.clear();
		downloadingCaptureItemsRef.current.clear();
		nonImageInsertedRef.current.clear();
	}, []);

	const applyCaptureSnapshot = useCallback(
		(next: PhoneCaptureInfo | null) => {
			const currentClipboard = clipboardRef.current;
			if (!currentClipboard) return;
			if (!next || next.state !== "open") {
				setActiveCapture(null);
				resetCaptureRefs();
				return;
			}
			setActiveCapture(next);
			const nextIds = new Set(next.items.map((item) => item.id));
			// Sync phone-side Undo / Thu hồi -> remove from desktop LearnerImageStrip immediately.
			for (const knownId of [...syncedCaptureItemsRef.current]) {
				if (!nextIds.has(knownId)) {
					syncedCaptureItemsRef.current.delete(knownId);
					currentClipboard.removeExternal(knownId);
				}
			}
			// Sync newly added or replaced items from phone -> native File in LearnerImageStrip (or path for PDFs).
			for (const item of next.items) {
				if (syncedCaptureItemsRef.current.has(item.id) || downloadingCaptureItemsRef.current.has(item.id)) {
					continue;
				}
				if (!isImageMime(item.mimeType)) {
					if (!nonImageInsertedRef.current.has(item.id)) {
						nonImageInsertedRef.current.add(item.id);
						syncedCaptureItemsRef.current.add(item.id);
						insertPathsIntoEditor(editorRef, [item.path]);
					}
					continue;
				}
				downloadingCaptureItemsRef.current.add(item.id);
				const downloadUrl = `/api/attachments/phone/capture/${encodeURIComponent(next.captureId)}?itemId=${encodeURIComponent(item.id)}&download=1`;
				void fetch(downloadUrl)
					.then(async (res) => {
						if (!res.ok) return null;
						const blob = await res.blob();
						if (!blob.size) return null;
						return new File([blob], item.filename || "photo.jpg", {
							type: item.mimeType || blob.type || "image/jpeg",
						});
					})
					.then((file) => {
						if (!file) return;
						if (activeCaptureIdRef.current !== next.captureId) return;
						const latestClipboard = clipboardRef.current;
						if (!latestClipboard) return;
						syncedCaptureItemsRef.current.add(item.id);
						if (item.replacedItemId) {
							syncedCaptureItemsRef.current.delete(item.replacedItemId);
							latestClipboard.replaceExternal(item.replacedItemId, item.id, file);
						} else {
							latestClipboard.upsertExternal(item.id, file);
						}
					})
					.catch(() => {})
					.finally(() => {
						downloadingCaptureItemsRef.current.delete(item.id);
					});
			}
		},
		[editorRef, resetCaptureRefs],
	);

	// 2-way sync: desktop thumbnail × button -> remove from capture on server (updates phone instantly).
	// Auto-close: desktop submission accepted -> close capture with reason="submitted" (phone flips to Done).
	useEffect(() => {
		if (!clipboardDraft) return;
		const offRemove = clipboardDraft.onExternalRemove((externalKey) => {
			const capId = activeCaptureIdRef.current;
			if (!capId) return;
			syncedCaptureItemsRef.current.delete(externalKey);
			removeCaptureItemRequest(capId, externalKey);
		});
		const offAccepted = clipboardDraft.onAccepted(() => {
			const capId = activeCaptureIdRef.current;
			if (!capId) return;
			activeCaptureIdRef.current = null;
			setActiveCapture(null);
			resetCaptureRefs();
			closeCaptureRequest(capId, "submitted");
		});
		return () => {
			offRemove();
			offAccepted();
		};
	}, [clipboardDraft, resetCaptureRefs]);

	// Keep the active capture synchronized in real time via SSE (fallback poll if EventSource missing).
	const openCaptureId = activeCapture?.state === "open" ? activeCapture.captureId : null;
	useEffect(() => {
		if (!captureMode || !openCaptureId || typeof fetch !== "function") return;
		let disposed = false;
		let es: EventSource | null = null;
		let fallbackTimer: ReturnType<typeof setInterval> | null = null;

		const pollOnce = () => {
			void fetch(`/api/attachments/phone/capture/${encodeURIComponent(openCaptureId)}`, { cache: "no-store" })
				.then(async (res) => {
					if (disposed) return;
					if (res.status === 404) {
						applyCaptureSnapshot(null);
						return;
					}
					if (!res.ok) return;
					const data = (await res.json()) as { capture?: PhoneCaptureInfo | null };
					applyCaptureSnapshot(data.capture ?? null);
				})
				.catch(() => {});
		};

		if (typeof EventSource !== "undefined") {
			try {
				es = new EventSource(`/api/attachments/phone/capture/${encodeURIComponent(openCaptureId)}?stream=1`);
				es.onmessage = (event) => {
					if (disposed) return;
					try {
						const parsed = JSON.parse(event.data) as { capture?: PhoneCaptureInfo | null };
						applyCaptureSnapshot(parsed.capture ?? null);
					} catch {
						// ignore malformed event
					}
				};
				es.onerror = () => {
					if (!fallbackTimer && !disposed) {
						fallbackTimer = setInterval(pollOnce, 1500);
					}
				};
				es.onopen = () => {
					if (fallbackTimer) {
						clearInterval(fallbackTimer);
						fallbackTimer = null;
					}
				};
			} catch {
				fallbackTimer = setInterval(pollOnce, 1500);
			}
		} else {
			fallbackTimer = setInterval(pollOnce, 1200);
		}

		return () => {
			disposed = true;
			es?.close();
			if (fallbackTimer) clearInterval(fallbackTimer);
		};
	}, [captureMode, openCaptureId, applyCaptureSnapshot]);

	const openFastCapture = useCallback(async () => {
		if (!captureMode || captureBusy || disabled) return;
		if (activeCaptureIdRef.current) {
			setShowQrInCapture(false);
			setOpen(true);
			return;
		}
		setCaptureBusy(true);
		try {
			const res = await fetch("/api/attachments/phone/capture", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					label: sessionLabelRef.current,
					chatId: chatIdRef.current,
					dockKind: dockKindRef.current,
					includeSession: false,
				}),
			});
			const data = (await res.json().catch(() => ({}))) as { capture?: PhoneCaptureInfo };
			if (res.ok && data.capture) {
				applyCaptureSnapshot(data.capture);
				setShowQrInCapture(false);
				setOpen(true);
				return;
			}
		} catch {
			// Fall through to QR modal if fast capture request failed.
		} finally {
			setCaptureBusy(false);
		}
		setShowQrInCapture(true);
		setOpen(true);
	}, [captureMode, captureBusy, disabled, applyCaptureSnapshot]);

	// Alt+P triggers/opens phone capture directly for this dock.
	useEffect(() => {
		if (!captureMode || disabled || typeof window === "undefined") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			if (event.key.toLowerCase() !== "p") return;
			const target = event.target as HTMLElement | null;
			const editor = editorRef.current;
			if (editor && target && (target === editor || editor.contains(target) || target.closest("form")?.contains(editor))) {
				event.preventDefault();
				void openFastCapture();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [captureMode, disabled, editorRef, openFastCapture]);

	useEffect(() => {
		if (captureMode) return;
		const sync = () => {
			setBgSessionId(getActiveCoordinatorSession());
		};
		sync();
		coordinator.listeners.add(sync);
		return () => {
			coordinator.listeners.delete(sync);
		};
	}, [captureMode]);

	useEffect(() => {
		if (disabled || bgSessionId || globalPrewarmRequested || prewarmRequestedRef.current || typeof fetch !== "function") return;
		if (typeof process === "object" && process.env?.NODE_ENV === "test") return;
		if (typeof window === "undefined" || typeof window.ResizeObserver !== "function") return;
		globalPrewarmRequested = true;
		prewarmRequestedRef.current = true;
		void fetch("/api/attachments/phone", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ warm: true }),
		}).catch(() => {});
	}, [disabled, bgSessionId]);

	// Legacy background polling only when no native `clipboard` prop is provided.
	useEffect(() => {
		if (captureMode || open || !bgSessionId || disabled || typeof fetch !== "function") return;
		let cancelled = false;
		const sessionId = bgSessionId;
		const pollBackground = async () => {
			if (cancelled || coordinator.inFlightSessions.has(sessionId)) return;
			coordinator.inFlightSessions.add(sessionId);
			try {
				const cursor = getConsumedCursor(sessionId);
				const res = await fetch(
					`/api/attachments/phone?sessionId=${encodeURIComponent(sessionId)}&since=${cursor}`,
				);
				if (!res.ok || cancelled) return;
				const data = (await res.json()) as PhoneUploadPollResponse;
				if (cancelled) return;
				if (!data.active) {
					clearCoordinatorSession(sessionId);
					return;
				}
				const latestCursor = getConsumedCursor(sessionId);
				const freshUploads = data.uploads.filter((item) => item.index >= latestCursor);
				if (data.uploads.length > 0) recordSessionUploads(sessionId, data.uploads);
				const nextCursor = Math.max(latestCursor, data.nextIndex, ...freshUploads.map((item) => item.index + 1));
				if (nextCursor > latestCursor) setConsumedCursor(sessionId, nextCursor);
				if (freshUploads.length > 0) {
					insertPathsIntoEditor(editorRef, freshUploads.map((item: AttachmentUploadResult) => item.path));
				}
			} catch {
				// Ignore transient polling hiccups while companion server runs.
			} finally {
				coordinator.inFlightSessions.delete(sessionId);
			}
		};
		const timer = setInterval(() => { void pollBackground(); }, 1200);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [captureMode, open, bgSessionId, disabled, editorRef]);

	const indicatorLit = captureMode ? Boolean(openCaptureId) : Boolean(bgSessionId);
	const captureCount = activeCapture?.state === "open" ? activeCapture.items.length : 0;
	const buttonHint = captureMode
		? (openCaptureId
			? `Đang chờ ảnh từ /mobile${captureCount > 0 ? ` (${captureCount} ảnh)` : ""} · Alt+P`
			: "Chụp ảnh từ điện thoại cho ô này (Alt+P)")
		: (bgSessionId ? "Phone Companion connected (runs in background)" : "Upload photos from phone");

	return (
		<>
			<Hint label={buttonHint}>
				<button
					type="button"
					data-testid="phone-upload"
					aria-label={captureMode ? "Chụp ảnh từ điện thoại" : "Upload photos from phone"}
					aria-haspopup="dialog"
					aria-expanded={open}
					disabled={disabled || captureBusy}
					onClick={() => {
						if (disabled) return;
						if (captureMode) {
							void openFastCapture();
						} else {
							setOpen(true);
						}
					}}
					className={cn(
						"relative flex shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground",
						compact ? "size-8 rounded-md" : "size-10 rounded-[10px]",
					)}
				>
					{captureMode ? (
						<CameraIcon className="size-4" aria-hidden />
					) : (
						<SmartphoneIcon className="size-4" aria-hidden />
					)}
					{indicatorLit && !disabled && (
						<span
							data-testid="phone-connected-dot"
							className={cn(
								"absolute flex items-center justify-center rounded-full bg-success text-[9px] font-bold leading-none text-background ring-1 ring-background",
								captureMode && captureCount > 0 ? "right-0.5 top-0.5 h-3.5 min-w-3.5 px-1" : "right-1.5 top-1.5 size-1.5",
							)}
							aria-hidden
						>
							{captureMode && captureCount > 0 ? captureCount : null}
						</span>
					)}
				</button>
			</Hint>
			<HostDialog
				open={open}
				onClose={() => {
					setOpen(false);
					setShowQrInCapture(false);
					return "closed";
				}}
				aria-label={captureMode ? "Chụp ảnh cho ô này" : "Upload photos from phone"}
				frame={
					<div
						data-testid="phone-upload-dialog"
						className="w-[min(420px,calc(100vw-2rem))] rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl outline-none"
					/>
				}
				backdropProps={{
					className: "fixed inset-0 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]",
				}}
			>
				{open && (
					captureMode && activeCapture?.state === "open" && !showQrInCapture ? (
						<div data-testid="phone-capture-compact" className="flex flex-col gap-3.5">
							<div className="flex items-start justify-between gap-3">
								<div>
									<h2 className="flex items-center gap-2 text-base font-semibold leading-tight">
										<CameraIcon className="size-4 text-muted-foreground" aria-hidden />
										Chụp ảnh cho ô này
									</h2>
									<p className="mt-1 text-xs text-muted-foreground">
										Đang chờ ảnh cho <strong>{activeCapture.label}</strong> — mở <strong>/mobile</strong> trên điện thoại và chạm <strong>Chụp ngay</strong>.
									</p>
								</div>
								<button
									type="button"
									aria-label="Close"
									onClick={() => setOpen(false)}
									className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
								>
									<XIcon className="size-4" aria-hidden />
								</button>
							</div>

							<div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
								<span className="size-2 shrink-0 rounded-full bg-success" aria-hidden />
								<span className="min-w-0 flex-1 truncate">
									{activeCapture.items.length > 0
										? `Đã nhận ${activeCapture.items.length} ảnh vào khung nháp (đồng bộ 2 chiều).`
										: "Đang lắng nghe tức thời qua SSE (tự đóng khi Gửi bài)."}
								</span>
							</div>

							{activeCapture.items.length > 0 && (
								<div data-testid="phone-capture-items" className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-2.5">
									{activeCapture.items.map((item) => (
										<div key={item.id} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
											<span className="truncate font-mono">{item.filename}</span>
											<div className="flex shrink-0 items-center gap-2">
												<span>{formatBytes(item.size)}</span>
												<button
													type="button"
													aria-label={`Remove ${item.filename}`}
													onClick={() => removeCaptureItemRequest(activeCapture.captureId, item.id)}
													className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
												>
													<XIcon className="size-3" aria-hidden />
												</button>
											</div>
										</div>
									))}
								</div>
							)}

							<div className="flex items-center justify-between gap-2 pt-1">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => {
										const capId = activeCapture.captureId;
										closeCaptureRequest(capId, "cancelled");
										applyCaptureSnapshot(null);
										setOpen(false);
									}}
									className="text-muted-foreground hover:bg-error/10 hover:text-error"
								>
									<PowerIcon className="size-3.5" aria-hidden />
									Hủy lượt
								</Button>
								<div className="flex items-center gap-2">
									<Button
										type="button"
										variant="outline"
										size="sm"
										data-testid="phone-capture-show-qr"
										onClick={() => setShowQrInCapture(true)}
									>
										<QrCodeIcon className="size-3.5" aria-hidden />
										Hiện QR
									</Button>
									<Button type="button" size="sm" onClick={() => setOpen(false)}>
										{activeCapture.items.length > 0 ? `Done (${activeCapture.items.length})` : "Done"}
									</Button>
								</div>
							</div>
						</div>
					) : (
						<PhoneUploadDialogBody
							editorRef={editorRef}
							captureMode={captureMode}
							activeCapture={activeCapture}
							chatId={chatId}
							sessionLabel={sessionLabel}
							dockKind={dockKind}
							onCaptureSnapshot={applyCaptureSnapshot}
							onClose={() => {
								setOpen(false);
								setShowQrInCapture(false);
							}}
						/>
					)
				)}
			</HostDialog>
		</>
	);
}

function PhoneUploadDialogBody({
	editorRef,
	captureMode,
	activeCapture,
	chatId,
	sessionLabel,
	dockKind,
	onCaptureSnapshot,
	onClose,
}: {
	editorRef: RefObject<HTMLDivElement | null>;
	captureMode: boolean;
	activeCapture: PhoneCaptureInfo | null;
	chatId: string | null;
	sessionLabel?: string;
	dockKind: PhoneCaptureDockKind;
	onCaptureSnapshot: (capture: PhoneCaptureInfo | null) => void;
	onClose: () => void;
}) {
	const [session, setSession] = useState<PhoneUploadSessionInfo | null>(null);
	const [selectedAddress, setSelectedAddress] = useState("");
	const [connectionMode, setConnectionMode] = useState<"named" | "tunnel" | "lan">("tunnel");
	const [tunnelStatus, setTunnelStatus] = useState<PhoneTunnelStatus>("off");
	const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
	const [tunnelError, setTunnelError] = useState<string | null>(null);
	const [quickTunnelStatus, setQuickTunnelStatus] = useState<PhoneTunnelStatus>("off");
	const [quickTunnelUrl, setQuickTunnelUrl] = useState<string | null>(null);
	const [quickTunnelError, setQuickTunnelError] = useState<string | null>(null);
	const [namedTunnelUrl, setNamedTunnelUrl] = useState<string | null>(null);
	const [namedTunnelStatus, setNamedTunnelStatus] = useState<string | null>(null);
	const [passwordLoginActive, setPasswordLoginActive] = useState(false);
	const [useQuickTokenLink, setUseQuickTokenLink] = useState(false);
	const [quickFallbackBusy, setQuickFallbackBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [received, setReceived] = useState<PhoneUploadEntry[]>([]);
	const [sessionHistory, setSessionHistory] = useState<PhoneUploadEntry[]>([]);
	const [selectedEarlier, setSelectedEarlier] = useState<Set<number>>(new Set());
	const [manuallyInserted, setManuallyInserted] = useState<Set<number>>(new Set());
	const [copied, setCopied] = useState(false);
	const [reloadNonce, setReloadNonce] = useState(0);

	const sessionIdRef = useRef<string | null>(null);
	const receivedCountRef = useRef(0);
	const refreshTunnelRef = useRef(false);
	const forceNewRef = useRef(false);
	const hasInitializedModeRef = useRef(false);
	const activeCaptureRef = useRef<PhoneCaptureInfo | null>(activeCapture);
	activeCaptureRef.current = activeCapture;
	const onCaptureSnapshotRef = useRef(onCaptureSnapshot);
	onCaptureSnapshotRef.current = onCaptureSnapshot;
	const sessionLabelRef = useRef(sessionLabel);
	sessionLabelRef.current = sessionLabel;
	const chatIdRef = useRef(chatId);
	chatIdRef.current = chatId;
	const dockKindRef = useRef(dockKind);
	dockKindRef.current = dockKind;

	useEffect(() => {
		const syncHistory = () => {
			if (!sessionIdRef.current) return;
			setSessionHistory(coordinator.historyBySession.get(sessionIdRef.current) ?? []);
		};
		coordinator.listeners.add(syncHistory);
		return () => {
			coordinator.listeners.delete(syncHistory);
		};
	}, []);

	const startSession = useCallback(async (signal: AbortSignal) => {
		const refreshTunnel = refreshTunnelRef.current;
		const forceNew = forceNewRef.current;
		refreshTunnelRef.current = false;
		forceNewRef.current = false;
		setLoading(true);
		setError("");
		setReceived([]);
		setSelectedEarlier(new Set());
		setManuallyInserted(new Set());
		setTunnelStatus("off");
		setTunnelUrl(null);
		setTunnelError(null);
		setQuickTunnelStatus("off");
		setQuickTunnelUrl(null);
		setQuickTunnelError(null);
		setNamedTunnelUrl(null);
		setNamedTunnelStatus(null);
		setPasswordLoginActive(false);
		receivedCountRef.current = 0;
		const priorSessionId = sessionIdRef.current ?? getActiveCoordinatorSession();

		try {
			let info: PhoneUploadSessionInfo;
			if (captureMode) {
				const currentCapture = activeCaptureRef.current;
				const shouldCreateCapture = forceNew || !currentCapture || currentCapture.state !== "open";
				if (shouldCreateCapture) {
					const response = await fetch("/api/attachments/phone/capture", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							label: sessionLabelRef.current,
							chatId: chatIdRef.current,
							dockKind: dockKindRef.current,
							refreshTunnel,
						}),
						signal,
					});
					const payload = await response.json().catch(() => ({})) as {
						capture?: PhoneCaptureInfo;
						session?: Partial<PhoneUploadSessionInfo>;
						error?: string;
					};
					if (!response.ok || !payload.capture || !payload.session?.sessionId || !payload.session.token || !payload.session.port) {
						throw new Error(payload.error || "Could not start phone capture.");
					}
					if (signal.aborted) return;
					if (forceNew && currentCapture?.captureId && currentCapture.captureId !== payload.capture.captureId) {
						closeCaptureRequest(currentCapture.captureId, "cancelled");
					}
					info = payload.session as PhoneUploadSessionInfo;
					onCaptureSnapshotRef.current(payload.capture);
				} else {
					const response = await fetch("/api/attachments/phone", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(refreshTunnel ? { refreshTunnel: true } : {}),
						signal,
					});
					const payload = await response.json().catch(() => ({})) as Partial<PhoneUploadSessionInfo> & { error?: string };
					if (!response.ok || !payload.sessionId || !payload.token || !payload.port) {
						throw new Error(payload.error || "Could not load phone connection details.");
					}
					if (signal.aborted) return;
					info = payload as PhoneUploadSessionInfo;
				}
			} else {
				const bodyPayload: { refreshTunnel?: boolean; forceNew?: boolean } = {};
				if (refreshTunnel) bodyPayload.refreshTunnel = true;
				if (forceNew) bodyPayload.forceNew = true;
				const hasBody = Object.keys(bodyPayload).length > 0;
				const response = await fetch(
					"/api/attachments/phone",
					hasBody
						? {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(bodyPayload),
							signal,
						}
						: { method: "POST", signal },
				);
				const payload = await response.json().catch(() => ({})) as Partial<PhoneUploadSessionInfo> & { error?: string };
				if (!response.ok || !payload.sessionId || !payload.token || !payload.port) {
					throw new Error(payload.error || "Could not start phone upload server.");
				}
				if (signal.aborted) return;
				info = payload as PhoneUploadSessionInfo;
			}
			if (forceNew && !captureMode) {
				clearCoordinatorSession(priorSessionId);
				clearCoordinatorSession(info.sessionId);
			}
			const nextLan = info.defaultAddress ?? info.addresses[0]?.address ?? "";
			sessionIdRef.current = info.sessionId;
			if (!captureMode) {
				setActiveCoordinatorSession(info.sessionId);
				const existingHistory = coordinator.historyBySession.get(info.sessionId) ?? [];
				setSessionHistory(existingHistory);
				// If resuming a long-lived session after a page reload, populate earlier-session list silently without auto-inserting old photos.
				const cursor = getConsumedCursor(info.sessionId);
				if (cursor > 0 && existingHistory.length < cursor && !coordinator.backfilledSessions.has(info.sessionId)) {
					coordinator.backfilledSessions.add(info.sessionId);
					void fetch(`/api/attachments/phone?sessionId=${encodeURIComponent(info.sessionId)}&since=0`, { signal })
						.then(async (res) => (res.ok ? (await res.json() as PhoneUploadPollResponse) : null))
						.then((backfill) => {
							if (!backfill?.active || !backfill.uploads.length) return;
							recordSessionUploads(info.sessionId, backfill.uploads);
						})
						.catch(() => {});
				}
			}
			setSession(info);
			setSelectedAddress(nextLan);
			setTunnelStatus(info.tunnelStatus ?? "off");
			setTunnelUrl(info.tunnelUrl ?? null);
			setTunnelError(info.tunnelError ?? null);
			setQuickTunnelStatus(info.quickTunnelStatus ?? "off");
			setQuickTunnelUrl(info.quickTunnelUrl ?? null);
			setQuickTunnelError(info.quickTunnelError ?? null);
			setNamedTunnelUrl(info.namedTunnelUrl ?? null);
			setNamedTunnelStatus(info.namedTunnelStatus ?? null);
			setPasswordLoginActive(Boolean(info.passwordLoginActive));
			if (!hasInitializedModeRef.current) {
				hasInitializedModeRef.current = true;
				if (info.namedTunnelUrl) {
					setConnectionMode("named");
				} else if (info.tunnelStatus === "error" && nextLan) {
					setConnectionMode("lan");
				}
			}
			if (forceNew && info.namedTunnelUrl) {
				setUseQuickTokenLink(Boolean(info.passwordLoginActive));
			}
		} catch (err) {
			if (signal.aborted) return;
			setError(err instanceof Error ? err.message : "Could not start phone upload server.");
		} finally {
			if (!signal.aborted) setLoading(false);
		}
	}, [captureMode]);

	useEffect(() => {
		const abort = new AbortController();
		void startSession(abort.signal);
		return () => {
			abort.abort();
			// Intentionally keep the phone companion session alive when closing the QR dialog.
		};
	}, [startSession, reloadNonce]);

	const disconnectSession = () => {
		if (captureMode) {
			const capId = activeCapture?.captureId;
			if (capId) closeCaptureRequest(capId, "cancelled");
			onCaptureSnapshot(null);
			onClose();
			return;
		}
		const activeId = sessionIdRef.current ?? getActiveCoordinatorSession();
		sessionIdRef.current = null;
		clearCoordinatorSession(activeId);
		if (activeId) stopSessionRequest(activeId);
		onClose();
	};

	useEffect(() => () => {
		if (receivedCountRef.current > 0) {
			// Reclaim focus back to the input after HostDialog's unmount focus restoration.
			setTimeout(() => {
				try {
					if (editorRef.current?.isConnected) editorRef.current.focus();
				} catch {
					// Ignore focus restoration failures during host teardown.
				}
			}, 10);
		}
	}, [editorRef]);

	useEffect(() => {
		if (!session?.sessionId) return;
		const sessionId = session.sessionId;
		let cancelled = false;
		const poll = async () => {
			if (cancelled || sessionIdRef.current !== sessionId || coordinator.inFlightSessions.has(sessionId)) return;
			coordinator.inFlightSessions.add(sessionId);
			try {
				const cursor = getConsumedCursor(sessionId);
				const res = await fetch(
					`/api/attachments/phone?sessionId=${encodeURIComponent(sessionId)}&since=${cursor}`,
				);
				if (!res.ok || cancelled) return;
				const data = await res.json() as PhoneUploadPollResponse;
				if (cancelled) return;
				if (!data.active) {
					clearCoordinatorSession(sessionId);
					setError("Phone upload session expired. Click New code to start a new one.");
					return;
				}
				if (data.tunnelStatus !== undefined) setTunnelStatus(data.tunnelStatus);
				if (data.tunnelUrl !== undefined) setTunnelUrl(data.tunnelUrl);
				if (data.tunnelError !== undefined) setTunnelError(data.tunnelError);
				if (data.quickTunnelStatus !== undefined) setQuickTunnelStatus(data.quickTunnelStatus);
				if (data.quickTunnelUrl !== undefined) setQuickTunnelUrl(data.quickTunnelUrl);
				if (data.quickTunnelError !== undefined) setQuickTunnelError(data.quickTunnelError);
				if (data.namedTunnelUrl !== undefined) setNamedTunnelUrl(data.namedTunnelUrl);
				if (data.namedTunnelStatus !== undefined) setNamedTunnelStatus(data.namedTunnelStatus);
				if (data.passwordLoginActive !== undefined) setPasswordLoginActive(Boolean(data.passwordLoginActive));
				if (captureMode) return;
				const latestCursor = getConsumedCursor(sessionId);
				const freshUploads = data.uploads.filter((item) => item.index >= latestCursor);
				if (data.uploads.length > 0) recordSessionUploads(sessionId, data.uploads);
				const nextCursor = Math.max(latestCursor, data.nextIndex, ...freshUploads.map((item) => item.index + 1));
				if (nextCursor > latestCursor) setConsumedCursor(sessionId, nextCursor);
				if (freshUploads.length > 0) {
					receivedCountRef.current += freshUploads.length;
					setReceived((prev) => {
						const known = new Set(prev.map((item) => item.index));
						return [...prev, ...freshUploads.filter((item) => !known.has(item.index))];
					});
					insertPathsIntoEditor(editorRef, freshUploads.map((item: AttachmentUploadResult) => item.path));
				}
			} catch {
				// Ignore transient polling hiccups while local server stays active.
			} finally {
				coordinator.inFlightSessions.delete(sessionId);
			}
		};
		const timer = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [session, editorRef, captureMode]);

	const hasNamed = Boolean(namedTunnelUrl);
	const effectiveQuickStatus: PhoneTunnelStatus = hasNamed
		? (quickFallbackBusy && quickTunnelStatus === "off" ? "starting" : quickTunnelStatus)
		: tunnelStatus;
	const effectiveQuickUrl = hasNamed ? quickTunnelUrl : tunnelUrl;
	const effectiveQuickError = hasNamed ? quickTunnelError : tunnelError;
	const tunnelSupported = tunnelStatus !== "off" || hasNamed;
	const hasReadyTunnel = effectiveQuickStatus === "ready" && Boolean(effectiveQuickUrl);
	const hasLan = Boolean(session && selectedAddress);
	const effectiveMode: "named" | "tunnel" | "lan" =
		connectionMode === "named" && hasNamed
			? "named"
			: tunnelSupported
				? hasLan
					? (connectionMode === "lan" ? "lan" : connectionMode === "tunnel" ? "tunnel" : hasNamed ? "named" : "tunnel")
					: hasNamed && connectionMode !== "tunnel"
						? "named"
						: "tunnel"
				: "lan";
	const useNamed = effectiveMode === "named";
	const useTunnel = effectiveMode === "tunnel";

	const requestQuickFallback = useCallback(async (refresh = false) => {
		setConnectionMode("tunnel");
		setQuickFallbackBusy(true);
		setQuickTunnelStatus("starting");
		setQuickTunnelError(null);
		try {
			const res = await fetch("/api/attachments/phone", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(refresh ? { forceQuickTunnel: true, refreshTunnel: true } : { forceQuickTunnel: true }),
			});
			const payload = await res.json().catch(() => ({})) as Partial<PhoneUploadSessionInfo> & { error?: string };
			if (!res.ok) {
				throw new Error(payload.error || "Could not start Quick HTTPS link.");
			}
			if (payload.quickTunnelStatus !== undefined) setQuickTunnelStatus(payload.quickTunnelStatus);
			if (payload.quickTunnelUrl !== undefined) setQuickTunnelUrl(payload.quickTunnelUrl);
			if (payload.quickTunnelError !== undefined) setQuickTunnelError(payload.quickTunnelError);
			if (payload.tunnelStatus !== undefined && !namedTunnelUrl) setTunnelStatus(payload.tunnelStatus);
			if (payload.tunnelUrl !== undefined && !namedTunnelUrl) setTunnelUrl(payload.tunnelUrl);
			if (payload.tunnelError !== undefined && !namedTunnelUrl) setTunnelError(payload.tunnelError);
		} catch (err) {
			setQuickTunnelStatus("error");
			setQuickTunnelError(err instanceof Error ? err.message : "Could not start Quick HTTPS link.");
		} finally {
			setQuickFallbackBusy(false);
		}
	}, [namedTunnelUrl]);

	const activeCaptureId = captureMode && activeCapture?.state === "open" ? activeCapture.captureId : null;
	const activeUrl = useMemo(() => {
		if (!session) return "";
		let raw = "";
		if (useNamed && namedTunnelUrl) {
			raw = passwordLoginActive && !useQuickTokenLink
				? `${namedTunnelUrl.replace(/\/+$/, "")}/mobile`
				: buildPhoneTunnelUploadUrl(namedTunnelUrl, session.token);
		} else if (useTunnel) {
			raw = hasReadyTunnel && effectiveQuickUrl ? buildPhoneTunnelUploadUrl(effectiveQuickUrl, session.token) : "";
		} else if (selectedAddress) {
			raw = buildPhoneUploadUrl(selectedAddress, session.port, session.token);
		}
		return appendCaptureParam(raw, activeCaptureId);
	}, [session, useNamed, namedTunnelUrl, passwordLoginActive, useQuickTokenLink, useTunnel, hasReadyTunnel, effectiveQuickUrl, selectedAddress, activeCaptureId]);

	const qr = useMemo(() => {
		if (!activeUrl) return null;
		const matrix = encodeQrMatrix(activeUrl);
		return { size: matrix.size, path: qrSvgPath(matrix) };
	}, [activeUrl]);

	const newIndices = useMemo(() => new Set(received.map((item) => item.index)), [received]);
	const earlierUploads = useMemo(
		() => [...sessionHistory.filter((item) => !newIndices.has(item.index))].reverse(),
		[sessionHistory, newIndices],
	);
	const insertSingleEarlier = (entry: PhoneUploadEntry) => {
		insertPathsIntoEditor(editorRef, [entry.path]);
		receivedCountRef.current += 1;
		setManuallyInserted((prev) => new Set(prev).add(entry.index));
		setSelectedEarlier((prev) => {
			if (!prev.has(entry.index)) return prev;
			const next = new Set(prev);
			next.delete(entry.index);
			return next;
		});
	};
	const insertSelectedEarlier = () => {
		const chosen = earlierUploads
			.filter((item) => selectedEarlier.has(item.index))
			.sort((a, b) => a.index - b.index);
		if (chosen.length === 0) return;
		insertPathsIntoEditor(editorRef, chosen.map((item) => item.path));
		receivedCountRef.current += chosen.length;
		setManuallyInserted((prev) => {
			const next = new Set(prev);
			for (const item of chosen) next.add(item.index);
			return next;
		});
		setSelectedEarlier(new Set());
	};

	const firstWarning = received.find((item) => item.warning)?.warning ?? null;

	return (
		<div className="flex flex-col gap-3.5">
			<div className="flex items-start justify-between gap-3">
				<div>
					<h2 className="text-base font-semibold leading-tight">
						{captureMode ? "Chụp ảnh cho ô này" : "ChronoHarness Mobile Companion"}
					</h2>
					<p className="mt-1 text-xs text-muted-foreground">
						{captureMode
							? (activeCapture
								? `Đang chờ ảnh cho "${activeCapture.label}" — nếu điện thoại đang mở /mobile sẽ tự hiện nút Chụp ngay.`
								: "Quét QR để gửi ảnh thẳng vào khung nháp của câu hỏi này (gửi bài xong tự đóng sạch).")
							: "Scan with your phone camera (4G/5G, any Wi-Fi, or local network) to upload work photos, review due FSRS-6 flashcards, and track Exam Prep."}
					</p>
				</div>
				<button
					type="button"
					aria-label="Close"
					onClick={onClose}
					className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-4" aria-hidden />
				</button>
			</div>

			{loading ? (
				<div className="flex h-52 items-center justify-center rounded-xl border border-dashed border-border text-sm text-muted-foreground">
					Starting local receiver…
				</div>
			) : error ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-center text-sm text-destructive">
					<p>{error}</p>
					<Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
						<RefreshCwIcon className="size-3.5" aria-hidden />
						Refresh QR
					</Button>
				</div>
			) : (
				<div className="flex flex-col items-center gap-3">
					{(hasNamed || (tunnelSupported && hasLan)) && (
						<div
							data-testid="phone-mode-toggle"
							className="inline-flex w-full rounded-lg border border-border bg-muted/40 p-0.5 text-xs"
						>
							{hasNamed && (
								<button
									type="button"
									data-testid="phone-mode-named"
									aria-pressed={useNamed}
									onClick={() => setConnectionMode("named")}
									className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
										useNamed ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
									}`}
								>
									Named Tunnel
								</button>
							)}
							{tunnelSupported && (
								<button
									type="button"
									data-testid="phone-mode-tunnel"
									aria-pressed={useTunnel}
									onClick={() => {
										setConnectionMode("tunnel");
										if (hasNamed && quickTunnelStatus === "off" && !quickFallbackBusy) {
											void requestQuickFallback(false);
										}
									}}
									className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
										useTunnel ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
									}`}
								>
									{hasNamed ? "Quick HTTPS" : "Any network (HTTPS)"}
								</button>
							)}
							{hasLan && (
								<button
									type="button"
									data-testid="phone-mode-lan"
									aria-pressed={!useTunnel && !useNamed}
									onClick={() => setConnectionMode("lan")}
									className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
										!useTunnel && !useNamed ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
									}`}
								>
									{hasNamed ? "Same Wi-Fi" : "Same Wi-Fi (LAN)"}
								</button>
							)}
						</div>
					)}

					{useNamed && namedTunnelUrl && (
						<div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
							<span>
								{namedTunnelStatus !== "ready"
									? "Named Tunnel đang nối trong nền — dùng ngay link bên dưới"
									: passwordLoginActive
										? (useQuickTokenLink ? "QR nhanh · không cần mật khẩu" : "Named Tunnel · Đăng nhập 1 lần")
										: "Named Tunnel · Đã kết nối"}
							</span>
							{passwordLoginActive && (
								<button
									type="button"
									data-testid="phone-toggle-quick-token"
									onClick={() => setUseQuickTokenLink((v) => !v)}
									className="shrink-0 font-medium underline hover:opacity-80"
								>
									{useQuickTokenLink ? "Dùng link /mobile" : "QR nhanh (không MK)"}
								</button>
							)}
						</div>
					)}

					{useTunnel && !hasReadyTunnel ? (
						effectiveQuickStatus === "starting" ? (
							<div
								data-testid="phone-tunnel-starting"
								className="flex h-52 w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border px-4 text-center text-sm text-muted-foreground"
							>
								<span>Opening cross-network link (4G / any Wi-Fi)…</span>
								<div className="flex flex-wrap items-center justify-center gap-2">
									{hasNamed && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => setConnectionMode("named")}
										>
											Use Named Tunnel
										</Button>
									)}
									{hasLan && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											data-testid="phone-switch-lan-now"
											onClick={() => setConnectionMode("lan")}
										>
											Use Same Wi-Fi (LAN) now
										</Button>
									)}
								</div>
							</div>
						) : (
							<div
								data-testid="phone-tunnel-error"
								className="flex w-full flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/40 p-4 text-sm text-muted-foreground"
							>
								<p>
									{hasLan
										? `Cross-network link unavailable${effectiveQuickError ? ` (${effectiveQuickError})` : ""}. Retry or switch to Same Wi-Fi (LAN).`
										: `No LAN Wi-Fi or Ethernet IPv4 address was detected on this computer${effectiveQuickError ? ` (${effectiveQuickError})` : ""}. Connect both devices to the same network, then click Refresh QR.`}
								</p>
								{effectiveQuickError && /429|tunnelstore/i.test(effectiveQuickError) && !hasNamed && (
									<p className="text-xs text-muted-foreground">
										Tip: Enable <strong>Share → Named Tunnel</strong> to bypass free quick-tunnel rate limits permanently.
									</p>
								)}
								<div className="flex flex-wrap items-center gap-2">
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => {
											if (hasNamed) {
												void requestQuickFallback(true);
											} else {
												refreshTunnelRef.current = true;
												setReloadNonce((n) => n + 1);
											}
										}}
									>
										<RefreshCwIcon className="size-3.5" aria-hidden />
										{hasLan || hasNamed ? "Retry HTTPS link" : "Refresh QR"}
									</Button>
									{hasNamed && (
										<Button type="button" size="sm" onClick={() => setConnectionMode("named")}>
											Use Named Tunnel
										</Button>
									)}
									{hasLan && (
										<Button type="button" variant={hasNamed ? "outline" : "default"} size="sm" onClick={() => setConnectionMode("lan")}>
											Use Same Wi-Fi (LAN)
										</Button>
									)}
								</div>
							</div>
						)
					) : !useTunnel && !useNamed && !hasLan ? (
						<div className="flex w-full flex-col gap-2 rounded-xl border border-border/80 bg-muted/40 p-4 text-sm text-muted-foreground">
							<p>
								No LAN Wi-Fi or Ethernet IPv4 address was detected on this computer. Connect both devices to the same network, then click Refresh QR.
							</p>
							<div>
								<Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
									<RefreshCwIcon className="size-3.5" aria-hidden />
									Refresh QR
								</Button>
							</div>
						</div>
					) : (
						<>
							{qr && (
								<div className="rounded-xl border border-border bg-white p-3 shadow-xs">
									<svg
										role="img"
										aria-label="QR code for phone photo upload"
										viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`}
										className="size-48"
										shapeRendering="crispEdges"
									>
										<rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#ffffff" />
										<path d={qr.path} fill="#09090b" />
									</svg>
								</div>
							)}

							{!useTunnel && !useNamed && tunnelStatus === "starting" && (
								<p data-testid="phone-tunnel-starting" className="text-center text-[11px] text-muted-foreground">
									Cross-network link (4G / any Wi-Fi) is opening in the background…
								</p>
							)}

							{!useTunnel && !useNamed && tunnelStatus === "error" && (
								<p data-testid="phone-tunnel-error" className="text-center text-[11px] text-muted-foreground">
									Cross-network link unavailable{tunnelError ? ` (${tunnelError})` : ""} — using local Wi-Fi.
								</p>
							)}

							{session && !useTunnel && !useNamed && session.addresses.length > 1 && (
								<label className="flex w-full items-center gap-2 text-xs text-muted-foreground">
									<span className="shrink-0">Network IP</span>
									<select
										aria-label="Network IP"
										value={selectedAddress}
										onChange={(e) => setSelectedAddress(e.target.value)}
										className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
									>
										{session.addresses.map((cand) => (
											<option key={cand.address} value={cand.address}>
												{cand.address} ({cand.interfaceName}){cand.recommended ? " · Recommended" : ""}
											</option>
										))}
									</select>
								</label>
							)}

							{activeUrl && (
								<div className="flex w-full items-center gap-1.5 rounded-lg border border-border/80 bg-muted/30 px-2.5 py-1.5">
									<code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
										{activeUrl}
									</code>
									<button
										type="button"
										aria-label="Copy link"
										onClick={() => {
											void navigator.clipboard?.writeText(activeUrl).then(() => {
												setCopied(true);
												setTimeout(() => setCopied(false), 1500);
											}).catch(() => {});
										}}
										className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
									>
										{copied ? <CheckCircle2Icon className="size-3.5 text-success" /> : <CopyIcon className="size-3.5" />}
									</button>
								</div>
							)}
						</>
					)}
				</div>
			)}

			{captureMode && activeCapture && activeCapture.items.length > 0 && (
				<div data-testid="phone-capture-items" className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-2.5">
					<div className="text-xs font-medium text-foreground">
						Ảnh trong nháp ({activeCapture.items.length})
					</div>
					{activeCapture.items.map((item) => (
						<div key={item.id} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
							<span className="truncate font-mono">{item.filename}</span>
							<div className="flex shrink-0 items-center gap-2">
								<span>{formatBytes(item.size)}</span>
								<button
									type="button"
									aria-label={`Remove ${item.filename}`}
									onClick={() => removeCaptureItemRequest(activeCapture.captureId, item.id)}
									className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
								>
									<XIcon className="size-3" aria-hidden />
								</button>
							</div>
						</div>
					))}
				</div>
			)}

			{!captureMode && (received.length > 0 || earlierUploads.length > 0) && (
				<div className="space-y-2">
					{received.length > 0 && (
						<div data-testid="phone-upload-received" className="max-h-32 space-y-1 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-2.5">
							<div className="text-xs font-medium text-foreground">
								Inserted into draft ({received.length})
							</div>
							{received.map((entry) => (
								<div key={entry.index} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
									<span className="truncate font-mono">{entry.filename}</span>
									<span className="shrink-0">{formatBytes(entry.size)}</span>
								</div>
							))}
						</div>
					)}
					{earlierUploads.length > 0 && (
						<div data-testid="phone-upload-earlier" className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg border border-border/70 bg-background/60 p-2.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-xs font-medium text-foreground">
									Earlier in this session ({earlierUploads.length})
								</span>
								<div className="flex items-center gap-1.5">
									{earlierUploads.length > 1 && (
										<button
											type="button"
											onClick={() => {
												if (selectedEarlier.size === earlierUploads.length) {
													setSelectedEarlier(new Set());
												} else {
													setSelectedEarlier(new Set(earlierUploads.map((item) => item.index)));
												}
											}}
											className="text-[11px] text-muted-foreground hover:text-foreground"
										>
											{selectedEarlier.size === earlierUploads.length ? "Clear" : "Select all"}
										</button>
									)}
									{selectedEarlier.size > 0 && (
										<Button
											type="button"
											size="sm"
											variant="outline"
											data-testid="phone-insert-selected"
											onClick={insertSelectedEarlier}
											className="h-6 px-2 text-[11px]"
										>
											Insert selected ({selectedEarlier.size})
										</Button>
									)}
								</div>
							</div>
							{earlierUploads.map((entry) => (
								<div key={entry.index} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
									<label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5">
										<input
											type="checkbox"
											aria-label={`Select ${entry.filename}`}
											checked={selectedEarlier.has(entry.index)}
											onChange={(e) => {
												setSelectedEarlier((prev) => {
													const next = new Set(prev);
													if (e.target.checked) next.add(entry.index);
													else next.delete(entry.index);
													return next;
												});
											}}
										/>
										<span className="truncate font-mono">{entry.filename}</span>
									</label>
									<span className="shrink-0 text-[11px]">{formatBytes(entry.size)}</span>
									<Button
										type="button"
										size="sm"
										variant="outline"
										data-testid={`phone-insert-${entry.index}`}
										onClick={() => insertSingleEarlier(entry)}
										className="h-6 shrink-0 px-2 text-[11px]"
									>
										{manuallyInserted.has(entry.index) ? "Inserted ✓" : "+ Insert"}
									</Button>
								</div>
							))}
						</div>
					)}
				</div>
			)}

			{firstWarning && (
				<p role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
					{firstWarning}
				</p>
			)}

			<div className="space-y-1.5 pt-1">
				<p className="text-[11px] text-muted-foreground">
					{captureMode
						? "Đóng popup để gõ tiếp — lượt chụp vẫn mở đến khi bạn Gửi bài hoặc bấm Hủy lượt."
						: "Closing this dialog keeps your phone connected in the background."}
				</p>
				<div className="flex items-center justify-between gap-2">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={captureMode ? !activeCapture : !session?.sessionId}
						onClick={disconnectSession}
						className="text-muted-foreground hover:bg-error/10 hover:text-error"
						title={captureMode ? "Đóng lượt chụp ảnh cho ô này" : "Close phone companion server and invalidate the current QR link"}
					>
						<PowerIcon className="size-3.5" aria-hidden />
						{captureMode ? "Hủy lượt" : "Disconnect"}
					</Button>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								forceNewRef.current = true;
								refreshTunnelRef.current = !hasNamed && tunnelStatus !== "off";
								setReloadNonce((n) => n + 1);
							}}
						>
							<RefreshCwIcon className="size-3.5" aria-hidden />
							New code
						</Button>
						<Button type="button" size="sm" onClick={onClose}>
							{captureMode
								? (activeCapture && activeCapture.items.length > 0 ? `Done (${activeCapture.items.length})` : "Done")
								: (received.length > 0 ? `Done (${received.length})` : "Done")}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
