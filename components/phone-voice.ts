import {
	ORAL_EXAM_DEFAULT_EXAMINER,
	type ModelCatalogResponse,
	type OralExamSetup,
	type SpeakingDeck,
	type SpeakingEngineMode,
	type SpeakingSpeed,
	type SpeakingTestCard,
	type VoiceLessonMode,
} from "@/src/core";
import { speakGeminiLive } from "./gemini-live-reader";
import { OralExamBank } from "./oral-exam-bank";
import { OralExamSession, type OralExamView } from "./oral-exam-session";
import { SpeakingExamSession, type SpeakingExamView } from "./speaking-exam-session";
import { VoiceLessonSession, type LessonFrame, type VoiceLessonView } from "./voice-lesson-session";
import type { VoiceTransport } from "./voice-transport";

type LessonInfo = LessonFrame & { busy: boolean; examinerModel?: OralExamSetup["examinerModel"] };
type PhoneSession = { id: string; title: string; oralExam?: boolean };
type SourceContent = { context?: string; questions?: string[] };
type VoiceSession = VoiceLessonSession | OralExamBank | OralExamSession | SpeakingExamSession;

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

	// Speaking exam DOM elements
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
	let lastSpRenderKey = "";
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
		const runningSpeaking = active instanceof SpeakingExamSession;
		show(form, !runningSpeaking);
		show(spStage, runningSpeaking || !spStage.classList.contains("hidden") && spStage.childElementCount > 0 && isSpeaking);
		show(element("phone-voice-speaking"), isSpeaking);
		show(sourceWrap, !isSpeaking);
		show(element("phone-voice-exam"), isExam);
		show(element("phone-voice-lesson"), isLesson);
		show(element("phone-voice-bank-options"), isExam && !!bank.files?.length);

		if (isSpeaking) {
			const test = currentTest();
			start.textContent = test ? `Bắt đầu ${test.code}` : "Bắt đầu";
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
		const isSpeaking = active instanceof SpeakingExamSession;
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
		if (andStart) startSpeakingTest(picked);
	}

	function lessonView(view: VoiceLessonView) {
		const labels: Record<VoiceLessonView["phase"], string> = {
			connecting: "Đang mở mic…", "preparing-speech": "Đang chuẩn bị giọng đọc…", speaking: "Gia sư đang nói…",
			listening: view.paused ? "Mic đang tắt." : "Đang nghe bạn trả lời.", processing: "Gia sư đang xử lý lượt trả lời…",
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
		}, (view) => { if (active === session) lessonView(view); }, speakGeminiLive, mode === "session", transport);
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
			startSpeakingTest();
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
