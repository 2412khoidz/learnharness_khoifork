"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { HistoryIcon, MicIcon, MicOffIcon, PhoneOffIcon } from "lucide-react";
import { Conversation, ConversationContent } from "@/components/ai-elements/conversation";
import { useSettingsDialog } from "@/components/settings/settings-dialog-context";
import { useModelCatalog } from "@/components/model-catalog";
import { TopBar } from "@/components/top-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ORAL_EXAM_DEFAULT_EXAMINER, ORAL_EXAM_MAX_TOPIC, resolveConversationSpec, resolveSlot, type ChatListItem, type OralExamBankOrder, type OralExamEntry, type OralExamRecord, type OralExamSetup, type OralExamUsage } from "@/src/core";
import { OralExamBank } from "./oral-exam-bank";
import { OralExamHistoryList, useOralExamHistory } from "./oral-exam-history-list";
import { OralExamSession, type OralExamView } from "./oral-exam-session";
import { SpeakingExamPanel } from "./speaking-exam-panel";

const STATUS = {
	connecting: "Đang kết nối Gemini Live…",
	active: "Bạn có thể trả lời bằng giọng nói.",
	reconnecting: "Đang kết nối lại…",
	ending: "AI đang tổng kết…",
	done: "Đã kết thúc buổi vấn đáp.",
	error: "Phiên đã dừng.",
};

const formatTokens = new Intl.NumberFormat("vi-VN");
const NO_LEARNER_ANSWER = "Phiên chưa ghi nhận câu trả lời để đánh giá.";

function SessionUsage({ usage }: { usage?: OralExamUsage }) {
	return (
		<details className="text-sm text-muted-foreground">
			<summary className="cursor-pointer">Số liệu phiên</summary>
			<div className="mt-2 space-y-2">
				{usage ? (
					<dl className="space-y-1">
						<div className="flex gap-2"><dt>Đầu vào lượt gần nhất</dt><dd>{formatTokens.format(usage.input)} token</dd></div>
						{usage.output !== undefined && <div className="flex gap-2"><dt>Đầu ra lượt gần nhất</dt><dd>{formatTokens.format(usage.output)} token</dd></div>}
						<div className="flex gap-2"><dt>Đầu vào cao nhất trong phiên</dt><dd>{formatTokens.format(usage.peakInput)} token</dd></div>
					</dl>
				) : <p>Gemini chưa báo số token cho phiên này.</p>}
				<a href="https://aistudio.google.com/rate-limit" target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">TPM và hạn mức của project trong AI Studio</a>
			</div>
		</details>
	);
}

function Transcript({ entries }: { entries: OralExamEntry[] }) {
	return (
		<Conversation className="min-h-0" aria-label="Bản chép buổi vấn đáp" aria-live="off" initial="instant">
			<ConversationContent className="mx-auto w-full max-w-3xl gap-5 px-4 py-6 sm:px-6">
				{entries.map((entry, index) => (
					<div key={index} className={entry.role === "learner" ? "self-end max-w-[88%] rounded-2xl border bg-card px-4 py-3" : "max-w-[92%]"}>
						<div className="mb-1 text-xs font-medium text-muted-foreground">{entry.role === "learner" ? "Bạn" : "Giám khảo AI"}</div>
						<p className="whitespace-pre-wrap break-words text-base leading-relaxed">{entry.text}</p>
					</div>
				))}
			</ConversationContent>
		</Conversation>
	);
}

export function OralExamHistory({ record, title }: { record: OralExamRecord; title: string }) {
	return (
		<section lang="vi" className="flex h-full min-h-0 flex-col">
			<TopBar><h1 className="min-w-0 flex-1 truncate text-lg font-semibold" title={record.topic}>{title}</h1></TopBar>
			<div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2 px-4 pt-4 sm:px-6">
				<p className="text-sm text-muted-foreground">{record.finished ? record.entries.some(entry => entry.role === "learner" && entry.text.trim()) ? "Đã kết thúc buổi vấn đáp" : NO_LEARNER_ANSWER : "Bản chép đã lưu"}</p>
				{record.sourceChatId && <Button asChild size="sm" variant="ghost"><Link href={`/chat/${record.sourceChatId}`}>Về phiên học nguồn</Link></Button>}
				<Button asChild size="sm" variant="outline"><Link href="/oral-exam">Phiên mới</Link></Button>
			</div>
			<div className="mx-auto w-full max-w-3xl px-4 pt-2 sm:px-6"><SessionUsage usage={record.usage} /></div>
			{record.entries.length ? <Transcript entries={record.entries} /> : <p className="mx-auto w-full max-w-3xl px-4 py-6 text-sm text-muted-foreground sm:px-6">Phiên này chưa có bản chép.</p>}
		</section>
	);
}

