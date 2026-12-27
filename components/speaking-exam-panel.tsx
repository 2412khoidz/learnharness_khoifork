"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
	BookmarkPlusIcon,
	CheckCircle2Icon,
	EyeIcon,
	EyeOffIcon,
	GraduationCapIcon,
	HistoryIcon,
	MicIcon,
	MicOffIcon,
	PhoneOffIcon,
	RotateCcwIcon,
	ShuffleIcon,
	SkipForwardIcon,
	UploadIcon,
	Volume2Icon,
} from "lucide-react";
import { useModelCatalog } from "@/components/model-catalog";
import { useSettingsDialog } from "@/components/settings/settings-dialog-context";
import { TopBar } from "@/components/top-bar";
import { Button } from "@/components/ui/button";
import {
	ORAL_EXAM_DEFAULT_EXAMINER,
	resolveSlot,
	type SpeakingCoachScope,
	type SpeakingDeck,
	type SpeakingEngineMode,
	type SpeakingSpeed,
	type SpeakingTestCard,
} from "@/src/core";
import { OralExamHistoryList, useOralExamHistory } from "./oral-exam-history-list";
import { SpeakingCoachPanel } from "./speaking-coach-panel";
import type { SpeakingCoachConfig } from "./speaking-coach-session";
import { SpeakingExamSession, type SpeakingExamView } from "./speaking-exam-session";

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function scoreTone(total10: number): string {
	if (total10 >= 8) return "border-success/40 bg-success/10 text-success";
	if (total10 >= 6) return "border-warning/40 bg-warning/10 text-warning";
	return "border-border bg-muted/60 text-muted-foreground";
}

