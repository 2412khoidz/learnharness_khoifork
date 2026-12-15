import { ORAL_EXAM_DEFAULT_EXAMINER, type ModelCatalogResponse, type OralExamSetup, type VoiceLessonMode } from "@/src/core";
import { speakGeminiLive } from "./gemini-live-reader";
import { OralExamBank } from "./oral-exam-bank";
import { OralExamSession, type OralExamView } from "./oral-exam-session";
import { VoiceLessonSession, type LessonFrame, type VoiceLessonView } from "./voice-lesson-session";
import type { VoiceTransport } from "./voice-transport";

type LessonInfo = LessonFrame & { busy: boolean; examinerModel?: OralExamSetup["examinerModel"] };
type PhoneSession = { id: string; title: string; oralExam?: boolean };
type SourceContent = { context?: string; questions?: string[] };
type VoiceSession = VoiceLessonSession | OralExamBank | OralExamSession;

function element<T extends HTMLElement = HTMLElement>(id: string) {
	return document.getElementById(id) as T;
}

function show(target: HTMLElement, visible: boolean) {
	target.classList.toggle("hidden", !visible);
}

function option(label: string, value: string) {
	return new Option(label, value);
}

function displayError(error: unknown) {
	if (error instanceof DOMException && error.name === "NotAllowedError") return "Hãy cho phép trình duyệt dùng mic rồi thử lại.";
	if (error instanceof DOMException && error.name === "NotFoundError") return "Điện thoại chưa tìm thấy mic.";
	return error instanceof Error ? error.message : "Chưa mở được phiên giọng nói.";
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
	const source = element<HTMLSelectElement>("phone-voice-source");
	const teacher = element<HTMLSelectElement>("phone-voice-teacher");
	const instructor = element<HTMLSelectElement>("phone-voice-examiner");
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
	let active: VoiceSession | undefined;
	let liveAbort: AbortController | undefined;
	let setupAbort: AbortController | undefined;
	let ping: ReturnType<typeof setInterval> | undefined;
	let activeChat: string | undefined;
	let catalog: ModelCatalogResponse | undefined;
	let loading: Promise<void> | undefined;
	let prepared: OralExamSetup | undefined;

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

	function syncForm() {
		const exam = kind.value === "exam";
		show(element("phone-voice-exam"), exam);
		show(element("phone-voice-lesson"), !exam);
		show(element("phone-voice-bank-options"), exam && !!bank.files?.length);
		start.disabled = !!active || (exam ? !prepared || !(topic.value.trim() || source.value || bank.files?.length) : !source.value);
	}

	async function loadChoices() {
		loading ??= Promise.all([
			json<{ recentSessions: PhoneSession[] }>(fetch(base + "/companion", { cache: "no-store" })).then(data => {
				const sessions = (data.recentSessions ?? []).filter(item => !item.oralExam);
				const previous = source.value;
				const previousTitle = source.selectedOptions[0]?.text;
				source.replaceChildren(option("Chọn phiên học", ""), ...sessions.map(item => option(item.title, item.id)));
				if (previous) {
					if (previousTitle && !sessions.some(item => item.id === previous)) source.add(option(previousTitle, previous));
					source.value = previous;
				}
			}),
			json<ModelCatalogResponse>(transport.request("/api/models")).then(data => {
				catalog = data;
				const previous = instructor.value;
				const available = new Set(data.providers.filter(provider => provider.keyPresent).map(provider => provider.id));
				instructor.replaceChildren(option("Model của phiên", ""), ...data.models
					.filter(model => ["chatgpt", "google"].includes(model.provider) && available.has(model.provider)
						&& model.input.includes("text") && !/-tts\b|-live\b|-image\b|transcribe/i.test(model.id))
					.map(model => option((model.provider === "chatgpt" ? "ChatGPT · " : "") + model.name, model.provider + ":" + model.id)));
				if (Array.from(instructor.options).some(item => item.value === previous)) instructor.value = previous;
			}),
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
			instructor.options[0]!.text = "Model mặc định · " + (catalog?.models.find(model => model.id === examinerModel.id && model.provider === examinerModel.provider)?.name ?? examinerModel.id);
			prepared = { ...content, sourceChatId, examinerModel };
			statusText("");
		} catch (error) {
			if (!controller.signal.aborted) statusText(displayError(error));
		} finally {
			if (!controller.signal.aborted) syncForm();
		}
	}

	function controls(canAnswer = false, canPause = false, canRetry = false, paused = false) {
		show(answer, canAnswer);
		show(pause, canPause);
		show(retry, canRetry);
		show(end, !!active);
		pause.textContent = paused ? "Bật mic" : "Tắt mic";
		form.querySelectorAll<HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("select,input,textarea")
			.forEach(field => { field.disabled = !!active; });
		syncForm();
	}

	function stop(message?: string) {
		const chatId = activeChat;
		const session = active;
		active = undefined;
		activeChat = undefined;
		session?.dispose();
		liveAbort?.abort();
		liveAbort = undefined;
		if (ping) clearInterval(ping);
		ping = undefined;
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
				await new Promise(resolve => setTimeout(resolve, 900));
				next = await loadFrame(id, turnSignal);
			}
			if (!next.speech.trim() || next.key === frame.key) throw new Error("Gia sư chưa gửi lời đáp. Hãy kiểm tra phiên học trên máy tính.");
			append("examiner", next.speech);
			return next;
		}, view => { if (active === session) lessonView(view); }, speakGeminiLive, mode === "session", transport);
		activeChat = id;
		active = session;
		void session.start();
	}

	function examView(view: OralExamView, bankMode: boolean) {
		transcript.replaceChildren();
		for (const entry of view.entries) append(entry.role, entry.text);
		if (view.stage === "done" || view.stage === "error") {
			stop(view.error ?? (view.entries.some(entry => entry.role === "learner") ? "Đã kết thúc buổi vấn đáp." : "Phiên chưa có câu trả lời để đánh giá."));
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
		const setup = {
			...prepared,
			instructions: instructions.value.trim(),
			examinerModel: provider && idParts.length ? { provider, id: idParts.join(":") } : prepared.examinerModel,
		};
		const subject = topic.value.trim() || (source.value ? source.selectedOptions[0]?.text : "") || bank.files?.[0]?.name || "";
		const session = setup.questions?.length
			? new OralExamBank(subject, { ...setup, questions: setup.questions }, order.value === "shuffle" ? "shuffle" : "file",
				view => { if (active === session) examView(view, true); }, transport)
			: new OralExamSession(subject, view => { if (active === session) examView(view, false); }, undefined, setup, transport);
		active = session;
		void session.start();
	}

	kind.addEventListener("change", () => { statusText(""); void prepareExam(); });
	source.addEventListener("change", () => { void prepareExam(); });
	bank.addEventListener("change", () => { void prepareExam(); });
	topic.addEventListener("input", syncForm);
	form.addEventListener("submit", event => {
		event.preventDefault();
		if (active || start.disabled) return;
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
		else active?.toggleMute();
	});
	retry.addEventListener("click", () => { if (active instanceof OralExamBank) active.retryTurn(); });
	end.addEventListener("click", () => {
		if (active instanceof VoiceLessonSession) stop("Đã dừng học bằng giọng nói.");
		else active?.finish();
	});

	document.addEventListener("lh-phone-tab", event => {
		if ((event as CustomEvent<string>).detail !== "voice") {
			setupAbort?.abort();
			stop();
			return;
		}
		void loadChoices().then(() => prepareExam()).catch(error => statusText(displayError(error)));
	});
	element("reader-voice").addEventListener("click", () => {
		const button = element("reader-voice");
		const id = button.dataset.chatId;
		if (!id) return;
		kind.value = "lesson";
		if (!Array.from(source.options).some(item => item.value === id)) source.add(option(button.dataset.title ?? "Phiên đang mở", id));
		source.value = id;
		element("tab-voice").click();
		syncForm();
	});
	window.addEventListener("pagehide", () => { setupAbort?.abort(); stop(); });
	syncForm();
}

mountPhoneVoice();
