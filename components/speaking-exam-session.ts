import {
	DICTATION_SAMPLE_RATE,
	ORAL_EXAM_MAX_ENTRY,
	ORAL_EXAM_MODEL,
	ORAL_EXAM_SAVE_BATCH,
	type OralExamEntry,
	type SpeakingDeck,
	type SpeakingEngineMode,
	type SpeakingExamConfig,
	type SpeakingGradeReport,
	type SpeakingTurnRecord,
} from "@/src/core";
import { reserveOralMicrophone } from "./dictation-state";
import { OralExamAudio } from "./oral-exam-audio";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const LIVE_CONNECT_TIMEOUT_MS = 15_000;
const LIVE_SILENCE_TOLERANCE_MS = 15_000;
const LIVE_POST_GENERATION_MS = 900;
const LIVE_HARD_TURN_TIMEOUT_MS = 35_000;
const TOKEN_REUSABLE_MS = 29 * 60_000;

export type SpeakingStage =
	| "connecting"
	| "examiner-speaking"
	| "prep"
	| "listening"
	| "transcribing"
	| "grading"
	| "done"
	| "error";

export interface SpeakingRecordingClip {
	part: 1 | 2 | 3;
	questionIndex: number;
	question: string;
	url: string;
	durationSec: number;
	wavBase64: string;
}

export interface SpeakingStepDescriptor {
	part: 1 | 2 | 3;
	questionIndex: number;
	label: string;
	spokenPrompt: string;
	displayQuestion: string;
	needsPrep?: boolean;
}

export interface SpeakingExamView {
	stage: SpeakingStage;
	config: SpeakingExamConfig;
	chatId?: string;
	stepIndex: number;
	totalSteps: number;
	currentPart: 1 | 2 | 3;
	stepLabel: string;
	currentPrompt: string;
	examinerThinking?: boolean;
	showSubtitles: boolean;
	muted: boolean;
	micLevel: number;
	prepRemainingSec: number;
	speakElapsedSec: number;
	liveCaption: string;
	notes: string;
	turns: SpeakingTurnRecord[];
	recordings: SpeakingRecordingClip[];
	report?: SpeakingGradeReport;
	updatedDeck?: SpeakingDeck;
	notice?: string;
	error?: string;
	canRetryGrade?: boolean;
}

export interface SpeakingAudioDriver {
	open(onAudio: (data: string, rate: number) => void, onLevel?: (rms: number) => void): Promise<void>;
	mute(muted: boolean): void;
	play(encoded: string): void;
	playWave(bytes: ArrayBuffer): Promise<void>;
	stopPlayback(): void;
	remainingPlaybackMs(): number;
	close(): void;
}

interface LiveEvent {
	setupComplete?: object;
	sessionResumptionUpdate?: { resumable?: boolean; newHandle?: string };
	goAway?: { timeLeft?: string };
	error?: { code?: number; status?: string; message?: string };
	serverContent?: {
		modelTurn?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
		inputTranscription?: { text?: string };
		outputTranscription?: { text?: string };
		interrupted?: boolean;
		generationComplete?: boolean;
		turnComplete?: boolean;
	};
}

interface LiveTurnOutcome {
	gotAudio: boolean;
	interrupted: boolean;
	disconnected: boolean;
}

interface PendingExaminerTurn {
	fallbackControlText?: string;
	controlFallbackSent: boolean;
	audioChunks: string[];
	transcript: string;
	gotAudio: boolean;
	generationComplete: boolean;
	turnComplete: boolean;
	settled: boolean;
	watchdogTimer?: ReturnType<typeof setTimeout>;
	postGenTimer?: ReturnType<typeof setTimeout>;
	playbackTimer?: ReturnType<typeof setTimeout>;
	hardTimeout?: ReturnType<typeof setTimeout>;
	resolve: (outcome: LiveTurnOutcome) => void;
}

