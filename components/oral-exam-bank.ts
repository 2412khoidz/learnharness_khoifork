import { ORAL_EXAM_MAX_ENTRY, ORAL_EXAM_SAVE_BATCH, orderBankQuestions, readBankTurn, type OralExamBankOrder, type OralExamBankTurn, type OralExamEntry, type OralExamSetup, type OralQuestionFollowUp } from "@/src/core";
import { OralExamAudio } from "./oral-exam-audio";
import { speakGeminiLive } from "./gemini-live-reader";
import { VoiceLessonSession, type LessonFrame, type VoiceLessonView } from "./voice-lesson-session";
import type { OralExamView } from "./oral-exam-session";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

export class OralExamBank {
	private readonly abort = new AbortController();
	private chatId?: string;
	private voice?: VoiceLessonSession;
	private entries: OralExamEntry[] = [];
	private index = 0;
	private readonly questions: string[];
	private turns: OralQuestionFollowUp[] = [];
	private currentQuestion: string;
	private questionAnswered = false;
	private savedCount = 0;
	private revision = 0;
	private ending = false;
	private complete = false;
	private closing?: Promise<LessonFrame>;
	private phase?: VoiceLessonView;
	private examinerError?: string;
	private retryExaminer?: () => void;

	constructor(private readonly topic: string, private readonly setup: OralExamSetup & { questions: string[] },
		order: OralExamBankOrder,
		private readonly onView: (view: OralExamView) => void,
		private readonly transport: VoiceTransport = desktopVoiceTransport) {
		this.questions = orderBankQuestions(setup.questions, order);
		this.currentQuestion = this.questions[0] ?? "";
	}