export function SpeakingExamPanel({ onSwitchTab }: { onSwitchTab?: () => void }) {
	const [decks, setDecks] = useState<SpeakingDeck[]>([]);
	const [deckId, setDeckId] = useState("");
	const [testId, setTestId] = useState("");
	const [studyMode, setStudyMode] = useState<"coach" | "mock">("coach");
	const [coachScope, setCoachScope] = useState<SpeakingCoachScope>("part2-guided");
	const [coachConfig, setCoachConfig] = useState<SpeakingCoachConfig | null>(null);
	const [showHistory, setShowHistory] = useState(false);
	const [savedMockCards, setSavedMockCards] = useState<string[]>([]);
	const { items: historyItems, loading: historyLoading, reload: reloadHistory, remove: removeHistoryItem } = useOralExamHistory();
	const [engine, setEngine] = useState<SpeakingEngineMode>("gemini-live");
	const [speed, setSpeed] = useState<SpeakingSpeed>("slow");
	const [showSubtitles, setShowSubtitles] = useState(false);
	const [examinerChoice, setExaminerChoice] = useState("");
	const [loading, setLoading] = useState(true);
	const [importing, setImporting] = useState(false);
	const [error, setError] = useState<string>();
	const [view, setView] = useState<SpeakingExamView>();
	const sessionRef = useRef<SpeakingExamSession | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const { catalog } = useModelCatalog();
	const { open } = useSettingsDialog();

	const activeDeck = decks.find((d) => d.id === deckId) ?? decks[0];
	const activeTest: SpeakingTestCard | undefined =
		activeDeck?.tests.find((t) => t.id === testId) ?? activeDeck?.tests[0];

	const defaultExaminer = resolveSlot(catalog?.slots.strong ?? undefined) ?? ORAL_EXAM_DEFAULT_EXAMINER;
	const selectableExaminers =
		catalog?.models.filter(
			(model) =>
				(model.provider === "chatgpt" || model.provider === "google") &&
				model.input.includes("text") &&
				!/-tts\b|-live\b|-image\b|transcribe/i.test(model.id) &&
				catalog.providers.some(
					(provider) =>
						provider.id === model.provider &&
						provider.keyPresent &&
						!catalog.pausedProviders?.includes(provider.id),
				),
		) ?? [];
	const modelKey = (m: { provider: string; id: string }) => `${m.provider}:${m.id}`;
	const chosenExaminer = selectableExaminers.find((m) => modelKey(m) === examinerChoice);
	const defaultExaminerName =
		catalog?.models.find((m) => modelKey(m) === modelKey(defaultExaminer))?.name ?? defaultExaminer.id;

	useEffect(() => {
		const abort = new AbortController();
		void fetch("/api/oral-exam/decks", { cache: "no-store", signal: abort.signal })
			.then((res) => res.json())
			.then((data: { decks?: SpeakingDeck[] }) => {
				const list = data.decks ?? [];
				setDecks(list);
				if (list[0]) {
					setDeckId(list[0].id);
					if (list[0].tests[0]) setTestId(list[0].tests[0].id);
				}
			})
			.catch(() => {
				if (!abort.signal.aborted) setError("Không tải được danh sách bộ đề nói.");
			})
			.finally(() => {
				if (!abort.signal.aborted) setLoading(false);
			});
		return () => {
			abort.abort();
			sessionRef.current?.dispose();
		};
	}, []);

	function startTest(chosen?: SpeakingTestCard) {
		const deck = activeDeck;
		const test = chosen ?? activeTest;
		if (!deck || !test || sessionRef.current) return;
		setError(undefined);
		setTestId(test.id);
		const session = new SpeakingExamSession(
			{
				deckId: deck.id,
				deckTitle: deck.title,
				test,
				rubric: deck.rubric,
				language: deck.language,
				engine,
				speed,
				showSubtitles,
				examinerModel: chosenExaminer
					? { provider: chosenExaminer.provider, id: chosenExaminer.id }
					: ORAL_EXAM_DEFAULT_EXAMINER,
			},
			(next) => {
				setView(next);
				if (next.updatedDeck) {
					setDecks((prev) => prev.map((d) => (d.id === next.updatedDeck!.id ? next.updatedDeck! : d)));
				}
			},
		);
		sessionRef.current = session;
		void session.start();
	}

	function startCoach(chosen?: SpeakingTestCard) {
		const deck = activeDeck;
		const test = chosen ?? activeTest;
		if (!deck || !test) return;
		setError(undefined);
		setTestId(test.id);
		setCoachConfig({
			deckId: deck.id,
			deckTitle: deck.title,
			test,
			rubric: deck.rubric,
			language: deck.language,
			speed,
			scope: coachScope,
			examinerModel: chosenExaminer
				? { provider: chosenExaminer.provider, id: chosenExaminer.id }
				: ORAL_EXAM_DEFAULT_EXAMINER,
		});
	}

	function startSelected(chosen?: SpeakingTestCard) {
		if (studyMode === "coach") startCoach(chosen);
		else startTest(chosen);
	}

	function pickRandomAndStart() {
		if (!activeDeck?.tests.length) return;
		// Prefer unattempted or lower-scored tests slightly, otherwise pure uniform random
		const unattempted = activeDeck.tests.filter((t) => !activeDeck.progress[t.id]);
		const pool = unattempted.length ? unattempted : activeDeck.tests;
		const picked = pool[Math.floor(Math.random() * pool.length)]!;
		setTestId(picked.id);
		startSelected(picked);
	}

	async function saveMockCorrectionFlashcard(key: string, test: SpeakingTestCard, said: string, better: string, reason: string) {
		if (savedMockCards.includes(key)) return;
		try {
			const res = await fetch("/api/oral-exam/speaking-flashcard", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deckName: `Speaking · ${activeDeck?.title ?? "Practice"}`,
					name: `${test.code} · Sửa câu`,
					question: `Sửa câu nói này tự nhiên hơn: "${said}"`,
					answer: `${better}${reason ? `\n(${reason})` : ""}`,
				}),
			});
			if (res.ok) setSavedMockCards((prev) => [...prev, key]);
		} catch {}
	}

	function resetToPicker() {
		sessionRef.current?.dispose();
		sessionRef.current = null;
		setCoachConfig(null);
		setView(undefined);
		void reloadHistory();
	}

	async function handleImportDeck(file: File | undefined) {
		if (!file) return;
		setImporting(true);
		setError(undefined);
		try {
			const form = new FormData();
			form.set("file", file);
			const res = await fetch("/api/oral-exam/decks", { method: "POST", body: form });
			const data = (await res.json().catch(() => null)) as { deck?: SpeakingDeck; error?: string } | null;
			if (!res.ok || !data?.deck) throw new Error(data?.error || "Không nhập được bộ đề.");
			setDecks((prev) => [data.deck!, ...prev.filter((d) => d.id !== data.deck!.id)]);
			setDeckId(data.deck.id);
			if (data.deck.tests[0]) setTestId(data.deck.tests[0].id);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Không nhập được bộ đề.");
		} finally {
			setImporting(false);
			if (fileInputRef.current) fileInputRef.current.value = "";
		}
	}

	if (coachConfig) {
		return (
			<SpeakingCoachPanel
				config={coachConfig}
				onExit={() => setCoachConfig(null)}
				onStartMockTest={() => {
					const targetTest = coachConfig.test;
					setCoachConfig(null);
					setStudyMode("mock");
					setTimeout(() => startTest(targetTest), 0);
				}}
			/>
		);
	}

	if (!view) {
		const completedCount = activeDeck
			? activeDeck.tests.filter((t) => (activeDeck.progress[t.id]?.bestTotal10 ?? 0) >= 8).length
			: 0;
		const attemptedCount = activeDeck
			? activeDeck.tests.filter((t) => (activeDeck.progress[t.id]?.attempts ?? 0) > 0).length
			: 0;

		return (
			<section lang="vi" className="flex h-full min-h-0 flex-col">
				<TopBar>
					<div className="flex min-w-0 flex-1 items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<span className="text-sm font-semibold">Thi nói & Luyện nói theo đề</span>
							{onSwitchTab && (
								<Button type="button" size="sm" variant="ghost" onClick={onSwitchTab}>
									Ôn vấn đáp tự do
								</Button>
							)}
						</div>
						<Button
							type="button"
							size="sm"
							variant={showHistory ? "secondary" : "ghost"}
							onClick={() => {
								setShowHistory((v) => !v);
								void reloadHistory();
							}}
						>
							<HistoryIcon className="size-3.5" /> Lịch sử thi ({historyItems.length})
						</Button>
					</div>
				</TopBar>
				<div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
					<div className="mx-auto w-full max-w-3xl space-y-5">
						{showHistory && (
							<OralExamHistoryList
								items={historyItems}
								loading={historyLoading}
								onDelete={removeHistoryItem}
								onClose={() => setShowHistory(false)}
							/>
						)}
						<div className="flex flex-wrap items-start justify-between gap-3">
							<div>
								<h1 className="text-2xl font-semibold tracking-tight">Luyện thi nói (Speaking Test)</h1>
								<p className="mt-1 text-sm text-muted-foreground">
									Mô phỏng đủ 3 phần: Part 1 cá nhân → Part 2 chuẩn bị 60s + nói 1–2 phút (không bị ngắt lời) → Part 3 câu hỏi giảng viên → Chấm thang 10 quy về 2 điểm.
								</p>
							</div>
							<div className="flex items-center gap-2">
								<input
									ref={fileInputRef}
									type="file"
									accept=".pdf,.txt,.md,.json"
									className="hidden"
									onChange={(e) => void handleImportDeck(e.target.files?.[0])}
								/>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={importing}
									onClick={() => fileInputRef.current?.click()}
								>
									<UploadIcon className="size-3.5" />
									{importing ? "Đang nhập…" : "Nhập bộ đề PDF/JSON"}
								</Button>
							</div>
						</div>

						{loading ? (
							<p className="text-sm text-muted-foreground">Đang tải bộ đề…</p>
						) : !activeDeck ? (
							<p className="text-sm text-muted-foreground">Chưa có bộ đề nào. Hãy nhập tệp PDF/TXT/JSON.</p>
						) : (
							<>
								<div className="rounded-xl border bg-card p-4 space-y-3">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
											<select
												aria-label="Chọn bộ đề nói"
												value={activeDeck.id}
												onChange={(e) => {
													const next = decks.find((d) => d.id === e.target.value);
													setDeckId(e.target.value);
													if (next?.tests[0]) setTestId(next.tests[0].id);
												}}
												className="h-9 min-w-52 flex-1 rounded-md border border-input bg-background px-3 text-sm font-medium"
											>
												{decks.map((d) => (
													<option key={d.id} value={d.id}>
														{d.title} ({d.tests.length} đề)
													</option>
												))}
											</select>
											<span className="text-xs text-muted-foreground">
												Đã luyện {attemptedCount}/{activeDeck.tests.length} · Đạt ≥8đ: {completedCount}/{activeDeck.tests.length}
											</span>
										</div>
										<Button type="button" size="sm" variant="outline" onClick={pickRandomAndStart}>
											<ShuffleIcon className="size-3.5" /> Bốc đề ngẫu nhiên
										</Button>
									</div>
									{activeDeck.description && (
										<p className="text-xs text-muted-foreground">{activeDeck.description}</p>
									)}

									<div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
										{activeDeck.tests.map((t) => {
											const prog = activeDeck.progress[t.id];
											const selected = t.id === activeTest?.id;
											return (
												<button
													key={t.id}
													type="button"
													onClick={() => setTestId(t.id)}
													className={`flex flex-col rounded-lg border p-3 text-left transition-colors ${
														selected
															? "border-primary bg-primary/5"
															: "border-border bg-background hover:bg-accent/50"
													}`}
												>
													<div className="flex items-center justify-between gap-2">
														<span className="font-mono text-xs font-semibold text-muted-foreground">{t.code}</span>
														{prog ? (
															<span className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium ${scoreTone(prog.bestTotal10)}`}>
																{prog.bestTotal10}/10
															</span>
														) : (
															<span className="text-[11px] text-muted-foreground">Chưa thi</span>
														)}
													</div>
													<div className="mt-1 line-clamp-2 text-sm font-medium leading-snug">{t.title}</div>
													{t.unit && <div className="mt-1 text-xs text-muted-foreground">{t.unit}</div>}
												</button>
											);
										})}
									</div>
								</div>

								<div className="rounded-xl border bg-card p-4 space-y-3">
									<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
										<button
											type="button"
											onClick={() => setStudyMode("coach")}
											className={`rounded-lg border p-3 text-left transition-colors ${
												studyMode === "coach" ? "border-primary bg-primary/5" : "border-border bg-background hover:bg-accent/50"
											}`}
										>
											<div className="flex items-center gap-1.5 text-sm font-semibold">
												<GraduationCapIcon className="size-4 text-primary" /> Luyện tập cùng gia sư (Dạy & Sửa từng câu)
											</div>
											<p className="mt-1 text-xs text-muted-foreground">
												Học khung bài + từ vựng kèm IPA, tách nhỏ từng ý Part 2, sửa phát âm ngay từ ghi âm, hoặc gọi Gia sư Live song ngữ.
											</p>
										</button>
										<button
											type="button"
											onClick={() => setStudyMode("mock")}
											className={`rounded-lg border p-3 text-left transition-colors ${
												studyMode === "mock" ? "border-primary bg-primary/5" : "border-border bg-background hover:bg-accent/50"
											}`}
										>
											<div className="flex items-center gap-1.5 text-sm font-semibold">
												<MicIcon className="size-4 text-primary" /> Thi thử chuẩn (Mock Test 3 phần)
											</div>
											<p className="mt-1 text-xs text-muted-foreground">
												Phòng thi thật Part 1 → Part 2 (60s chuẩn bị + 1–2p nói) → Part 3, kết thúc mới chấm điểm thang 10 quy về 2.
											</p>
										</button>
									</div>

									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
										{studyMode === "coach" ? (
											<div className="space-y-1">
												<label htmlFor="sp-scope" className="text-xs font-medium text-muted-foreground">Phạm vi luyện tập</label>
												<select
													id="sp-scope"
													value={coachScope}
													onChange={(e) => setCoachScope(e.target.value as SpeakingCoachScope)}
													className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
												>
													<option value="part2-guided">Part 2 tách 4 ý nhỏ → ghép bài 1–2p (Khuyên dùng)</option>
													<option value="all">Luyện đủ 3 phần (Part 1 + Part 2 từng ý + Part 3)</option>
													<option value="part1">Chỉ luyện Part 1 (3 câu cá nhân)</option>
													<option value="part2-full">Chỉ luyện Part 2 trọn bài (1–2 phút)</option>
													<option value="part3">Chỉ luyện Part 3 (3 câu hỏi phụ)</option>
												</select>
											</div>
										) : (
											<div className="space-y-1">
												<label htmlFor="sp-engine" className="text-xs font-medium text-muted-foreground">Chế độ giọng nói</label>
												<select
													id="sp-engine"
													value={engine}
													onChange={(e) => setEngine(e.target.value === "quota-saver" ? "quota-saver" : "gemini-live")}
													className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
												>
													<option value="gemini-live">Gemini 4 Live (Thi thử chuẩn)</option>
													<option value="quota-saver">Tiết kiệm quota (STT + Giọng máy)</option>
												</select>
											</div>
										)}
										<div className="space-y-1">
											<label htmlFor="sp-speed" className="text-xs font-medium text-muted-foreground">Tốc độ nói mẫu / giám khảo</label>
											<select
												id="sp-speed"
												value={speed}
												onChange={(e) => setSpeed(e.target.value === "normal" ? "normal" : "slow")}
												className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
											>
												<option value="slow">Chậm rõ (phù hợp A2)</option>
												<option value="normal">Tốc độ tự nhiên</option>
											</select>
										</div>
										<div className="space-y-1">
											<label htmlFor="sp-model" className="text-xs font-medium text-muted-foreground">Model gia sư & chấm điểm</label>
											<select
												id="sp-model"
												value={examinerChoice}
												onChange={(e) => setExaminerChoice(e.target.value)}
												className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
											>
												<option value="">Mặc định (Gemini Audio-native) · {defaultExaminerName}</option>
												{selectableExaminers.map((m) => (
													<option key={modelKey(m)} value={modelKey(m)}>
														{m.provider === "chatgpt" ? "ChatGPT OAuth" : "Google"} · {m.name}
													</option>
												))}
											</select>
										</div>
										{studyMode === "mock" && (
											<div className="flex items-end">
												<label className="flex h-9 cursor-pointer items-center gap-2 text-sm">
													<input
														type="checkbox"
														checked={showSubtitles}
														onChange={(e) => setShowSubtitles(e.target.checked)}
													/>
													Hiện chữ câu hỏi giám khảo ngay (tắt = giống phòng thi)
												</label>
											</div>
										)}
									</div>
								</div>

								{error && <p role="alert" className="text-sm text-destructive">{error}</p>}

								<div className="flex flex-wrap items-center justify-between gap-3">
									<div className="text-xs text-muted-foreground">
										Mẹo: trên điện thoại vào Mobile Companion → tab <strong>Giọng nói</strong> → chọn <strong>Luyện cùng gia sư</strong> hoặc <strong>Thi thử</strong> bằng mic điện thoại.
										<button type="button" className="ml-1 underline underline-offset-4 hover:text-foreground" onClick={() => open("keys", "GEMINI_API_KEY")}>
											Cài đặt Google Key
										</button>
									</div>
									<div className="flex items-center gap-2">
										<Button type="button" variant="outline" disabled={!activeTest} onClick={() => (studyMode === "coach" ? startTest(activeTest) : startCoach(activeTest))}>
											{studyMode === "coach" ? "Thi thử luôn" : "Luyện trước"}
										</Button>
										<Button type="button" disabled={!activeTest} onClick={() => startSelected(activeTest)}>
											{studyMode === "coach" ? <GraduationCapIcon className="size-4" /> : <MicIcon className="size-4" />}
											{studyMode === "coach" ? `Luyện ${activeTest?.code}` : `Thi thử ${activeTest?.code}`}
										</Button>
									</div>
								</div>
							</>
						)}
					</div>
				</div>
			</section>
		);
	}

	const { test, rubric } = view.config;
	const isPart2 = view.currentPart === 2;
	const isDone = view.stage === "done";
	const isError = view.stage === "error";
	const part2ClockTone =
		view.speakElapsedSec >= test.part2MaxSpeakSeconds
			? "text-warning"
			: view.speakElapsedSec >= test.part2MinSpeakSeconds
				? "text-success"
				: "text-foreground";

	return (
		<section lang="vi" className="flex h-full min-h-0 flex-col">
			<TopBar>
				<div className="flex min-w-0 flex-1 items-center justify-between gap-2">
					<h1 className="truncate text-base font-semibold">
						{test.code}: {test.title}
					</h1>
					<div className="flex items-center gap-1.5 font-mono text-xs">
						{[1, 2, 3].map((p) => (
							<span
								key={p}
								className={`rounded-md border px-2 py-0.5 ${
									view.currentPart === p && !isDone
										? "border-primary bg-primary/10 font-semibold text-primary"
										: view.currentPart > p || isDone
											? "border-success/30 bg-success/10 text-success"
											: "border-border text-muted-foreground"
								}`}
							>
								Part {p}
							</span>
						))}
					</div>
				</div>
			</TopBar>

			<div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
				<div className="mx-auto w-full max-w-3xl space-y-4">
					{view.notice && (
						<p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
							{view.notice}
						</p>
					)}

					{!isDone && !isError && (
						<>
							<div className="flex flex-wrap items-center justify-between gap-2 text-sm">
								<span className="font-medium">{view.stepLabel}</span>
								<span className="text-xs text-muted-foreground">
									Bước {view.stepIndex + 1}/{view.totalSteps} · {view.config.engine === "gemini-live" ? "Gemini 4 Live" : "Tiết kiệm quota"}
								</span>
							</div>

							{/* Candidate Card shown during Part 2 Prep and Part 2 Speaking */}
							{isPart2 && (
								<div className="rounded-xl border bg-card p-4 space-y-3">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
											Candidate Card · Part 2
										</span>
										{view.stage === "prep" ? (
											<span className="font-mono text-lg font-semibold text-primary">
												Chuẩn bị: {formatClock(view.prepRemainingSec)}
											</span>
										) : (
											<span className={`font-mono text-lg font-semibold ${part2ClockTone}`}>
												{formatClock(view.speakElapsedSec)} / {formatClock(test.part2MaxSpeakSeconds)}
											</span>
										)}
									</div>
									<p className="text-base font-medium">{test.part2Prompt}</p>
									<p className="text-xs text-muted-foreground">
										Speak for about 1–2 minutes. Include the following points:
									</p>
									<ol className="list-decimal space-y-1 pl-5 text-sm">
										{test.part2Bullets.map((b, i) => (
											<li key={i}>{b}</li>
										))}
									</ol>
									<div className="space-y-1 pt-1">
										<label htmlFor="sp-notes" className="text-xs font-medium text-muted-foreground">
											Ghi chú từ khóa ngắn (short notes — giữ hiển thị khi bạn nói):
										</label>
										<textarea
											id="sp-notes"
											value={view.notes}
											onChange={(e) => sessionRef.current?.setNotes(e.target.value)}
											rows={3}
											placeholder="1) ...  2) ...  3) ...  4) ..."
											className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
										/>
									</div>
								</div>
							)}

							{/* Examiner question card for Part 1 & Part 3 */}
							{!isPart2 && view.currentPrompt && (
								<div className="rounded-xl border bg-card p-4 space-y-2">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-muted-foreground">Giám khảo hỏi</span>
										<div className="flex items-center gap-1.5">
											<Button
												type="button"
												size="xs"
												variant="ghost"
												onClick={() => sessionRef.current?.toggleSubtitles()}
											>
												{view.showSubtitles ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
												{view.showSubtitles ? "Ẩn chữ" : "Hiện chữ"}
											</Button>
											{view.stage === "listening" && (
												<Button
													type="button"
													size="xs"
													variant="ghost"
													onClick={() => void sessionRef.current?.repeatPrompt()}
												>
													<Volume2Icon className="size-3.5" /> Nghe lại
												</Button>
											)}
										</div>
									</div>
									{view.showSubtitles ? (
										<p className="text-base font-medium">{view.currentPrompt}</p>
									) : (
										<p className="text-sm italic text-muted-foreground">
											Đang ẩn phụ đề như phòng thi thật. Bấm “Hiện chữ” nếu nghe chưa rõ hoặc “Nghe lại”.
										</p>
									)}
								</div>
							)}

							{/* Live status & mic meter */}
							<div className="rounded-xl border bg-background p-4 space-y-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<span className="text-sm font-medium">
										{view.stage === "connecting" && "Đang mở mic và kết nối Gemini 4 Live…"}
										{view.stage === "examiner-speaking" && (view.examinerThinking ? "Giám khảo đang phản hồi…" : "Giám khảo đang nói…")}
										{view.stage === "prep" && "Đang chuẩn bị 1 phút (mic đang tắt). Ghi vài từ khóa rồi bấm Bắt đầu nói ngay."}
										{view.stage === "listening" && (view.muted ? "Mic đang tạm tắt." : isPart2 ? "Đang ghi âm Part 2 — nói tự nhiên, không bị cắt lời." : "Đang nghe câu trả lời của bạn…")}
										{view.stage === "transcribing" && "Đang xử lý bản chép lời nói…"}
										{view.stage === "grading" && "Giám khảo AI đang chấm điểm thang 10 và phân tích bài nói…"}
									</span>
									{view.stage === "listening" && !isPart2 && (
										<span className="font-mono text-sm text-muted-foreground">
											{formatClock(view.speakElapsedSec)}
										</span>
									)}
								</div>

								{view.stage === "listening" && (
									<>
										<div className="h-2 w-full overflow-hidden rounded-full bg-muted">
											<div
												className="h-full bg-primary transition-all duration-150"
												style={{ width: `${Math.max(4, Math.round(view.micLevel * 100))}%` }}
											/>
										</div>
										{isPart2 && (
											<p className="text-xs text-muted-foreground">
												{view.speakElapsedSec < test.part2MinSpeakSeconds
													? `Cố gắng nói thêm ${test.part2MinSpeakSeconds - view.speakElapsedSec}s để đạt mốc tối thiểu 1 phút.`
													: view.speakElapsedSec < test.part2MaxSpeakSeconds
														? "Đã đạt mốc 1 phút! Bạn có thể kết ý đẹp rồi bấm Nói xong Part 2."
														: "Đã đến mốc 2 phút — bấm Nói xong Part 2 để chuyển sang Part 3."}
											</p>
										)}
										{view.liveCaption && (
											<p className="rounded-md bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
												{view.liveCaption}
											</p>
										)}
									</>
								)}

								<div className="flex flex-wrap items-center gap-2 pt-1">
									{view.stage === "prep" && (
										<Button type="button" onClick={() => sessionRef.current?.skipPrep()}>
											<MicIcon className="size-4" /> Bắt đầu nói ngay
										</Button>
									)}
									{view.stage === "listening" && (
										<>
											<Button type="button" onClick={() => sessionRef.current?.finishAnswer()}>
												<CheckCircle2Icon className="size-4" /> {isPart2 ? "Nói xong Part 2" : "Nói xong"}
											</Button>
											<Button type="button" variant="outline" onClick={() => sessionRef.current?.toggleMute()}>
												{view.muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
												{view.muted ? "Bật mic" : "Tạm dừng mic"}
											</Button>
											<Button type="button" variant="outline" onClick={() => sessionRef.current?.retryCurrentAnswer()}>
												<RotateCcwIcon className="size-4" /> Nói lại câu này
											</Button>
											<Button type="button" variant="ghost" onClick={() => sessionRef.current?.skipCurrentQuestion()}>
												<SkipForwardIcon className="size-4" /> Bỏ qua
											</Button>
										</>
									)}
									<Button
										type="button"
										variant="ghost"
										className="ml-auto"
										onClick={() => {
											if (view.turns.length > 0) void sessionRef.current?.finishEarlyAndGrade();
											else resetToPicker();
										}}
									>
										<PhoneOffIcon className="size-4" /> {view.turns.length > 0 ? "Dừng & Chấm điểm" : "Thoát"}
									</Button>
								</div>
							</div>
						</>
					)}

					{isError && (
						<div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 space-y-3">
							<p className="text-sm font-medium text-destructive">{view.error}</p>
							<div className="flex flex-wrap gap-2">
								{view.canRetryGrade && (
									<Button type="button" onClick={() => void sessionRef.current?.retryGrade()}>
										Thử chấm điểm lại
									</Button>
								)}
								<Button type="button" variant="outline" onClick={resetToPicker}>
									Về danh sách đề
								</Button>
							</div>
						</div>
					)}

					{isDone && view.report && (
						<div className="space-y-4">
							<div className="rounded-xl border bg-card p-5 space-y-3">
								<div className="flex flex-wrap items-center justify-between gap-3">
									<div>
										<div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
											Kết quả chấm thi · {test.code}
										</div>
										<div className="mt-1 flex items-baseline gap-3">
											<span className="font-mono text-3xl font-bold">
												{view.report.total10}/{rubric.totalMax}
											</span>
											{view.report.converted2 !== undefined && rubric.convertTo && (
												<span className="font-mono text-base text-muted-foreground">
													(Quy đổi: {view.report.converted2}/{rubric.convertTo})
												</span>
											)}
										</div>
									</div>
									<div className="flex flex-wrap gap-2 font-mono text-xs">
										<span className="rounded-md border px-2.5 py-1">Part 1: {view.report.part1Score}/{rubric.part1Max}</span>
										<span className="rounded-md border px-2.5 py-1">Part 2: {view.report.part2Score}/{rubric.part2Max}</span>
										<span className="rounded-md border px-2.5 py-1">Part 3: {view.report.part3Score}/{rubric.part3Max}</span>
									</div>
								</div>
								{view.report.usedAudio && (
									<p className="text-xs text-success">
										Đã chấm trực tiếp kèm file ghi âm giọng nói (nhận xét phát âm & độ trôi chảy sát thực tế).
									</p>
								)}
								{view.report.summaryVi && (
									<p className="whitespace-pre-wrap text-sm leading-relaxed">{view.report.summaryVi}</p>
								)}
							</div>

							{view.report.part2Checklist.length > 0 && (
								<div className="rounded-xl border bg-card p-4 space-y-2">
									<h2 className="text-sm font-semibold">Độ phủ 4 ý Part 2</h2>
									<ul className="space-y-2 text-sm">
										{view.report.part2Checklist.map((item, i) => (
											<li key={i} className="flex items-start gap-2">
												<span
													className={`mt-0.5 shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
														item.covered === "full"
															? "border-success/40 bg-success/10 text-success"
															: item.covered === "partial"
																? "border-warning/40 bg-warning/10 text-warning"
																: "border-destructive/40 bg-destructive/10 text-destructive"
													}`}
												>
													{item.covered === "full" ? "Đủ" : item.covered === "partial" ? "Thiếu ý" : "Bỏ sót"}
												</span>
												<div>
													<div className="font-medium">{item.point}</div>
													{item.note && <div className="text-xs text-muted-foreground">{item.note}</div>}
												</div>
											</li>
										))}
									</ul>
								</div>
							)}

							{view.report.pronunciationAndFluency && (
								<div className="rounded-xl border bg-card p-4 space-y-1.5">
									<h2 className="text-sm font-semibold">Phát âm & độ trôi chảy</h2>
									<p className="whitespace-pre-wrap text-sm leading-relaxed">{view.report.pronunciationAndFluency}</p>
								</div>
							)}

							{view.report.corrections.length > 0 && (
								<div className="rounded-xl border bg-card p-4 space-y-2.5">
									<h2 className="text-sm font-semibold">Sửa câu tự nhiên hơn (trình độ A2+/B1)</h2>
									<div className="space-y-2.5">
										{view.report.corrections.map((c, i) => {
											const fk = `mock:${test.id}:${i}:${c.better}`;
											const saved = savedMockCards.includes(fk);
											return (
												<div key={i} className="rounded-lg border bg-background p-3 text-sm space-y-1">
													<div className="flex items-start justify-between gap-2">
														<div>
															<div className="text-muted-foreground line-through">{c.said}</div>
															<div className="font-medium text-foreground">{c.better}</div>
														</div>
														<Button
															type="button"
															size="xs"
															variant="ghost"
															disabled={saved}
															onClick={() => void saveMockCorrectionFlashcard(fk, test, c.said, c.better, c.reason)}
														>
															<BookmarkPlusIcon className="size-3.5" />
															{saved ? "Đã lưu" : "Lưu thẻ"}
														</Button>
													</div>
													{c.reason && <div className="text-xs text-muted-foreground">{c.reason}</div>}
												</div>
											);
										})}
									</div>
								</div>
							)}

							{view.report.sampleAnswer && (
								<div className="rounded-xl border bg-card p-4 space-y-1.5">
									<h2 className="text-sm font-semibold">Bài mẫu Part 2 (cá nhân hóa theo ý của em)</h2>
									<p className="whitespace-pre-wrap text-sm leading-relaxed">{view.report.sampleAnswer}</p>
								</div>
							)}

							{view.recordings.length > 0 && (
								<div className="rounded-xl border bg-card p-4 space-y-2.5">
									<h2 className="text-sm font-semibold">Nghe lại bản ghi âm & bản chép</h2>
									<div className="space-y-3">
										{view.recordings.map((clip, i) => {
											const matchingTurn = view.turns.find(
												(t) => t.part === clip.part && t.questionIndex === clip.questionIndex,
											);
											return (
												<div key={i} className="rounded-lg border bg-background p-3 space-y-1.5">
													<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
														<span className="font-medium">
															Part {clip.part} · {clip.question}
														</span>
														<span className="font-mono">{clip.durationSec}s</span>
													</div>
													<audio controls src={clip.url} className="h-9 w-full" />
													{matchingTurn && (
														<p className="text-xs text-muted-foreground">{matchingTurn.answer}</p>
													)}
												</div>
											);
										})}
									</div>
								</div>
							)}

							<div className="flex flex-wrap items-center gap-2 pt-1">
								<Button type="button" onClick={() => { resetToPicker(); setTimeout(() => startTest(test), 0); }}>
									<RotateCcwIcon className="size-4" /> Thi lại {test.code}
								</Button>
								<Button type="button" variant="outline" onClick={() => { resetToPicker(); setTimeout(() => pickRandomAndStart(), 0); }}>
									<ShuffleIcon className="size-4" /> Bốc đề khác
								</Button>
								<Button type="button" variant="outline" onClick={resetToPicker}>
									Về danh sách 12 đề
								</Button>
								{view.chatId && (
									<Button asChild variant="ghost">
										<Link href={`/chat/${view.chatId}`}>Xem lịch sử đã lưu</Link>
									</Button>
								)}
							</div>
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
