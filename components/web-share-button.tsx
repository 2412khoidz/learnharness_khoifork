"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	CopyIcon,
	GaugeIcon,
	GlobeIcon,
	KeyRoundIcon,
	LogOutIcon,
	PowerIcon,
	RefreshCwIcon,
	Settings2Icon,
	ShieldCheckIcon,
	SmartphoneIcon,
	WifiIcon,
	XIcon,
} from "lucide-react";
import {
	buildWebShareLanUrl,
	DEFAULT_NAMED_TUNNEL_PORT,
	encodeQrMatrix,
	qrSvgPath,
	type WebShareSessionInfo,
	type WebShareTunnelMode,
} from "@/src/core";
import { HostDialog } from "@/components/host-dialog";
import { useSettingsDialog } from "@/components/settings/settings-dialog-context";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/ui/hint";

const POLL_MS = 1_800;
let globalNamedAutoStartTriggered = false;

type ShareTab = "quick" | "named" | "lan";

/** Host-side trigger & QR/link dialog for sharing the full ChronoHarness web app. */
export function WebShareButton({ variant = "header" }: { variant?: "header" | "footer" } = {}) {
	const settingsDialog = useSettingsDialog();
	const [open, setOpen] = useState(false);
	const [remoteClient, setRemoteClient] = useState(false);
	const [remoteAccount, setRemoteAccount] = useState<{ id: string; name: string; emoji: string } | null>(null);
	const [info, setInfo] = useState<WebShareSessionInfo | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [activeTab, setActiveTab] = useState<ShareTab>("quick");
	const [selectedAddress, setSelectedAddress] = useState("");
	const [copied, setCopied] = useState(false);
	const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
	const [lowBandwidth, setLowBandwidth] = useState(true);
	const [namedPublicUrl, setNamedPublicUrl] = useState("");
	const [namedTokenInput, setNamedTokenInput] = useState("");
	const [namedPort, setNamedPort] = useState(String(DEFAULT_NAMED_TUNNEL_PORT));
	const [showNamedConfig, setShowNamedConfig] = useState(false);
	const formHydratedForOpenRef = useRef(false);

	const applyInfo = useCallback((next: WebShareSessionInfo) => {
		if (next.remoteClient) {
			setRemoteClient(true);
			setRemoteAccount(next.remoteAccount ?? null);
			return;
		}
		setInfo(next);
		if (typeof next.lowBandwidth === "boolean") {
			setLowBandwidth(next.lowBandwidth);
		}
		if (next.addresses && next.addresses.length > 0) {
			setSelectedAddress((prev) =>
				prev && next.addresses!.some((a) => a.address === prev)
					? prev
					: next.recommendedAddress ?? next.addresses![0]!.address,
			);
		}
	}, []);

	// Probe host vs remote client once on mount; auto-connect saved Named Tunnel in background so
	// study.khoivahaanh.dev is already online without needing to click Share every launch.
	useEffect(() => {
		let cancelled = false;
		void fetch("/api/web-share", { cache: "no-store" })
			.then(async (res) => (res.ok ? ((await res.json()) as WebShareSessionInfo) : null))
			.then((data) => {
				if (cancelled || !data) return;
				applyInfo(data);
				if (
					!data.remoteClient &&
					!data.active &&
					data.tunnelMode === "named" &&
					data.namedTunnel?.configured &&
					!globalNamedAutoStartTriggered &&
					!(typeof process === "object" && process.env?.NODE_ENV === "test")
				) {
					globalNamedAutoStartTriggered = true;
					void fetch("/api/web-share", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ action: "start", tunnelMode: "named" }),
					})
						.then(async (r) => (r.ok ? ((await r.json()) as WebShareSessionInfo) : null))
						.then((started) => {
							if (!cancelled && started) applyInfo(started);
						})
						.catch(() => {});
				}
			})
			.catch(() => {
				// Ignore in standalone render tests without an API server.
			});
		return () => {
			cancelled = true;
		};
	}, [applyInfo]);

	const postWebShare = useCallback(
		async (body: Record<string, unknown>) => {
			setLoading(true);
			setError("");
			try {
				const res = await fetch("/api/web-share", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				const payload = (await res.json().catch(() => ({}))) as Partial<WebShareSessionInfo> & { error?: string };
				if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
				applyInfo(payload as WebShareSessionInfo);
				return payload as WebShareSessionInfo;
			} catch (err) {
				setError(err instanceof Error ? err.message : "Failed to update Web Share");
				return null;
			} finally {
				setLoading(false);
			}
		},
		[applyInfo],
	);

	const stopSharing = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const res = await fetch("/api/web-share", { method: "DELETE" });
			const payload = (await res.json().catch(() => ({}))) as Partial<WebShareSessionInfo> & { error?: string };
			if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
			applyInfo(payload as WebShareSessionInfo);
			setOpen(false);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Failed to stop Web Share");
		} finally {
			setLoading(false);
		}
	}, [applyInfo]);

	// Reset hydration flag when closing dialog so next open picks up latest saved config cleanly.
	useEffect(() => {
		if (!open) {
			formHydratedForOpenRef.current = false;
			setError("");
		}
	}, [open]);

	// Fetch status on dialog open, hydrate fields, auto-start when ready, and poll while open.
	useEffect(() => {
		if (!open || remoteClient) return;
		let cancelled = false;

		const initOnOpen = async () => {
			try {
				const res = await fetch("/api/web-share", { cache: "no-store" });
				const data = res.ok ? ((await res.json()) as WebShareSessionInfo) : null;
				if (cancelled || !data) return;
				applyInfo(data);

				if (!formHydratedForOpenRef.current) {
					formHydratedForOpenRef.current = true;
					const savedMode: WebShareTunnelMode = data.tunnelMode === "named" ? "named" : "quick";
					setActiveTab(savedMode);
					setNamedPublicUrl(data.namedTunnel?.publicUrl ?? "");
					setNamedPort(String(data.namedTunnel?.localPort ?? DEFAULT_NAMED_TUNNEL_PORT));
					setNamedTokenInput("");
					setShowNamedConfig(savedMode === "named" && !data.namedTunnel?.configured);
				}

				if (!data.active) {
					if (data.tunnelMode === "named" && !data.namedTunnel?.configured) {
						return;
					}
					await postWebShare({ action: "start" });
				}
			} catch {
				// Ignore transient polling hiccups
			}
		};

		void initOnOpen();
		const interval = setInterval(() => {
			void fetch("/api/web-share", { cache: "no-store" })
				.then(async (res) => (res.ok ? ((await res.json()) as WebShareSessionInfo) : null))
				.then((data) => {
					if (!cancelled && data) applyInfo(data);
				})
				.catch(() => {});
		}, POLL_MS);
		return () => {
			cancelled = true;
			clearInterval(interval);
		};
	}, [open, remoteClient, applyInfo, postWebShare]);

	const toggleLowBandwidth = useCallback(async () => {
		const next = !lowBandwidth;
		setLowBandwidth(next);
		await postWebShare({ action: "save-config", lowBandwidth: next });
	}, [lowBandwidth, postWebShare]);

	const switchMode = useCallback(
		async (tab: ShareTab) => {
			setError("");
			setActiveTab(tab);
			if (tab === "lan") return;
			if (tab === "quick") {
				setShowNamedConfig(false);
				if (!info?.active || info.tunnelMode !== "quick") {
					await postWebShare({ action: "start", tunnelMode: "quick", lowBandwidth });
				}
				return;
			}
			// Named tunnel tab
			const configured = Boolean(info?.namedTunnel?.configured);
			if (!configured) {
				setShowNamedConfig(true);
				return;
			}
			if (!info?.active || info.tunnelMode !== "named") {
				await postWebShare({ action: "start", tunnelMode: "named", lowBandwidth });
			}
		},
		[info, lowBandwidth, postWebShare],
	);

	const saveAndConnectNamed = useCallback(
		async (e: React.FormEvent) => {
			e.preventDefault();
			const portNum = Number.parseInt(namedPort, 10);
			const result = await postWebShare({
				action: "start",
				tunnelMode: "named",
				lowBandwidth,
				namedTunnelPublicUrl: namedPublicUrl.trim(),
				namedTunnelPort: Number.isInteger(portNum) ? portNum : DEFAULT_NAMED_TUNNEL_PORT,
				...(namedTokenInput.trim() ? { namedTunnelToken: namedTokenInput.trim() } : {}),
			});
			if (result) {
				setNamedTokenInput("");
				setShowNamedConfig(false);
				setActiveTab("named");
			}
		},
		[lowBandwidth, namedPort, namedPublicUrl, namedTokenInput, postWebShare],
	);

	const clearNamedToken = useCallback(async () => {
		const updated = await postWebShare({
			action: "save-config",
			clearNamedToken: true,
			tunnelMode: "quick",
		});
		if (updated) {
			setNamedTokenInput("");
			setShowNamedConfig(true);
		}
	}, [postWebShare]);

	const addresses = info?.addresses ?? [];
	const hasLan = addresses.length > 0 && Boolean(info?.port) && Boolean(info?.token);
	const lanUrl =
		hasLan && selectedAddress && info?.port && info?.token
			? buildWebShareLanUrl(selectedAddress, info.port, info.token)
			: info?.lanShareUrl ?? null;
	const namedDirectUrl = info?.namedTunnel?.publicUrl?.replace(/\/+$/, "") ?? null;
	const passwordLoginActive = Boolean(info?.passwordLoginActive);
	const tunnelReadyUrl =
		activeTab === "named" && passwordLoginActive && namedDirectUrl
			? namedDirectUrl
			: info?.tunnelStatus === "ready" && info.shareUrl
				? info.shareUrl
				: null;
	const activeSessionMatchesTab =
		activeTab === "lan"
			? Boolean(lanUrl)
			: activeTab === "named" && passwordLoginActive && Boolean(namedDirectUrl && info?.namedTunnel?.configured)
				? true
				: Boolean(info?.active && (info.tunnelMode ?? "quick") === activeTab && tunnelReadyUrl);
	const activeUrl = activeTab === "lan" ? lanUrl : activeSessionMatchesTab ? tunnelReadyUrl : null;

	const qr = useMemo(() => {
		if (!activeUrl) return null;
		const matrix = encodeQrMatrix(activeUrl);
		return { size: matrix.size, path: qrSvgPath(matrix) };
	}, [activeUrl]);

	if (remoteClient) {
		if (!remoteAccount) return null;
		return (
			<a
				href="/__auth/logout"
				title="Đăng xuất khỏi thiết bị này"
				className="lh-no-drag inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<span>{remoteAccount.emoji} {remoteAccount.name}</span>
				<LogOutIcon className="size-3 shrink-0" aria-hidden />
			</a>
		);
	}

	const expiryLabel = info?.expiresAt
		? new Date(info.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
		: null;
	const displayPort = Number.parseInt(namedPort, 10) || info?.namedTunnel?.localPort || DEFAULT_NAMED_TUNNEL_PORT;
	const hasSavedNamedToken = Boolean(info?.namedTunnel?.hasToken);
	const namedConfigured = Boolean(info?.namedTunnel?.configured);

	return (
		<>
			<Hint
				label="Share full ChronoHarness web app to another laptop/Mac"
				side={variant === "header" ? "bottom" : "top"}
			>
				<button
					type="button"
					onClick={() => setOpen(true)}
					data-testid="web-share-trigger"
					className={
						variant === "header"
							? "lh-no-drag relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							: "relative flex items-center gap-1 rounded-md px-1.5 py-1.5 text-[11px] uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					}
				>
					<GlobeIcon className={variant === "header" ? "size-3.5 shrink-0" : "size-3 shrink-0"} />
					<span>Share</span>
					{info?.active && (
						<span
							aria-label="Web Share active"
							className={`size-1.5 shrink-0 rounded-full ${
								info.tunnelStatus === "reconnecting" ? "bg-warning animate-pulse" : "bg-emerald-500"
							}`}
						/>
					)}
				</button>
			</Hint>

			<HostDialog
				open={open}
				onClose={() => {
					setOpen(false);
					return "closed";
				}}
				aria-label="Share ChronoHarness web app"
				frame={
					<div
						data-testid="web-share-dialog"
						className="max-h-[88vh] w-[min(470px,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl outline-none"
					/>
				}
				backdropProps={{
					className: "fixed inset-0 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]",
				}}
			>
				{open && (
					<div className="flex flex-col gap-3">
						<div className="flex items-start justify-between gap-2">
							<div>
								<h2 className="text-sm font-semibold text-foreground">Share ChronoHarness Web App</h2>
								<p className="text-xs text-muted-foreground">
									Open the full ChronoHarness interface on any browser (HTTP/2 · Brotli/Gzip · Cache).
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

						{/* Mode switcher */}
						<div className="inline-flex w-full rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
							<button
								type="button"
								data-testid="web-share-mode-tunnel"
								aria-pressed={activeTab === "quick"}
								onClick={() => void switchMode("quick")}
								className={`flex-1 rounded-md px-2 py-1.5 font-medium transition-colors ${
									activeTab === "quick" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
								}`}
							>
								Quick HTTPS
							</button>
							<button
								type="button"
								data-testid="web-share-mode-named"
								aria-pressed={activeTab === "named"}
								onClick={() => void switchMode("named")}
								className={`flex-1 rounded-md px-2 py-1.5 font-medium transition-colors ${
									activeTab === "named" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
								}`}
							>
								Named Tunnel
							</button>
							{hasLan && (
								<button
									type="button"
									data-testid="web-share-mode-lan"
									aria-pressed={activeTab === "lan"}
									onClick={() => void switchMode("lan")}
									className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 font-medium transition-colors ${
										activeTab === "lan" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
									}`}
								>
									<WifiIcon className="size-3" aria-hidden />
									Same Wi-Fi
								</button>
							)}
						</div>

						{/* 5G Low-Bandwidth toggle */}
						<button
							type="button"
							data-testid="web-share-low-bandwidth"
							aria-pressed={lowBandwidth}
							disabled={loading}
							onClick={() => void toggleLowBandwidth()}
							className="flex w-full items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/30 px-3 py-2 text-left transition-colors hover:bg-muted/50"
						>
							<div className="flex min-w-0 items-center gap-2">
								<GaugeIcon className={`size-4 shrink-0 ${lowBandwidth ? "text-emerald-500" : "text-muted-foreground"}`} aria-hidden />
								<div className="min-w-0">
									<div className="text-xs font-medium text-foreground">5G / Low-Bandwidth Mode</div>
									<div className="truncate text-[11px] text-muted-foreground">
										Brotli/Gzip · Hard static cache · Lighter UI for weak 5G & 2013 Mac
									</div>
								</div>
							</div>
							<span
								className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
									lowBandwidth ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-muted text-muted-foreground"
								}`}
							>
								{lowBandwidth ? "ON" : "OFF"}
							</span>
						</button>

						{error && (
							<div className="flex flex-col gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
								<p>{error}</p>
								<div className="flex flex-wrap gap-2">
									<Button
										type="button"
										variant="outline"
										size="xs"
										onClick={() =>
											void postWebShare({
												action: "start",
												tunnelMode: activeTab === "named" ? "named" : "quick",
												lowBandwidth,
											})
										}
									>
										<RefreshCwIcon className="size-3" aria-hidden />
										Retry
									</Button>
									{activeTab === "named" && (
										<Button type="button" variant="outline" size="xs" onClick={() => setShowNamedConfig(true)}>
											<Settings2Icon className="size-3" aria-hidden />
											Edit config
										</Button>
									)}
								</div>
								{activeTab === "named" && passwordLoginActive && namedDirectUrl && (
									<div className="flex w-full items-center justify-between gap-1.5 rounded-lg border border-border/80 bg-muted/20 px-2.5 py-1.5 text-[11px]">
										<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
											<SmartphoneIcon className="size-3.5 shrink-0" aria-hidden />
											<code className="truncate font-mono">{`${namedDirectUrl}/mobile`}</code>
										</span>
										<Button
											type="button"
											variant="outline"
											size="xs"
											onClick={() => {
												void navigator.clipboard
													?.writeText(`${namedDirectUrl}/mobile`)
													.then(() => {
														setCopiedTarget("mobile");
														setTimeout(() => setCopiedTarget(null), 1600);
													})
													.catch(() => {});
											}}
										>
											{copiedTarget === "mobile" ? (
												<>
													<CheckCircle2Icon className="size-3 text-emerald-500" aria-hidden />
													Copied
												</>
											) : (
												<>
													<CopyIcon className="size-3" aria-hidden />
													Mobile
												</>
											)}
										</Button>
									</div>
								)}
							</div>
						)}

						{/* Cloudflare Named Tunnel setup form */}
						{activeTab === "named" && (showNamedConfig || !namedConfigured) ? (
							<form onSubmit={(e) => void saveAndConnectNamed(e)} className="flex flex-col gap-2.5 rounded-xl border border-border bg-muted/20 p-3.5 text-xs">
								<div className="flex items-center justify-between gap-2">
									<span className="font-semibold text-foreground">Cloudflare Named Tunnel</span>
									{namedConfigured && (
										<button
											type="button"
											onClick={() => setShowNamedConfig(false)}
											className="text-[11px] text-muted-foreground underline hover:text-foreground"
										>
											Cancel
										</button>
									)}
								</div>

								<label className="flex flex-col gap-1">
									<span className="text-[11px] text-muted-foreground">Public Hostname URL (HTTPS)</span>
									<input
										type="text"
										data-testid="web-share-named-url"
										placeholder="https://study.yourdomain.com"
										value={namedPublicUrl}
										onChange={(e) => setNamedPublicUrl(e.target.value)}
										className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
										required
									/>
								</label>

								<label className="flex flex-col gap-1">
									<div className="flex items-center justify-between gap-2">
										<span className="text-[11px] text-muted-foreground">Cloudflare Tunnel Token</span>
										{hasSavedNamedToken && (
											<span className="inline-flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400">
												<ShieldCheckIcon className="size-3" aria-hidden />
												Token saved
												<button
													type="button"
													onClick={() => void clearNamedToken()}
													className="ml-1 text-destructive underline"
												>
													Clear
												</button>
											</span>
										)}
									</div>
									<input
										type="password"
										data-testid="web-share-named-token"
										placeholder={hasSavedNamedToken ? "Saved (leave blank to keep)" : "Paste tunnel token"}
										value={namedTokenInput}
										onChange={(e) => setNamedTokenInput(e.target.value)}
										className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
										required={!hasSavedNamedToken}
									/>
								</label>

								<label className="flex flex-col gap-1">
									<span className="text-[11px] text-muted-foreground">Fixed Local Proxy Port</span>
									<input
										type="number"
										min={1024}
										max={65535}
										data-testid="web-share-named-port"
										value={namedPort}
										onChange={(e) => setNamedPort(e.target.value)}
										className="h-8 w-32 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
										required
									/>
								</label>

								<div className="rounded-lg border border-border/70 bg-background/80 p-2.5 text-[11px] leading-relaxed text-muted-foreground">
									In Cloudflare Zero Trust → Networks → Tunnels → Public Hostname, set Service Type{" "}
									<strong className="text-foreground">HTTP</strong> and URL{" "}
									<code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
										127.0.0.1:{displayPort}
									</code>
									. Runs over HTTP/2 + IPv4 with auto-reconnect and a fixed bookmarkable link.
								</div>

								<Button type="submit" size="sm" disabled={loading || !namedPublicUrl.trim() || (!hasSavedNamedToken && !namedTokenInput.trim())}>
									{loading ? "Saving & Connecting…" : "Save & Connect Named Tunnel"}
								</Button>
							</form>
						) : loading && !info?.active ? (
							<div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-border text-sm text-muted-foreground">
								Starting authenticated share proxy…
							</div>
						) : activeTab !== "lan" && !activeUrl ? (
							info?.tunnelStatus === "starting" || info?.tunnelStatus === "reconnecting" || !info ? (
								<div className="flex h-44 w-full flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border px-4 text-center text-sm text-muted-foreground">
									<span>
										{info?.tunnelStatus === "reconnecting"
											? `Tunnel dropped — reconnecting automatically (attempt #${info.reconnectAttempts ?? 1})…`
											: activeTab === "named"
												? "Connecting Cloudflare Named Tunnel (HTTP/2)…"
												: "Opening secure HTTPS link…"}
									</span>
									{info?.tunnelError && (
										<span className="max-w-full truncate text-[11px] text-warning">
											{info.tunnelError}
										</span>
									)}
									{hasLan && (
										<Button type="button" variant="outline" size="sm" onClick={() => setActiveTab("lan")}>
											Use Same Wi-Fi link now
										</Button>
									)}
								</div>
							) : activeTab === "named" && info.tunnelMode !== "named" && namedConfigured ? (
								<div className="flex w-full flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/40 p-4 text-xs text-muted-foreground">
									<p>
										Named Tunnel is configured for <strong className="text-foreground">{info.namedTunnel?.publicUrl}</strong>{" "}
										(port {info.namedTunnel?.localPort}).
									</p>
									<div className="flex flex-wrap gap-2">
										<Button
											type="button"
											size="sm"
											onClick={() => void postWebShare({ action: "start", tunnelMode: "named", lowBandwidth })}
										>
											Connect Named Tunnel
										</Button>
										<Button type="button" variant="outline" size="sm" onClick={() => setShowNamedConfig(true)}>
											<Settings2Icon className="size-3.5" aria-hidden />
											Edit config
										</Button>
									</div>
								</div>
							) : (
								<div className="flex w-full flex-col gap-2.5 rounded-xl border border-border/80 bg-muted/40 p-4 text-xs text-muted-foreground">
									<p>
										HTTPS tunnel unavailable{info?.tunnelError ? ` (${info.tunnelError})` : ""}.
										{hasLan ? " Switch to Same Wi-Fi or click Refresh link to retry." : " Click Refresh link to retry."}
									</p>
									{activeTab === "named" && (
										<Button type="button" variant="outline" size="sm" onClick={() => setShowNamedConfig(true)} className="self-start">
											<Settings2Icon className="size-3.5" aria-hidden />
											Edit Named Tunnel config
										</Button>
									)}
								</div>
							)
						) : (
							<div className="flex flex-col items-center gap-3">
								{activeTab === "named" && (
									<div className="flex w-full items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
										<span>
											{info?.tunnelStatus === "starting" || info?.tunnelStatus === "reconnecting"
												? "Connecting Named Tunnel (HTTP/2)…"
												: passwordLoginActive
													? "Fixed Named Tunnel · Đăng nhập 1 lần (30 ngày)"
													: "Fixed Named Tunnel · HTTP/2 · Auto-reconnect"}
										</span>
										<div className="flex items-center gap-2">
											<button
												type="button"
												onClick={() => {
													setOpen(false);
													settingsDialog.open("general");
												}}
												className="inline-flex items-center gap-1 font-medium underline"
											>
												<KeyRoundIcon className="size-3" aria-hidden />
												Tài khoản
											</button>
											<button
												type="button"
												onClick={() => setShowNamedConfig(true)}
												className="inline-flex items-center gap-1 font-medium underline"
											>
												<Settings2Icon className="size-3" aria-hidden />
												Config
											</button>
										</div>
									</div>
								)}

								{qr && (
									<div className="rounded-xl border border-border bg-white p-3 shadow-xs">
										<svg
											role="img"
											aria-label="QR code to open ChronoHarness web app"
											viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`}
											className="size-40"
											shapeRendering="crispEdges"
										>
											<rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#ffffff" />
											<path d={qr.path} fill="#09090b" />
										</svg>
									</div>
								)}

								{activeTab === "lan" && addresses.length > 1 && (
									<label className="flex w-full items-center gap-2 text-xs text-muted-foreground">
										<span className="shrink-0">Network IP</span>
										<select
											aria-label="Network IP"
											value={selectedAddress}
											onChange={(e) => setSelectedAddress(e.target.value)}
											className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
										>
											{addresses.map((cand) => (
												<option key={cand.address} value={cand.address}>
													{cand.address} ({cand.interfaceName}){cand.recommended ? " · Recommended" : ""}
												</option>
											))}
										</select>
									</label>
								)}

								{activeUrl && (
									<div className="flex w-full items-center gap-1.5 rounded-lg border border-border/80 bg-muted/30 px-2.5 py-1.5">
										<code
											data-testid="web-share-url"
											className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
										>
											{activeUrl}
										</code>
										<Button
											type="button"
											variant="outline"
											size="xs"
											data-testid="web-share-copy"
											onClick={() => {
												void navigator.clipboard
													?.writeText(activeUrl)
													.then(() => {
														setCopied(true);
														setTimeout(() => setCopied(false), 1600);
													})
													.catch(() => {});
											}}
										>
											{copied ? (
												<>
													<CheckCircle2Icon className="size-3 text-emerald-500" aria-hidden />
													Copied
												</>
											) : (
												<>
													<CopyIcon className="size-3" aria-hidden />
													Copy
												</>
											)}
										</Button>
									</div>
								)}
								{activeTab === "named" && passwordLoginActive && namedDirectUrl && (
									<div className="flex w-full items-center justify-between gap-1.5 rounded-lg border border-border/80 bg-muted/20 px-2.5 py-1.5 text-[11px]">
										<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
											<SmartphoneIcon className="size-3.5 shrink-0" aria-hidden />
											<code className="truncate font-mono">{`${namedDirectUrl}/mobile`}</code>
										</span>
										<Button
											type="button"
											variant="outline"
											size="xs"
											onClick={() => {
												void navigator.clipboard
													?.writeText(`${namedDirectUrl}/mobile`)
													.then(() => {
														setCopiedTarget("mobile");
														setTimeout(() => setCopiedTarget(null), 1600);
													})
													.catch(() => {});
											}}
										>
											{copiedTarget === "mobile" ? (
												<>
													<CheckCircle2Icon className="size-3 text-emerald-500" aria-hidden />
													Copied
												</>
											) : (
												<>
													<CopyIcon className="size-3" aria-hidden />
													Mobile
												</>
											)}
										</Button>
									</div>
								)}
							</div>
						)}

						<div className="flex w-full items-center justify-between gap-2 text-[11px] text-muted-foreground">
							<span>
								{info?.lastClientAt ? "Browser connected" : "Waiting for browser…"}
								{expiryLabel ? ` · expires ${expiryLabel}` : ""}
							</span>
							<span>{info?.tunnelMode === "named" ? "Fixed bookmark link" : "Closes when host exits"}</span>
						</div>

						<p className="w-full text-[11px] leading-relaxed text-muted-foreground">
							{info?.tunnelMode === "named"
								? "Named Tunnel keeps the same bookmarkable URL across network drops and restarts. Click Refresh link only if you want to revoke the old link."
								: "On older Macs (2013), open in Firefox or Chrome. Closing this popup keeps sharing running."}
						</p>

						<div className="flex w-full items-center justify-between gap-2 pt-1">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={loading}
								data-testid="web-share-refresh"
								onClick={() =>
									void postWebShare({
										action: "refresh",
										tunnelMode: activeTab === "named" ? "named" : info?.tunnelMode ?? "quick",
										lowBandwidth,
									})
								}
							>
								<RefreshCwIcon className="size-3.5" aria-hidden />
								Refresh link
							</Button>
							{info?.active && (
								<Button
									type="button"
									variant="destructive"
									size="sm"
									disabled={loading}
									data-testid="web-share-stop"
									onClick={() => void stopSharing()}
								>
									<PowerIcon className="size-3.5" aria-hidden />
									Stop sharing
								</Button>
							)}
						</div>
					</div>
				)}
			</HostDialog>
		</>
	);
}