	start() {
		this.publish("connecting");
		this.voice = new VoiceLessonSession("session", async () => {
			const response = await this.transport.request("/api/chats", {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ oralExamTopic: this.topic, oralExamSourceChatId: this.setup.sourceChatId }), signal: this.abort.signal,
			});
			const result = await response.json() as { id?: string };
			if (!response.ok || !result.id) throw new Error("Không tạo được phiên vấn đáp.");
			this.abort.signal.throwIfAborted();
			this.chatId = result.id;
			return this.frame();
		}, turn => this.accept(turn.learner), view => {
			this.phase = view;
			if (view.phase === "error") this.publish("error", view.error);
			else if (view.phase === "done") this.publish("done");
			else this.publish(this.ending ? "ending" : view.phase === "connecting" ? "connecting" : "active");
		}, (audio, text, signal, onSpeaking) => this.read(audio, text, signal, onSpeaking), true, this.transport);
		void this.voice.start();
	}

	finishAnswer() { this.voice?.finishTurn(); }
	toggleMute() { this.voice?.togglePause(); }
	retryTurn() { this.retryExaminer?.(); }

	finish() {
		if (this.ending) return;
		this.ending = true;
		this.publish("ending");
		this.retryTurn();
		if (this.voice?.finishTurn() || this.phase?.phase === "processing") return;
		this.voice?.dispose();
		void this.close().then(async ({ speech }) => {
			if (speech && !this.abort.signal.aborted) {
				const playback = new OralExamAudio(undefined, this.transport.workletUrl);
				try {
					await speakGeminiLive(playback, speech, this.abort.signal, undefined, this.transport);
				} finally {
					playback.close();
				}
			}
			this.publish("done");
		}).catch(error => this.publish("error", error instanceof Error ? error.message : "Chưa kết thúc được buổi vấn đáp."));
	}

	dispose() {
		this.abort.abort();
		this.retryTurn();
		this.voice?.dispose();
	}

	save() {
		void this.flush(this.complete).then(() => this.publish(this.complete ? "done" : "active")).catch(() => this.publish("error", "Chưa lưu được bản chép."));
	}

	private publish(stage: OralExamView["stage"], error?: string) {
		if (this.abort.signal.aborted) return;
		this.onView({
			stage, error, chatId: this.chatId, muted: !!this.phase?.paused, speaking: this.phase?.phase === "speaking",
			examinerError: this.ending ? undefined : this.examinerError,
			saved: this.savedCount === this.entries.length, saveError: !!error && this.savedCount < this.entries.length,
			questionStep: this.phase?.phase === "listening" ? "answering" : this.phase?.phase === "speaking" ? "reading"
				: this.phase?.phase === "preparing-speech" ? "preparing" : "processing",
			entries: this.complete || this.ending || this.questionAnswered ? this.entries : [...this.entries, { role: "examiner", text: this.currentQuestion }],
		});
	}

	private frame(speech = this.currentQuestion): LessonFrame {
		return { key: String(this.entries.length), tailId: null, speech, context: "" };
	}

	private async read(audio: OralExamAudio, speech: string, signal: AbortSignal, onSpeaking?: () => void) {
		while (!signal.aborted) {
			try {
				return await speakGeminiLive(audio, speech, signal, onSpeaking, this.transport);
			} catch (error) {
				signal.throwIfAborted();
				if (this.ending) throw error;
				await this.waitForRetry(error instanceof Error ? error.message : "Chưa phát được lời giám khảo.");
			}
		}
	}

	private async accept(answer: string): Promise<LessonFrame> {
		this.add("examiner", this.currentQuestion);
		this.add("learner", answer);
		this.questionAnswered = true;
		this.turns.push({ question: this.currentQuestion, answer });
		if (!this.ending) this.publish("active");
		await this.flush(false);
		if (this.ending) return this.close();
		const turn = await this.askExaminer();
		this.abort.signal.throwIfAborted();
		if (this.ending || !turn) return this.close();
		this.add("examiner", turn.feedback);
		await this.flush(false);
		if (this.ending) return this.close();
		const next = turn.followUp || this.advance();
		if (!next) {
			const final = await this.close();
			return { ...final, speech: this.afterFeedback(turn.feedback, final.speech) };
		}
		this.currentQuestion = next;
		this.questionAnswered = false;
		return this.frame(this.afterFeedback(turn.feedback, next));
	}

	private afterFeedback(feedback: string, next: string) {
		return next ? feedback + "\n\n" + next : feedback;
	}

	private advance() {
		this.turns = [];
		return this.questions[++this.index];
	}

	private async askExaminer(): Promise<OralExamBankTurn | undefined> {
		let error = "Model giám khảo chưa gửi được nhận xét cho câu này.";
		const body = JSON.stringify({
			question: this.questions[this.index], turns: this.turns,
			instructions: this.setup.instructions, context: this.setup.context, model: this.setup.examinerModel,
		});
		while (!this.ending && !this.abort.signal.aborted) {
			try {
				const response = await this.transport.request("/api/oral-exam/follow-up", {
					method: "POST", headers: { "Content-Type": "application/json" }, body, signal: this.abort.signal,
				});
				const result = await response.json();
				if (response.ok) {
					const turn = readBankTurn(result, this.turns.map(item => item.question), this.turns.length === 1);
					if (turn) return turn;
				} else if (typeof result?.error === "string") error = result.error;
			} catch {
				// Hold this turn until the learner retries or ends the exam.
			}
			if (this.ending || this.abort.signal.aborted) return;
			await this.waitForRetry(error);
		}
	}

	private async waitForRetry(error: string) {
		await new Promise<void>(resolve => {
			this.retryExaminer = resolve;
			this.examinerError = error;
			this.publish("active");
		});
		this.retryExaminer = undefined;
		this.examinerError = undefined;
		if (!this.ending) this.publish("active");
	}

	private add(role: OralExamEntry["role"], text: string) {
		for (let offset = 0; offset < text.length; offset += ORAL_EXAM_MAX_ENTRY) {
			this.entries.push({ role, text: text.slice(offset, offset + ORAL_EXAM_MAX_ENTRY) });
		}
	}

	private close() {
		return this.closing ??= this.finishRecord();
	}

	private async finishRecord(): Promise<LessonFrame> {
		this.ending = true;
		this.publish("ending");
		await this.flush(false);
		let feedback = "";
		if (this.entries.some(entry => entry.role === "learner")) {
			try {
				const response = await this.transport.request("/api/chats/" + this.chatId + "/oral-exam/feedback", {
					method: "POST", headers: { "Content-Type": "application/json" }, signal: this.abort.signal,
					body: JSON.stringify({ model: this.setup.examinerModel }),
				});
				const result = await response.json().catch(() => null) as { text?: string } | null;
				if (response.ok && result?.text) feedback = result.text;
			} catch {
				// Save the transcript even when feedback is unavailable.
			}
			if (feedback) this.add("examiner", feedback);
		}
		this.complete = true;
		await this.flush(true);
		return { ...this.frame(feedback), key: "finished", done: true };
	}

	private async flush(finish: boolean) {
		if (!this.chatId || (!finish && this.savedCount === this.entries.length)) return;
		do {
			const entries = this.entries.slice(this.savedCount, this.savedCount + ORAL_EXAM_SAVE_BATCH);
			const finished = finish && this.savedCount + entries.length === this.entries.length;
			const response = await this.transport.request("/api/chats/" + this.chatId + "/oral-exam", {
				method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ revision: ++this.revision, startIndex: this.savedCount, entries, finished }),
			});
			if (!response.ok) throw new Error("Chưa lưu được bản chép.");
			this.savedCount += entries.length;
		} while (this.savedCount < this.entries.length);
	}
}