export function OralExam({ initialSource = "" }: { initialSource?: string }) {
	const [panelMode, setPanelMode] = useState<"speaking" | "oral">(initialSource ? "oral" : "speaking");
	const [topic, setTopic] = useState("");
	const [language, setLanguage] = useState<"vi" | "en">("vi");
	const [view, setView] = useState<OralExamView>();
	const [sourceId, setSourceId] = useState(initialSource);
	const [instructions, setInstructions] = useState("");
	const [bankFile, setBankFile] = useState<File>();
	const [bankOrder, setBankOrder] = useState<OralExamBankOrder>("file");
	const [examinerChoice, setExaminerChoice] = useState("");
	const [sources, setSources] = useState<ChatListItem[]>([]);
	const [preparing, setPreparing] = useState(false);
	const [formError, setFormError] = useState<string>();
	const [bankMode, setBankMode] = useState(false);
	const [showHistory, setShowHistory] = useState(false);
	const { items: historyItems, loading: historyLoading, reload: reloadHistory, remove: removeHistoryItem } = useOralExamHistory();
	const session = useRef<OralExamSession | OralExamBank | null>(null);
	const preparation = useRef<AbortController | null>(null);
	const { open } = useSettingsDialog();
	const { catalog } = useModelCatalog();
	const source = sources.find(item => item.id === sourceId);
	const defaultExaminer = resolveConversationSpec(source?.settings, resolveSlot(catalog?.slots.strong ?? undefined)) ?? ORAL_EXAM_DEFAULT_EXAMINER;
	const selectableExaminers = catalog?.models.filter(model =>
		(model.provider === "chatgpt" || model.provider === "google") &&
		model.input.includes("text") && !/-tts\b|-live\b|-image\b|transcribe/i.test(model.id) &&
		catalog.providers.some(provider => provider.id === model.provider && provider.keyPresent && !catalog.pausedProviders?.includes(provider.id))) ?? [];
	const modelKey = (model: { provider: string; id: string }) => model.provider + ":" + model.id;
	const chosenExaminer = selectableExaminers.find(model => modelKey(model) === examinerChoice);
	const defaultExaminerName = catalog?.models.find(model => modelKey(model) === modelKey(defaultExaminer))?.name ?? defaultExaminer.id;
	const openGoogle = () => open("keys", "GEMINI_API_KEY");
	useEffect(() => {
		const abort = new AbortController();
		void fetch("/api/chats", { signal: abort.signal }).then(response => response.json()).then((data: {
			chats?: ChatListItem[];
		}) => {
			setSources((data.chats ?? []).filter(chat => !chat.oralExam));
		}).catch(() => {});
		return () => { abort.abort(); preparation.current?.abort(); session.current?.dispose(); };
	}, []);

	async function start() {
		const subject = (topic.trim() || source?.title || bankFile?.name || "").slice(0, ORAL_EXAM_MAX_TOPIC);
		if (!subject || session.current || preparation.current) return;
		const controller = new AbortController();
		preparation.current = controller;
		setPreparing(true);
		setFormError(undefined);
		try {
			const setup: OralExamSetup = {
				sourceChatId: sourceId || undefined,
				instructions: instructions.trim(),
				language,
				examinerModel: chosenExaminer ? { id: chosenExaminer.id, provider: chosenExaminer.provider } : defaultExaminer,
			};
			if (examinerChoice && !chosenExaminer) throw new Error("Model giám khảo đã chọn không còn khả dụng. Hãy chọn lại.");
			if (sourceId || bankFile) {
				const form = new FormData();
				if (sourceId) form.set("chatId", sourceId);
				if (bankFile) form.set("file", bankFile);
				const response = await fetch("/api/oral-exam/source", { method: "POST", body: form, signal: controller.signal });
				const data = await response.json() as { context?: string; questions?: string[]; error?: string };
				if (!response.ok) throw new Error(data.error ?? "Không chuẩn bị được nguồn vấn đáp.");
				setup.context = data.context;
				setup.questions = data.questions;
			}
			controller.signal.throwIfAborted();
			setTopic(subject);
			setBankMode(!!setup.questions?.length);
			session.current = setup.questions?.length
				? new OralExamBank(subject, { ...setup, questions: setup.questions }, bankOrder, setView)
				: new OralExamSession(subject, setView, undefined, setup);
			void session.current.start();
		} catch (error) {
			if (!controller.signal.aborted) setFormError(error instanceof Error ? error.message : "Không mở được phiên vấn đáp.");
		} finally {
			if (preparation.current === controller) {
				preparation.current = null;
				setPreparing(false);
			}
		}
	}

	function reset() {
		session.current?.dispose();
		session.current = null;
		setExaminerChoice("");
		setView(undefined);
		void reloadHistory();
	}

	if (panelMode === "speaking" && !view) {
		return <SpeakingExamPanel onSwitchTab={() => setPanelMode("oral")} />;
	}

	if (!view) {
		return (
			<section lang="vi" className="flex h-full min-h-0 flex-col">
				<TopBar>
					<div className="flex min-w-0 flex-1 items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<span className="text-sm font-semibold">Ôn vấn đáp tự do</span>
							<Button type="button" size="sm" variant="outline" onClick={() => setPanelMode("speaking")}>
								Thi nói & Luyện nói (Speaking)
							</Button>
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
				<div className="flex flex-1 flex-col overflow-y-auto px-4 py-8">
					<div className="mx-auto w-full max-w-xl space-y-4">
						{showHistory && (
							<OralExamHistoryList
								items={historyItems}
								loading={historyLoading}
								onDelete={removeHistoryItem}
								onClose={() => setShowHistory(false)}
							/>
						)}
						<div>
						<h1 className="text-3xl font-semibold tracking-tight">Ôn vấn đáp</h1>
						<p className="mt-2 text-muted-foreground">Gemini sẽ hỏi từng câu bằng tiếng Việt hoặc tiếng Anh. Bạn có thể trả lời và ngắt lời bằng giọng nói.</p>
						<form className="mt-6 space-y-3" onSubmit={event => { event.preventDefault(); void start(); }}>
							<label htmlFor="oral-exam-language" className="block text-sm font-medium">Ngôn ngữ</label>
							<select id="oral-exam-language" value={language} onChange={event => setLanguage(event.target.value === "en" ? "en" : "vi")}
								className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
								<option value="vi">Tiếng Việt (kiểm tra miệng / lý thuyết)</option>
								<option value="en">English (speaking conversation)</option>
							</select>
							<label htmlFor="oral-exam-topic" className="text-sm font-medium">Chủ đề</label>
							<Input id="oral-exam-topic" value={topic} maxLength={ORAL_EXAM_MAX_TOPIC} onChange={event => setTopic(event.target.value)} placeholder="Ví dụ: Triết học" />
							<label htmlFor="oral-exam-source" className="block text-sm font-medium">Phiên học tham chiếu</label>
							<select id="oral-exam-source" value={sourceId} onChange={event => setSourceId(event.target.value)}
								className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
								<option value="">Chọn phiên học</option>
								{sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}
							</select>
							<label htmlFor="oral-exam-instructions" className="block text-sm font-medium">Yêu cầu giám khảo</label>
							<Textarea id="oral-exam-instructions" value={instructions} maxLength={2_000} onChange={event => setInstructions(event.target.value)}
								placeholder="Ví dụ: Ưu tiên câu vận dụng và liên hệ thực tiễn." />
							<label htmlFor="oral-exam-bank" className="block text-sm font-medium">Tệp ngân hàng câu hỏi</label>
							<Input id="oral-exam-bank" type="file" accept=".pdf,.txt,.md" onChange={event => setBankFile(event.target.files?.[0])} />
							{bankFile && (
								<>
									<label htmlFor="oral-exam-bank-order" className="block text-sm font-medium">Thứ tự câu hỏi</label>
									<select id="oral-exam-bank-order" value={bankOrder}
										onChange={event => setBankOrder(event.target.value === "shuffle" ? "shuffle" : "file")}
										className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
										<option value="file">Theo thứ tự tệp</option>
										<option value="shuffle">Xáo câu</option>
									</select>
									<label htmlFor="oral-exam-bank-model" className="block text-sm font-medium">Model giám khảo</label>
									<select id="oral-exam-bank-model" value={examinerChoice} onChange={event => setExaminerChoice(event.target.value)}
										className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" disabled={!catalog}>
										<option value="">{sourceId ? "Model của phiên" : "Model mặc định"} · {defaultExaminerName}</option>
										{selectableExaminers.map(model => <option key={modelKey(model)} value={modelKey(model)}>
											{model.provider === "chatgpt" ? "ChatGPT OAuth" : "Google"} · {model.name}
										</option>)}
									</select>
									<p className="text-sm text-muted-foreground">Giọng đọc · Gemini 4 Live</p>
								</>
							)}
							{formError && <p role="alert" className="text-sm text-destructive">{formError}</p>}
							<Button type="submit" disabled={preparing || (!!bankFile && !catalog && (!sourceId || !source?.settings?.model)) || (!topic.trim() && !sourceId && !bankFile)}><MicIcon className="size-4" /> {preparing ? "Đang đọc nguồn…" : "Bắt đầu"}</Button>
						</form>
						<div className="mt-4 text-sm text-muted-foreground">
							Dùng API key của project Google AI Studio Free Tier. Âm thanh mic được gửi tới Google khi phiên hoạt động.
							<button type="button" className="ml-1 underline underline-offset-4 hover:text-foreground" onClick={openGoogle}>Cài đặt Google</button>
						</div>
						</div>
					</div>
				</div>
			</section>
		);
	}

	const isActive = view.stage === "active";
	const isTerminal = view.stage === "done" || view.stage === "error";
	const hasAnswer = view.entries.some(entry => entry.role === "learner" && entry.text.trim());
	const status = isActive && view.examinerError ? hasAnswer ? "Câu trả lời đã được lưu." : "Đang chờ phát câu hỏi."
		: isActive && bankMode && view.questionStep === "preparing" ? "Đang chuẩn bị giọng giám khảo…"
		: isActive && bankMode && view.questionStep === "reading" ? "Giám khảo đang nói…"
		: isActive && bankMode && view.questionStep === "processing" ? "Giám khảo đang xem câu trả lời…"
		: isActive && view.muted ? "Mic đã tắt." : isActive && view.speaking ? "AI đang nói."
		: view.stage === "ending" && !hasAnswer ? "Đang kết thúc phiên…" : view.stage === "done" && !hasAnswer ? NO_LEARNER_ANSWER : STATUS[view.stage];
	return (
		<section lang="vi" className="flex h-full min-h-0 flex-col">
			<TopBar><h1 className="min-w-0 truncate text-lg font-semibold">{topic.trim()}</h1></TopBar>
			<Transcript entries={view.entries} />
			<div className="border-t bg-background px-4 py-4">
				<div className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-3">
					<p role="status" className="min-w-36 flex-1 text-sm text-muted-foreground">{status}</p>
					{isActive && (
						<>
							<Button type="button" variant="outline" onClick={() => session.current?.toggleMute()}>
								{view.muted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
								{view.muted ? "Bật mic" : "Tắt mic"}
							</Button>
							<Button type="button" onClick={() => session.current?.finish()}><PhoneOffIcon className="size-4" /> Kết thúc</Button>
							{bankMode && view.questionStep === "answering" && !view.muted && (
								<Button type="button" variant="outline" onClick={() => { if (session.current instanceof OralExamBank) session.current.finishAnswer(); }}>Nói xong</Button>
							)}
						</>
					)}
					{!isActive && !isTerminal && <Button type="button" variant="outline" onClick={reset}>Dừng</Button>}
					{isTerminal && <Button type="button" variant="outline" onClick={reset}>Phiên mới</Button>}
					{isTerminal && view.chatId && view.saved && <Button asChild variant="outline"><Link href={`/chat/${view.chatId}`}>Xem lịch sử</Link></Button>}
					{view.error && <p role="alert" className="basis-full text-sm text-destructive">{view.error}</p>}
					{view.examinerError && (
						<div role="alert" className="flex basis-full flex-wrap items-center gap-2 text-sm text-destructive">
							{view.examinerError}
							<Button type="button" size="sm" variant="outline" onClick={() => { if (session.current instanceof OralExamBank) session.current.retryTurn(); }}>{view.questionStep === "preparing" || view.speaking ? "Thử lại giọng đọc" : "Thử lại nhận xét"}</Button>
						</div>
					)}
					{view.error && <Button type="button" size="sm" variant="ghost" onClick={openGoogle}>Cài đặt Google</Button>}
					{view.saveError && (
						<div role="alert" className="flex basis-full flex-wrap items-center gap-2 text-sm text-destructive">
							Chưa lưu được bản chép.
							<Button type="button" size="sm" variant="outline" onClick={() => session.current?.save()}>Thử lưu lại</Button>
						</div>
					)}
					<div className="basis-full"><SessionUsage usage={view.usage} /></div>
				</div>
			</div>
		</section>
	);
}
