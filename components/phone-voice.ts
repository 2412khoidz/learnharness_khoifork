import {
	ORAL_EXAM_DEFAULT_EXAMINER,
	type ModelCatalogResponse,
	type OralExamSetup,
	type SpeakingCoachScope,
	type SpeakingDeck,
	type SpeakingEngineMode,
	type SpeakingSpeed,
	type SpeakingTestCard,
	type VoiceLessonLanguage,
	type VoiceLessonMode,
} from "@/src/core";
import { speakGeminiLive } from "./gemini-live-reader";
import { OralExamBank } from "./oral-exam-bank";
import { OralExamSession, type OralExamView } from "./oral-exam-session";
import { SpeakingCoachSession, type SpeakingCoachView } from "./speaking-coach-session";
import { SpeakingExamSession, type SpeakingExamView } from "./speaking-exam-session";
import { VoiceLessonSession, type LessonFrame, type VoiceLessonView } from "./voice-lesson-session";
import type { VoiceTransport } from "./voice-transport";

type LessonInfo = LessonFrame & { busy: boolean; examinerModel?: OralExamSetup["examinerModel"] };
type PhoneSession = { id: string; title: string; oralExam?: boolean };
type SourceContent = { context?: string; questions?: string[] };
type VoiceSession = VoiceLessonSession | OralExamBank | OralExamSession | SpeakingExamSession | SpeakingCoachSession;

function element<T extends HTMLElement = HTMLElement>(id: string) {
	return document.getElementById(id) as T;
}

function show(target: HTMLElement, visible: boolean) {
	target.classList.toggle("hidden", !visible);
}

function option(label: string, value: string) {
	return new Option(label, value);
}

function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
}

