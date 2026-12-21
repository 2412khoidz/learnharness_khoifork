"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2Icon, CopyIcon, LogOutIcon, ShieldCheckIcon, SmartphoneIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SettingsGroup, SettingsRow } from "./controls.tsx";

interface AuthAccountDto {
	id: string;
	name: string;
	emoji: string;
	hasPassword: boolean;
	updatedAt: number;
}

interface AuthSessionDto {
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

interface AuthSummaryResponse {
	enabled: boolean;
	active: boolean;
	accounts: AuthAccountDto[];
	sessions: AuthSessionDto[];
	publicUrl?: string | null;
	remoteClient?: boolean;
	error?: string;
}

function formatDateTime(ts: number): string {
	try {
		return new Date(ts).toLocaleString([], {
			day: "2-digit",
			month: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		});
	} catch {
		return "";
	}
}

export function WebShareAuthSettings() {
	const [data, setData] = useState<AuthSummaryResponse | null>(null);
	const [hiddenRemote, setHiddenRemote] = useState(false);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [drafts, setDrafts] = useState<Record<string, { name: string; emoji: string; password: string; revokeOld: boolean }>>({});

	const hydrateDrafts = useCallback((summary: AuthSummaryResponse) => {
		const accounts = Array.isArray(summary.accounts) ? summary.accounts : [];
		setDrafts((prev) => {
			const next: typeof prev = {};
			for (const acc of accounts) {
				next[acc.id] = {
					name: acc.name,
					emoji: acc.emoji,
					password: prev[acc.id]?.password ?? "",
					revokeOld: prev[acc.id]?.revokeOld ?? false,
				};
			}
			return next;
		});
	}, []);

	const loadSummary = useCallback(async () => {
		try {
			const res = await fetch("/api/web-share/auth", { cache: "no-store" });
			if (res.status === 403) {
				setHiddenRemote(true);
				return;
			}
			if (!res.ok) return;
			const json = (await res.json()) as Partial<AuthSummaryResponse>;
			if (json?.remoteClient) {
				setHiddenRemote(true);
				return;
			}
			if (!json || !Array.isArray(json.accounts) || !Array.isArray(json.sessions)) {
				return;
			}
			const normalized = json as AuthSummaryResponse;
			setData(normalized);
			hydrateDrafts(normalized);
		} catch {
			// Ignore during standalone SSR/tests without live server.
		}
	}, [hydrateDrafts]);

	useEffect(() => {
		void loadSummary();
	}, [loadSummary]);

	const postAction = useCallback(
		async (body: Record<string, unknown>, successMessage: string, clearPasswordForId?: string) => {
			setBusy(true);
			setNotice(null);
			setError(null);
			try {
				const res = await fetch("/api/web-share/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				const json = (await res.json().catch(() => ({}))) as AuthSummaryResponse;
				if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
				setData(json);
				if (clearPasswordForId) {
					setDrafts((prev) => ({
						...prev,
						[clearPasswordForId]: {
							name: json.accounts.find((a) => a.id === clearPasswordForId)?.name ?? prev[clearPasswordForId]?.name ?? "",
							emoji: json.accounts.find((a) => a.id === clearPasswordForId)?.emoji ?? prev[clearPasswordForId]?.emoji ?? "",
							password: "",
							revokeOld: false,
						},
					}));
				} else {
					hydrateDrafts(json);
				}
				setNotice(successMessage);
			} catch (err) {
				setError(err instanceof Error ? err.message : "Không lưu được cài đặt đăng nhập");
			} finally {
				setBusy(false);
			}
		},
		[hydrateDrafts],
	);

	const copyUrl = (key: string, url: string) => {
		void navigator.clipboard
			?.writeText(url)
			.then(() => {
				setCopiedKey(key);
				setTimeout(() => setCopiedKey(null), 1600);
			})
			.catch(() => {});
	};

	if (hiddenRemote || !data) return null;

	const publicUrl = data.publicUrl?.replace(/\/+$/, "") ?? null;

	return (
		<SettingsGroup label="Remote Login & Devices" testid="group-web-share-auth">
			<SettingsRow
				label="Đăng nhập từ xa bằng tài khoản & mật khẩu"
				hint="Cho phép mở trực tiếp tên miền Named Tunnel (ví dụ study.khoivahaanh.dev và /mobile), đăng nhập 1 lần và duy trì phiên bền vững qua mọi lần khởi động lại."
				testid="row-web-share-auth-enabled"
			>
				<Button
					type="button"
					size="xs"
					variant={data.enabled ? "default" : "outline"}
					disabled={busy}
					data-testid="web-share-auth-toggle"
					onClick={() =>
						void postAction(
							{ action: "set-enabled", enabled: !data.enabled },
							!data.enabled ? "Đã bật đăng nhập từ xa." : "Đã tắt đăng nhập bằng mật khẩu (chỉ dùng link QR).",
						)
					}
				>
					<ShieldCheckIcon className="size-3.5" aria-hidden />
					{data.enabled ? (data.active ? "Đang bật" : "Đã bật (chưa có MK)") : "Đang tắt"}
				</Button>
			</SettingsRow>

			{publicUrl && (
				<div className="mx-3 mb-3 flex flex-col gap-1.5 rounded-lg border border-border/80 bg-muted/25 p-2.5 text-xs">
					<div className="flex items-center justify-between gap-2">
						<span className="text-muted-foreground">Web đầy đủ (Mac / Laptop):</span>
						<div className="flex items-center gap-1.5">
							<code className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">{publicUrl}</code>
							<Button type="button" size="xs" variant="outline" onClick={() => copyUrl("web", publicUrl)}>
								{copiedKey === "web" ? <CheckCircle2Icon className="size-3 text-emerald-500" /> : <CopyIcon className="size-3" />}
							</Button>
						</div>
					</div>
					<div className="flex items-center justify-between gap-2">
						<span className="inline-flex items-center gap-1 text-muted-foreground">
							<SmartphoneIcon className="size-3" aria-hidden />
							Mobile Companion (Điện thoại):
						</span>
						<div className="flex items-center gap-1.5">
							<code className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">{`${publicUrl}/mobile`}</code>
							<Button type="button" size="xs" variant="outline" onClick={() => copyUrl("mobile", `${publicUrl}/mobile`)}>
								{copiedKey === "mobile" ? <CheckCircle2Icon className="size-3 text-emerald-500" /> : <CopyIcon className="size-3" />}
							</Button>
						</div>
					</div>
				</div>
			)}

			<div className="mx-3 mb-3 grid gap-2.5 sm:grid-cols-2">
				{data.accounts.map((acc) => {
					const draft = drafts[acc.id] ?? { name: acc.name, emoji: acc.emoji, password: "", revokeOld: false };
					return (
						<form
							key={acc.id}
							data-testid={`web-auth-account-${acc.id}`}
							onSubmit={(e) => {
								e.preventDefault();
								void postAction(
									{
										action: "update-account",
										accountId: acc.id,
										name: draft.name,
										emoji: draft.emoji,
										...(draft.password ? { password: draft.password } : {}),
										revokeSessions: draft.revokeOld,
									},
									`Đã lưu tài khoản ${draft.emoji} ${draft.name}.`,
									acc.id,
								);
							}}
							className="flex flex-col gap-2 rounded-xl border border-border bg-background/60 p-3 text-xs"
						>
							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-foreground">
									{acc.emoji} {acc.name}
								</span>
								<span
									className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
										acc.hasPassword
											? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
											: "bg-muted text-muted-foreground"
									}`}
								>
									{acc.hasPassword ? "Đã đặt mật khẩu" : "Chưa đặt MK"}
								</span>
							</div>

							<div className="flex gap-1.5">
								<input
									type="text"
									aria-label={`Emoji ${acc.id}`}
									value={draft.emoji}
									onChange={(e) =>
										setDrafts((prev) => ({
											...prev,
											[acc.id]: { ...draft, emoji: e.target.value },
										}))
									}
									className="h-8 w-12 rounded-md border border-border bg-background px-1.5 text-center text-sm outline-none focus:border-primary"
								/>
								<input
									type="text"
									aria-label={`Tên tài khoản ${acc.id}`}
									value={draft.name}
									onChange={(e) =>
										setDrafts((prev) => ({
											...prev,
											[acc.id]: { ...draft, name: e.target.value },
										}))
									}
									placeholder="Tên hiển thị"
									className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary"
								/>
							</div>

							<input
								type="password"
								aria-label={`Mật khẩu ${acc.id}`}
								value={draft.password}
								onChange={(e) =>
									setDrafts((prev) => ({
										...prev,
										[acc.id]: { ...draft, password: e.target.value },
									}))
								}
								placeholder={acc.hasPassword ? "Đổi mật khẩu mới (để trống nếu giữ nguyên)" : "Đặt mật khẩu (tối thiểu 4 ký tự)"}
								className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary"
							/>

							{acc.hasPassword && draft.password.length > 0 && (
								<label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
									<input
										type="checkbox"
										checked={draft.revokeOld}
										onChange={(e) =>
											setDrafts((prev) => ({
												...prev,
												[acc.id]: { ...draft, revokeOld: e.target.checked },
											}))
										}
									/>
									<span>Đăng xuất các thiết bị cũ của tài khoản này</span>
								</label>
							)}

							<div className="flex items-center justify-between gap-2 pt-0.5">
								<Button type="submit" size="xs" disabled={busy}>
									Lưu tài khoản
								</Button>
								{acc.hasPassword && (
									<button
										type="button"
										disabled={busy}
										onClick={() =>
											void postAction(
												{ action: "update-account", accountId: acc.id, clearPassword: true },
												`Đã xoá mật khẩu của ${acc.name} và thu hồi phiên đăng nhập.`,
												acc.id,
											)
										}
										className="text-[11px] text-destructive underline hover:opacity-80"
									>
										Xoá MK
									</button>
								)}
							</div>
						</form>
					);
				})}
			</div>

			<div className="mx-3 mb-2 flex flex-col gap-2 rounded-xl border border-border/80 bg-muted/15 p-3 text-xs">
				<div className="flex items-center justify-between gap-2">
					<span className="font-medium text-foreground">
						Thiết bị đã đăng nhập ({data.sessions.length})
					</span>
					{data.sessions.length > 0 && (
						<Button
							type="button"
							size="xs"
							variant="outline"
							disabled={busy}
							data-testid="web-auth-revoke-all"
							onClick={() =>
								void postAction({ action: "revoke-all-sessions" }, "Đã thu hồi tất cả thiết bị đăng nhập từ xa.")
							}
						>
							<LogOutIcon className="size-3" aria-hidden />
							Thu hồi tất cả
						</Button>
					)}
				</div>

				{data.sessions.length === 0 ? (
					<p className="text-[11px] text-muted-foreground">
						Chưa có thiết bị nào đăng nhập bằng mật khẩu. Sau khi đặt mật khẩu cho Mây hoặc Nắng, mở tên miền Named Tunnel để đăng nhập một lần.
					</p>
				) : (
					<div className="flex flex-col gap-1.5">
						{data.sessions.map((s) => (
							<div
								key={s.id}
								data-testid={`web-auth-session-${s.id}`}
								className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-2"
							>
								<div className="min-w-0">
									<div className="truncate font-medium text-foreground">
										{s.accountEmoji} {s.accountName} · {s.deviceLabel}
									</div>
									<div className="text-[10px] text-muted-foreground">
										Hoạt động: {formatDateTime(s.lastSeenAt)} · Hết hạn: {formatDateTime(s.expiresAt)}
										{s.rememberDevice ? " · 30 ngày" : " · Phiên ngắn"}
									</div>
								</div>
								<Button
									type="button"
									size="xs"
									variant="ghost"
									disabled={busy}
									onClick={() =>
										void postAction(
											{ action: "revoke-session", sessionId: s.id },
											`Đã thu hồi thiết bị ${s.deviceLabel}.`,
										)
									}
									className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
								>
									<Trash2Icon className="size-3" aria-hidden />
									Thu hồi
								</Button>
							</div>
						))}
					</div>
				)}
			</div>

			{notice && (
				<p role="status" className="mx-3 mb-2 text-xs text-emerald-600 dark:text-emerald-400">
					{notice}
				</p>
			)}
			{error && (
				<p role="alert" className="mx-3 mb-2 text-xs text-destructive">
					{error}
				</p>
			)}
		</SettingsGroup>
	);
}
