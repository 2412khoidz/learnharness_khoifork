"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2Icon, CopyIcon, PowerIcon, RefreshCwIcon, SmartphoneIcon, XIcon } from "lucide-react";
import {
	buildPhoneTunnelUploadUrl,
	buildPhoneUploadUrl,
	encodeQrMatrix,
	qrSvgPath,
	type PhoneTunnelStatus,
	type PhoneUploadPollResponse,
	type PhoneUploadSessionInfo,
	type WebShareSessionInfo,
} from "@/src/core";
import { HostDialog } from "@/components/host-dialog";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";

const POLL_INTERVAL_MS = 900;

/**
 * Dedicated header button for connecting Mobile Companion (/mobile).
 * Shows the fixed Named Tunnel QR instantly (0ms) with zero "Starting local receiver..." flash.
 */
export function MobileCompanionButton() {
	const [open, setOpen] = useState(false);
	const [isRemote, setIsRemote] = useState(false);
	const [shareInfo, setShareInfo] = useState<WebShareSessionInfo | null>(null);
	const [shareLoaded, setShareLoaded] = useState(false);

	const fetchShareStatus = useCallback(async () => {
		try {
			const res = await fetch("/api/web-share", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as WebShareSessionInfo;
			if (data.remoteClient) {
				setIsRemote(true);
				return;
			}
			setShareInfo(data);
		} catch {
			// Ignore transient fetch errors during SSR/tests.
		} finally {
			setShareLoaded(true);
		}
	}, []);

	useEffect(() => {
		if (typeof process === "object" && process.env?.NODE_ENV === "test") return;
		if (typeof window === "undefined" || typeof fetch !== "function") return;
		void fetchShareStatus();
		const timer = setInterval(() => {
			void fetchShareStatus();
		}, 15_000);
		return () => clearInterval(timer);
	}, [fetchShareStatus]);

	if (isRemote) return null;

	const namedReady = Boolean(
		shareInfo?.namedTunnel?.configured && shareInfo.namedTunnel.publicUrl,
	);
	const connected = Boolean(
		namedReady && shareInfo?.active && shareInfo.tunnelStatus === "ready",
	);

	return (
		<>
			<Hint label={namedReady ? "Mobile Companion (link cố định)" : "Kết nối Mobile Companion"}>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					data-testid="mobile-companion-button"
					aria-label="Mobile Companion"
					aria-haspopup="dialog"
					aria-expanded={open}
					onClick={() => {
						void fetchShareStatus();
						setOpen(true);
					}}
					className="relative"
				>
					<SmartphoneIcon className="size-4" aria-hidden />
					{connected && (
						<span
							data-testid="mobile-companion-dot"
							className="absolute right-1.5 top-1.5 size-2 rounded-full bg-success ring-2 ring-background"
							aria-hidden
						/>
					)}
				</Button>
			</Hint>
			<HostDialog
				open={open}
				onClose={() => {
					setOpen(false);
					return "closed";
				}}
				aria-label="Mobile Companion"
				frame={
					<div
						data-testid="mobile-companion-dialog"
						className="w-[min(420px,calc(100vw-2rem))] rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl outline-none"
					/>
				}
				backdropProps={{
					className: "fixed inset-0 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]",
				}}
			>
				{open && (
					<MobileCompanionDialogBody
						initialShareInfo={shareInfo}
						shareLoaded={shareLoaded}
						onClose={() => setOpen(false)}
					/>
				)}
			</HostDialog>
		</>
	);
}

function MobileCompanionDialogBody({
	initialShareInfo,
	shareLoaded,
	onClose,
}: {
	initialShareInfo: WebShareSessionInfo | null;
	shareLoaded: boolean;
	onClose: () => void;
}) {
	const initialNamedUrl =
		initialShareInfo?.namedTunnel?.configured && initialShareInfo.namedTunnel.publicUrl
			? initialShareInfo.namedTunnel.publicUrl
			: null;
	const [namedTunnelUrl, setNamedTunnelUrl] = useState<string | null>(initialNamedUrl);
	const [namedTunnelStatus, setNamedTunnelStatus] = useState<string | null>(
		initialShareInfo?.tunnelMode === "named" ? initialShareInfo.tunnelStatus : (initialNamedUrl ? "idle" : null),
	);
	const [passwordLoginActive, setPasswordLoginActive] = useState<boolean>(
		Boolean(initialShareInfo?.passwordLoginActive),
	);

	useEffect(() => {
		const url =
			initialShareInfo?.namedTunnel?.configured && initialShareInfo.namedTunnel.publicUrl
				? initialShareInfo.namedTunnel.publicUrl
				: null;
		if (url) {
			setNamedTunnelUrl(url);
			setNamedTunnelStatus(
				initialShareInfo?.tunnelMode === "named" ? initialShareInfo.tunnelStatus : "idle",
			);
			setPasswordLoginActive(Boolean(initialShareInfo?.passwordLoginActive));
			if (!hasInitModeRef.current) {
				hasInitModeRef.current = true;
				setConnectionMode("named");
			}
		}
	}, [initialShareInfo]);

	const [connectionMode, setConnectionMode] = useState<"named" | "tunnel" | "lan">(
		initialNamedUrl ? "named" : "tunnel",
	);
	const [useQuickTokenLink, setUseQuickTokenLink] = useState(false);

	const [session, setSession] = useState<PhoneUploadSessionInfo | null>(null);
	const [selectedAddress, setSelectedAddress] = useState("");
	const [loadingSession, setLoadingSession] = useState(false);
	const [sessionError, setSessionError] = useState("");

	const [tunnelStatus, setTunnelStatus] = useState<PhoneTunnelStatus>("off");
	const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
	const [tunnelError, setTunnelError] = useState<string | null>(null);
	const [quickTunnelStatus, setQuickTunnelStatus] = useState<PhoneTunnelStatus>("off");
	const [quickTunnelUrl, setQuickTunnelUrl] = useState<string | null>(null);
	const [quickTunnelError, setQuickTunnelError] = useState<string | null>(null);
	const [quickFallbackBusy, setQuickFallbackBusy] = useState(false);
	const [copied, setCopied] = useState(false);

	const sessionInFlightRef = useRef(false);
	const hasInitModeRef = useRef(Boolean(initialNamedUrl));

	const loadPhoneSession = useCallback(async (opts?: { forceNew?: boolean; forceQuickTunnel?: boolean; refreshTunnel?: boolean }) => {
		if (sessionInFlightRef.current && !opts?.forceQuickTunnel && !opts?.forceNew) return;
		sessionInFlightRef.current = true;
		setLoadingSession(true);
		setSessionError("");
		try {
			const body: Record<string, boolean> = {};
			if (opts?.forceNew) body.forceNew = true;
			if (opts?.forceQuickTunnel) body.forceQuickTunnel = true;
			if (opts?.refreshTunnel) body.refreshTunnel = true;
			const hasBody = Object.keys(body).length > 0;
			const res = await fetch(
				"/api/attachments/phone",
				hasBody
					? {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}
					: { method: "POST" },
			);
			const payload = (await res.json().catch(() => ({}))) as Partial<PhoneUploadSessionInfo> & { error?: string };
			if (!res.ok || !payload.sessionId || !payload.token || !payload.port) {
				throw new Error(payload.error || "Không khởi động được Mobile Companion.");
			}
			const info = payload as PhoneUploadSessionInfo;
			setSession(info);
			const nextLan = info.defaultAddress ?? info.addresses[0]?.address ?? "";
			setSelectedAddress((prev) => prev || nextLan);
			setTunnelStatus(info.tunnelStatus ?? "off");
			setTunnelUrl(info.tunnelUrl ?? null);
			setTunnelError(info.tunnelError ?? null);
			setQuickTunnelStatus(info.quickTunnelStatus ?? "off");
			setQuickTunnelUrl(info.quickTunnelUrl ?? null);
			setQuickTunnelError(info.quickTunnelError ?? null);
			if (info.namedTunnelUrl !== undefined) setNamedTunnelUrl(info.namedTunnelUrl ?? null);
			if (info.namedTunnelStatus !== undefined) setNamedTunnelStatus(info.namedTunnelStatus ?? null);
			if (info.passwordLoginActive !== undefined) setPasswordLoginActive(Boolean(info.passwordLoginActive));
			if (!hasInitModeRef.current) {
				hasInitModeRef.current = true;
				if (info.namedTunnelUrl) setConnectionMode("named");
				else if (info.tunnelStatus === "error" && nextLan) setConnectionMode("lan");
			}
		} catch (err) {
			setSessionError(err instanceof Error ? err.message : "Không khởi động được Mobile Companion.");
		} finally {
			sessionInFlightRef.current = false;
			setLoadingSession(false);
		}
	}, []);

	// Wait until /api/web-share resolves before deciding whether to auto-boot a local session.
	// If Named Tunnel URL IS configured, show the fixed /mobile QR instantaneously (0ms) and only hit /api/attachments/phone on demand!
	useEffect(() => {
		if (!shareLoaded) return;
		if (!initialNamedUrl && !namedTunnelUrl && !session) {
			void loadPhoneSession();
		}
	}, [shareLoaded, initialNamedUrl, namedTunnelUrl, session, loadPhoneSession]);

	// Poll only once a local session has been requested (for Quick HTTPS status / LAN updates).
	useEffect(() => {
		if (!session?.sessionId) return;
		const sessionId = session.sessionId;
		let cancelled = false;
		const timer = setInterval(() => {
			void fetch(`/api/attachments/phone?sessionId=${encodeURIComponent(sessionId)}&since=0`)
				.then(async (res) => (res.ok ? ((await res.json()) as PhoneUploadPollResponse) : null))
				.then((data) => {
					if (cancelled || !data || !data.active) return;
					if (data.tunnelStatus !== undefined) setTunnelStatus(data.tunnelStatus);
					if (data.tunnelUrl !== undefined) setTunnelUrl(data.tunnelUrl);
					if (data.tunnelError !== undefined) setTunnelError(data.tunnelError);
					if (data.quickTunnelStatus !== undefined) setQuickTunnelStatus(data.quickTunnelStatus);
					if (data.quickTunnelUrl !== undefined) setQuickTunnelUrl(data.quickTunnelUrl);
					if (data.quickTunnelError !== undefined) setQuickTunnelError(data.quickTunnelError);
					if (data.namedTunnelUrl !== undefined) setNamedTunnelUrl(data.namedTunnelUrl ?? null);
					if (data.namedTunnelStatus !== undefined) setNamedTunnelStatus(data.namedTunnelStatus ?? null);
					if (data.passwordLoginActive !== undefined) setPasswordLoginActive(Boolean(data.passwordLoginActive));
				})
				.catch(() => {});
		}, POLL_INTERVAL_MS);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [session?.sessionId]);

	const triggerQuickFallback = useCallback(async (refresh = false) => {
		setConnectionMode("tunnel");
		setQuickFallbackBusy(true);
		setQuickTunnelStatus("starting");
		setQuickTunnelError(null);
		try {
			await loadPhoneSession({ forceQuickTunnel: true, refreshTunnel: refresh });
		} finally {
			setQuickFallbackBusy(false);
		}
	}, [loadPhoneSession]);

	const hasNamed = Boolean(namedTunnelUrl);
	const effectiveQuickStatus: PhoneTunnelStatus = hasNamed
		? (quickFallbackBusy && quickTunnelStatus === "off" ? "starting" : quickTunnelStatus)
		: tunnelStatus;
	const effectiveQuickUrl = hasNamed ? quickTunnelUrl : tunnelUrl;
	const effectiveQuickError = hasNamed ? quickTunnelError : tunnelError;
	const hasReadyTunnel = effectiveQuickStatus === "ready" && Boolean(effectiveQuickUrl);
	const hasLan = Boolean(session && selectedAddress);

	const activeUrl = useMemo(() => {
		if (connectionMode === "named" && namedTunnelUrl) {
			if (useQuickTokenLink && session?.token) {
				return buildPhoneTunnelUploadUrl(namedTunnelUrl, session.token);
			}
			return `${namedTunnelUrl.replace(/\/+$/, "")}/mobile`;
		}
		if (connectionMode === "tunnel") {
			return hasReadyTunnel && effectiveQuickUrl && session?.token
				? buildPhoneTunnelUploadUrl(effectiveQuickUrl, session.token)
				: "";
		}
		if (session && selectedAddress) {
			return buildPhoneUploadUrl(selectedAddress, session.port, session.token);
		}
		return "";
	}, [connectionMode, namedTunnelUrl, useQuickTokenLink, session, hasReadyTunnel, effectiveQuickUrl, selectedAddress]);

	const qr = useMemo(() => {
		if (!activeUrl) return null;
		const matrix = encodeQrMatrix(activeUrl);
		return { size: matrix.size, path: qrSvgPath(matrix) };
	}, [activeUrl]);

	const needsSessionNow =
		(connectionMode === "lan" && !session) ||
		(connectionMode === "named" && useQuickTokenLink && !session) ||
		(connectionMode === "tunnel" && !hasReadyTunnel && !effectiveQuickError && (loadingSession || quickFallbackBusy || effectiveQuickStatus === "starting"));

	return (
		<div className="flex flex-col gap-3.5">
			<div className="flex items-start justify-between gap-3">
				<div>
					<h2 className="flex items-center gap-2 text-base font-semibold leading-tight">
						<SmartphoneIcon className="size-4 text-muted-foreground" aria-hidden />
						Mobile Companion
					</h2>
					<p className="mt-1 text-xs text-muted-foreground">
						Quét để mở ứng dụng học trên điện thoại (Flashcards, Planner, Chat, Giọng nói và nhận yêu cầu chụp ảnh tức thời từ máy tính).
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

			<div
				data-testid="mobile-companion-mode-toggle"
				className="inline-flex w-full rounded-lg border border-border bg-muted/40 p-0.5 text-xs"
			>
				{hasNamed && (
					<button
						type="button"
						data-testid="mobile-companion-mode-named"
						aria-pressed={connectionMode === "named"}
						onClick={() => setConnectionMode("named")}
						className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
							connectionMode === "named" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
						}`}
					>
						Named Tunnel
					</button>
				)}
				<button
					type="button"
					data-testid="mobile-companion-mode-tunnel"
					aria-pressed={connectionMode === "tunnel"}
					onClick={() => {
						setConnectionMode("tunnel");
						if (!session || (hasNamed && quickTunnelStatus === "off" && !quickFallbackBusy)) {
							void triggerQuickFallback(false);
						}
					}}
					className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
						connectionMode === "tunnel" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
					}`}
				>
					{hasNamed ? "Quick HTTPS" : "Any network (HTTPS)"}
				</button>
				<button
					type="button"
					data-testid="mobile-companion-mode-lan"
					aria-pressed={connectionMode === "lan"}
					onClick={() => {
						setConnectionMode("lan");
						if (!session) void loadPhoneSession();
					}}
					className={`flex-1 rounded-md px-2 py-1 font-medium transition-colors ${
						connectionMode === "lan" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
					}`}
				>
					Same Wi-Fi
				</button>
			</div>

			{connectionMode === "named" && namedTunnelUrl && (
				<div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
					<span className="flex items-center gap-1.5">
						<span className={`size-1.5 rounded-full ${namedTunnelStatus === "ready" ? "bg-success" : "bg-warning"}`} aria-hidden />
						{namedTunnelStatus === "ready"
							? (useQuickTokenLink ? "QR nhanh · không cần mật khẩu" : "Link cố định · mở ngay")
							: "Link cố định · đăng nhập 1 lần"}
					</span>
					{passwordLoginActive && (
						<button
							type="button"
							data-testid="mobile-companion-toggle-quick-token"
							onClick={() => {
								const next = !useQuickTokenLink;
								setUseQuickTokenLink(next);
								if (next && !session) void loadPhoneSession();
							}}
							className="shrink-0 font-medium text-foreground underline hover:opacity-80"
						>
							{useQuickTokenLink ? "Dùng link /mobile" : "QR nhanh (không MK)"}
						</button>
					)}
				</div>
			)}

			{sessionError && connectionMode !== "named" ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-center text-sm text-destructive">
					<p>{sessionError}</p>
					<Button type="button" variant="outline" size="sm" onClick={() => void loadPhoneSession()}>
						<RefreshCwIcon className="size-3.5" aria-hidden />
						Thử lại
					</Button>
				</div>
			) : connectionMode === "tunnel" && !hasReadyTunnel && effectiveQuickStatus === "error" ? (
				<div className="flex w-full flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/40 p-4 text-sm text-muted-foreground">
					<p>
						Không mở được Quick HTTPS{effectiveQuickError ? ` (${effectiveQuickError})` : ""}. Bạn có thể thử lại hoặc dùng Named Tunnel / Same Wi-Fi.
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" variant="outline" size="sm" onClick={() => void triggerQuickFallback(true)}>
							<RefreshCwIcon className="size-3.5" aria-hidden />
							Thử lại Quick HTTPS
						</Button>
						{hasNamed && (
							<Button type="button" size="sm" onClick={() => setConnectionMode("named")}>
								Dùng Named Tunnel
							</Button>
						)}
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								setConnectionMode("lan");
								if (!session) void loadPhoneSession();
							}}
						>
							Same Wi-Fi
						</Button>
					</div>
				</div>
			) : needsSessionNow ? (
				<div className="flex h-52 w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border px-4 text-center text-sm text-muted-foreground">
					<span>
						{connectionMode === "tunnel"
							? "Đang mở đường truyền Quick HTTPS (4G / mạng khác)…"
							: "Đang lấy địa chỉ mạng nội bộ…"}
					</span>
					<div className="flex flex-wrap items-center justify-center gap-2">
						{hasNamed && (
							<Button type="button" variant="outline" size="sm" onClick={() => setConnectionMode("named")}>
								Dùng Named Tunnel
							</Button>
						)}
						{connectionMode === "tunnel" && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => {
									setConnectionMode("lan");
									if (!session) void loadPhoneSession();
								}}
							>
								Same Wi-Fi
							</Button>
						)}
					</div>
				</div>
			) : (
				<div className="flex flex-col items-center gap-3">
					{qr && (
						<div className="rounded-xl border border-border bg-white p-3 shadow-xs">
							<svg
								role="img"
								aria-label="QR code for Mobile Companion"
								viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`}
								className="size-48"
								shapeRendering="crispEdges"
							>
								<rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#ffffff" />
								<path d={qr.path} fill="#09090b" />
							</svg>
						</div>
					)}

					{connectionMode === "lan" && session && session.addresses.length > 1 && (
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

					{connectionMode === "lan" && session && !hasLan && (
						<p className="text-center text-xs text-muted-foreground">
							Không tìm thấy địa chỉ IP Wi-Fi/Ethernet nội bộ trên máy này.
						</p>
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
				</div>
			)}

			<div className="flex items-center justify-between gap-2 pt-1">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={!session?.sessionId}
					onClick={() => {
						if (session?.sessionId) {
							void fetch(`/api/attachments/phone?sessionId=${encodeURIComponent(session.sessionId)}`, {
								method: "DELETE",
								keepalive: true,
							}).catch(() => {});
							setSession(null);
						}
						setUseQuickTokenLink(false);
					}}
					className="text-muted-foreground hover:bg-error/10 hover:text-error"
				>
					<PowerIcon className="size-3.5" aria-hidden />
					Đóng link phụ
				</Button>
				<div className="flex items-center gap-2">
					{(connectionMode === "lan" || useQuickTokenLink) && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => void loadPhoneSession({ forceNew: true })}
						>
							<RefreshCwIcon className="size-3.5" aria-hidden />
							New code
						</Button>
					)}
					<Button type="button" size="sm" onClick={onClose}>
						Done
					</Button>
				</div>
			</div>
		</div>
	);
}
