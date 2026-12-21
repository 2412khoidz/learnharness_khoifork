"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BellIcon, BellOffIcon, ExternalLinkIcon, EyeIcon, EyeOffIcon, Trash2Icon, XIcon } from "lucide-react";
import type { PublicPresenceAccount, RemotePresenceSnapshot } from "@/src/core";
import { HostDialog } from "@/components/host-dialog";
import { Button } from "@/components/ui/button";

const HOST_FALLBACK_POLL_MS = 10_000;
const REMOTE_HEARTBEAT_MS = 10_000;
const NOTIFY_COOLDOWN_MS = 5 * 60_000;
const HIDDEN_STORAGE_KEY = "lh-remote-presence-hidden";

function formatDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const totalMin = Math.floor(totalSec / 60);
	if (totalMin < 1) return totalSec > 0 ? "<1p" : "0p";
	const hours = Math.floor(totalMin / 60);
	const mins = totalMin % 60;
	if (hours === 0) return `${mins}p`;
	return mins > 0 ? `${hours}g ${mins}p` : `${hours}g`;
}

function formatLastSeen(ts: number, now: number): string {
	const ageMs = Math.max(0, now - ts);
	if (ageMs < 60_000) return "vừa xong";
	const mins = Math.floor(ageMs / 60_000);
	if (mins < 60) return `${mins}p trước`;
	try {
		return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	} catch {
		return `${Math.floor(mins / 60)}g trước`;
	}
}

function formatDayShort(dateKey: string): string {
	const parts = dateKey.split("-");
	if (parts.length !== 3) return dateKey;
	return `${parts[2]}/${parts[1]}`;
}

function statusDotClass(status: PublicPresenceAccount["status"]): string {
	if (status === "active") return "bg-emerald-500";
	if (status === "idle") return "bg-warning";
	return "bg-muted-foreground/40";
}

function statusText(status: PublicPresenceAccount["status"]): string {
	if (status === "active") return "Đang học";
	if (status === "idle") return "Tạm nghỉ";
	return "Ngoại tuyến";
}

function surfaceText(surface: PublicPresenceAccount["surface"]): string {
	if (surface === "mobile") return "Mobile (/mobile)";
	if (surface === "qr") return "Mobile (QR)";
	return "Web (Mac/Laptop)";
}

function liveStreakMs(acc: PublicPresenceAccount, serverNow: number, clientNow: number): number {
	if (acc.status !== "active") return acc.currentStreakMs;
	const extra = Math.max(0, clientNow - serverNow);
	return acc.currentStreakMs + extra;
}

/**
 * Host-only accountability widget receiving instant SSE presence updates (`Mây` / `Nắng` / QR).
 * On remote browsers, opens an SSE presence stream and sends instant visibility/pagehide beacons.
 */