function displayError(error: unknown) {
	if (error instanceof DOMException && error.name === "NotAllowedError") return "Hãy cho phép trình duyệt dùng mic rồi thử lại.";
	if (error instanceof DOMException && error.name === "NotFoundError") return "Điện thoại chưa tìm thấy mic.";
	return error instanceof Error ? error.message : "Chưa mở được phiên giọng nói.";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function mountPhoneVoice() {
	const panel = element("panel-voice");
	const base = panel.dataset.voiceBase;
	if (!base) return;
	const transport: VoiceTransport = {
		workletUrl: base + "/assets/pcm-capture.js",
		request: (path, init) => fetch(base + "/voice" + path, { cache: "no-store", ...init }),
	};
	const form = element<HTMLFormElement>("phone-voice-form");
	const kind = element<HTMLSelectElement>("phone-voice-mode");
	const sourceWrap = element("phone-voice-source-wrap");
	const source = element<HTMLSelectElement>("phone-voice-source");
	const teacher = element<HTMLSelectElement>("phone-voice-teacher");
	const lessonLang = element<HTMLSelectElement>("phone-voice-lesson-lang");
	const instructor = element<HTMLSelectElement>("phone-voice-examiner");
	const examLanguage = element<HTMLSelectElement>("phone-voice-language");
	const instructions = element<HTMLTextAreaElement>("phone-voice-instructions");
	const topic = element<HTMLInputElement>("phone-voice-topic");
	const bank = element<HTMLInputElement>("phone-voice-bank");
	const order = element<HTMLSelectElement>("phone-voice-order");
	const start = element<HTMLButtonElement>("phone-voice-start");
	const answer = element<HTMLButtonElement>("phone-voice-answer");
	const pause = element<HTMLButtonElement>("phone-voice-pause");
	const retry = element<HTMLButtonElement>("phone-voice-retry");
	const end = element<HTMLButtonElement>("phone-voice-stop");
	const status = element("phone-voice-status");
	const transcript = element("phone-voice-transcript");

	// Speaking exam & coach DOM elements
	const spModeCoachBtn = element<HTMLButtonElement>("phone-sp-mode-coach");
	const spModeMockBtn = element<HTMLButtonElement>("phone-sp-mode-mock");
	const spCoachOpts = element("phone-sp-coach-opts");
	const spMockOpts = element("phone-sp-mock-opts");
	const spScope = element<HTMLSelectElement>("phone-sp-scope");
	const spDeckSelect = element<HTMLSelectElement>("phone-sp-deck");
	const spRandomBtn = element<HTMLButtonElement>("phone-sp-random");
	const spSummary = element("phone-sp-summary");
	const spGrid = element("phone-sp-grid");
	const spEngine = element<HTMLSelectElement>("phone-sp-engine");
	const spSpeed = element<HTMLSelectElement>("phone-sp-speed");
	const spModel = element<HTMLSelectElement>("phone-sp-model");
	const spSubtitles = element<HTMLInputElement>("phone-sp-subtitles");
	const spStage = element("phone-sp-stage");

	let active: VoiceSession | undefined;
	let liveAbort: AbortController | undefined;
	let setupAbort: AbortController | undefined;
	let ping: ReturnType<typeof setInterval> | undefined;
	let activeChat: string | undefined;
	let catalog: ModelCatalogResponse | undefined;
	let loading: Promise<void> | undefined;
	let prepared: OralExamSetup | undefined;

	let decks: SpeakingDeck[] = [];
	let selectedDeckId = "";
	let selectedTestId = "";
	let spSubMode: "coach" | "mock" = "coach";
	let lastSpRenderKey = "";
	let lastCoachRenderKey = "";
	let activeNotesTextarea: HTMLTextAreaElement | null = null;

	async function json<T>(response: Promise<Response>): Promise<T> {
		const result = await response;
		const data = await result.json().catch(() => null);
		if (!result.ok) {
			const message = typeof data?.error === "string" ? data.error : data?.error?.message;
			throw new Error(message ?? "Chưa xử lý được yêu cầu qua Mobile Companion.");
		}
		return data as T;
	}

	function statusText(message: string) { status.textContent = message; }

	function append(role: "learner" | "examiner", text: string) {
		if (!text.trim()) return;
		const message = document.createElement("div");
		message.className = "msg " + (role === "learner" ? "user" : "assistant");
		const label = document.createElement("div");
		label.className = "msg-role";
		label.textContent = role === "learner" ? "Bạn" : kind.value === "exam" ? "Giám khảo" : "Gia sư";
		const content = document.createElement("div");
		content.textContent = text;
		message.append(label, content);
		transcript.append(message);
		transcript.scrollTop = transcript.scrollHeight;
	}

	function currentDeck(): SpeakingDeck | undefined {
		return decks.find((d) => d.id === selectedDeckId) ?? decks[0];
	}

	function currentTest(): SpeakingTestCard | undefined {
		const deck = currentDeck();
		return deck?.tests.find((t) => t.id === selectedTestId) ?? deck?.tests[0];
	}

	function renderSpeakingPicker() {
		const deck = currentDeck();
		spDeckSelect.replaceChildren(...decks.map((d) => option(`${d.title} (${d.tests.length} đề)`, d.id)));
		if (deck) spDeckSelect.value = deck.id;
		spGrid.replaceChildren();
		if (!deck) {
			spSummary.textContent = "Chưa có bộ đề nói trên máy chủ.";
			syncForm();
			return;
		}
		const attempted = deck.tests.filter((t) => (deck.progress[t.id]?.attempts ?? 0) > 0).length;
		const mastered = deck.tests.filter((t) => (deck.progress[t.id]?.bestTotal10 ?? 0) >= 8).length;
		spSummary.textContent = `Đã luyện ${attempted}/${deck.tests.length} · Đạt ≥8đ: ${mastered}/${deck.tests.length}`;
		const activeTest = currentTest();
		if (activeTest) selectedTestId = activeTest.id;
		for (const test of deck.tests) {
			const prog = deck.progress[test.id];
			const tile = el("button", "sp-tile" + (test.id === selectedTestId ? " active" : ""));
			tile.type = "button";
			const head = el("div", "sp-tile-head");
			head.append(el("span", "", test.code));
			if (prog) {
				const cls = prog.bestTotal10 >= 8 ? "sp-badge ok" : prog.bestTotal10 >= 6 ? "sp-badge mid" : "sp-badge";
				head.append(el("span", cls, `${prog.bestTotal10}/10`));
			} else {
				head.append(el("span", "", "Chưa thi"));
			}
			tile.append(head, el("div", "sp-tile-title", test.title));
			tile.addEventListener("click", () => {
				if (active) return;
				selectedTestId = test.id;
				renderSpeakingPicker();
			});
			spGrid.append(tile);
		}
		syncForm();
	}

	function syncForm() {
		const mode = kind.value;
		const isSpeaking = mode === "speaking";
		const isExam = mode === "exam";
		const isLesson = mode === "lesson";
		const runningSpeaking = active instanceof SpeakingExamSession || active instanceof SpeakingCoachSession;
		show(form, !runningSpeaking);
		show(spStage, runningSpeaking || (!spStage.classList.contains("hidden") && spStage.childElementCount > 0 && isSpeaking));
		show(element("phone-voice-speaking"), isSpeaking);
		show(spCoachOpts, isSpeaking && spSubMode === "coach");
		show(spMockOpts, isSpeaking && spSubMode === "mock");
		spModeCoachBtn.classList.toggle("active", spSubMode === "coach");
		spModeMockBtn.classList.toggle("active", spSubMode === "mock");
		show(sourceWrap, !isSpeaking);
		show(element("phone-voice-exam"), isExam);
		show(element("phone-voice-lesson"), isLesson);
		show(element("phone-voice-bank-options"), isExam && !!bank.files?.length);

		if (isSpeaking) {
			const test = currentTest();
			start.textContent = test
				? (spSubMode === "coach" ? `Luyện cùng gia sư · ${test.code}` : `Thi thử 3 phần · ${test.code}`)
				: "Bắt đầu";
			start.disabled = !!active || !test;
		} else {
			start.textContent = "Bắt đầu";
			start.disabled = !!active || (isExam ? !prepared || !(topic.value.trim() || source.value || bank.files?.length) : !source.value);
		}
	}

	async function loadChoices() {
		loading ??= Promise.all([
			json<{ recentSessions: PhoneSession[] }>(fetch(base + "/companion", { cache: "no-store" })).then((data) => {
				const sessions = (data.recentSessions ?? []).filter((item) => !item.oralExam);
				const previous = source.value;
				const previousTitle = source.selectedOptions[0]?.text;
				source.replaceChildren(option("Chọn phiên học", ""), ...sessions.map((item) => option(item.title, item.id)));
				if (previous) {
					if (previousTitle && !sessions.some((item) => item.id === previous)) source.add(option(previousTitle, previous));
					source.value = previous;
				}
			}),
			json<ModelCatalogResponse>(transport.request("/api/models")).then((data) => {
				catalog = data;
				const previous = instructor.value;
				const prevSp = spModel.value;
				const available = new Set(data.providers.filter((provider) => provider.keyPresent).map((provider) => provider.id));
				const eligible = data.models.filter(
					(model) =>
						["chatgpt", "google"].includes(model.provider) &&
						available.has(model.provider) &&
						model.input.includes("text") &&
						!/-tts\b|-live\b|-image\b|transcribe/i.test(model.id),
				);
				instructor.replaceChildren(
					option("Model của phiên", ""),
					...eligible.map((model) => option((model.provider === "chatgpt" ? "ChatGPT · " : "") + model.name, model.provider + ":" + model.id)),
				);
				spModel.replaceChildren(
					option("Mặc định (Gemini chấm kèm âm thanh)", ""),
					...eligible.map((model) => option((model.provider === "chatgpt" ? "ChatGPT · " : "Google · ") + model.name, model.provider + ":" + model.id)),
				);
				if (Array.from(instructor.options).some((item) => item.value === previous)) instructor.value = previous;
				if (Array.from(spModel.options).some((item) => item.value === prevSp)) spModel.value = prevSp;
			}),
			json<{ decks?: SpeakingDeck[] }>(transport.request("/api/oral-exam/decks")).then((data) => {
				decks = data.decks ?? [];
				if (!decks.some((d) => d.id === selectedDeckId) && decks[0]) {
					selectedDeckId = decks[0].id;
					if (decks[0].tests[0]) selectedTestId = decks[0].tests[0].id;
				}
				renderSpeakingPicker();
			}).catch(() => {}),
		]).then(() => {}).finally(() => { loading = undefined; });
		await loading;
	}

	function loadFrame(id: string, signal: AbortSignal) {
		return json<LessonInfo>(transport.request("/api/voice-lesson/mobile?chatId=" + encodeURIComponent(id), { signal }));
	}

	async function prepareExam() {
		setupAbort?.abort();
		prepared = undefined;
		syncForm();
		if (kind.value !== "exam" || active) return;
		const sourceChatId = source.value || undefined;
		const file = bank.files?.[0];
		const controller = new AbortController();
		setupAbort = controller;
		try {
			let content: SourceContent = {};
			if (sourceChatId || file) {
				statusText("Đang chuẩn bị nguồn vấn đáp…");
				const data = new FormData();
				if (sourceChatId) data.set("chatId", sourceChatId);
				if (file) data.set("file", file);
				content = await json(transport.request("/api/oral-exam/source", { method: "POST", body: data, signal: controller.signal }));
			}
			const sourceModel = sourceChatId && file ? (await loadFrame(sourceChatId, controller.signal)).examinerModel : undefined;
			if (controller.signal.aborted) return;
			const currentDefault = catalog?.defaults;
			const examinerModel = sourceModel ?? (currentDefault
				? { ...currentDefault.model, thinkingLevel: currentDefault.thinkingLevel } : ORAL_EXAM_DEFAULT_EXAMINER);
			instructor.options[0]!.text = "Model mặc định · " + (catalog?.models.find((model) => model.id === examinerModel.id && model.provider === examinerModel.provider)?.name ?? examinerModel.id);
			prepared = { ...content, sourceChatId, examinerModel };
			statusText("");
		} catch (error) {
			if (!controller.signal.aborted) statusText(displayError(error));
		} finally {
			if (!controller.signal.aborted) syncForm();
		}
	}

	function controls(canAnswer = false, canPause = false, canRetry = false, paused = false) {
		const isSpeaking = active instanceof SpeakingExamSession || active instanceof SpeakingCoachSession;
		show(answer, !isSpeaking && canAnswer);
		show(pause, !isSpeaking && canPause);
		show(retry, !isSpeaking && canRetry);
		show(end, !isSpeaking && !!active);
		pause.textContent = paused ? "Bật mic" : "Tắt mic";
		form.querySelectorAll<HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("select,input,textarea")
			.forEach((field) => { field.disabled = !!active; });
		syncForm();
	}

	function stop(message?: string, clearSpeakingStage = true) {
		const chatId = activeChat;
		const session = active;
		active = undefined;
		activeChat = undefined;
		session?.dispose();
		liveAbort?.abort();
		liveAbort = undefined;
		if (ping) clearInterval(ping);
		ping = undefined;
		if (clearSpeakingStage) {
			spStage.replaceChildren();
			show(spStage, false);
			lastSpRenderKey = "";
			lastCoachRenderKey = "";
			activeNotesTextarea = null;
		}
		controls();
		if (message) statusText(message);
		if (chatId) document.dispatchEvent(new CustomEvent("lh-phone-voice-saved", { detail: chatId }));
	}

	function monitorPairing(signal: AbortSignal) {
		ping = setInterval(async () => {
			try {
				const response = await fetch(base + "/ping", { cache: "no-store", signal });
				if (!response.ok && !signal.aborted) stop("Link ghép nối đã hết hiệu lực.");
			} catch {
				if (!signal.aborted) stop("Đã mất kết nối với máy tính.");
			}
		}, 12_000);
	}

	function updateSpeakingTickInPlace(view: SpeakingExamView) {
		const clock = document.getElementById("sp-mob-clock");
		if (clock) {
			if (view.stage === "prep") {
				clock.textContent = "Chuẩn bị: " + formatClock(view.prepRemainingSec);
				clock.className = "sp-timer";
			} else if (view.currentPart === 2) {
				clock.textContent = formatClock(view.speakElapsedSec) + " / " + formatClock(view.config.test.part2MaxSpeakSeconds);
				clock.className =
					"sp-timer" +
					(view.speakElapsedSec >= view.config.test.part2MaxSpeakSeconds
						? " warn"
						: view.speakElapsedSec >= view.config.test.part2MinSpeakSeconds
							? " ok"
							: "");
			} else {
				clock.textContent = formatClock(view.speakElapsedSec);
				clock.className = "sp-timer";
			}
		}
		const hint = document.getElementById("sp-mob-part2-hint");
		if (hint && view.currentPart === 2 && view.stage === "listening") {
			const minS = view.config.test.part2MinSpeakSeconds;
			const maxS = view.config.test.part2MaxSpeakSeconds;
			hint.textContent = view.speakElapsedSec < minS
				? `Cố gắng nói thêm ${minS - view.speakElapsedSec}s để đạt mốc 1 phút.`
				: view.speakElapsedSec < maxS
					? "Đã đạt mốc 1 phút! Kết ý đẹp rồi bấm Nói xong Part 2."
					: "Đã đến mốc 2 phút — bấm Nói xong Part 2 để sang Part 3.";
		}
		const fill = document.getElementById("sp-mob-meter");
		if (fill) fill.style.width = `${Math.max(4, Math.round(view.micLevel * 100))}%`;
		const cap = document.getElementById("sp-mob-caption");
		if (cap) {
			cap.textContent = view.liveCaption;
			show(cap, !!view.liveCaption);
		}
		const statusLine = document.getElementById("sp-mob-status");
		if (statusLine && view.stage === "examiner-speaking") {
			statusLine.textContent = view.examinerThinking ? "Giám khảo đang phản hồi…" : "Giám khảo đang nói…";
		}
	}

	function renderSpeakingView(session: SpeakingExamSession, view: SpeakingExamView) {
		if (view.updatedDeck) {
			decks = decks.map((d) => (d.id === view.updatedDeck!.id ? view.updatedDeck! : d));
			renderSpeakingPicker();
		}
		if (view.chatId) activeChat = view.chatId;

		const structuralKey = [
			view.stage,
			view.stepIndex,
			view.showSubtitles ? "sub1" : "sub0",
			view.muted ? "m1" : "m0",
			view.turns.length,
			view.notice ?? "",
			view.error ?? "",
			view.report ? "rep1" : "rep0",
		].join("|");

		if (structuralKey === lastSpRenderKey) {
			updateSpeakingTickInPlace(view);
			return;
		}
		lastSpRenderKey = structuralKey;

		const preservedNotes = activeNotesTextarea ? activeNotesTextarea.value : view.notes;
		activeNotesTextarea = null;
		spStage.replaceChildren();
		show(spStage, true);
		show(form, false);

		const { test, rubric } = view.config;
		const isPart2 = view.currentPart === 2;

		// Top header with part badges
		const header = el("div", "sp-card");
		const titleRow = el("div", "", `${test.code}: ${test.title}`);
		titleRow.style.fontWeight = "700";
		titleRow.style.fontSize = "15px";
		const partsRow = el("div", "sp-parts");
		for (const p of [1, 2, 3]) {
			const cls =
				view.stage === "done" || view.currentPart > p
					? "sp-part done"
					: view.currentPart === p
						? "sp-part cur"
						: "sp-part";
			partsRow.append(el("span", cls, `Part ${p}`));
		}
		header.append(titleRow, partsRow);
		if (view.notice) {
			const noteEl = el("p", "muted", view.notice);
			noteEl.style.fontSize = "12px";
			noteEl.style.margin = "0";
			header.append(noteEl);
		}
		spStage.append(header);

		if (view.stage === "done" && view.report) {
			// Clean up live ping/session reference while keeping recordings playable
			if (ping) { clearInterval(ping); ping = undefined; }
			liveAbort?.abort();
			liveAbort = undefined;
			const r = view.report;
			const scoreCard = el("div", "sp-card");
			const conv = r.converted2 !== undefined && rubric.convertTo ? ` · Quy đổi: ${r.converted2}/${rubric.convertTo}` : "";
			scoreCard.append(
				el("div", "sp-score-num", `${r.total10}/${rubric.totalMax}`),
				el("div", "muted", `Part 1: ${r.part1Score}/${rubric.part1Max} · Part 2: ${r.part2Score}/${rubric.part2Max} · Part 3: ${r.part3Score}/${rubric.part3Max}${conv}`),
			);
			if (r.usedAudio) {
				const badge = el("div", "sp-badge ok", "Đã chấm kèm trực tiếp file ghi âm (phát âm & trôi chảy)");
				badge.style.justifySelf = "start";
				scoreCard.append(badge);
			}
			if (r.summaryVi) scoreCard.append(el("p", "", r.summaryVi));
			spStage.append(scoreCard);

			if (r.part2Checklist.length) {
				const ckCard = el("div", "sp-card");
				const h = el("div", "", "Độ phủ 4 ý Part 2");
				h.style.fontWeight = "600";
				ckCard.append(h);
				for (const item of r.part2Checklist) {
					const row = el("div", "sp-check-row");
					const bCls = item.covered === "full" ? "sp-badge ok" : item.covered === "partial" ? "sp-badge mid" : "sp-badge";
					const bLbl = item.covered === "full" ? "Đủ" : item.covered === "partial" ? "Thiếu" : "Sót";
					const body = el("div");
					body.append(el("div", "", item.point));
					if (item.note) {
						const n = el("div", "muted", item.note);
						n.style.fontSize = "12px";
						body.append(n);
					}
					row.append(el("span", bCls, bLbl), body);
					ckCard.append(row);
				}
				spStage.append(ckCard);
			}

			if (r.pronunciationAndFluency) {
				const pCard = el("div", "sp-card");
				const h = el("div", "", "Phát âm & độ trôi chảy");
				h.style.fontWeight = "600";
				pCard.append(h, el("div", "", r.pronunciationAndFluency));
				spStage.append(pCard);
			}

			if (r.corrections.length) {
				const cCard = el("div", "sp-card");
				const h = el("div", "", "Sửa câu tự nhiên hơn (A2+/B1)");
				h.style.fontWeight = "600";
				cCard.append(h);
				for (const corr of r.corrections) {
					const box = el("div", "sp-corr");
					box.append(el("div", "sp-corr-said", corr.said));
					const better = el("div", "", corr.better);
					better.style.fontWeight = "600";
					box.append(better);
					if (corr.reason) {
						const rEl = el("div", "muted", corr.reason);
						rEl.style.fontSize = "12px";
						box.append(rEl);
					}
					const saveBtn = el("button", "btn btn-sm", "+ Lưu Flashcard");
					saveBtn.type = "button";
					saveBtn.style.justifySelf = "start";
					saveBtn.addEventListener("click", async () => {
						saveBtn.disabled = true;
						saveBtn.textContent = "Đang lưu…";
						try {
							const res = await transport.request("/api/oral-exam/speaking-flashcard", {
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									deckName: `Speaking · ${view.config.deckTitle}`,
									name: `${test.code} · Sửa câu`,
									question: `Sửa câu nói này tự nhiên hơn: "${corr.said}"`,
									answer: `${corr.better}${corr.reason ? `\n(${corr.reason})` : ""}`,
								}),
							});
							saveBtn.textContent = res.ok ? "✓ Đã lưu thẻ" : "Lỗi lưu";
						} catch {
							saveBtn.disabled = false;
							saveBtn.textContent = "+ Lưu Flashcard";
						}
					});
					box.append(saveBtn);
					cCard.append(box);
				}
				spStage.append(cCard);
			}

			if (r.sampleAnswer) {
				const sCard = el("div", "sp-card");
				const h = el("div", "", "Bài mẫu Part 2 (theo ý của em)");
				h.style.fontWeight = "600";
				sCard.append(h, el("div", "", r.sampleAnswer));
				spStage.append(sCard);
			}

			if (view.recordings.length) {
				const aCard = el("div", "sp-card");
				const h = el("div", "", "Nghe lại giọng nói & bản chép");
				h.style.fontWeight = "600";
				aCard.append(h);
				for (const clip of view.recordings) {
					const row = el("div", "sp-audio-row");
					row.append(el("div", "muted", `Part ${clip.part} · ${clip.question} (${clip.durationSec}s)`));
					const audioEl = document.createElement("audio");
					audioEl.controls = true;
					audioEl.src = clip.url;
					row.append(audioEl);
					const matchingTurn = view.turns.find((t) => t.part === clip.part && t.questionIndex === clip.questionIndex);
					if (matchingTurn) row.append(el("div", "muted", matchingTurn.answer));
					aCard.append(row);
				}
				spStage.append(aCard);
			}

			const actions = el("div", "phone-voice-controls");
			const retrySame = el("button", "btn btn-primary sp-big-btn", `Thi lại ${test.code}`);
			retrySame.type = "button";
			retrySame.addEventListener("click", () => {
				stop("", true);
				startSpeakingTest(test);
			});
			const randomNext = el("button", "btn sp-big-btn", "Bốc đề khác");
			randomNext.type = "button";
			randomNext.addEventListener("click", () => {
				stop("", true);
				pickRandomSpeakingTest(true);
			});
			const backBtn = el("button", "btn", "Về 12 đề");
			backBtn.type = "button";
			backBtn.addEventListener("click", () => stop("", true));
			actions.append(retrySame, randomNext, backBtn);
			spStage.append(actions);
			if (activeChat) document.dispatchEvent(new CustomEvent("lh-phone-voice-saved", { detail: activeChat }));
			return;
		}

		if (view.stage === "error") {
			const errCard = el("div", "sp-card");
			errCard.append(el("div", "", view.error || "Phiên thi nói đã dừng."));
			const row = el("div", "phone-voice-controls");
			if (view.canRetryGrade) {
				const retryGradeBtn = el("button", "btn btn-primary", "Thử chấm điểm lại");
				retryGradeBtn.type = "button";
				retryGradeBtn.addEventListener("click", () => void session.retryGrade());
				row.append(retryGradeBtn);
			}
			const backBtn = el("button", "btn", "Về danh sách đề");
			backBtn.type = "button";
			backBtn.addEventListener("click", () => stop("", true));
			row.append(backBtn);
			errCard.append(row);
			spStage.append(errCard);
			return;
		}

		// Active exam view
		const bodyCard = el("div", "sp-card");
		const stepInfo = el("div", "muted", `${view.stepLabel} (Bước ${view.stepIndex + 1}/${view.totalSteps})`);
		stepInfo.style.fontSize = "12px";
		bodyCard.append(stepInfo);

		if (isPart2) {
			const clock = el("div", "sp-timer", view.stage === "prep" ? "Chuẩn bị: " + formatClock(view.prepRemainingSec) : formatClock(view.speakElapsedSec) + " / " + formatClock(test.part2MaxSpeakSeconds));
			clock.id = "sp-mob-clock";
			const promptEl = el("div", "", test.part2Prompt);
			promptEl.style.fontWeight = "600";
			const ol = document.createElement("ol");
			ol.style.margin = "0";
			ol.style.paddingLeft = "20px";
			ol.style.fontSize = "14px";
			for (const b of test.part2Bullets) ol.append(el("li", "", b));
			const notesLabel = el("label", "muted", "Ghi chú từ khóa ngắn (giữ hiển thị khi nói):");
			notesLabel.style.fontSize = "12px";
			const notesBox = document.createElement("textarea");
			notesBox.className = "field";
			notesBox.rows = 3;
			notesBox.placeholder = "1) ...  2) ...  3) ...  4) ...";
			notesBox.value = preservedNotes;
			notesBox.addEventListener("input", () => session.setNotes(notesBox.value));
			activeNotesTextarea = notesBox;
			bodyCard.append(clock, promptEl, ol, notesLabel, notesBox);
		} else if (view.currentPrompt) {
			const topRow = el("div", "phone-voice-controls");
			topRow.style.padding = "0";
			const subBtn = el("button", "btn btn-sm", view.showSubtitles ? "Ẩn chữ" : "Hiện chữ");
			subBtn.type = "button";
			subBtn.addEventListener("click", () => session.toggleSubtitles());
			topRow.append(subBtn);
			if (view.stage === "listening") {
				const repBtn = el("button", "btn btn-sm", "Nghe lại");
				repBtn.type = "button";
				repBtn.addEventListener("click", () => void session.repeatPrompt());
				topRow.append(repBtn);
			}
			bodyCard.append(topRow);
			if (view.showSubtitles) {
				const q = el("div", "", view.currentPrompt);
				q.style.fontWeight = "600";
				q.style.fontSize = "16px";
				bodyCard.append(q);
			} else {
				const masked = el("div", "muted", "Đang ẩn chữ như phòng thi thật. Chạm “Hiện chữ” nếu cần xem hoặc “Nghe lại”.");
				masked.style.fontSize = "13px";
				bodyCard.append(masked);
			}
		}

		const stageLabel =
			view.stage === "connecting" ? "Đang mở mic và kết nối Gemini 4 Live…"
			: view.stage === "examiner-speaking" ? (view.examinerThinking ? "Giám khảo đang phản hồi…" : "Giám khảo đang nói…")
			: view.stage === "prep" ? "Đang chuẩn bị 60s (mic tắt) — bấm Bắt đầu nói bất cứ lúc nào."
			: view.stage === "listening" ? (view.muted ? "Mic đang tạm dừng." : isPart2 ? "Đang ghi âm Part 2 — không bị cắt lời." : "Đang nghe câu trả lời của bạn…")
			: view.stage === "transcribing" ? "Đang chuyển giọng nói sang chữ…"
			: "Giám khảo AI đang chấm điểm thang 10 & phân tích…";
		const statusLine = el("div", "", stageLabel);
		statusLine.id = "sp-mob-status";
		statusLine.style.fontSize = "13px";
		statusLine.style.fontWeight = "500";
		bodyCard.append(statusLine);

		if (view.stage === "listening") {
			if (!isPart2) {
				const clk = el("div", "sp-timer", formatClock(view.speakElapsedSec));
				clk.id = "sp-mob-clock";
				bodyCard.append(clk);
			}
			const meter = el("div", "sp-meter");
			const fill = el("div", "sp-meter-fill");
			fill.id = "sp-mob-meter";
			fill.style.width = `${Math.max(4, Math.round(view.micLevel * 100))}%`;
			meter.append(fill);
			bodyCard.append(meter);

			if (isPart2) {
				const hint = el("div", "muted", "");
				hint.id = "sp-mob-part2-hint";
				hint.style.fontSize = "12px";
				bodyCard.append(hint);
			}

			const cap = el("div", "muted", view.liveCaption);
			cap.id = "sp-mob-caption";
			cap.style.fontSize = "13px";
			show(cap, !!view.liveCaption);
			bodyCard.append(cap);
		}

		const actionRow = el("div", "phone-voice-controls");
		if (view.stage === "prep") {
			const goBtn = el("button", "btn btn-primary btn-block sp-big-btn", "Bắt đầu nói ngay");
			goBtn.type = "button";
			goBtn.addEventListener("click", () => session.skipPrep());
			actionRow.append(goBtn);
		}
		if (view.stage === "listening") {
			const doneBtn = el("button", "btn btn-primary btn-block sp-big-btn", isPart2 ? "Nói xong Part 2" : "Nói xong");
			doneBtn.type = "button";
			doneBtn.addEventListener("click", () => session.finishAnswer());
			const muteBtn = el("button", "btn btn-sm", view.muted ? "Bật mic" : "Tạm dừng");
			muteBtn.type = "button";
			muteBtn.addEventListener("click", () => session.toggleMute());
			const retryBtn = el("button", "btn btn-sm", "Nói lại");
			retryBtn.type = "button";
			retryBtn.addEventListener("click", () => session.retryCurrentAnswer());
			const skipBtn = el("button", "btn btn-sm", "Bỏ qua");
			skipBtn.type = "button";
			skipBtn.addEventListener("click", () => session.skipCurrentQuestion());
			actionRow.append(doneBtn, muteBtn, retryBtn, skipBtn);
		}
		const stopBtn = el("button", "btn btn-sm", view.turns.length > 0 ? "Dừng & Chấm điểm" : "Thoát");
		stopBtn.type = "button";
		stopBtn.addEventListener("click", () => {
			if (view.turns.length > 0) void session.finishEarlyAndGrade();
			else stop("", true);
		});
		actionRow.append(stopBtn);
		bodyCard.append(actionRow);
		spStage.append(bodyCard);
		updateSpeakingTickInPlace(view);
	}

	function updateCoachTickInPlace(view: SpeakingCoachView) {
		const clk = document.getElementById("sp-coach-clock");
		if (clk) {
			const item = view.items[view.itemIndex];
			clk.textContent = item?.targetSeconds
				? `${formatClock(view.speakElapsedSec)} / ${formatClock(item.targetSeconds.max)}`
				: formatClock(view.speakElapsedSec);
		}
		const fill = document.getElementById("sp-coach-meter");
		if (fill) fill.style.width = `${Math.max(4, Math.round(view.micLevel * 100))}%`;
		const cap = document.getElementById("sp-coach-live-cap");
		if (cap) {
			cap.textContent = view.liveCaption;
			show(cap, !!view.liveCaption);
		}
	}

	function renderCoachView(session: SpeakingCoachSession, view: SpeakingCoachView) {
		const structKey = [
			view.tab,
			view.scope,
			view.itemIndex,
			view.showHint ? "h1" : "h0",
			view.drillPhase,
			view.muted ? "m1" : "m0",
			view.guideLoading ? "gl1" : "gl0",
			view.guide ? "g1" : "g0",
			view.guideError ?? "",
			view.feedback ? `${view.feedback.verdict}:${view.feedback.heardTranscript.length}` : "f0",
			view.feedbackError ?? "",
			view.passedIds.length,
			view.savedFlashcards.length,
			view.liveStage,
			view.liveEnglishOnly ? "en1" : "en0",
			view.liveTurns.length,
			view.liveTurns.at(-1)?.text.length ?? 0,
			view.liveError ?? "",
			view.notice ?? "",
		].join("|");

		if (structKey === lastCoachRenderKey) {
			updateCoachTickInPlace(view);
			return;
		}
		lastCoachRenderKey = structKey;

		spStage.replaceChildren();
		show(spStage, true);
		show(form, false);

		const { test } = view.config;
		const currentItem = view.items[view.itemIndex];

		// Header card + navigation + 3 sub-tabs
		const head = el("div", "sp-card");
		const topBar = el("div", "");
		topBar.style.display = "flex";
		topBar.style.justifyContent = "space-between";
		topBar.style.alignItems = "center";
		topBar.style.gap = "6px";
		const title = el("div", "", `Luyện nói · ${test.code}`);
		title.style.fontWeight = "700";
		title.style.fontSize = "15px";
		const headBtns = el("div", "");
		headBtns.style.display = "flex";
		headBtns.style.gap = "5px";
		const toMock = el("button", "btn btn-sm", "Thi thử");
		toMock.type = "button";
		toMock.addEventListener("click", () => {
			stop("", true);
			spSubMode = "mock";
			syncForm();
			startSpeakingTest(test);
		});
		const backBtn = el("button", "btn btn-sm", "12 đề");
		backBtn.type = "button";
		backBtn.addEventListener("click", () => stop("", true));
		headBtns.append(toMock, backBtn);
		topBar.append(title, headBtns);
		head.append(topBar, el("div", "muted", test.title));

		const subtabs = el("div", "sp-subtabs");
		const tabDefs: Array<{ id: SpeakingCoachView["tab"]; label: string }> = [
			{ id: "guide", label: "1. Khung & Từ" },
			{ id: "drill", label: `2. Luyện (${view.passedIds.length}/${view.items.length})` },
			{ id: "live", label: "3. Gia sư Live" },
		];
		for (const td of tabDefs) {
			const b = el("button", "sp-subtab" + (view.tab === td.id ? " active" : ""), td.label);
			b.type = "button";
			b.addEventListener("click", () => session.setTab(td.id));
			subtabs.append(b);
		}
		head.append(subtabs);
		if (view.notice) {
			const n = el("div", "sp-badge ok", view.notice);
			n.style.justifySelf = "start";
			head.append(n);
		}
		spStage.append(head);

		// TAB 1: GUIDE
		if (view.tab === "guide") {
			const gCard = el("div", "sp-card");
			const row = el("div", "");
			row.style.display = "flex";
			row.style.justifyContent = "space-between";
			row.style.gap = "6px";
			const goDrill = el("button", "btn btn-primary btn-sm", "Vào luyện từng câu →");
			goDrill.type = "button";
			goDrill.addEventListener("click", () => session.setTab("drill"));
			const refreshBtn = el("button", "btn btn-sm", "Tạo lại");
			refreshBtn.type = "button";
			refreshBtn.disabled = view.guideLoading;
			refreshBtn.addEventListener("click", () => void session.loadGuide(true));
			row.append(refreshBtn, goDrill);
			gCard.append(row);

			if (view.guideLoading && !view.guide) {
				gCard.append(el("div", "muted", `Gia sư đang soạn khung bài nói A2+/B1 + từ vựng IPA cho ${test.code}…`));
			}
			if (view.guideError) {
				gCard.append(el("div", "", view.guideError));
			}
			if (view.guide) {
				if (view.guide.overviewVi) gCard.append(el("div", "", view.guide.overviewVi));
				if (view.guide.openingFrame) {
					const b = el("div", "sp-box");
					b.append(el("div", "muted", "Mở bài Part 2:"), el("div", "", view.guide.openingFrame));
					const listen = el("button", "btn btn-sm", "Nghe mẫu");
					listen.type = "button";
					listen.style.justifySelf = "start";
					listen.addEventListener("click", () => void session.speakSample(view.guide!.openingFrame));
					b.append(listen);
					gCard.append(b);
				}
				if (view.guide.part2Plans.length) {
					const h = el("div", "", "Khung 4 ý Part 2");
					h.style.fontWeight = "700";
					gCard.append(h);
					view.guide.part2Plans.forEach((plan, idx) => {
						const box = el("div", "sp-box");
						const pt = el("div", "", `Ý ${idx + 1}: ${plan.point}`);
						pt.style.fontWeight = "600";
						box.append(pt);
						if (plan.frame) box.append(el("div", "", `Khung: ${plan.frame}`));
						if (plan.sample) box.append(el("div", "muted", `VD: ${plan.sample}`));
						if (plan.tipVi) box.append(el("div", "muted", `Mẹo: ${plan.tipVi}`));
						const act = el("div", "phone-voice-controls");
						act.style.padding = "0";
						if (plan.sample) {
							const lBtn = el("button", "btn btn-sm", "Nghe mẫu");
							lBtn.type = "button";
							lBtn.addEventListener("click", () => void session.speakSample(plan.sample));
							act.append(lBtn);
						}
						const pBtn = el("button", "btn btn-sm", "Tập nói ý này");
						pBtn.type = "button";
						pBtn.addEventListener("click", () => {
							const targetIdx = view.items.findIndex((it) => it.kind === "part2-bullet" && it.bulletIndex === idx);
							if (targetIdx >= 0) session.selectItem(targetIdx);
							session.setTab("drill");
						});
						act.append(pBtn);
						box.append(act);
						gCard.append(box);
					});
				}
				if (view.guide.vocabulary.length) {
					const h = el("div", "", "Từ vựng & cụm ăn điểm");
					h.style.fontWeight = "700";
					gCard.append(h);
					view.guide.vocabulary.forEach((v, idx) => {
						const box = el("div", "sp-box");
						const phrase = el("div", "", `${v.phrase}${v.ipa ? ` ${v.ipa}` : ""}`);
						phrase.style.fontWeight = "600";
						box.append(phrase, el("div", "", v.meaningVi));
						if (v.example) box.append(el("div", "muted", v.example));
						const act = el("div", "phone-voice-controls");
						act.style.padding = "0";
						const lBtn = el("button", "btn btn-sm", "Nghe");
						lBtn.type = "button";
						lBtn.addEventListener("click", () => void session.speakSample(v.example || v.phrase));
						const fk = `vocab:${idx}:${v.phrase}`;
						const saved = view.savedFlashcards.includes(fk);
						const sBtn = el("button", "btn btn-sm", saved ? "✓ Đã lưu" : "+ Thẻ");
						sBtn.type = "button";
						sBtn.disabled = saved;
						sBtn.addEventListener("click", () => void session.saveToFlashcard(fk, {
							name: `${test.code} · ${v.phrase}`,
							question: `Nói cụm "${v.meaningVi}" bằng tiếng Anh (${test.title}):`,
							answer: `${v.phrase}${v.ipa ? ` ${v.ipa}` : ""}${v.example ? `\nVD: ${v.example}` : ""}`,
							statement: v.example,
						}));
						act.append(lBtn, sBtn);
						box.append(act);
						gCard.append(box);
					});
				}
				if (view.guide.pronunciationWatchouts.length) {
					const h = el("div", "", "Lưu ý phát âm hay sai");
					h.style.fontWeight = "700";
					gCard.append(h);
					for (const w of view.guide.pronunciationWatchouts) gCard.append(el("div", "muted", `• ${w}`));
				}
			}
			spStage.append(gCard);
			return;
		}

		// TAB 2: STEP-BY-STEP DRILL
		if (view.tab === "drill" && currentItem) {
			const dCard = el("div", "sp-card");
			const pills = el("div", "sp-pills");
			view.items.forEach((it, idx) => {
				const passed = view.passedIds.includes(it.id);
				const cls = "sp-pill" + (idx === view.itemIndex ? " active" : passed ? " done" : "");
				const lbl = `${passed ? "✓ " : ""}${idx + 1}. ${it.kind === "part2-bullet" ? `Ý ${(it.bulletIndex ?? 0) + 1}` : it.kind === "part2-full" ? "Ghép P2" : `P${it.part}`}`;
				const b = el("button", cls, lbl);
				b.type = "button";
				b.addEventListener("click", () => session.selectItem(idx));
				pills.append(b);
			});
			dCard.append(pills);

			const lblEl = el("div", "muted", currentItem.label);
			lblEl.style.fontSize = "12px";
			const qEl = el("div", "", currentItem.prompt);
			qEl.style.fontWeight = "600";
			qEl.style.fontSize = "15px";
			dCard.append(lblEl, qEl);

			const utilRow = el("div", "phone-voice-controls");
			utilRow.style.padding = "0";
			const hintBtn = el("button", "btn btn-sm", view.showHint ? "Ẩn gợi ý" : "Hiện gợi ý");
			hintBtn.type = "button";
			hintBtn.addEventListener("click", () => session.toggleHint());
			const listenQ = el("button", "btn btn-sm", "Nghe câu hỏi");
			listenQ.type = "button";
			listenQ.addEventListener("click", () => void session.speakSample(currentItem.bullet || currentItem.prompt));
			utilRow.append(hintBtn, listenQ);
			dCard.append(utilRow);

			if (view.showHint && (currentItem.frameHint || currentItem.tipVi)) {
				const hBox = el("div", "sp-box");
				if (currentItem.frameHint) hBox.append(el("div", "", `Khung: ${currentItem.frameHint}`));
				if (currentItem.tipVi) hBox.append(el("div", "muted", `Mẹo: ${currentItem.tipVi}`));
				if (currentItem.sampleHint) {
					hBox.append(el("div", "muted", `VD: ${currentItem.sampleHint}`));
					const lEx = el("button", "btn btn-sm", "Nghe ví dụ");
					lEx.type = "button";
					lEx.style.justifySelf = "start";
					lEx.addEventListener("click", () => void session.speakSample(currentItem.sampleHint!));
					hBox.append(lEx);
				}
				dCard.append(hBox);
			}

			const statusTxt =
				view.drillPhase === "recording" ? (view.muted ? "Mic đang tạm dừng." : "Đang thu giọng — nói tự nhiên, không cắt lời.")
				: view.drillPhase === "analyzing" ? "Gia sư đang nghe bản ghi âm để sửa phát âm & ngữ pháp…"
				: view.drillPhase === "feedback" ? "Xem nhận xét bên dưới rồi bấm Nói lại theo mẫu hoặc sang ý tiếp."
				: "Chạm nút dưới để bắt đầu tập nói.";
			dCard.append(el("div", "muted", statusTxt));

			if (view.drillPhase === "recording") {
				const clk = el("div", "sp-timer", formatClock(view.speakElapsedSec));
				clk.id = "sp-coach-clock";
				const meter = el("div", "sp-meter");
				const fill = el("div", "sp-meter-fill");
				fill.id = "sp-coach-meter";
				fill.style.width = `${Math.max(4, Math.round(view.micLevel * 100))}%`;
				meter.append(fill);
				dCard.append(clk, meter);
			}

			const actRow = el("div", "phone-voice-controls");
			if (view.drillPhase === "idle" || view.drillPhase === "feedback") {
				const recBtn = el("button", "btn btn-primary btn-block sp-big-btn", view.drillPhase === "feedback" ? "Nói lại theo mẫu (Shadow)" : "Bắt đầu nói");
				recBtn.type = "button";
				recBtn.addEventListener("click", () => void session.startDrillRecording());
				actRow.append(recBtn);
			} else if (view.drillPhase === "recording") {
				const subBtn = el("button", "btn btn-primary btn-block sp-big-btn", "Nói xong — Sửa ngay");
				subBtn.type = "button";
				subBtn.addEventListener("click", () => void session.submitDrillRecording());
				const mBtn = el("button", "btn btn-sm", view.muted ? "Bật mic" : "Tạm dừng");
				mBtn.type = "button";
				mBtn.addEventListener("click", () => session.toggleMute());
				const cBtn = el("button", "btn btn-sm", "Hủy");
				cBtn.type = "button";
				cBtn.addEventListener("click", () => session.cancelDrillRecording());
				actRow.append(subBtn, mBtn, cBtn);
			}
			const prevB = el("button", "btn btn-sm", "← Trước");
			prevB.type = "button";
			prevB.disabled = view.itemIndex === 0;
			prevB.addEventListener("click", () => session.prevItem());
			const nextB = el("button", "btn btn-sm", "Ý tiếp →");
			nextB.type = "button";
			nextB.disabled = view.itemIndex + 1 >= view.items.length;
			nextB.addEventListener("click", () => session.nextItem());
			actRow.append(prevB, nextB);
			dCard.append(actRow);
			if (view.feedbackError) dCard.append(el("div", "", view.feedbackError));
			spStage.append(dCard);

			if (view.feedback) {
				const fb = view.feedback;
				const fCard = el("div", "sp-card");
				const bCls = fb.verdict === "great" ? "sp-badge ok" : fb.verdict === "almost" ? "sp-badge mid" : "sp-badge bad";
				const badge = el("div", bCls, fb.scoreLabel);
				badge.style.justifySelf = "start";
				fCard.append(badge);
				if (fb.praiseVi) fCard.append(el("div", "", fb.praiseVi));
				if (view.lastAudioUrl) {
					const aBox = el("div", "sp-box");
					aBox.append(el("div", "muted", `Giọng của bạn (${view.lastDurationSec ?? 0}s)${fb.heardTranscript ? ` · "${fb.heardTranscript}"` : ""}`));
					const aEl = document.createElement("audio");
					aEl.controls = true;
					aEl.src = view.lastAudioUrl;
					aBox.append(aEl);
					fCard.append(aBox);
				}
				if (fb.pronunciationNotes.length) {
					const h = el("div", "", "Phát âm & độ trôi chảy");
					h.style.fontWeight = "700";
					fCard.append(h);
					for (const p of fb.pronunciationNotes) fCard.append(el("div", "", `• ${p}`));
				}
				if (fb.grammarFixes.length) {
					const h = el("div", "", "Sửa câu tự nhiên hơn");
					h.style.fontWeight = "700";
					fCard.append(h);
					for (const fix of fb.grammarFixes) {
						const bx = el("div", "sp-corr");
						bx.append(el("div", "sp-corr-said", fix.said));
						const bet = el("div", "", fix.better);
						bet.style.fontWeight = "600";
						bx.append(bet);
						if (fix.reason) bx.append(el("div", "muted", fix.reason));
						const rBtns = el("div", "phone-voice-controls");
						rBtns.style.padding = "0";
						const lBtn = el("button", "btn btn-sm", "Nghe");
						lBtn.type = "button";
						lBtn.addEventListener("click", () => void session.speakSample(fix.better));
						const fk = `fix:${currentItem.id}:${fix.better}`;
						const saved = view.savedFlashcards.includes(fk);
						const sBtn = el("button", "btn btn-sm", saved ? "✓ Đã lưu" : "+ Flashcard");
						sBtn.type = "button";
						sBtn.disabled = saved;
						sBtn.addEventListener("click", () => void session.saveToFlashcard(fk, {
							name: `${test.code} · Sửa câu`,
							question: `Sửa câu nói này tự nhiên hơn: "${fix.said}"`,
							answer: `${fix.better}${fix.reason ? `\n(${fix.reason})` : ""}`,
						}));
						rBtns.append(lBtn, sBtn);
						bx.append(rBtns);
						fCard.append(bx);
					}
				}
				if (fb.modelSentence) {
					const mBox = el("div", "sp-box");
					const mh = el("div", "", "Câu mẫu để đọc nhại (Shadow):");
					mh.style.fontWeight = "700";
					mBox.append(mh, el("div", "", fb.modelSentence));
					const lMod = el("button", "btn btn-sm", "Nghe mẫu đọc");
					lMod.type = "button";
					lMod.style.justifySelf = "start";
					lMod.addEventListener("click", () => void session.speakSample(fb.modelSentence));
					mBox.append(lMod);
					fCard.append(mBox);
				}
				if (fb.nextStepHintVi) fCard.append(el("div", "muted", fb.nextStepHintVi));
				spStage.append(fCard);
			}
			updateCoachTickInPlace(view);
			return;
		}

		// TAB 3: BILINGUAL / ENGLISH LIVE TUTOR
		if (view.tab === "live") {
			const lCard = el("div", "sp-card");
			const intro = el("div", "muted", "Nói tiếng Anh hoặc hỏi lại gia sư → bấm Nói xong để gửi trọn câu (không cắt ngang, phản hồi ~1.5s).");
			intro.style.fontSize = "12.5px";
			lCard.append(intro);
			if (view.config.language === "en") {
				const langSw = el("div", "sp-mode-switch");
				const biBtn = el("button", "sp-mode-btn" + (!view.liveEnglishOnly ? " active" : ""), "Song ngữ Việt–Anh");
				biBtn.type = "button";
				biBtn.addEventListener("click", () => session.setLiveEnglishOnly(false));
				const enBtn = el("button", "sp-mode-btn" + (view.liveEnglishOnly ? " active" : ""), "100% English");
				enBtn.type = "button";
				enBtn.addEventListener("click", () => session.setLiveEnglishOnly(true));
				langSw.append(biBtn, enBtn);
				lCard.append(langSw);
			}
			if (currentItem) {
				const box = el("div", "sp-box");
				box.append(el("div", "muted", currentItem.label), el("div", "", currentItem.prompt));
				if (currentItem.frameHint) box.append(el("div", "muted", `Khung: ${currentItem.frameHint}`));
				lCard.append(box);
			}
			const stLabel =
				view.liveStage === "connecting" ? "Đang kết nối Gia sư Gemini 4 Live…"
				: view.liveStage === "tutor-thinking" ? "Gia sư đang nghe và chuẩn bị sửa…"
				: view.liveStage === "tutor-speaking" ? "Gia sư đang sửa & đọc mẫu…"
				: view.liveStage === "listening" ? (view.muted ? "Mic tạm tắt." : "Đến lượt bạn nói tiếng Anh (không cắt lời).")
				: "Chạm nút dưới để gọi Gia sư Live.";
			lCard.append(el("div", "", stLabel));
			if (view.liveStage === "listening") {
				const meter = el("div", "sp-meter");
				const fill = el("div", "sp-meter-fill");
				fill.id = "sp-coach-meter";
				fill.style.width = `${Math.max(4, Math.round(view.micLevel * 100))}%`;
				meter.append(fill);
				const cap = el("div", "muted", view.liveCaption);
				cap.id = "sp-coach-live-cap";
				show(cap, !!view.liveCaption);
				lCard.append(meter, cap);
			}
			const row = el("div", "phone-voice-controls");
			if (view.liveStage === "idle" || view.liveStage === "error") {
				const go = el("button", "btn btn-primary btn-block sp-big-btn", "Bắt đầu gọi Gia sư Live");
				go.type = "button";
				go.addEventListener("click", () => void session.startLiveTutor());
				row.append(go);
			} else if (view.liveStage === "listening") {
				const done = el("button", "btn btn-primary btn-block sp-big-btn", "Nói xong — Nghe gia sư sửa");
				done.type = "button";
				done.addEventListener("click", () => session.finishLiveTurn());
				const mBtn = el("button", "btn btn-sm", view.muted ? "Bật mic" : "Tạm dừng");
				mBtn.type = "button";
				mBtn.addEventListener("click", () => session.toggleMute());
				row.append(done, mBtn);
				if (view.itemIndex + 1 < view.items.length) {
					const nx = el("button", "btn btn-sm", "Sang ý tiếp →");
					nx.type = "button";
					nx.addEventListener("click", () => session.advanceLiveTutorToNextItem());
					row.append(nx);
				}
			}
			if (view.liveStage !== "idle" && view.liveStage !== "error") {
				const stopB = el("button", "btn btn-sm", "Kết thúc gọi");
				stopB.type = "button";
				stopB.addEventListener("click", () => session.stopLiveTutor());
				row.append(stopB);
			}
			lCard.append(row);
			if (view.liveError) lCard.append(el("div", "", view.liveError));
			spStage.append(lCard);

			if (view.liveTurns.length) {
				const tCard = el("div", "sp-card");
				for (const turn of view.liveTurns) {
					const msg = el("div", "msg " + (turn.role === "learner" ? "user" : "assistant"));
					msg.append(el("div", "msg-role", turn.role === "learner" ? "Bạn" : "Gia sư Live"), el("div", "", turn.text));
					tCard.append(msg);
				}
				spStage.append(tCard);
			}
			updateCoachTickInPlace(view);
		}
	}

	function startSpeakingCoach(chosenTest?: SpeakingTestCard) {
		const deck = currentDeck();
		const test = chosenTest ?? currentTest();
		if (!deck || !test || active) return;
		if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== "function") {
			statusText("Mở link HTTPS của Mobile Companion và cho phép dùng mic.");
			return;
		}
		selectedTestId = test.id;
		statusText("");
		transcript.replaceChildren();
		const [provider, ...idParts] = spModel.value.split(":");
		const examinerModel = provider && idParts.length ? { provider, id: idParts.join(":") } : ORAL_EXAM_DEFAULT_EXAMINER;
		liveAbort = new AbortController();
		const session = new SpeakingCoachSession(
			{
				deckId: deck.id,
				deckTitle: deck.title,
				test,
				rubric: deck.rubric,
				language: deck.language,
				speed: (spSpeed.value === "normal" ? "normal" : "slow") as SpeakingSpeed,
				scope: (spScope.value || "part2-guided") as SpeakingCoachScope,
				examinerModel,
			},
			(view) => {
				if (active === session) renderCoachView(session, view);
			},
			transport,
		);
		active = session;
		monitorPairing(liveAbort.signal);
		controls();
		session.init();
	}

	function startSpeakingTest(chosenTest?: SpeakingTestCard) {
		const deck = currentDeck();
		const test = chosenTest ?? currentTest();
		if (!deck || !test || active) return;
		if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== "function") {
			statusText("Mở link HTTPS của Mobile Companion và cho phép dùng mic.");
			return;
		}
		selectedTestId = test.id;
		statusText("");
		transcript.replaceChildren();
		const [provider, ...idParts] = spModel.value.split(":");
		const examinerModel = provider && idParts.length ? { provider, id: idParts.join(":") } : ORAL_EXAM_DEFAULT_EXAMINER;
		liveAbort = new AbortController();
		const session = new SpeakingExamSession(
			{
				deckId: deck.id,
				deckTitle: deck.title,
				test,
				rubric: deck.rubric,
				language: deck.language,
				engine: (spEngine.value === "quota-saver" ? "quota-saver" : "gemini-live") as SpeakingEngineMode,
				speed: (spSpeed.value === "normal" ? "normal" : "slow") as SpeakingSpeed,
				showSubtitles: spSubtitles.checked,
				examinerModel,
			},
			(view) => {
				if (active === session) renderSpeakingView(session, view);
			},
			transport,
		);
		active = session;
		monitorPairing(liveAbort.signal);
		controls();
		void session.start();
	}

	function pickRandomSpeakingTest(andStart: boolean) {
		const deck = currentDeck();
		if (!deck?.tests.length || active) return;
		const unattempted = deck.tests.filter((t) => !deck.progress[t.id]);
		const pool = unattempted.length ? unattempted : deck.tests;
		const picked = pool[Math.floor(Math.random() * pool.length)]!;
		selectedTestId = picked.id;
		renderSpeakingPicker();
		if (andStart) {
			if (spSubMode === "coach") startSpeakingCoach(picked);
			else startSpeakingTest(picked);
		}
	}

	function lessonView(view: VoiceLessonView) {
		const labels: Record<VoiceLessonView["phase"], string> = {
			connecting: "Đang mở mic…", "preparing-speech": "Đang chuẩn bị giọng đọc…", speaking: "Gia sư đang nói…",
			listening: view.paused ? "Mic đang tắt." : view.liveCaption ? `Đang nghe: ${view.liveCaption}` : "Đang nghe bạn trả lời (nói xong bấm Nói xong).",
			processing: "Gia sư đang xử lý lượt trả lời…",
			done: "Đã kết thúc.", error: view.error ?? "Đã dừng.",
		};
		if (view.phase === "error" || view.phase === "done") stop(labels[view.phase]);
		else {
			statusText(labels[view.phase]);
			controls(view.phase === "listening" && !view.paused, view.phase === "listening", false, view.paused);
		}
	}

	function startLesson(id: string, signal: AbortSignal) {
		const mode: VoiceLessonMode = teacher.value === "gemini" ? "gemini" : "session";
		const language = (lessonLang.value === "en" || lessonLang.value === "bilingual" ? lessonLang.value : "vi") as VoiceLessonLanguage;
		const frameUrl = "/api/voice-lesson/mobile?chatId=" + encodeURIComponent(id);
		const session = new VoiceLessonSession(mode, async () => {
			const frame = await loadFrame(id, signal);
			if (frame.busy) throw new Error("Phiên học đang xử lý lượt trước. Hãy thử lại khi gia sư trả lời xong.");
			append("examiner", frame.speech);
			return frame;
		}, async (turn, frame, turnSignal) => {
			append("learner", turn.learner);
			const payload = { learner: turn.learner, tailId: frame.tailId };
			if (mode === "gemini") {
				await json(transport.request("/api/chats/" + encodeURIComponent(id) + "/voice-lesson", {
					method: "POST", signal: turnSignal, headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ ...payload, turnId: crypto.randomUUID(), tutor: turn.tutor }),
				}));
				append("examiner", turn.tutor);
				return loadFrame(id, turnSignal);
			}
			await json(transport.request(frameUrl, {
				method: "POST", signal: turnSignal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
			}));
			let next = await loadFrame(id, turnSignal);
			while (next.busy) {
				await new Promise((resolve) => setTimeout(resolve, 900));
				next = await loadFrame(id, turnSignal);
			}
			if (!next.speech.trim() || next.key === frame.key) throw new Error("Gia sư chưa gửi lời đáp. Hãy kiểm tra phiên học trên máy tính.");
			append("examiner", next.speech);
			return next;
		}, (view) => { if (active === session) lessonView(view); },
		(audio, text, sig, onSp, tr) => speakGeminiLive(audio, text, sig, onSp, tr, {
			language: language === "vi" ? "vi" : "en",
			speed: language === "vi" ? "normal" : "slow",
		}),
		mode === "session", transport, { language, manualTurn: language !== "vi" });
		activeChat = id;
		active = session;
		void session.start();
	}

	function examView(view: OralExamView, bankMode: boolean) {
		transcript.replaceChildren();
		for (const entry of view.entries) append(entry.role, entry.text);
		if (view.stage === "done" || view.stage === "error") {
			stop(view.error ?? (view.entries.some((entry) => entry.role === "learner") ? "Đã kết thúc buổi vấn đáp." : "Phiên chưa có câu trả lời để đánh giá."));
			return;
		}
		statusText(view.examinerError ?? {
			connecting: "Đang kết nối Gemini Live…", reconnecting: "Đang kết nối lại…", ending: "Đang tổng kết…",
			active: view.speaking ? "Giám khảo đang nói…" : view.muted ? "Mic đang tắt."
				: view.questionStep === "preparing" ? "Đang chuẩn bị giọng giám khảo…"
				: view.questionStep === "processing" ? "Giám khảo đang xem câu trả lời…" : "Bạn có thể trả lời bằng giọng nói.",
		}[view.stage]);
		controls(bankMode && view.questionStep === "answering" && !view.muted,
			view.stage === "active" && (bankMode ? view.questionStep === "answering" : !view.speaking),
			bankMode && !!view.examinerError, view.muted);
	}

	function startExam() {
		if (!prepared) return;
		const [provider, ...idParts] = instructor.value.split(":");
		const setup: OralExamSetup = {
			...prepared,
			language: examLanguage.value === "en" ? "en" : "vi",
			instructions: instructions.value.trim(),
			examinerModel: provider && idParts.length ? { provider, id: idParts.join(":") } : prepared.examinerModel,
		};
		const subject = topic.value.trim() || (source.value ? source.selectedOptions[0]?.text : "") || bank.files?.[0]?.name || "";
		const session = setup.questions?.length
			? new OralExamBank(subject, { ...setup, questions: setup.questions }, order.value === "shuffle" ? "shuffle" : "file",
				(view) => { if (active === session) examView(view, true); }, transport)
			: new OralExamSession(subject, (view) => { if (active === session) examView(view, false); }, undefined, setup, transport);
		active = session;
		void session.start();
	}

	spModeCoachBtn.addEventListener("click", () => { spSubMode = "coach"; syncForm(); });
	spModeMockBtn.addEventListener("click", () => { spSubMode = "mock"; syncForm(); });
	spDeckSelect.addEventListener("change", () => {
		selectedDeckId = spDeckSelect.value;
		const deck = currentDeck();
		if (deck?.tests[0]) selectedTestId = deck.tests[0].id;
		renderSpeakingPicker();
	});
	spRandomBtn.addEventListener("click", () => pickRandomSpeakingTest(true));

	kind.addEventListener("change", () => { statusText(""); void prepareExam(); syncForm(); });
	source.addEventListener("change", () => { void prepareExam(); });
	bank.addEventListener("change", () => { void prepareExam(); });
	topic.addEventListener("input", syncForm);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (active || start.disabled) return;
		if (kind.value === "speaking") {
			if (spSubMode === "coach") startSpeakingCoach();
			else startSpeakingTest();
			return;
		}
		if (!window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== "function") {
			statusText("Mở link HTTPS của Mobile Companion và cho phép dùng mic.");
			return;
		}
		transcript.replaceChildren();
		liveAbort = new AbortController();
		if (kind.value === "exam") startExam();
		else startLesson(source.value, liveAbort.signal);
		if (active && liveAbort) {
			monitorPairing(liveAbort.signal);
			controls();
		}
	});
	answer.addEventListener("click", () => {
		if (active instanceof VoiceLessonSession) active.finishTurn();
		else if (active instanceof OralExamBank) active.finishAnswer();
	});
	pause.addEventListener("click", () => {
		if (active instanceof VoiceLessonSession) active.togglePause();
		else if (active instanceof OralExamBank || active instanceof OralExamSession) active.toggleMute();
	});
	retry.addEventListener("click", () => { if (active instanceof OralExamBank) active.retryTurn(); });
	end.addEventListener("click", () => {
		if (active instanceof VoiceLessonSession) stop("Đã dừng học bằng giọng nói.");
		else if (active instanceof OralExamBank || active instanceof OralExamSession) active.finish();
	});

	document.addEventListener("lh-phone-tab", (event) => {
		if ((event as CustomEvent<string>).detail !== "voice") {
			setupAbort?.abort();
			stop();
			return;
		}
		void loadChoices().then(() => prepareExam()).catch((error) => statusText(displayError(error)));
	});
	element("reader-voice").addEventListener("click", () => {
		const button = element("reader-voice");
		const id = button.dataset.chatId;
		if (!id) return;
		kind.value = "lesson";
		if (!Array.from(source.options).some((item) => item.value === id)) source.add(option(button.dataset.title ?? "Phiên đang mở", id));
		source.value = id;
		element("tab-voice").click();
		syncForm();
	});
	window.addEventListener("pagehide", () => { setupAbort?.abort(); stop(); });
	syncForm();
}

mountPhoneVoice();
