"use client";

import { useEffect, useRef, useState } from "react";
import {
	ArrowLeftIcon,
	ArrowRightIcon,
	BookmarkPlusIcon,
	BookOpenIcon,
	CheckCircle2Icon,
	EyeIcon,
	EyeOffIcon,
	GraduationCapIcon,
	MicIcon,
	MicOffIcon,
	PhoneOffIcon,
	RadioIcon,
	RefreshCwIcon,
	RotateCcwIcon,
	SparklesIcon,
	Volume2Icon,
} from "lucide-react";
import { TopBar } from "@/components/top-bar";
import { Button } from "@/components/ui/button";
import type { SpeakingCoachScope } from "@/src/core";
import {
	SpeakingCoachSession,
	type SpeakingCoachConfig,
	type SpeakingCoachView,
} from "./speaking-coach-session";

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function verdictStyle(verdict: "great" | "almost" | "retry"): string {
	if (verdict === "great") return "border-success/40 bg-success/10 text-success";
	if (verdict === "almost") return "border-warning/40 bg-warning/10 text-warning";
	return "border-destructive/40 bg-destructive/10 text-destructive";
}

const SCOPE_LABELS: Record<SpeakingCoachScope, string> = {
	"part2-guided": "Part 2 (tách từng ý → ghép bài)",
	all: "Cả 3 phần (Part 1 + 2 + 3)",
	part1: "Chỉ Part 1 (3 câu cá nhân)",
	"part2-full": "Chỉ Part 2 (nói trọn 1–2 phút)",
	part3: "Chỉ Part 3 (3 câu hỏi phụ)",
};

