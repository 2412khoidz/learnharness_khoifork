"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLinkIcon, HistoryIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChatListItem } from "@/src/core";

function formatShortTime(iso: string): string {
	const ms = Date.now() - new Date(iso).getTime();
	if (!Number.isFinite(ms)) return "";
	if (ms < 60_000) return "vừa xong";
	const min = Math.floor(ms / 60_000);
	if (min < 60) return `${min} phút trước`;
	const h = Math.floor(min / 60);
	if (h < 24) return `${h} giờ trước`;
	const d = Math.floor(h / 24);
	if (d < 7) return `${d} ngày trước`;
	const date = new Date(iso);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function useOralExamHistory() {
	const [items, setItems] = useState<ChatListItem[]>([]);
	const [loading, setLoading] = useState(true);

	const reload = async (signal?: AbortSignal) => {
		try {
			const res = await fetch("/api/chats", { cache: "no-store", signal });
			const data = (await res.json().catch(() => null)) as { chats?: ChatListItem[] } | null;
			if (!signal?.aborted) {
				setItems((data?.chats ?? []).filter((c) => c.oralExam && !c.archived));
			}
		} catch {
			// Ignore transient fetch failures
		} finally {
			if (!signal?.aborted) setLoading(false);
		}
	};

	useEffect(() => {
		const abort = new AbortController();
		void reload(abort.signal);
		return () => abort.abort();
	}, []);

	async function remove(id: string) {
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(id)}`, { method: "DELETE" });
			if (res.ok) {
				setItems((prev) => prev.filter((item) => item.id !== id));
			}
		} catch {
			// Ignore
		}
	}

	return { items, loading, reload, remove };
}

export function OralExamHistoryList({
	items,
	loading,
	onDelete,
	onClose,
}: {
	items: ChatListItem[];
	loading: boolean;
	onDelete: (id: string) => Promise<void>;
	onClose: () => void;
}) {
	const [deletingId, setDeletingId] = useState<string | null>(null);

	return (
		<div lang="vi" className="rounded-xl border bg-card p-4 space-y-3">
			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 text-sm font-semibold">
					<HistoryIcon className="size-4 text-primary" />
					Lịch sử thi nói & vấn đáp ({items.length})
				</div>
				<Button type="button" size="xs" variant="ghost" onClick={onClose}>
					Đóng
				</Button>
			</div>
			<p className="text-xs text-muted-foreground">
				Toàn bộ bản chép và phiếu chấm điểm các lần thi nói / vấn đáp được gom gọn tại đây thay vì hiện trong danh sách phiên học chính.
			</p>
			{loading ? (
				<p className="text-xs text-muted-foreground">Đang tải lịch sử…</p>
			) : items.length === 0 ? (
				<p className="text-xs text-muted-foreground">Chưa có bài thi nói hoặc buổi vấn đáp nào được lưu.</p>
			) : (
				<div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
					{items.map((item) => (
						<div
							key={item.id}
							className="flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2 text-sm"
						>
							<Link
								href={`/chat/${item.id}`}
								className="min-w-0 flex-1 hover:underline underline-offset-4"
							>
								<div className="truncate font-medium">{item.title}</div>
								<div className="text-xs text-muted-foreground">{formatShortTime(item.updatedAt)}</div>
							</Link>
							<div className="flex shrink-0 items-center gap-1">
								<Button asChild type="button" size="xs" variant="ghost">
									<Link href={`/chat/${item.id}`}>
										<ExternalLinkIcon className="size-3.5" /> Xem
									</Link>
								</Button>
								<Button
									type="button"
									size="icon-xs"
									variant="ghost"
									disabled={deletingId === item.id}
									aria-label={`Xóa ${item.title}`}
									onClick={async () => {
										setDeletingId(item.id);
										await onDelete(item.id);
										setDeletingId(null);
									}}
								>
									<Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
								</Button>
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