export function RemotePresenceBar() {
	const pathname = usePathname();
	const [isRemote, setIsRemote] = useState(false);
	const [roleChecked, setRoleChecked] = useState(false);
	const [snapshot, setSnapshot] = useState<RemotePresenceSnapshot | null>(null);
	const [clientNow, setClientNow] = useState(() => Date.now());
	const [open, setOpen] = useState(false);
	const [hidden, setHidden] = useState(false);
	const [busy, setBusy] = useState(false);
	const [toast, setToast] = useState<{ text: string; sub: string } | null>(null);
	const [notifPermission, setNotifPermission] = useState<string>("default");

	const initializedRef = useRef(false);
	const prevStatusRef = useRef<Map<string, PublicPresenceAccount["status"]>>(new Map());
	const lastNotifiedRef = useRef<Map<string, number>>(new Map());
	const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const snapshotReceivedAtRef = useRef<number>(Date.now());

	useEffect(() => {
		if (typeof Notification !== "undefined") {
			setNotifPermission(Notification.permission);
		}
		try {
			setHidden(localStorage.getItem(HIDDEN_STORAGE_KEY) === "1");
		} catch {
			// Ignore unavailable localStorage
		}
	}, []);

	const setHiddenPersisted = useCallback((next: boolean) => {
		setHidden(next);
		try {
			localStorage.setItem(HIDDEN_STORAGE_KEY, next ? "1" : "0");
		} catch {
			// Ignore unavailable localStorage
		}
	}, []);

	const triggerOnlineAlert = useCallback((acc: PublicPresenceAccount) => {
		const now = Date.now();
		const last = lastNotifiedRef.current.get(acc.accountId) ?? 0;
		if (now - last < NOTIFY_COOLDOWN_MS) return;
		lastNotifiedRef.current.set(acc.accountId, now);

		const title = `${acc.emoji} ${acc.name} vừa vào học`;
		const detail = `${acc.chatTitle || acc.activity} · ${acc.deviceLabel}`;
		setToast({ text: title, sub: detail });
		if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		toastTimerRef.current = setTimeout(() => setToast(null), 7000);

		if (typeof Notification !== "undefined" && Notification.permission === "granted") {
			try {
				new Notification(title, { body: detail, tag: `lh-presence-${acc.accountId}` });
			} catch {
				// Ignore OS notification errors
			}
		}
	}, []);

	const applySnapshot = useCallback(
		(data: Partial<RemotePresenceSnapshot>) => {
			if (!data || !Array.isArray(data.accounts)) return;
			const normalized: RemotePresenceSnapshot = {
				notifyOnOnline: data.notifyOnOnline !== false,
				now: typeof data.now === "number" ? data.now : Date.now(),
				accounts: data.accounts,
			};
			if (initializedRef.current && normalized.notifyOnOnline) {
				for (const acc of normalized.accounts) {
					const prev = prevStatusRef.current.get(acc.accountId) ?? "offline";
					if (prev !== "active" && acc.status === "active") {
						triggerOnlineAlert(acc);
					}
				}
			}
			const nextMap = new Map<string, PublicPresenceAccount["status"]>();
			for (const acc of normalized.accounts) nextMap.set(acc.accountId, acc.status);
			prevStatusRef.current = nextMap;
			initializedRef.current = true;
			snapshotReceivedAtRef.current = Date.now();
			setClientNow(Date.now());
			setSnapshot(normalized);
		},
		[triggerOnlineAlert],
	);

	const fetchPresence = useCallback(async (): Promise<"host" | "remote" | "error"> => {
		try {
			const res = await fetch("/api/web-share/presence", { cache: "no-store" });
			if (res.status === 403) {
				setIsRemote(true);
				setRoleChecked(true);
				return "remote";
			}
			if (!res.ok) return "error";
			const data = (await res.json()) as Partial<RemotePresenceSnapshot>;
			applySnapshot(data);
			setRoleChecked(true);
			return "host";
		} catch {
			return "error";
		}
	}, [applySnapshot]);

	// Detect host vs remote once on mount, then subscribe to instant SSE push on host.
	useEffect(() => {
		if (isRemote) return;
		if (typeof process === "object" && process.env?.NODE_ENV === "test") return;
		if (typeof window === "undefined" || typeof fetch !== "function") return;

		let disposed = false;
		let es: EventSource | null = null;
		let fallbackTimer: ReturnType<typeof setInterval> | null = null;

		const startHostStream = () => {
			if (disposed || typeof EventSource === "undefined") {
				if (!fallbackTimer && !disposed) {
					fallbackTimer = setInterval(() => {
						void fetchPresence();
					}, HOST_FALLBACK_POLL_MS);
				}
				return;
			}
			try {
				es = new EventSource("/api/web-share/presence?stream=1");
				es.onmessage = (event) => {
					try {
						const parsed = JSON.parse(event.data) as Partial<RemotePresenceSnapshot>;
						applySnapshot(parsed);
					} catch {
						// Ignore malformed frame
					}
				};
				es.onerror = () => {
					// EventSource auto-reconnects; keep a gentle fallback poll only while degraded
					if (!fallbackTimer && !disposed) {
						fallbackTimer = setInterval(() => {
							void fetchPresence();
						}, HOST_FALLBACK_POLL_MS);
					}
				};
				es.onopen = () => {
					if (fallbackTimer) {
						clearInterval(fallbackTimer);
						fallbackTimer = null;
					}
				};
			} catch {
				if (!fallbackTimer && !disposed) {
					fallbackTimer = setInterval(() => {
						void fetchPresence();
					}, HOST_FALLBACK_POLL_MS);
				}
			}
		};

		void fetchPresence().then((role) => {
			if (role === "host") startHostStream();
			else if (role === "error" && !disposed) {
				fallbackTimer = setInterval(() => {
					void fetchPresence().then((retryRole) => {
						if (retryRole === "host") {
							if (fallbackTimer) {
								clearInterval(fallbackTimer);
								fallbackTimer = null;
							}
							startHostStream();
						}
					});
				}, HOST_FALLBACK_POLL_MS);
			}
		});

		return () => {
			disposed = true;
			es?.close();
			if (fallbackTimer) clearInterval(fallbackTimer);
			if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
		};
	}, [isRemote, fetchPresence, applySnapshot]);

	// Keep active timers ticking live on host while someone is actively studying.
	const hasActiveAccount = Boolean(snapshot?.accounts.some((a) => a.status === "active"));
	useEffect(() => {
		if (!hasActiveAccount || isRemote) return;
		const timer = setInterval(() => setClientNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [hasActiveAccount, isRemote]);

	// On remote browser: open instant SSE stream + fast heartbeats + immediate idle/offline beacons.
	useEffect(() => {
		if (!isRemote) return;
		if (typeof process === "object" && process.env?.NODE_ENV === "test") return;
		if (typeof window === "undefined" || typeof fetch !== "function") return;

		const currentPath = pathname || "/";
		let es: EventSource | null = null;
		try {
			if (typeof EventSource !== "undefined") {
				es = new EventSource(`/__auth/presence-stream?path=${encodeURIComponent(currentPath)}`);
				es.onerror = () => {};
			}
		} catch {
			// Fall back to HTTP heartbeats
		}

		const sendBeat = () => {
			if (document.visibilityState === "hidden") return;
			void fetch("/__auth/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ surface: "web", path: currentPath, visible: true }),
				keepalive: true,
			}).catch(() => {});
		};

		const sendLeave = (state: "idle" | "offline") => {
			const payload = JSON.stringify({ surface: "web", path: currentPath, visible: false, state });
			try {
				if (navigator.sendBeacon) {
					const blob = new Blob([payload], { type: "application/json" });
					if (navigator.sendBeacon("/__auth/presence", blob)) return;
				}
			} catch {
				// Fall back to keepalive fetch
			}
			void fetch("/__auth/presence", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: payload,
				keepalive: true,
			}).catch(() => {});
		};

		sendBeat();
		const timer = setInterval(sendBeat, REMOTE_HEARTBEAT_MS);
		const onVis = () => {
			if (document.visibilityState !== "hidden") sendBeat();
			else sendLeave("idle");
		};
		const onPageHide = () => {
			es?.close();
			sendLeave("offline");
		};
		document.addEventListener("visibilitychange", onVis);
		window.addEventListener("pagehide", onPageHide);
		window.addEventListener("beforeunload", onPageHide);
		return () => {
			clearInterval(timer);
			es?.close();
			document.removeEventListener("visibilitychange", onVis);
			window.removeEventListener("pagehide", onPageHide);
			window.removeEventListener("beforeunload", onPageHide);
		};
	}, [isRemote, pathname]);

	const postSetting = useCallback(
		async (body: Record<string, unknown>) => {
			setBusy(true);
			try {
				const res = await fetch("/api/web-share/presence", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				if (!res.ok) return;
				const data = (await res.json()) as Partial<RemotePresenceSnapshot>;
				applySnapshot(data);
			} catch {
				// Ignore transient error
			} finally {
				setBusy(false);
			}
		},
		[applySnapshot],
	);

	const toggleNotify = useCallback(async () => {
		if (!snapshot) return;
		const next = !snapshot.notifyOnOnline;
		if (next && typeof Notification !== "undefined" && Notification.permission === "default") {
			try {
				const perm = await Notification.requestPermission();
				setNotifPermission(perm);
			} catch {
				// Ignore denied/blocked permission prompts
			}
		}
		await postSetting({ action: "set-notify", enabled: next });
	}, [snapshot, postSetting]);

	if (isRemote || !roleChecked || !snapshot) return null;

	const primary = snapshot.accounts[0] ?? null;
	const activeCount = snapshot.accounts.filter((a) => a.status === "active").length;
	const effectiveNow = snapshot.now + Math.max(0, clientNow - snapshotReceivedAtRef.current);

	return (
		<>
			{hidden ? (
				<div className="mx-3 mb-1.5 flex items-center justify-end">
					<button
						type="button"
						data-testid="remote-presence-show"
						aria-label="Hiện theo dõi học tập"
						title="Hiện lại thẻ theo dõi học tập"
						onClick={() => setHiddenPersisted(false)}
						className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-card/50 px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
					>
						<span
							className={`inline-flex size-1.5 rounded-full ${primary ? statusDotClass(primary.status) : "bg-muted-foreground/40"}`}
							aria-hidden
						/>
						<EyeIcon className="size-3" aria-hidden />
						<span>{primary ? `Hiện ${primary.name}` : "Hiện theo dõi"}</span>
					</button>
				</div>
			) : primary ? (
				<div className="mx-3 mb-2 flex items-center gap-1 rounded-lg border border-border/80 bg-card/60 pr-1 transition-colors hover:bg-accent/70">
					<button
						type="button"
						data-testid="remote-presence-pill"
						onClick={() => setOpen(true)}
						className="flex min-w-0 flex-1 flex-col gap-0.5 px-2.5 py-2 text-left"
					>
						<div className="flex items-center justify-between gap-2 text-xs">
							<span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
								<span className="relative flex size-2 shrink-0">
									{primary.status === "active" && (
										<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
									)}
									<span className={`relative inline-flex size-2 rounded-full ${statusDotClass(primary.status)}`} />
								</span>
								<span className="truncate">
									{primary.emoji} {primary.name}
									{activeCount > 1 ? ` +${activeCount - 1}` : ""}
								</span>
							</span>
							<span className="shrink-0 font-mono text-[10px] text-muted-foreground">
								{primary.status === "active"
									? formatDuration(liveStreakMs(primary, snapshot.now, effectiveNow) || primary.todayActiveMs)
									: primary.todayActiveMs > 0
										? `${formatDuration(primary.todayActiveMs)} nay`
										: formatLastSeen(primary.lastSeenAt, effectiveNow)}
							</span>
						</div>
						<div className="truncate text-[11px] text-muted-foreground">
							{primary.status === "active"
								? `Đang học: ${primary.chatTitle || primary.activity}`
								: primary.status === "idle"
									? `Tạm nghỉ · ${primary.chatTitle || primary.activity}`
									: `Ngoại tuyến · ${formatLastSeen(primary.lastSeenAt, effectiveNow)}`}
						</div>
					</button>
					<button
						type="button"
						data-testid="remote-presence-hide"
						aria-label="Ẩn theo dõi học tập"
						title="Ẩn thẻ khỏi sidebar (vẫn giữ thông báo nếu đang bật)"
						onClick={() => setHiddenPersisted(true)}
						className="shrink-0 self-start rounded-md p-1.5 text-muted-foreground/70 transition-colors hover:bg-background/70 hover:text-foreground"
					>
						<EyeOffIcon className="size-3.5" aria-hidden />
					</button>
				</div>
			) : (
				<div className="mx-3 mb-2 flex items-center gap-1 rounded-lg border border-border/60 bg-card/40 pr-1 transition-colors hover:bg-accent/60">
					<button
						type="button"
						data-testid="remote-presence-pill"
						onClick={() => setOpen(true)}
						className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-[11px] text-muted-foreground"
					>
						<span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
						<span className="truncate">Chưa có ai học từ xa</span>
					</button>
					<button
						type="button"
						data-testid="remote-presence-hide"
						aria-label="Ẩn theo dõi học tập"
						title="Ẩn thẻ khỏi sidebar (vẫn giữ thông báo nếu đang bật)"
						onClick={() => setHiddenPersisted(true)}
						className="shrink-0 rounded-md p-1 text-muted-foreground/70 transition-colors hover:bg-background/70 hover:text-foreground"
					>
						<EyeOffIcon className="size-3" aria-hidden />
					</button>
				</div>
			)}

			{toast && (
				<div
					role="status"
					data-testid="remote-presence-toast"
					className="fixed bottom-4 right-4 z-50 flex max-w-xs items-start gap-2.5 rounded-xl border border-emerald-500/40 bg-card px-3.5 py-2.5 shadow-lg"
				>
					<span className="mt-1 size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />
					<div className="min-w-0 flex-1 text-xs">
						<div className="font-semibold text-foreground">{toast.text}</div>
						<div className="truncate text-[11px] text-muted-foreground">{toast.sub}</div>
					</div>
					<button
						type="button"
						aria-label="Đóng thông báo"
						onClick={() => setToast(null)}
						className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
					>
						<XIcon className="size-3.5" aria-hidden />
					</button>
				</div>
			)}

			<HostDialog
				open={open}
				onClose={() => {
					setOpen(false);
					return "closed";
				}}
				aria-label="Trạng thái học tập từ xa"
				frame={
					<div
						data-testid="remote-presence-dialog"
						className="max-h-[85vh] w-[min(460px,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl outline-none"
					/>
				}
				backdropProps={{
					className: "fixed inset-0 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]",
				}}
			>
				{open && (
					<div className="flex flex-col gap-3.5 text-xs">
						<div className="flex items-start justify-between gap-2">
							<div>
								<h2 className="text-sm font-semibold text-foreground">Theo dõi học tập (Accountability)</h2>
								<p className="mt-0.5 text-[11px] text-muted-foreground">
									Đồng bộ tức thời qua SSE: mở tab báo Đang học, rời tab báo Tạm nghỉ, đóng tab báo Ngoại tuyến.
								</p>
							</div>
							<button
								type="button"
								aria-label="Close"
								onClick={() => setOpen(false)}
								className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
							>
								<XIcon className="size-4" aria-hidden />
							</button>
						</div>

						<div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-3 py-2">
							<span className="text-muted-foreground">
								Thông báo khi vào học
								{snapshot.notifyOnOnline && notifPermission === "denied" ? " (OS đang chặn)" : ""}
							</span>
							<Button
								type="button"
								size="xs"
								variant={snapshot.notifyOnOnline ? "default" : "outline"}
								disabled={busy}
								onClick={() => void toggleNotify()}
							>
								{snapshot.notifyOnOnline ? (
									<>
										<BellIcon className="size-3" aria-hidden />
										Đang bật
									</>
								) : (
									<>
										<BellOffIcon className="size-3" aria-hidden />
										Đang tắt
									</>
								)}
							</Button>
						</div>

						{snapshot.accounts.length === 0 ? (
							<div className="rounded-xl border border-dashed border-border bg-background/50 p-4 text-center text-[11px] text-muted-foreground">
								Chưa có thiết bị nào truy cập qua Web Share hoặc Mobile Companion kể từ lần đặt lại gần nhất.
								Khi bạn gái mở link học, trạng thái sẽ nhảy trực tiếp tại đây.
							</div>
						) : (
							<div className="flex flex-col gap-3">
								{snapshot.accounts.map((acc) => {
									const maxDayMs = Math.max(15 * 60_000, ...acc.recentDays.map((d) => d.activeMs));
									return (
										<div key={acc.accountId} className="flex flex-col gap-2.5 rounded-xl border border-border bg-background/60 p-3">
											<div className="flex items-center justify-between gap-2">
												<div className="flex items-center gap-2">
													<span className={`size-2.5 rounded-full ${statusDotClass(acc.status)}`} />
													<span className="text-sm font-semibold text-foreground">
														{acc.emoji} {acc.name}
													</span>
												</div>
												<span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
													{statusText(acc.status)} · {formatLastSeen(acc.lastSeenAt, effectiveNow)}
												</span>
											</div>

											<div className="grid grid-cols-2 gap-2 text-[11px]">
												<div className="rounded-lg bg-muted/40 px-2.5 py-1.5">
													<div className="text-muted-foreground">Hôm nay</div>
													<div className="font-mono text-sm font-semibold text-foreground">{formatDuration(acc.todayActiveMs)}</div>
												</div>
												<div className="rounded-lg bg-muted/40 px-2.5 py-1.5">
													<div className="text-muted-foreground">Phiên liên tục</div>
													<div className="font-mono text-sm font-semibold text-foreground">
														{acc.status !== "offline"
															? formatDuration(liveStreakMs(acc, snapshot.now, effectiveNow))
															: "—"}
													</div>
												</div>
											</div>

											<div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
												<span className="truncate">
													<strong className="text-foreground">{acc.chatTitle || acc.activity}</strong> · {surfaceText(acc.surface)} · {acc.deviceLabel}
												</span>
												{acc.chatId && (
													<Link
														href={`/chat/${acc.chatId}`}
														onClick={() => setOpen(false)}
														className="inline-flex shrink-0 items-center gap-1 font-medium text-primary underline"
													>
														Mở bài
														<ExternalLinkIcon className="size-3" aria-hidden />
													</Link>
												)}
											</div>

											{acc.todaySessions.length > 0 && (
												<div className="space-y-1 border-t border-border/60 pt-2">
													<div className="text-[10px] uppercase tracking-wider text-muted-foreground">Hôm nay đã học</div>
													{acc.todaySessions.slice(0, 4).map((s) => (
														<div key={s.title} className="flex items-center justify-between gap-2 text-[11px]">
															<span className="truncate text-foreground">{s.title}</span>
															<span className="shrink-0 font-mono text-muted-foreground">{formatDuration(s.activeMs)}</span>
														</div>
													))}
												</div>
											)}

											<div className="border-t border-border/60 pt-2">
												<div className="mb-1.5 text-[10px] uppercase tracking-wider text-muted-foreground">7 ngày gần đây</div>
												<div className="grid grid-cols-7 gap-1.5">
													{acc.recentDays.map((day) => {
														const pct = day.activeMs > 0 ? Math.max(8, Math.round((day.activeMs / maxDayMs) * 100)) : 0;
														return (
															<div key={day.date} className="flex flex-col items-center gap-1" title={`${formatDayShort(day.date)}: ${formatDuration(day.activeMs)}`}>
																<div className="flex h-10 w-full items-end rounded bg-muted/40 p-0.5">
																	{pct > 0 && (
																		<div
																			className="w-full rounded-sm bg-emerald-500/80"
																			style={{ height: `${pct}%` }}
																		/>
																	)}
																</div>
																<span className="font-mono text-[9px] text-muted-foreground">{formatDayShort(day.date)}</span>
															</div>
														);
													})}
												</div>
											</div>
										</div>
									);
								})}
							</div>
						)}

						<div className="flex items-center justify-between gap-2 pt-1">
							<div className="flex items-center gap-1">
								{snapshot.accounts.length > 0 && (
									<Button
										type="button"
										variant="ghost"
										size="xs"
										disabled={busy}
										onClick={() => void postSetting({ action: "clear" })}
										className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
									>
										<Trash2Icon className="size-3" aria-hidden />
										Xoá lịch sử
									</Button>
								)}
								<Button
									type="button"
									variant="ghost"
									size="xs"
									onClick={() => {
										setHiddenPersisted(!hidden);
										setOpen(false);
									}}
									className="text-muted-foreground hover:text-foreground"
								>
									{hidden ? <EyeIcon className="size-3" aria-hidden /> : <EyeOffIcon className="size-3" aria-hidden />}
									{hidden ? "Hiện thẻ" : "Ẩn thẻ"}
								</Button>
							</div>
							<Button type="button" size="sm" onClick={() => setOpen(false)}>
								Đóng
							</Button>
						</div>
					</div>
				)}
			</HostDialog>
		</>
	);
}