export function SpeakingCoachPanel({
	config,
	onExit,
	onStartMockTest,
}: {
	config: SpeakingCoachConfig;
	onExit: () => void;
	onStartMockTest: () => void;
}) {
	const [view, setView] = useState<SpeakingCoachView>();
	const sessionRef = useRef<SpeakingCoachSession | null>(null);

	useEffect(() => {
		const session = new SpeakingCoachSession(config, setView);
		sessionRef.current = session;
		session.init();
		return () => {
			session.dispose();
			sessionRef.current = null;
		};
	}, [config]);

	if (!view) return null;

	const currentItem = view.items[view.itemIndex];
	const masteredCount = view.passedIds.length;
	const { test } = view.config;

	return (
		<section lang="vi" className="flex h-full min-h-0 flex-col">
			<TopBar>
				<div className="flex min-w-0 flex-1 items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						<Button type="button" size="xs" variant="ghost" onClick={onExit}>
							<ArrowLeftIcon className="size-3.5" /> 12 đề
						</Button>
						<h1 className="truncate text-sm font-semibold">
							Luyện nói · {test.code}: {test.title}
						</h1>
					</div>
					<Button type="button" size="xs" variant="outline" onClick={onStartMockTest}>
						Chuyển sang Thi thử
					</Button>
				</div>
			</TopBar>

			<div className="border-b bg-card/50 px-4 py-2 sm:px-6">
				<div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-1.5">
						<Button
							type="button"
							size="sm"
							variant={view.tab === "guide" ? "default" : "ghost"}
							onClick={() => sessionRef.current?.setTab("guide")}
						>
							<BookOpenIcon className="size-3.5" /> 1. Khung & Từ vựng
						</Button>
						<Button
							type="button"
							size="sm"
							variant={view.tab === "drill" ? "default" : "ghost"}
							onClick={() => sessionRef.current?.setTab("drill")}
						>
							<GraduationCapIcon className="size-3.5" /> 2. Luyện từng câu ({masteredCount}/{view.items.length})
						</Button>
						<Button
							type="button"
							size="sm"
							variant={view.tab === "live" ? "default" : "ghost"}
							onClick={() => sessionRef.current?.setTab("live")}
						>
							<RadioIcon className="size-3.5" /> 3. Gia sư Live
						</Button>
					</div>

					<select
						aria-label="Phạm vi luyện nói"
						value={view.scope}
						onChange={(e) => sessionRef.current?.setScope(e.target.value as SpeakingCoachScope)}
						className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
					>
						{(Object.keys(SCOPE_LABELS) as SpeakingCoachScope[]).map((sc) => (
							<option key={sc} value={sc}>
								{SCOPE_LABELS[sc]}
							</option>
						))}
					</select>
				</div>
			</div>

			<div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
				<div className="mx-auto w-full max-w-3xl space-y-4">
					{view.notice && (
						<p className="rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">
							{view.notice}
						</p>
					)}

					{/* TAB 1: THEORY, FRAMES, VOCABULARY & PRONUNCIATION GUIDE */}
					{view.tab === "guide" && (
						<div className="space-y-4">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div>
									<h2 className="text-base font-semibold">Lý thuyết & Khung bài nói ({test.code})</h2>
									<p className="text-xs text-muted-foreground">
										Đọc nhanh khung câu và bấm loa để nghe phát âm chuẩn trước khi sang tab Luyện từng câu.
									</p>
								</div>
								<div className="flex items-center gap-2">
									<Button
										type="button"
										size="xs"
										variant="outline"
										disabled={view.guideLoading}
										onClick={() => void sessionRef.current?.loadGuide(true)}
									>
										<RefreshCwIcon className="size-3.5" /> Tạo lại khung
									</Button>
									<Button type="button" size="sm" onClick={() => sessionRef.current?.setTab("drill")}>
										Bắt đầu luyện nói <ArrowRightIcon className="size-3.5" />
									</Button>
								</div>
							</div>

							{view.guideLoading && !view.guide && (
								<div className="rounded-xl border bg-card p-5 text-sm text-muted-foreground">
									Gia sư đang soạn khung câu A2+/B1, từ vựng kèm IPA và lưu ý phát âm cho {test.code}… (tự lưu cache cho các lần mở sau)
								</div>
							)}

							{view.guideError && (
								<div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive space-y-2">
									<p>{view.guideError}</p>
									<Button type="button" size="xs" variant="outline" onClick={() => void sessionRef.current?.loadGuide(true)}>
										Thử tải lại
									</Button>
								</div>
							)}

							{view.guide && (
								<>
									<div className="rounded-xl border bg-card p-4 space-y-2.5">
										<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
											Chiến lược ăn điểm
										</div>
										<p className="text-sm leading-relaxed">{view.guide.overviewVi}</p>
										{(view.guide.openingFrame || view.guide.closingFrame) && (
											<div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
												{view.guide.openingFrame && (
													<div className="rounded-lg border bg-background p-3 space-y-1">
														<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
															<span>Mở bài Part 2</span>
															<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(view.guide!.openingFrame)}>
																<Volume2Icon className="size-3.5" /> Nghe
															</Button>
														</div>
														<p className="text-sm font-medium">{view.guide.openingFrame}</p>
													</div>
												)}
												{view.guide.closingFrame && (
													<div className="rounded-lg border bg-background p-3 space-y-1">
														<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
															<span>Kết bài Part 2</span>
															<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(view.guide!.closingFrame)}>
																<Volume2Icon className="size-3.5" /> Nghe
															</Button>
														</div>
														<p className="text-sm font-medium">{view.guide.closingFrame}</p>
													</div>
												)}
											</div>
										)}
									</div>

									{view.guide.part2Plans.length > 0 && (
										<div className="rounded-xl border bg-card p-4 space-y-3">
											<h3 className="text-sm font-semibold">Khung 4 ý Part 2 — {test.part2Prompt}</h3>
											<div className="space-y-2.5">
												{view.guide.part2Plans.map((plan, idx) => (
													<div key={idx} className="rounded-lg border bg-background p-3 space-y-1.5">
														<div className="flex flex-wrap items-center justify-between gap-2">
															<span className="text-xs font-semibold text-primary">
																Ý {idx + 1}: {plan.point}
															</span>
															<div className="flex items-center gap-1">
																{plan.sample && (
																	<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(plan.sample)}>
																		<Volume2Icon className="size-3.5" /> Nghe mẫu
																	</Button>
																)}
																<Button
																	type="button"
																	size="xs"
																	variant="outline"
																	onClick={() => {
																		const targetIdx = view.items.findIndex((it) => it.kind === "part2-bullet" && it.bulletIndex === idx);
																		if (targetIdx >= 0) sessionRef.current?.selectItem(targetIdx);
																		sessionRef.current?.setTab("drill");
																	}}
																>
																	<MicIcon className="size-3" /> Tập nói ý này
																</Button>
															</div>
														</div>
														{plan.frame && (
															<p className="text-sm">
																<span className="text-xs text-muted-foreground">Khung: </span>
																<span className="font-medium">{plan.frame}</span>
															</p>
														)}
														{plan.sample && (
															<p className="text-sm text-muted-foreground">
																<span className="text-xs">Ví dụ: </span>
																{plan.sample}
															</p>
														)}
														{plan.tipVi && <p className="text-xs text-muted-foreground">Mẹo: {plan.tipVi}</p>}
													</div>
												))}
											</div>
										</div>
									)}

									{view.guide.vocabulary.length > 0 && (
										<div className="rounded-xl border bg-card p-4 space-y-3">
											<h3 className="text-sm font-semibold">Cụm từ ăn điểm (A2+/B1)</h3>
											<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
												{view.guide.vocabulary.map((v, idx) => {
													const fk = `vocab:${idx}:${v.phrase}`;
													const saved = view.savedFlashcards.includes(fk);
													return (
														<div key={idx} className="rounded-lg border bg-background p-3 space-y-1">
															<div className="flex items-start justify-between gap-2">
																<div>
																	<div className="text-sm font-semibold">{v.phrase}</div>
																	{v.ipa && <div className="font-mono text-xs text-muted-foreground">{v.ipa}</div>}
																</div>
																<div className="flex items-center gap-1">
																	<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(v.example || v.phrase)}>
																		<Volume2Icon className="size-3.5" />
																	</Button>
																	<Button
																		type="button"
																		size="xs"
																		variant="ghost"
																		disabled={saved}
																		onClick={() =>
																			void sessionRef.current?.saveToFlashcard(fk, {
																				name: `${test.code} · ${v.phrase}`,
																				question: `Nói cụm "${v.meaningVi}" bằng tiếng Anh (chủ đề ${test.title}):`,
																				answer: `${v.phrase}${v.ipa ? ` ${v.ipa}` : ""}${v.example ? `\nVD: ${v.example}` : ""}`,
																				statement: v.example,
																			})
																		}
																	>
																		<BookmarkPlusIcon className="size-3.5" />
																		{saved ? "Đã lưu" : "Thẻ"}
																	</Button>
																</div>
															</div>
															<div className="text-xs font-medium text-foreground">{v.meaningVi}</div>
															{v.example && <div className="text-xs italic text-muted-foreground">{v.example}</div>}
														</div>
													);
												})}
											</div>
										</div>
									)}

									{view.guide.pronunciationWatchouts.length > 0 && (
										<div className="rounded-xl border bg-card p-4 space-y-2">
											<h3 className="text-sm font-semibold">Lưu ý phát âm dễ mất điểm</h3>
											<ul className="list-disc space-y-1 pl-5 text-sm">
												{view.guide.pronunciationWatchouts.map((note, idx) => (
													<li key={idx}>{note}</li>
												))}
											</ul>
										</div>
									)}

									{view.guide.part3Tips.length > 0 && (
										<div className="rounded-xl border bg-card p-4 space-y-2.5">
											<h3 className="text-sm font-semibold">Gợi ý trả lời nhanh Part 3</h3>
											{view.guide.part3Tips.map((tip, idx) => (
												<div key={idx} className="rounded-lg border bg-background p-3 space-y-1">
													<div className="flex items-center justify-between gap-2">
														<span className="text-sm font-medium">{idx + 1}. {tip.question}</span>
														<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(tip.question)}>
															<Volume2Icon className="size-3.5" />
														</Button>
													</div>
													{tip.starter && <p className="text-xs font-medium text-primary">Khung: {tip.starter}</p>}
													{tip.ideaVi && <p className="text-xs text-muted-foreground">{tip.ideaVi}</p>}
												</div>
											))}
										</div>
									)}
								</>
							)}
						</div>
					)}

					{/* TAB 2: STEP-BY-STEP DRILL WITH INSTANT AUDIO-NATIVE PRONUNCIATION & GRAMMAR COACHING */}
					{view.tab === "drill" && currentItem && (
						<div className="space-y-4">
							{/* Progress pills */}
							<div className="flex flex-wrap gap-1.5">
								{view.items.map((it, idx) => {
									const passed = view.passedIds.includes(it.id);
									const active = idx === view.itemIndex;
									return (
										<button
											key={it.id}
											type="button"
											onClick={() => sessionRef.current?.selectItem(idx)}
											className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
												active
													? "border-primary bg-primary text-primary-foreground"
													: passed
														? "border-success/40 bg-success/10 text-success"
														: "border-border bg-card text-muted-foreground hover:text-foreground"
											}`}
										>
											{passed ? "✓ " : ""}
											{idx + 1}. {it.kind === "part2-bullet" ? `Ý ${(it.bulletIndex ?? 0) + 1}` : it.kind === "part2-full" ? "Ghép Part 2" : `P${it.part}`}
										</button>
									);
								})}
							</div>

							<div className="rounded-xl border bg-card p-4 space-y-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<span className="text-xs font-semibold uppercase tracking-wide text-primary">
										{currentItem.label}
									</span>
									<div className="flex items-center gap-1.5">
										<Button type="button" size="xs" variant="ghost" onClick={() => sessionRef.current?.toggleHint()}>
											{view.showHint ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
											{view.showHint ? "Ẩn gợi ý" : "Hiện gợi ý"}
										</Button>
										<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(currentItem.bullet || currentItem.prompt)}>
											<Volume2Icon className="size-3.5" /> Nghe câu hỏi
										</Button>
									</div>
								</div>

								<p className="text-base font-semibold leading-snug">{currentItem.prompt}</p>

								{currentItem.kind === "part2-full" && (
									<ol className="list-decimal space-y-0.5 pl-5 text-sm text-muted-foreground">
										{test.part2Bullets.map((b, i) => (
											<li key={i}>{b}</li>
										))}
									</ol>
								)}

								{view.showHint && (currentItem.frameHint || currentItem.tipVi) && (
									<div className="rounded-lg border bg-background p-3 space-y-1.5 text-sm">
										{currentItem.frameHint && (
											<div className="whitespace-pre-wrap">
												<span className="text-xs font-semibold text-muted-foreground">Khung câu gợi ý: </span>
												<span className="font-medium">{currentItem.frameHint}</span>
											</div>
										)}
										{currentItem.tipVi && <p className="text-xs text-muted-foreground">Mẹo: {currentItem.tipVi}</p>}
										{currentItem.sampleHint && (
											<div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
												<span>Ví dụ: {currentItem.sampleHint}</span>
												<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(currentItem.sampleHint!)}>
													<Volume2Icon className="size-3.5" /> Nghe ví dụ
												</Button>
											</div>
										)}
									</div>
								)}

								{/* Recording controls */}
								<div className="rounded-lg border bg-background p-4 space-y-3">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-sm font-medium">
											{view.drillPhase === "idle" && "Bấm nút bên dưới để tập nói (không bao giờ cắt lời giữa câu)."}
											{view.drillPhase === "recording" && (view.muted ? "Mic đang tạm dừng." : "Đang thu giọng của bạn — nói tự nhiên rồi bấm Sửa ngay.")}
											{view.drillPhase === "analyzing" && "Gia sư đang nghe trực tiếp bản ghi âm để sửa phát âm & ngữ pháp…"}
											{view.drillPhase === "feedback" && "Đã có nhận xét chi tiết bên dưới — bạn có thể nghe mẫu rồi nói lại ngay!"}
										</span>
										{view.drillPhase === "recording" && (
											<span className="font-mono text-sm font-semibold">
												{formatClock(view.speakElapsedSec)}
												{currentItem.targetSeconds ? ` / ${formatClock(currentItem.targetSeconds.max)}` : ""}
											</span>
										)}
									</div>

									{view.drillPhase === "recording" && (
										<div className="h-2 w-full overflow-hidden rounded-full bg-muted">
											<div
												className="h-full bg-primary transition-all duration-150"
												style={{ width: `${Math.max(4, Math.round(view.micLevel * 100))}%` }}
											/>
										</div>
									)}

									<div className="flex flex-wrap items-center gap-2">
										{(view.drillPhase === "idle" || view.drillPhase === "feedback") && (
											<Button type="button" onClick={() => void sessionRef.current?.startDrillRecording()}>
												<MicIcon className="size-4" />
												{view.drillPhase === "feedback" ? "Nói lại theo mẫu (Shadow)" : "Bắt đầu nói"}
											</Button>
										)}
										{view.drillPhase === "recording" && (
											<>
												<Button type="button" onClick={() => void sessionRef.current?.submitDrillRecording()}>
													<CheckCircle2Icon className="size-4" /> Nói xong — Sửa ngay
												</Button>
												<Button type="button" variant="outline" onClick={() => sessionRef.current?.toggleMute()}>
													{view.muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
													{view.muted ? "Bật mic" : "Tạm dừng"}
												</Button>
												<Button type="button" variant="ghost" onClick={() => sessionRef.current?.cancelDrillRecording()}>
													Hủy
												</Button>
											</>
										)}
										<div className="ml-auto flex items-center gap-1.5">
											<Button type="button" size="sm" variant="outline" disabled={view.itemIndex === 0} onClick={() => sessionRef.current?.prevItem()}>
												<ArrowLeftIcon className="size-3.5" /> Trước
											</Button>
											<Button type="button" size="sm" variant="outline" disabled={view.itemIndex + 1 >= view.items.length} onClick={() => sessionRef.current?.nextItem()}>
												Ý tiếp <ArrowRightIcon className="size-3.5" />
											</Button>
										</div>
									</div>

									{view.feedbackError && (
										<p role="alert" className="text-xs text-destructive">{view.feedbackError}</p>
									)}
								</div>
							</div>

							{/* Instant per-turn audio-native coaching card */}
							{view.feedback && (
								<div className="rounded-xl border bg-card p-4 space-y-3.5">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className={`rounded-full border px-3 py-0.5 text-xs font-semibold ${verdictStyle(view.feedback.verdict)}`}>
											{view.feedback.scoreLabel}
										</span>
										{view.feedback.usedAudio && (
											<span className="text-xs text-success">Đã chấm trực tiếp từ file ghi âm giọng nói</span>
										)}
									</div>

									{view.feedback.praiseVi && (
										<p className="text-sm font-medium leading-relaxed">{view.feedback.praiseVi}</p>
									)}

									{view.lastAudioUrl && (
										<div className="rounded-lg border bg-background p-3 space-y-1.5">
											<div className="text-xs text-muted-foreground">
												Nghe lại giọng của bạn ({view.lastDurationSec ?? 0}s)
												{view.feedback.heardTranscript ? ` · Nghe được: "${view.feedback.heardTranscript}"` : ""}
											</div>
											<audio controls src={view.lastAudioUrl} className="h-9 w-full" />
										</div>
									)}

									{view.feedback.pronunciationNotes.length > 0 && (
										<div className="space-y-1">
											<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
												Phát âm & độ trôi chảy
											</h3>
											<ul className="list-disc space-y-1 pl-5 text-sm">
												{view.feedback.pronunciationNotes.map((n, i) => (
													<li key={i}>{n}</li>
												))}
											</ul>
										</div>
									)}

									{view.feedback.grammarFixes.length > 0 && (
										<div className="space-y-2">
											<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
												Sửa câu tự nhiên hơn (A2+/B1)
											</h3>
											{view.feedback.grammarFixes.map((fix, i) => {
												const fk = `fix:${currentItem.id}:${fix.better}`;
												const saved = view.savedFlashcards.includes(fk);
												return (
													<div key={i} className="rounded-lg border bg-background p-3 text-sm space-y-1">
														<div className="flex items-start justify-between gap-2">
															<div className="space-y-0.5">
																<div className="text-muted-foreground line-through">{fix.said}</div>
																<div className="font-medium text-foreground">{fix.better}</div>
															</div>
															<div className="flex shrink-0 items-center gap-1">
																<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(fix.better)}>
																	<Volume2Icon className="size-3.5" />
																</Button>
																<Button
																	type="button"
																	size="xs"
																	variant="ghost"
																	disabled={saved}
																	onClick={() =>
																		void sessionRef.current?.saveToFlashcard(fk, {
																			name: `${test.code} · Sửa câu`,
																			question: `Sửa câu nói này tự nhiên hơn: "${fix.said}"`,
																			answer: `${fix.better}${fix.reason ? `\n(${fix.reason})` : ""}`,
																		})
																	}
																>
																	<BookmarkPlusIcon className="size-3.5" />
																	{saved ? "Đã lưu" : "Lưu thẻ"}
																</Button>
															</div>
														</div>
														{fix.reason && <div className="text-xs text-muted-foreground">{fix.reason}</div>}
													</div>
												);
											})}
										</div>
									)}

									{view.feedback.modelSentence && (
										<div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2">
											<div className="flex flex-wrap items-center justify-between gap-2">
												<span className="text-xs font-semibold text-primary">
													<SparklesIcon className="mr-1 inline size-3.5" /> Câu mẫu bám theo ý của bạn (để đọc nhại)
												</span>
												<Button type="button" size="xs" variant="outline" onClick={() => void sessionRef.current?.speakSample(view.feedback!.modelSentence)}>
													<Volume2Icon className="size-3.5" /> Nghe mẫu đọc
												</Button>
											</div>
											<p className="whitespace-pre-wrap text-sm font-medium leading-relaxed">{view.feedback.modelSentence}</p>
										</div>
									)}

									{view.feedback.nextStepHintVi && (
										<p className="text-xs text-muted-foreground">{view.feedback.nextStepHintVi}</p>
									)}
								</div>
							)}
						</div>
					)}

					{/* TAB 3: BILINGUAL STREAMING GEMINI 4 LIVE TUTOR */}
					{view.tab === "live" && (
						<div className="space-y-4">
							<div className="rounded-xl border bg-card p-4 space-y-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div>
										<h2 className="text-sm font-semibold">Gia sư Gemini 4 Live (Nghe & sửa trực tiếp)</h2>
										<p className="text-xs text-muted-foreground">
											Nói tự nhiên hoặc hỏi lại gia sư bất cứ lúc nào → bấm Nói xong để gửi trọn câu (không bao giờ bị cắt ngang hay nuốt lượt).
										</p>
									</div>
									<div className="flex items-center gap-1.5">
										{view.config.language === "en" && (
											<div className="flex items-center rounded-md border bg-background p-0.5 text-xs">
												<button
													type="button"
													onClick={() => sessionRef.current?.setLiveEnglishOnly(false)}
													className={`rounded px-2 py-0.5 font-medium ${!view.liveEnglishOnly ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
												>
													Song ngữ
												</button>
												<button
													type="button"
													onClick={() => sessionRef.current?.setLiveEnglishOnly(true)}
													className={`rounded px-2 py-0.5 font-medium ${view.liveEnglishOnly ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
												>
													100% English
												</button>
											</div>
										)}
										{currentItem && (
											<span className="rounded-md border bg-background px-2 py-0.5 text-xs font-medium">
												{currentItem.label}
											</span>
										)}
									</div>
								</div>

								{currentItem && (
									<div className="rounded-lg border bg-background p-3 text-sm">
										<div className="font-medium">{currentItem.prompt}</div>
										{currentItem.frameHint && (
											<div className="mt-1 text-xs text-muted-foreground">Khung: {currentItem.frameHint}</div>
										)}
									</div>
								)}

								<div className="flex flex-wrap items-center gap-2">
									{(view.liveStage === "idle" || view.liveStage === "error") && (
										<Button type="button" onClick={() => void sessionRef.current?.startLiveTutor()}>
											<MicIcon className="size-4" /> Bắt đầu gọi Gia sư Live
										</Button>
									)}
									{view.liveStage === "listening" && (
										<>
											<Button type="button" onClick={() => sessionRef.current?.finishLiveTurn()}>
												<CheckCircle2Icon className="size-4" /> Nói xong — Nghe gia sư sửa
											</Button>
											<Button type="button" variant="outline" onClick={() => sessionRef.current?.toggleMute()}>
												{view.muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
												{view.muted ? "Bật mic" : "Tạm dừng"}
											</Button>
											{view.itemIndex + 1 < view.items.length && (
												<Button type="button" variant="outline" onClick={() => sessionRef.current?.advanceLiveTutorToNextItem()}>
													Sang ý tiếp <ArrowRightIcon className="size-3.5" />
												</Button>
											)}
										</>
									)}
									{view.liveStage !== "idle" && view.liveStage !== "error" && (
										<Button type="button" variant="ghost" className="ml-auto" onClick={() => sessionRef.current?.stopLiveTutor()}>
											<PhoneOffIcon className="size-4" /> Kết thúc gọi
										</Button>
									)}
								</div>

								<p className="text-xs font-medium text-muted-foreground">
									{view.liveStage === "connecting" && "Đang kết nối Gia sư Gemini 4 Live…"}
									{view.liveStage === "tutor-thinking" && "Gia sư đang nghe và chuẩn bị sửa câu…"}
									{view.liveStage === "tutor-speaking" && "Gia sư đang sửa và đọc mẫu…"}
									{view.liveStage === "listening" && (view.muted ? "Mic đang tạm tắt." : "Đến lượt bạn nói tiếng Anh (không cắt lời). Nói xong bấm nút phía trên.")}
								</p>

								{view.liveStage === "listening" && (
									<div className="h-2 w-full overflow-hidden rounded-full bg-muted">
										<div
											className="h-full bg-primary transition-all duration-150"
											style={{ width: `${Math.max(4, Math.round(view.micLevel * 100))}%` }}
										/>
									</div>
								)}

								{view.liveCaption && (
									<p className="rounded-md bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
										{view.liveCaption}
									</p>
								)}

								{view.liveError && (
									<p role="alert" className="text-xs text-destructive">{view.liveError}</p>
								)}
							</div>

							{view.liveTurns.length > 0 && (
								<div className="space-y-2.5">
									{view.liveTurns.map((turn, idx) => (
										<div
											key={idx}
											className={`rounded-xl border p-3 text-sm ${
												turn.role === "learner" ? "ml-8 bg-card" : "mr-8 bg-background"
											}`}
										>
											<div className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
												<span>{turn.role === "learner" ? "Bạn" : "Gia sư Live"}</span>
												{turn.role === "tutor" && (
													<Button type="button" size="xs" variant="ghost" onClick={() => void sessionRef.current?.speakSample(turn.text)}>
														<RotateCcwIcon className="size-3" /> Nghe lại
													</Button>
												)}
											</div>
											<p className="whitespace-pre-wrap leading-relaxed">{turn.text}</p>
										</div>
									))}
								</div>
							)}
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