function decodeBase64Bytes(b64: string): Uint8Array {
	const raw = atob(b64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

function concatUint8(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function encodeWavBytes(pcm: Uint8Array, sampleRate: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(out.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF");
	view.setUint32(4, 36 + pcm.byteLength, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	ascii(36, "data");
	view.setUint32(40, pcm.byteLength, true);
	out.set(pcm, 44);
	return out;
}

/** Downsample mono 16-bit PCM to ~8kHz so mobile audio-native grading uploads stay fast (~16 KB/s). */
function downsamplePcm16(pcm16: Uint8Array, sourceRate: number, targetRate = 8_000): { pcm: Uint8Array; sampleRate: number } {
	const factor = Math.max(1, Math.floor(sourceRate / targetRate));
	if (factor <= 1) return { pcm: pcm16, sampleRate: sourceRate };
	const totalSamples = Math.floor(pcm16.byteLength / 2);
	const outSamples = Math.floor(totalSamples / factor);
	if (!outSamples) return { pcm: pcm16, sampleRate: sourceRate };
	const src = new DataView(pcm16.buffer, pcm16.byteOffset, totalSamples * 2);
	const out = new Uint8Array(outSamples * 2);
	const dst = new DataView(out.buffer);
	for (let i = 0; i < outSamples; i++) {
		let sum = 0;
		for (let k = 0; k < factor; k++) {
			sum += src.getInt16((i * factor + k) * 2, true);
		}
		dst.setInt16(i * 2, Math.round(sum / factor), true);
	}
	return { pcm: out, sampleRate: Math.max(1, Math.round(sourceRate / factor)) };
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
}

function joinTranscriptChunk(prev: string, next: string): string {
	if (!next) return prev;
	if (!prev) return next.trimStart();
	const needSpace = !/\s$/.test(prev) && !/^[\s.,!?;:)'"\]]/.test(next) && /[.!?)]$/.test(prev);
	return needSpace ? `${prev} ${next}` : prev + next;
}

export function buildSpeakingExamSteps(config: SpeakingExamConfig): SpeakingStepDescriptor[] {
	const { test, language } = config;
	const isEn = language === "en";
	const steps: SpeakingStepDescriptor[] = [];

	if (test.part1Intro?.trim()) {
		steps.push({
			part: 1,
			questionIndex: 0,
			label: "Part 1 · Chào & xác nhận tên",
			spokenPrompt: test.part1Intro.trim(),
			displayQuestion: test.part1Intro.trim(),
		});
	}
	test.part1Questions.forEach((q, i) => {
		const idx = test.part1Intro?.trim() ? i + 1 : i;
		steps.push({
			part: 1,
			questionIndex: idx,
			label: `Part 1 · Câu ${i + 1}/${test.part1Questions.length}`,
			spokenPrompt: i === 0 && !test.part1Intro?.trim()
				? (isEn ? `Hello. Let's start Part 1. ${q}` : `Chào bạn. Bắt đầu Phần 1. ${q}`)
				: q,
			displayQuestion: q,
		});
	});

	steps.push({
		part: 2,
		questionIndex: 0,
		label: "Part 2 · Nói theo chủ đề (1–2 phút)",
		spokenPrompt: isEn
			? "Thank you. Now let's move to Part 2. Look at the candidate card. You have one minute to prepare."
			: "Cảm ơn bạn. Bây giờ sang Phần 2. Bạn hãy xem thẻ đề trên màn hình và chuẩn bị trong một phút.",
		displayQuestion: test.part2Prompt,
		needsPrep: true,
	});

	test.part3Questions.forEach((q, i) => {
		steps.push({
			part: 3,
			questionIndex: i,
			label: `Part 3 · Câu hỏi phụ ${i + 1}/${test.part3Questions.length}`,
			spokenPrompt: i === 0
				? (isEn
					? `Thank you. Now let's move to Part 3. I will ask you a few follow-up questions about your topic. First question: ${q}`
					: `Cảm ơn bạn. Sang Phần 3 với các câu hỏi mở rộng. Câu thứ nhất: ${q}`)
				: q,
			displayQuestion: q,
		});
	});

	return steps;
}

export function buildLiveSystemInstruction(config: SpeakingExamConfig, steps: SpeakingStepDescriptor[]): string {
	const isEn = config.language === "en";
	const part2StepNumber = steps.findIndex((s) => s.needsPrep) + 1;
	const closingLine = isEn
		? "Thank you. That is the end of the speaking test. Please wait a moment while I prepare your score and feedback."
		: "Cảm ơn bạn. Bài thi nói đã kết thúc. Đang tổng hợp điểm và nhận xét chi tiết.";

	const scriptLines = steps.map((step, i) => {
		const num = i + 1;
		const tag = step.needsPrep ? `Part 2 — ${config.test.part2PrepSeconds}s prep BEFORE speaking` : `Part ${step.part}`;
		const lines = [`- STEP ${num} [${tag}]: ${JSON.stringify(step.spokenPrompt)}`];
		if (step.needsPrep && config.test.part2Bullets.length > 0) {
			lines.push("  Candidate card points (for your reference while listening — do not read all bullets aloud during the prep intro):");
			config.test.part2Bullets.forEach((bullet, idx) => {
				lines.push(`    ${idx + 1}. ${bullet}`);
			});
		}
		return lines.join("\n");
	});
	scriptLines.push(`- CLOSING [After STEP ${steps.length}]: ${JSON.stringify(closingLine)}`);

	if (isEn) {
		const pace = config.speed === "slow"
			? "Speak clearly at a slightly slow, well-enunciated pace suitable for an A2 university learner."
			: "Speak clearly at a natural, friendly pace.";
		return [
			`You are a friendly, patient English speaking examiner conducting "${config.test.code}: ${config.test.title}".`,
			pace,
			"Follow the EXAM SCRIPT below strictly in order, ONE step per turn.",
			"",
			"STRICT TURN-TAKING RULES:",
			"1. Stay completely silent while the candidate is speaking. Never interrupt them.",
			"2. Ask ONLY ONE step per turn, then stop immediately and wait for the candidate's answer.",
			"3. Never answer the questions yourself, never lecture, and never give long feedback during the test.",
			"4. After each candidate audio answer ends: give ONE brief natural reaction (2–5 words, e.g. 'Nice to meet you!', 'Thank you.', 'That sounds great.'), then immediately speak the exact next STEP in order.",
			part2StepNumber > 0
				? `5. SPECIAL RULE FOR STEP ${part2StepNumber} (Part 2): After reading STEP ${part2StepNumber} ('You have one minute to prepare...'), STOP and wait silently until the app sends a [CONTROL] message saying preparation time is up. Do NOT ask Part 3 until after the candidate finishes their 1–2 minute Part 2 talk.`
				: "5. Move smoothly through all steps in exact sequence.",
			`6. After the candidate finishes STEP ${steps.length}, say the CLOSING line briefly and stop.`,
			"7. Whenever the app sends a [CONTROL] text message, obey it immediately and stay synced to the STEP number it specifies.",
			"",
			"EXAM SCRIPT:",
			...scriptLines,
		].join("\n");
	}

	const paceVi = config.speed === "slow"
		? "Nói chậm rãi, rõ chữ, thân thiện."
		: "Nói tự nhiên, rõ ràng, thân thiện.";
	return [
		`Bạn là giám khảo thi nói đang hỏi bài "${config.test.code}: ${config.test.title}".`,
		paceVi,
		"Thực hiện đúng KỊCH BẢN THI bên dưới theo thứ tự, mỗi lượt chỉ nói ĐÚNG MỘT BƯỚC.",
		"",
		"QUY TẮC BẮT BUỘC:",
		"1. Giữ im lặng hoàn toàn khi thí sinh đang nói. Tuyệt đối không ngắt lời.",
		"2. Mỗi lượt chỉ hỏi đúng MỘT bước rồi dừng lại chờ thí sinh trả lời.",
		"3. Không tự trả lời thay thí sinh, không giảng bài hay nhận xét dài trong lúc đang thi.",
		"4. Sau khi thí sinh trả lời xong một lượt âm thanh: phản hồi ngắn gọn tự nhiên (2–5 từ, ví dụ 'Cảm ơn bạn.'), rồi đọc ngay BƯỚC kế tiếp theo đúng thứ tự.",
		part2StepNumber > 0
			? `5. QUY TẮC CHO BƯỚC ${part2StepNumber} (Part 2): Sau khi đọc hướng dẫn chuẩn bị, DỪNG lại chờ tín hiệu [CONTROL] từ ứng dụng báo hết giờ chuẩn bị rồi mới mời thí sinh trình bày.`
			: "5. Đi lần lượt từng bước cho đến hết đề.",
		`6. Sau khi thí sinh trả lời xong BƯỚC ${steps.length}, đọc câu CLOSING rồi dừng.`,
		"7. Khi ứng dụng gửi tin nhắn [CONTROL], luôn làm theo ngay và bám đúng số BƯỚC được chỉ định.",
		"",
		"KỊCH BẢN THI:",
		...scriptLines,
	].join("\n");
}

function speakBrowserTts(text: string, language: "en" | "vi", speed: "slow" | "normal", signal: AbortSignal): Promise<boolean> {
	if (typeof window === "undefined" || typeof window.speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
		return Promise.resolve(false);
	}
	return new Promise<boolean>((resolve) => {
		if (signal.aborted) { resolve(false); return; }
		try {
			window.speechSynthesis.cancel();
			const utter = new SpeechSynthesisUtterance(text);
			utter.lang = language === "en" ? "en-GB" : "vi-VN";
			utter.rate = language === "en" ? (speed === "slow" ? 0.84 : 0.98) : (speed === "slow" ? 0.9 : 1.0);
			const voices = window.speechSynthesis.getVoices?.() ?? [];
			const preferred = language === "en"
				? voices.find((v) => /^en-(GB|US)/i.test(v.lang) && /natural|google|samantha|daniel|aria|jenny|libby/i.test(v.name))
					?? voices.find((v) => /^en-(GB|US)/i.test(v.lang))
					?? voices.find((v) => /^en/i.test(v.lang))
				: voices.find((v) => /^vi/i.test(v.lang));
			if (preferred) utter.voice = preferred;
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(guard);
				signal.removeEventListener("abort", onAbort);
				resolve(ok);
			};
			const onAbort = () => {
				try { window.speechSynthesis.cancel(); } catch {}
				finish(false);
			};
			const guard = setTimeout(() => finish(true), Math.max(8_000, text.length * 140));
			signal.addEventListener("abort", onAbort, { once: true });
			utter.onend = () => finish(true);
			utter.onerror = () => finish(false);
			window.speechSynthesis.speak(utter);
		} catch {
			resolve(false);
		}
	});
}

function liveTokenErrorMessage(code?: string): string {
	switch (code) {
		case "google_setup":
			return "Chưa cấu hình Google API key cho Gemini 4 Live";
		case "google_access":
			return "Google từ chối quyền truy cập Gemini 4 Live";
		case "quota":
			return "Gemini 4 Live đã chạm hạn mức";
		default:
			return "Không kết nối được Gemini 4 Live";
	}
}

export class SpeakingExamSession {
	private readonly abort = new AbortController();
	private readonly steps: SpeakingStepDescriptor[];
	private readonly liveSystemInstruction: string;
	private activeEngine: SpeakingEngineMode;
	private stage: SpeakingStage = "connecting";
	private chatId?: string;
	private stepIndex = 0;
	private examinerThinking = false;
	private showSubtitles: boolean;
	private muted = false;
	private micLevel = 0;
	private prepRemainingSec = 0;
	private speakElapsedSec = 0;
	private liveCaption = "";
	private notes = "";
	private turns: SpeakingTurnRecord[] = [];
	private recordings: SpeakingRecordingClip[] = [];
	private report?: SpeakingGradeReport;
	private updatedDeck?: SpeakingDeck;
	private notice?: string;
	private error?: string;
	private canRetryGrade = false;

	private audio?: SpeakingAudioDriver;
	private releaseMic?: () => void;
	private wakeLock?: { release(): Promise<void> };
	private prepTimer?: ReturnType<typeof setInterval>;
	private speakTimer?: ReturnType<typeof setInterval>;
	private resolvePrep?: () => void;
	private resolveListen?: (action: "submit" | "skip") => void;
	private retryListenReset?: () => void;
	private replaying = false;
	private earlyFinishRequested = false;
	private captureHandler?: (b64: string, rate: number) => void;
	private levelHandler?: (rms: number) => void;
	private savedEntryCount = 0;
	private saveRevision = 0;
	private disposed = false;

	// Persistent single Gemini 4 Live WebSocket state
	private liveSocket?: WebSocket;
	private liveReady = false;
	private liveGoAway = false;
	private liveResumeHandle?: string;
	private liveCredential?: { token: string; reusableUntil: number };
	private liveActivityOpen = false;
	private liveAudioBytesSent = 0;
	private pendingRecordedAudio: { pcm: Uint8Array; sampleRate: number } | null = null;
	private liveIntentionalClose = false;
	private pendingExaminerTurn?: PendingExaminerTurn;
	private lastPromptAudioChunks: string[] = [];
	private activeTurnTranscript = "";
	private trailingTranscriptTurn?: SpeakingTurnRecord;
	private trailingTranscriptRaw = "";
	private createChatPromise?: Promise<void>;

	constructor(
		private readonly config: SpeakingExamConfig,
		private readonly onView: (view: SpeakingExamView) => void,
		private readonly transport: VoiceTransport = desktopVoiceTransport,
		private readonly audioFactory?: (sampleRate: number, workletUrl: string) => SpeakingAudioDriver,
	) {
		this.steps = buildSpeakingExamSteps(config);
		this.liveSystemInstruction = buildLiveSystemInstruction(config, this.steps);
		this.activeEngine = config.engine;
		this.showSubtitles = config.showSubtitles;
	}

	async start() {
		this.publish();
		const { signal } = this.abort;
		try {
			const lease = reserveOralMicrophone();
			if (!lease) throw new Error("Mic đang được dùng. Hãy dừng chế độ ghi âm khác rồi thử lại.");
			this.releaseMic = lease;
			if (!this.audioFactory && (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode)) {
				throw new Error("Trình duyệt chưa hỗ trợ thu âm. Hãy mở bằng HTTPS (Mobile Companion) hoặc bản desktop.");
			}
			await this.acquireWakeLock();
			this.audio = this.audioFactory
				? this.audioFactory(DICTATION_SAMPLE_RATE, this.transport.workletUrl)
				: new OralExamAudio(DICTATION_SAMPLE_RATE, this.transport.workletUrl);

			// Run mic initialization + Gemini 4 Live handshake IN PARALLEL to minimize cold start!
			// History chat is created lazily on the first actual learner answer so exiting early leaves zero empty records.
			const openAudioPromise = this.audio
				.open(
					(data, rate) => this.captureHandler?.(data, rate),
					(rms) => {
						this.micLevel = Math.min(1, rms * 10);
						this.levelHandler?.(rms);
					},
				)
				.then(() => {
					this.audio?.mute(true);
				});

			const connectLivePromise =
				this.activeEngine === "gemini-live"
					? this.connectLiveSocket().catch((err) => {
						if (signal.aborted) throw err;
						const reason = err instanceof Error ? err.message : "Gemini 4 Live tạm bận";
						this.fallbackToQuotaSaver(`${reason} — đã tự chuyển sang chế độ giọng máy + STT để bạn vẫn thi được.`);
					})
					: Promise.resolve();

			await Promise.all([openAudioPromise, connectLivePromise]);
			signal.throwIfAborted();

			let promptAlreadySpoken = false;
			let closingAlreadySpoken = false;
			this.stepIndex = 0;

			while (this.stepIndex < this.steps.length && !this.earlyFinishRequested) {
				signal.throwIfAborted();
				const currentIndex = this.stepIndex;
				const step = this.steps[currentIndex]!;

				if (!promptAlreadySpoken) {
					this.stage = "examiner-speaking";
					this.examinerThinking = true;
					this.liveCaption = "";
					this.speakElapsedSec = 0;
					this.publish();
					await this.speakStepPrompt(step, currentIndex + 1, currentIndex === 0);
					signal.throwIfAborted();
					if (this.earlyFinishRequested) break;
				}
				promptAlreadySpoken = false;

				if (step.needsPrep && this.config.test.part2PrepSeconds > 0) {
					await this.runPrep(this.config.test.part2PrepSeconds);
					signal.throwIfAborted();
					if (this.earlyFinishRequested) break;
					const startSpeak = this.config.language === "en"
						? "Your preparation time is up. Please begin speaking now. Speak for one to two minutes."
						: "Hết thời gian chuẩn bị. Mời bạn bắt đầu trình bày trong một đến hai phút.";
					this.stage = "examiner-speaking";
					this.examinerThinking = true;
					this.publish();
					await this.speakPart2Begin(startSpeak, currentIndex + 1);
					signal.throwIfAborted();
					if (this.earlyFinishRequested) break;
				}

				// If GoAway arrived while idle before opening mic, transparently resume now!
				if (this.activeEngine === "gemini-live" && this.liveGoAway && this.liveResumeHandle && !this.liveActivityOpen) {
					await this.reconnectLiveSocket(this.liveResumeHandle).catch(() => {});
				}

				const listenOutcome = await this.listenTurn(step);
				signal.throwIfAborted();

				if (this.earlyFinishRequested) break;

				const nextIndex = currentIndex + 1;
				const nextStep = this.steps[nextIndex];

				if (this.activeEngine === "gemini-live") {
					if (nextStep) {
						// Advance immediately into the next step and let Gemini 4 Live respond natively from audio!
						this.stepIndex = nextIndex;
						this.stage = "examiner-speaking";
						this.examinerThinking = true;
						this.liveCaption = "";
						this.speakElapsedSec = 0;
						this.publish();
						const spokeLive = await this.advanceLiveAfterAnswer(nextStep, nextIndex + 1, listenOutcome.action === "skip");
						signal.throwIfAborted();
						if (this.earlyFinishRequested) break;
						promptAlreadySpoken = spokeLive;
					} else {
						// Final step completed — let Gemini 4 Live speak closing remark natively!
						this.stepIndex = this.steps.length;
						this.stage = "examiner-speaking";
						this.examinerThinking = true;
						this.publish();
						closingAlreadySpoken = await this.advanceLiveToClosing(listenOutcome.action === "skip");
						signal.throwIfAborted();
					}
				} else {
					this.stepIndex = nextIndex;
				}
			}

			if (!this.earlyFinishRequested && !closingAlreadySpoken) {
				const wrapUp = this.closingText();
				this.stage = "examiner-speaking";
				this.examinerThinking = true;
				this.publish();
				await this.speakQuotaSaverExaminer(wrapUp).catch(() => {});
				signal.throwIfAborted();
			}

			await this.gradeAndSave();
		} catch (error) {
			if (!this.disposed && !signal.aborted) {
				this.stage = "error";
				this.error = error instanceof Error ? error.message : "Phiên thi nói đã dừng đột ngột.";
				this.releaseHardware();
				this.publish();
			}
		}
	}

	setNotes(value: string) {
		this.notes = value.slice(0, 2_000);
		this.publish();
	}

	toggleSubtitles() {
		this.showSubtitles = !this.showSubtitles;
		this.publish();
	}

	toggleMute() {
		if (this.stage !== "listening") return;
		this.muted = !this.muted;
		this.audio?.mute(this.muted);
		this.publish();
	}

	skipPrep() {
		if (this.stage === "prep") this.resolvePrep?.();
	}

	finishAnswer() {
		if (this.stage === "listening") this.resolveListen?.("submit");
	}

	retryCurrentAnswer() {
		if (this.stage === "listening") this.retryListenReset?.();
	}

	skipCurrentQuestion() {
		if (this.stage === "listening") this.resolveListen?.("skip");
	}

	async repeatPrompt() {
		if (this.stage !== "listening" || this.replaying) return;
		const step = this.steps[this.stepIndex];
		if (!step) return;
		this.replaying = true;
		const wasMuted = this.muted;
		this.audio?.mute(true);
		this.stage = "examiner-speaking";
		this.examinerThinking = false;
		this.publish();
		try {
			if (this.lastPromptAudioChunks.length > 0 && this.audio) {
				// 0ms instant local replay in the exact Gemini 4 Live examiner voice (zero quota, zero WS disruption!)
				this.audio.stopPlayback();
				for (const chunk of this.lastPromptAudioChunks) {
					this.audio.play(chunk);
				}
				await this.waitPlaybackDrain();
			} else {
				await this.speakQuotaSaverExaminer(step.displayQuestion);
			}
		} catch {
			// Ignore replay errors and return cleanly to listening
		} finally {
			this.replaying = false;
			if (!this.disposed && !this.abort.signal.aborted && !this.earlyFinishRequested) {
				this.stage = "listening";
				this.muted = wasMuted;
				this.audio?.mute(this.muted);
				this.publish();
			}
		}
	}

	async finishEarlyAndGrade() {
		if (this.stage === "done" || this.stage === "grading") return;
		this.earlyFinishRequested = true;
		this.audio?.stopPlayback();
		if (this.pendingExaminerTurn) {
			this.settlePendingExaminerTurn(this.pendingExaminerTurn, {
				gotAudio: false,
				interrupted: true,
				disconnected: false,
			});
		}
		if (this.stage === "prep") this.resolvePrep?.();
		if (this.stage === "listening") {
			this.resolveListen?.(this.liveAudioBytesSent > 0 || this.speakElapsedSec > 0 ? "submit" : "skip");
		}
	}

	async retryGrade() {
		if (this.stage !== "error" || !this.canRetryGrade) return;
		this.error = undefined;
		this.canRetryGrade = false;
		await this.gradeAndSave();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.abort.abort();
		this.resolvePrep?.();
		this.resolveListen?.("skip");
		if (this.pendingExaminerTurn) {
			this.settlePendingExaminerTurn(this.pendingExaminerTurn, {
				gotAudio: false,
				interrupted: true,
				disconnected: true,
			});
		}
		this.releaseHardware();
		for (const clip of this.recordings) {
			try { URL.revokeObjectURL(clip.url); } catch {}
		}
		this.recordings = [];
	}

	private closingText(): string {
		return this.config.language === "en"
			? "Thank you. That is the end of the speaking test. Please wait a moment while I prepare your score and feedback."
			: "Cảm ơn bạn. Bài thi nói đã kết thúc. Đang tổng hợp điểm và nhận xét chi tiết.";
	}

	private fallbackToQuotaSaver(notice: string) {
		this.activeEngine = "quota-saver";
		this.closeLiveSocket();
		this.notice = notice;
		this.publish();
	}

	private releaseHardware() {
		clearInterval(this.prepTimer);
		clearInterval(this.speakTimer);
		this.prepTimer = undefined;
		this.speakTimer = undefined;
		this.captureHandler = undefined;
		this.levelHandler = undefined;
		this.retryListenReset = undefined;
		this.closeLiveSocket();
		try { if (typeof window !== "undefined") window.speechSynthesis?.cancel(); } catch {}
		this.audio?.close();
		this.audio = undefined;
		this.releaseMic?.();
		this.releaseMic = undefined;
		void this.wakeLock?.release().catch(() => {});
		this.wakeLock = undefined;
	}

	private async acquireWakeLock() {
		try {
			const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } };
			if (nav.wakeLock?.request) {
				this.wakeLock = await nav.wakeLock.request("screen");
			}
		} catch {
			// Wake lock is optional best-effort
		}
	}

	private closeLiveSocket() {
		const socket = this.liveSocket;
		this.liveSocket = undefined;
		this.liveReady = false;
		this.liveActivityOpen = false;
		this.liveIntentionalClose = true;
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
			try { socket.close(); } catch {}
		}
	}

	private sendLive(payload: object): boolean {
		if (!this.liveSocket || this.liveSocket.readyState !== WebSocket.OPEN) return false;
		try {
			this.liveSocket.send(JSON.stringify(payload));
			return true;
		} catch {
			return false;
		}
	}

	private async connectLiveSocket(resumeHandle?: string): Promise<void> {
		const { signal } = this.abort;
		const requestedAt = Date.now();
		if (!resumeHandle || !this.liveCredential || this.liveCredential.reusableUntil <= requestedAt) {
			const response = await this.transport.request("/api/oral-exam/token", {
				method: "POST",
				signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
			});
			const { token, code } = (await response.json().catch(() => ({}))) as { token?: string; code?: string };
			signal.throwIfAborted();
			if (!response.ok || !token) {
				throw new Error(liveTokenErrorMessage(code));
			}
			this.liveCredential = { token, reusableUntil: requestedAt + TOKEN_REUSABLE_MS };
		}

		this.closeLiveSocket();
		this.liveIntentionalClose = false;
		this.liveGoAway = false;

		const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(this.liveCredential.token)}`);
		socket.binaryType = "arraybuffer";
		this.liveSocket = socket;

		const isEn = this.config.language === "en";
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				if (err) reject(err);
				else resolve();
			};
			const onAbort = () => finish(new Error("aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				if (this.liveSocket === socket) this.closeLiveSocket();
				finish(new Error("Gemini 4 Live không phản hồi kịp lúc."));
			}, LIVE_CONNECT_TIMEOUT_MS);

			socket.onopen = () => {
				if (this.liveSocket !== socket) return;
				const ok = this.sendLive({
					setup: {
						model: `models/${ORAL_EXAM_MODEL}`,
						generationConfig: { responseModalities: ["AUDIO"] },
						systemInstruction: { parts: [{ text: this.liveSystemInstruction }] },
						inputAudioTranscription: isEn ? { languageCodes: ["en-US"] } : {},
						outputAudioTranscription: isEn ? { languageCodes: ["en-US"] } : {},
						// Proven on live gemini-4-live: automaticActivityDetection with a generous
						// 15s silence tolerance avoids cutting off A2 learners AND guarantees instant
						// audioStreamEnd:true response (~400ms inputTx, ~840ms first audio chunk).
						realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: LIVE_SILENCE_TOLERANCE_MS } },
						sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
						contextWindowCompression: { slidingWindow: {} },
					},
				});
				if (!ok) finish(new Error("Không gửi được cấu hình Gemini 4 Live."));
			};

			socket.onmessage = ({ data }) => {
				if (this.liveSocket !== socket) return;
				let event: LiveEvent;
				try {
					event = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as LiveEvent;
				} catch {
					return;
				}
				if (event.setupComplete && !this.liveReady) {
					this.liveReady = true;
					finish();
				}
				this.handleLiveEvent(event);
			};

			socket.onerror = () => {
				if (this.liveSocket !== socket) return;
				if (!settled) finish(new Error("Không kết nối được Gemini 4 Live."));
			};

			socket.onclose = ({ reason }) => {
				if (this.liveSocket !== socket) return;
				const wasIntentional = this.liveIntentionalClose;
				this.liveSocket = undefined;
				this.liveReady = false;
				this.liveActivityOpen = false;
				if (!settled) {
					const isQuota = /quota|resource.exhausted|rate.limit/i.test(reason || "");
					finish(new Error(isQuota ? liveTokenErrorMessage("quota") : "Kết nối Gemini 4 Live đã ngắt."));
					return;
				}
				if (wasIntentional || this.disposed) return;
				if (/quota|resource.exhausted|rate.limit/i.test(reason || "")) {
					this.fallbackToQuotaSaver("Gemini 4 Live đã chạm hạn mức — đã tự chuyển sang chế độ giọng máy + STT.");
				}
				if (this.pendingExaminerTurn) {
					this.settlePendingExaminerTurn(this.pendingExaminerTurn, {
						gotAudio: this.pendingExaminerTurn.gotAudio,
						interrupted: false,
						disconnected: true,
					});
				}
			};
		});
	}

	private async reconnectLiveSocket(resumeHandle?: string): Promise<boolean> {
		if (this.activeEngine !== "gemini-live" || this.disposed) return false;
		if (resumeHandle) {
			try {
				await this.connectLiveSocket(resumeHandle);
				return true;
			} catch {
				// Fall through to fresh token reconnect
			}
		}
		try {
			this.liveResumeHandle = undefined;
			this.liveCredential = undefined;
			await this.connectLiveSocket();
			return true;
		} catch (err) {
			if (this.abort.signal.aborted) throw err;
			const reason = err instanceof Error ? err.message : "Gemini 4 Live tạm ngắt";
			this.fallbackToQuotaSaver(`${reason} — đã tự chuyển sang chế độ giọng máy + STT để tiếp tục thi.`);
			return false;
		}
	}

	private async ensureLiveSocket(): Promise<boolean> {
		if (this.activeEngine !== "gemini-live") return false;
		if (this.liveSocket?.readyState === WebSocket.OPEN && this.liveReady) return true;
		return this.reconnectLiveSocket(this.liveResumeHandle);
	}

	private handleLiveEvent(event: LiveEvent) {
		if (event.error) {
			const isQuota = event.error.code === 429 || event.error.status === "RESOURCE_EXHAUSTED";
			if (isQuota) {
				this.fallbackToQuotaSaver("Gemini 4 Live đã chạm hạn mức — đã tự chuyển sang chế độ giọng máy + STT.");
			}
			if (this.pendingExaminerTurn) {
				this.settlePendingExaminerTurn(this.pendingExaminerTurn, {
					gotAudio: this.pendingExaminerTurn.gotAudio,
					interrupted: false,
					disconnected: true,
				});
			}
			return;
		}

		const resume = event.sessionResumptionUpdate;
		if (resume?.resumable && resume.newHandle) {
			this.liveResumeHandle = resume.newHandle;
		}
		if (event.goAway) {
			this.liveGoAway = true;
		}

		const content = event.serverContent;
		if (!content) return;

		// Passive live transcription of the candidate's voice (ZERO blocking!)
		const inText = content.inputTranscription?.text;
		if (inText) {
			if (this.stage === "listening" && this.liveActivityOpen) {
				this.activeTurnTranscript = joinTranscriptChunk(this.activeTurnTranscript, inText);
				const clean = this.activeTurnTranscript.trim();
				if (clean !== this.liveCaption) {
					this.liveCaption = clean;
					this.publish();
				}
			} else if (this.trailingTranscriptTurn) {
				this.trailingTranscriptRaw = joinTranscriptChunk(this.trailingTranscriptRaw, inText);
				const clean = this.trailingTranscriptRaw.trim();
				if (clean) {
					this.trailingTranscriptTurn.answer = clean;
				}
			}
		}

		// Never play unsolicited model audio while the candidate is still speaking or prepping.
		const pending = this.pendingExaminerTurn;
		if (!pending || pending.settled) return;

		if (content.interrupted) {
			this.audio?.stopPlayback();
			pending.audioChunks = [];
			this.settlePendingExaminerTurn(pending, {
				gotAudio: false,
				interrupted: true,
				disconnected: false,
			});
			return;
		}

		if (content.outputTranscription?.text) {
			pending.transcript += content.outputTranscription.text;
		}

		for (const part of content.modelTurn?.parts ?? []) {
			if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) {
				// STREAMING PLAYBACK: play each PCM chunk IMMEDIATELY on arrival (<1s first-byte latency!)
				this.audio?.play(part.inlineData.data);
				pending.audioChunks.push(part.inlineData.data);
				if (pending.hardTimeout) {
					clearTimeout(pending.hardTimeout);
					pending.hardTimeout = setTimeout(() => {
						if (!pending.settled) this.finishPendingTurnAfterPlayback(pending);
					}, LIVE_HARD_TURN_TIMEOUT_MS);
				}
				if (!pending.gotAudio) {
					pending.gotAudio = true;
					clearTimeout(pending.watchdogTimer);
					pending.watchdogTimer = undefined;
					if (this.examinerThinking) {
						this.examinerThinking = false;
						this.publish();
					}
				}
			}
		}

		if (content.generationComplete) {
			pending.generationComplete = true;
			if (pending.gotAudio && !pending.turnComplete && !pending.postGenTimer) {
				pending.postGenTimer = setTimeout(() => {
					if (!pending.settled) this.finishPendingTurnAfterPlayback(pending);
				}, LIVE_POST_GENERATION_MS);
			}
		}

		if (content.turnComplete) {
			// Guard against an empty turnComplete from audioStreamEnd before the actual response streams!
			if (!pending.gotAudio && !pending.fallbackControlText) return;
			pending.turnComplete = true;
			clearTimeout(pending.postGenTimer);
			pending.postGenTimer = undefined;

			// If an empty/silent turn completed and a fallback nudge exists, send it once!
			if (!pending.gotAudio && pending.fallbackControlText && !pending.controlFallbackSent) {
				pending.controlFallbackSent = true;
				pending.turnComplete = false;
				pending.generationComplete = false;
				clearTimeout(pending.watchdogTimer);
				pending.watchdogTimer = undefined;
				this.sendLive({ realtimeInput: { text: pending.fallbackControlText } });
				return;
			}
			this.finishPendingTurnAfterPlayback(pending);
		}
	}

	private finishPendingTurnAfterPlayback(pending: PendingExaminerTurn) {
		if (pending.settled || pending.playbackTimer) return;
		clearTimeout(pending.watchdogTimer);
		clearTimeout(pending.postGenTimer);
		clearTimeout(pending.hardTimeout);
		const remaining = this.audio?.remainingPlaybackMs() ?? 0;
		const delay = remaining > 0 ? remaining + 60 : 0;
		if (delay === 0) {
			this.settlePendingExaminerTurn(pending, {
				gotAudio: pending.gotAudio,
				interrupted: false,
				disconnected: false,
			});
			return;
		}
		pending.playbackTimer = setTimeout(() => {
			this.settlePendingExaminerTurn(pending, {
				gotAudio: pending.gotAudio,
				interrupted: false,
				disconnected: false,
			});
		}, delay);
	}

	private settlePendingExaminerTurn(pending: PendingExaminerTurn, outcome: LiveTurnOutcome) {
		if (pending.settled) return;
		pending.settled = true;
		clearTimeout(pending.watchdogTimer);
		clearTimeout(pending.postGenTimer);
		clearTimeout(pending.playbackTimer);
		clearTimeout(pending.hardTimeout);
		if (this.pendingExaminerTurn === pending) {
			this.pendingExaminerTurn = undefined;
		}
		if (outcome.gotAudio && pending.audioChunks.length > 0) {
			this.lastPromptAudioChunks = [...pending.audioChunks];
		}
		this.examinerThinking = false;
		pending.resolve(outcome);
	}

	private runLiveExaminerTurn(
		trigger: () => boolean,
		fallbackControlText?: string,
		armWatchdog = false,
	): Promise<LiveTurnOutcome> {
		const { signal } = this.abort;
		return new Promise<LiveTurnOutcome>((resolve) => {
			if (signal.aborted || this.earlyFinishRequested) {
				resolve({ gotAudio: false, interrupted: true, disconnected: false });
				return;
			}
			const pending: PendingExaminerTurn = {
				fallbackControlText,
				controlFallbackSent: false,
				audioChunks: [],
				transcript: "",
				gotAudio: false,
				generationComplete: false,
				turnComplete: false,
				settled: false,
				resolve,
			};
			this.pendingExaminerTurn = pending;

			const onAbort = () => {
				this.settlePendingExaminerTurn(pending, { gotAudio: false, interrupted: true, disconnected: false });
			};
			signal.addEventListener("abort", onAbort, { once: true });
			const origResolve = pending.resolve;
			pending.resolve = (outcome) => {
				signal.removeEventListener("abort", onAbort);
				origResolve(outcome);
			};

			if (!trigger()) {
				this.settlePendingExaminerTurn(pending, { gotAudio: false, interrupted: false, disconnected: true });
				return;
			}

			if (armWatchdog && fallbackControlText) {
				pending.watchdogTimer = setTimeout(() => {
					if (!pending.settled && !pending.gotAudio && !pending.controlFallbackSent) {
						pending.controlFallbackSent = true;
						this.sendLive({ realtimeInput: { text: fallbackControlText } });
					}
				}, 3_000);
			}

			pending.hardTimeout = setTimeout(() => {
				if (!pending.settled) {
					this.settlePendingExaminerTurn(pending, {
						gotAudio: pending.gotAudio,
						interrupted: false,
						disconnected: !pending.gotAudio,
					});
				}
			}, LIVE_HARD_TURN_TIMEOUT_MS);
		});
	}

	private async speakLiveControl(controlText: string, fallbackText: string): Promise<boolean> {
		const ok = await this.ensureLiveSocket();
		if (!ok) {
			await this.speakQuotaSaverExaminer(fallbackText);
			return false;
		}
		this.audio?.mute(true);
		let outcome = await this.runLiveExaminerTurn(
			() => this.sendLive({ realtimeInput: { text: controlText } }),
			undefined,
			false,
		);
		if (this.abort.signal.aborted || this.earlyFinishRequested) return false;
		if (outcome.gotAudio) return true;

		// One transparent reconnect attempt if the socket dropped before producing audio
		if (outcome.disconnected && this.activeEngine === "gemini-live") {
			const reconnected = await this.reconnectLiveSocket(this.liveResumeHandle);
			if (reconnected) {
				outcome = await this.runLiveExaminerTurn(
					() => this.sendLive({ realtimeInput: { text: controlText } }),
					undefined,
					false,
				);
				if (outcome.gotAudio) return true;
			}
		}

		// Seamless fallback so the candidate never gets stuck
		await this.speakQuotaSaverExaminer(fallbackText);
		return false;
	}

	private paceHint(): string {
		if (this.config.language === "en") {
			return this.config.speed === "slow"
				? "Speak clearly and slightly slowly for an A2 English learner."
				: "Speak clearly and naturally in English.";
		}
		return this.config.speed === "slow" ? "Nói tiếng Việt chậm rãi, rõ ràng." : "Nói tiếng Việt tự nhiên, rõ ràng.";
	}

	private async speakStepPrompt(step: SpeakingStepDescriptor, stepNumber: number, isOpening: boolean): Promise<void> {
		if (this.activeEngine !== "gemini-live") {
			await this.speakQuotaSaverExaminer(step.spokenPrompt);
			return;
		}
		const controlText = isOpening
			? `You are a friendly speaking examiner. ${this.paceHint()} Say ONLY this exact opening line and nothing else: ${JSON.stringify(step.spokenPrompt)}`
			: `${this.paceHint()} Say ONLY this exact STEP ${stepNumber} line and nothing else: ${JSON.stringify(step.spokenPrompt)}`;
		await this.speakLiveControl(controlText, step.spokenPrompt);
	}

	private async speakPart2Begin(text: string, stepNumber: number): Promise<void> {
		if (this.activeEngine !== "gemini-live") {
			await this.speakQuotaSaverExaminer(text);
			return;
		}
		const controlText = `${this.paceHint()} Preparation time is over for STEP ${stepNumber}. Say ONLY this short instruction and stop: ${JSON.stringify(text)}`;
		await this.speakLiveControl(controlText, text);
	}

	private burstSendAudio(recorded: { pcm: Uint8Array; sampleRate: number } | null) {
		if (!recorded || recorded.pcm.byteLength < 640) return false;
		// Compact >45s clips (e.g. 2-min Part 2 talk) to 8kHz so burst-flush completes in <0.5s even on 4G
		const payload = recorded.pcm.byteLength > recorded.sampleRate * 2 * 45
			? downsamplePcm16(recorded.pcm, recorded.sampleRate, 8_000)
			: recorded;
		for (let off = 0; off < payload.pcm.byteLength; off += 16_384) {
			const slice = payload.pcm.subarray(off, Math.min(off + 16_384, payload.pcm.byteLength));
			this.sendLive({
				realtimeInput: {
					audio: {
						data: bytesToBase64(slice),
						mimeType: `audio/pcm;rate=${payload.sampleRate}`,
					},
				},
			});
		}
		this.sendLive({ realtimeInput: { audioStreamEnd: true } });
		return true;
	}

	private async advanceLiveAfterAnswer(nextStep: SpeakingStepDescriptor, _nextStepNumber: number, wasSkipped: boolean): Promise<boolean> {
		const promptText = wasSkipped
			? `${this.paceHint()} Skip the previous question and say ONLY: ${JSON.stringify(nextStep.spokenPrompt)}`
			: `${this.paceHint()} Give a warm 2-4 word acknowledgment of what the candidate just said, then say ONLY: ${JSON.stringify(nextStep.spokenPrompt)}`;

		const recorded = wasSkipped ? null : this.pendingRecordedAudio;
		this.pendingRecordedAudio = null;
		this.liveActivityOpen = false;
		this.liveAudioBytesSent = 0;

		if (this.liveSocket?.readyState === WebSocket.OPEN) {
			// Proven burst-flush path: zero unsolicited VAD turns while speaking/pausing,
			// instant burst-flush + audioStreamEnd:true + next-step prompt (~1.2s first audio, 100% first-click!).
			const outcome = await this.runLiveExaminerTurn(
				() => {
					this.burstSendAudio(recorded);
					return this.sendLive({ realtimeInput: { text: promptText } });
				},
				undefined,
				false,
			);
			if (this.abort.signal.aborted || this.earlyFinishRequested) return false;
			if (outcome.gotAudio) return true;
			if (this.activeEngine !== "gemini-live") return false;
		}

		return this.speakLiveControl(promptText, nextStep.spokenPrompt);
	}

	private async advanceLiveToClosing(wasSkipped: boolean): Promise<boolean> {
		const wrapUp = this.closingText();
		const promptText = wasSkipped
			? `${this.paceHint()} Say ONLY this closing line: ${JSON.stringify(wrapUp)}`
			: `${this.paceHint()} Briefly acknowledge the candidate's final answer and say ONLY: ${JSON.stringify(wrapUp)}`;
		const recorded = wasSkipped ? null : this.pendingRecordedAudio;
		this.pendingRecordedAudio = null;
		this.liveActivityOpen = false;
		this.liveAudioBytesSent = 0;

		if (this.liveSocket?.readyState === WebSocket.OPEN) {
			const outcome = await this.runLiveExaminerTurn(
				() => {
					this.burstSendAudio(recorded);
					return this.sendLive({ realtimeInput: { text: promptText } });
				},
				undefined,
				false,
			);
			if (outcome.gotAudio) return true;
			if (this.activeEngine !== "gemini-live") return false;
		}
		return this.speakLiveControl(promptText, wrapUp);
	}

	private waitPlaybackDrain(): Promise<void> {
		const remaining = this.audio?.remainingPlaybackMs() ?? 0;
		if (remaining <= 0) return Promise.resolve();
		const { signal } = this.abort;
		return new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				resolve();
			};
			const timer = setTimeout(finish, remaining + 40);
			signal.addEventListener("abort", finish, { once: true });
		});
	}

	private runPrep(seconds: number): Promise<void> {
		const { signal } = this.abort;
		this.stage = "prep";
		this.prepRemainingSec = seconds;
		this.audio?.mute(true);
		this.publish();
		return new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearInterval(this.prepTimer);
				this.prepTimer = undefined;
				this.resolvePrep = undefined;
				signal.removeEventListener("abort", finish);
				resolve();
			};
			this.resolvePrep = finish;
			signal.addEventListener("abort", finish, { once: true });
			this.prepTimer = setInterval(() => {
				this.prepRemainingSec = Math.max(0, this.prepRemainingSec - 1);
				this.publish();
				if (this.prepRemainingSec <= 0) finish();
			}, 1_000);
		});
	}

	private async speakQuotaSaverExaminer(text: string): Promise<void> {
		const { signal } = this.abort;
		this.audio?.mute(true);
		this.examinerThinking = false;
		this.publish();

		// Quota-saver mode or fallback: instant browser SpeechSynthesis -> Gemini TTS fallback
		const spokeBrowser = await speakBrowserTts(text, this.config.language, this.config.speed, signal);
		if (spokeBrowser || signal.aborted) return;

		if (this.audio) {
			try {
				const res = await this.transport.request("/api/voice-lesson/speech", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ text, language: this.config.language, speed: this.config.speed }),
					signal,
				});
				if (res.ok) {
					await this.audio.playWave(await res.arrayBuffer());
					await this.waitPlaybackDrain();
					return;
				}
			} catch {
				// Proceed silently with subtitles shown if all TTS fails
			}
			this.showSubtitles = true;
			this.publish();
		}
	}

	private async listenTurn(step: SpeakingStepDescriptor): Promise<{ action: "submit" | "skip" }> {
		const { signal } = this.abort;
		const pcmChunks: Uint8Array[] = [];
		let captureSampleRate = DICTATION_SAMPLE_RATE;
		this.liveCaption = "";
		this.activeTurnTranscript = "";
		if (this.trailingTranscriptTurn) {
			// Previous turn's trailing inputTranscription has settled during the examiner's reply — flush cleanly now.
			this.trailingTranscriptTurn = undefined;
			this.trailingTranscriptRaw = "";
			void this.flushTranscriptEntries(false).catch(() => {});
		}
		this.muted = false;
		this.speakElapsedSec = 0;

		if (this.activeEngine === "gemini-live") {
			const ok = await this.ensureLiveSocket();
			signal.throwIfAborted();
			if (ok) {
				this.liveAudioBytesSent = 0;
				this.liveActivityOpen = true;
			}
		}

		this.stage = "listening";
		this.audio?.mute(false);
		let activeMs = 0;
		let lastTick = performance.now();
		this.publish();

		this.retryListenReset = () => {
			if (this.stage !== "listening") return;
			pcmChunks.length = 0;
			activeMs = 0;
			lastTick = performance.now();
			this.speakElapsedSec = 0;
			this.activeTurnTranscript = "";
			this.liveCaption = "";
			this.muted = false;
			this.audio?.mute(false);
			this.publish();
		};

		this.captureHandler = (b64, rate) => {
			if (this.stage !== "listening" || this.muted) return;
			captureSampleRate = rate || DICTATION_SAMPLE_RATE;
			const bytes = decodeBase64Bytes(b64);
			pcmChunks.push(bytes);
			this.liveAudioBytesSent += bytes.byteLength;
		};
		this.levelHandler = () => {
			// Mic meter updates at 4Hz on speakTimer rather than 50Hz React re-renders
		};

		const action = await new Promise<"submit" | "skip">((resolve) => {
			let settled = false;
			const finish = (choice: "submit" | "skip") => {
				if (settled) return;
				settled = true;
				clearInterval(this.speakTimer);
				this.speakTimer = undefined;
				this.resolveListen = undefined;
				this.retryListenReset = undefined;
				signal.removeEventListener("abort", onAbort);
				resolve(choice);
			};
			const onAbort = () => finish("skip");
			this.resolveListen = finish;
			signal.addEventListener("abort", onAbort, { once: true });
			this.speakTimer = setInterval(() => {
				const now = performance.now();
				if (this.stage === "listening" && !this.muted) {
					activeMs += now - lastTick;
					this.speakElapsedSec = Math.floor(activeMs / 1_000);
				}
				lastTick = now;
				this.publish();
			}, 250);
		});

		this.captureHandler = undefined;
		this.levelHandler = undefined;
		this.micLevel = 0;
		this.audio?.mute(true);

		if (action === "skip") {
			this.turns.push({
				part: step.part,
				questionIndex: step.questionIndex,
				question: step.displayQuestion,
				answer: "(Thí sinh bỏ qua câu này)",
				durationSec: 0,
				...(step.part === 2 && this.notes.trim() ? { notes: this.notes.trim() } : {}),
			});
			void this.flushTranscriptEntries(false).catch(() => {});
			return { action: "skip" };
		}

		const durationSec = Math.max(1, Math.round(activeMs / 1_000));
		const pcm = concatUint8(pcmChunks);

		// Build playable WAV recording + compact ~8kHz WAV base64 for pronunciation grading
		if (pcm.byteLength > 0) {
			const fullWav = encodeWavBytes(pcm, captureSampleRate);
			const url = typeof URL?.createObjectURL === "function"
				? URL.createObjectURL(new Blob([fullWav], { type: "audio/wav" }))
				: "";
			const compact = downsamplePcm16(pcm, captureSampleRate, 8_000);
			const compactWav = encodeWavBytes(compact.pcm, compact.sampleRate);
			this.recordings.push({
				part: step.part,
				questionIndex: step.questionIndex,
				question: step.displayQuestion,
				url,
				durationSec,
				wavBase64: bytesToBase64(compactWav),
			});
		}

		if (this.activeEngine === "gemini-live") {
			// ZERO blocking STT phase in Gemini 4 Live mode!
			// Queue local PCM for instant burst-flush on the persistent socket;
			// inputTranscription arrives ~400ms after burst-flush and automatically populates turnRecord.answer.
			this.pendingRecordedAudio = pcm.byteLength > 0 ? { pcm, sampleRate: captureSampleRate } : null;
			const initialTranscript = this.activeTurnTranscript.trim();
			const turnRecord: SpeakingTurnRecord = {
				part: step.part,
				questionIndex: step.questionIndex,
				question: step.displayQuestion,
				answer: initialTranscript || "(Đã ghi âm trực tiếp qua Gemini Live)",
				durationSec,
				...(step.part === 2 && this.notes.trim() ? { notes: this.notes.trim() } : {}),
			};
			this.turns.push(turnRecord);
			this.trailingTranscriptTurn = turnRecord;
			this.trailingTranscriptRaw = this.activeTurnTranscript;
			return { action: "submit" };
		}

		// Quota-saver mode: run batch STT on local PCM (zero Gemini Live quota)
		this.stage = "transcribing";
		this.publish();
		let transcript = "";
		if (pcm.byteLength > 1_600) {
			try {
				const sttRes = await this.transport.request(
					`/api/oral-exam/speaking-stt?language=${encodeURIComponent(this.config.language)}`,
					{
						method: "POST",
						headers: { "Content-Type": "application/octet-stream" },
						body: pcm,
						signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
					},
				);
				const data = (await sttRes.json().catch(() => null)) as { text?: string; error?: string } | null;
				if (sttRes.ok && typeof data?.text === "string") {
					transcript = data.text.trim();
				} else if (!sttRes.ok && data?.error) {
					this.notice = data.error;
				}
			} catch {
				// Continue smoothly — audio clip is still preserved for multimodal grading!
			}
		}

		this.turns.push({
			part: step.part,
			questionIndex: step.questionIndex,
			question: step.displayQuestion,
			answer: transcript || "(Không nhận diện được lời nói rõ ràng)",
			durationSec,
			...(step.part === 2 && this.notes.trim() ? { notes: this.notes.trim() } : {}),
		});
		void this.flushTranscriptEntries(false).catch(() => {});
		return { action: "submit" };
	}

	private buildTranscriptEntries(reportMarkdown?: string): OralExamEntry[] {
		const entries: OralExamEntry[] = [];
		for (const turn of this.turns) {
			const prefix = `[Part ${turn.part}] `;
			entries.push({ role: "examiner", text: (prefix + turn.question).slice(0, ORAL_EXAM_MAX_ENTRY) });
			const durationTag = turn.durationSec ? ` (${turn.durationSec}s)` : "";
			entries.push({ role: "learner", text: (turn.answer + durationTag).slice(0, ORAL_EXAM_MAX_ENTRY) });
		}
		if (reportMarkdown?.trim()) {
			for (let offset = 0; offset < reportMarkdown.length; offset += ORAL_EXAM_MAX_ENTRY) {
				entries.push({ role: "examiner", text: reportMarkdown.slice(offset, offset + ORAL_EXAM_MAX_ENTRY) });
			}
		}
		return entries;
	}

	private ensureChatCreated(): Promise<void> {
		if (this.chatId) return Promise.resolve();
		if (this.createChatPromise) return this.createChatPromise;
		this.createChatPromise = this.transport
			.request("/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					oralExamTopic: `${this.config.test.code}: ${this.config.test.title}`,
				}),
				signal: this.abort.signal,
			})
			.then(async (res) => {
				const data = (await res.json().catch(() => null)) as { id?: string } | null;
				if (res.ok && data?.id) this.chatId = data.id;
			})
			.catch(() => {});
		return this.createChatPromise;
	}

	private async flushTranscriptEntries(finished: boolean, reportMarkdown?: string) {
		if (!this.turns.length && !reportMarkdown?.trim()) return;
		await this.ensureChatCreated();
		if (!this.chatId) return;
		const all = this.buildTranscriptEntries(reportMarkdown);
		if (!finished && this.savedEntryCount >= all.length) return;
		do {
			const slice = all.slice(this.savedEntryCount, this.savedEntryCount + ORAL_EXAM_SAVE_BATCH);
			const isLast = this.savedEntryCount + slice.length >= all.length;
			const res = await this.transport.request(`/api/chats/${encodeURIComponent(this.chatId)}/oral-exam`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					revision: ++this.saveRevision,
					startIndex: this.savedEntryCount,
					entries: slice,
					finished: finished && isLast,
				}),
			});
			if (!res.ok) break;
			this.savedEntryCount += slice.length;
		} while (this.savedEntryCount < all.length);
	}

	private async gradeAndSave() {
		const { signal } = this.abort;
		this.stage = "grading";
		this.examinerThinking = false;
		this.releaseHardware();
		this.publish();
		if (this.turns.length || this.recordings.length) {
			await this.ensureChatCreated();
		}

		// Prioritize Part 2 (main 1-2 min talk) + Part 3 clips for audio-native pronunciation grading
		const orderedClips = [
			...this.recordings.filter((r) => r.part === 2),
			...this.recordings.filter((r) => r.part === 3),
			...this.recordings.filter((r) => r.part === 1),
		];
		const audioClips: Array<{ part: 1 | 2 | 3; questionIndex: number; mimeType: string; dataBase64: string }> = [];
		let totalB64 = 0;
		for (const clip of orderedClips) {
			if (audioClips.length >= 4) break;
			if (clip.wavBase64.length > 2_800_000 || totalB64 + clip.wavBase64.length > 5_200_000) continue;
			audioClips.push({
				part: clip.part,
				questionIndex: clip.questionIndex,
				mimeType: "audio/wav",
				dataBase64: clip.wavBase64,
			});
			totalB64 += clip.wavBase64.length;
		}

		try {
			const res = await this.transport.request("/api/oral-exam/speaking-grade", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deckId: this.config.deckId,
					test: this.config.test,
					rubric: this.config.rubric,
					language: this.config.language,
					turns: this.turns,
					notes: this.notes,
					model: this.config.examinerModel,
					chatId: this.chatId,
					audioClips,
				}),
				signal: AbortSignal.any([signal, AbortSignal.timeout(70_000)]),
			});
			const data = (await res.json().catch(() => null)) as {
				report?: SpeakingGradeReport;
				markdown?: string;
				deck?: SpeakingDeck | null;
				error?: string;
			} | null;
			if (!res.ok || !data?.report) {
				throw new Error(data?.error || "Chưa chấm được bài thi nói.");
			}
			this.report = data.report;
			if (data.deck) this.updatedDeck = data.deck;
			await this.flushTranscriptEntries(true, data.markdown).catch(() => {});
			this.stage = "done";
			this.publish();
		} catch (error) {
			if (signal.aborted) return;
			await this.flushTranscriptEntries(true).catch(() => {});
			this.stage = "error";
			this.canRetryGrade = true;
			this.error = error instanceof Error ? error.message : "Chưa chấm được bài thi nói.";
			this.publish();
		}
	}

	private publish() {
		if (this.disposed) return;
		const step = this.steps[Math.min(this.stepIndex, Math.max(0, this.steps.length - 1))];
		this.onView({
			stage: this.stage,
			config: { ...this.config, engine: this.activeEngine },
			chatId: this.chatId,
			stepIndex: Math.min(this.stepIndex, Math.max(0, this.steps.length - 1)),
			totalSteps: this.steps.length,
			currentPart: step?.part ?? 1,
			stepLabel: step?.label ?? "",
			currentPrompt: step?.displayQuestion ?? "",
			examinerThinking: this.examinerThinking,
			showSubtitles: this.showSubtitles,
			muted: this.muted,
			micLevel: this.micLevel,
			prepRemainingSec: this.prepRemainingSec,
			speakElapsedSec: this.speakElapsedSec,
			liveCaption: this.liveCaption,
			notes: this.notes,
			turns: [...this.turns],
			recordings: [...this.recordings],
			report: this.report,
			updatedDeck: this.updatedDeck,
			notice: this.notice,
			error: this.error,
			canRetryGrade: this.canRetryGrade,
		});
	}
}
