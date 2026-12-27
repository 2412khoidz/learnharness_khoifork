import {
	buildSpeakingCoachDrills,
	buildSpeakingLiveCoachTurnPrompt,
	DICTATION_SAMPLE_RATE,
	ORAL_EXAM_MODEL,
	type EffectiveModelSpec,
	type SpeakingCoachDrillItem,
	type SpeakingCoachFeedback,
	type SpeakingCoachGuide,
	type SpeakingCoachScope,
	type SpeakingLanguage,
	type SpeakingRubric,
	type SpeakingSpeed,
	type SpeakingTestCard,
} from "@/src/core";
import { reserveOralMicrophone } from "./dictation-state";
import { OralExamAudio } from "./oral-exam-audio";
import type { SpeakingAudioDriver } from "./speaking-exam-session";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const LIVE_SILENCE_TOLERANCE_MS = 15_000;
const LIVE_CONNECT_TIMEOUT_MS = 15_000;

export type SpeakingCoachTab = "guide" | "drill" | "live";
export type SpeakingCoachDrillPhase = "idle" | "recording" | "analyzing" | "feedback";
export type SpeakingCoachLiveStage = "idle" | "connecting" | "tutor-thinking" | "tutor-speaking" | "listening" | "error";

export interface SpeakingCoachConfig {
	deckId?: string;
	deckTitle: string;
	test: SpeakingTestCard;
	rubric: SpeakingRubric;
	language: SpeakingLanguage;
	speed: SpeakingSpeed;
	scope: SpeakingCoachScope;
	examinerModel?: EffectiveModelSpec;
}

export interface SpeakingCoachLiveTurn {
	role: "learner" | "tutor";
	text: string;
}

export interface SpeakingCoachView {
	config: SpeakingCoachConfig;
	tab: SpeakingCoachTab;
	scope: SpeakingCoachScope;
	guideLoading: boolean;
	guide?: SpeakingCoachGuide;
	guideError?: string;
	items: SpeakingCoachDrillItem[];
	itemIndex: number;
	showHint: boolean;
	drillPhase: SpeakingCoachDrillPhase;
	muted: boolean;
	micLevel: number;
	speakElapsedSec: number;
	lastAudioUrl?: string;
	lastDurationSec?: number;
	feedback?: SpeakingCoachFeedback;
	feedbackError?: string;
	passedIds: string[];
	attemptsByItem: Record<string, number>;
	liveStage: SpeakingCoachLiveStage;
	liveEnglishOnly: boolean;
	liveCaption: string;
	liveTurns: SpeakingCoachLiveTurn[];
	liveError?: string;
	speakingSampleText?: string;
	savedFlashcards: string[];
	notice?: string;
}

interface LiveEvent {
	setupComplete?: object;
	sessionResumptionUpdate?: { resumable?: boolean; newHandle?: string };
	goAway?: { timeLeft?: string };
	error?: { code?: number; status?: string };
	serverContent?: {
		modelTurn?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
		inputTranscription?: { text?: string };
		outputTranscription?: { text?: string };
		interrupted?: boolean;
		generationComplete?: boolean;
		turnComplete?: boolean;
	};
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
		for (let k = 0; k < factor; k++) sum += src.getInt16((i * factor + k) * 2, true);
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
	const needSpace =
		!/\s$/.test(prev) &&
		!/^[\s.,!?;:)'"\]]/.test(next) &&
		/[.!?)]$/.test(prev);
	return needSpace ? `${prev} ${next}` : prev + next;
}

export function speakBrowserSample(
	text: string,
	language: SpeakingLanguage,
	speed: SpeakingSpeed,
	signal: AbortSignal,
): Promise<boolean> {
	if (typeof window === "undefined" || typeof window.speechSynthesis === "undefined" || typeof SpeechSynthesisUtterance === "undefined") {
		return Promise.resolve(false);
	}
	return new Promise<boolean>((resolve) => {
		if (signal.aborted) { resolve(false); return; }
		try {
			window.speechSynthesis.cancel();
			const utter = new SpeechSynthesisUtterance(text);
			utter.lang = language === "en" ? "en-GB" : "vi-VN";
			utter.rate = language === "en" ? (speed === "slow" ? 0.82 : 0.98) : (speed === "slow" ? 0.9 : 1.0);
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

export class SpeakingCoachSession {
	private readonly abort = new AbortController();
	private tab: SpeakingCoachTab = "guide";
	private scope: SpeakingCoachScope;
	private guideLoading = false;
	private guide?: SpeakingCoachGuide;
	private guideError?: string;
	private items: SpeakingCoachDrillItem[];
	private itemIndex = 0;
	private showHint = true;
	private drillPhase: SpeakingCoachDrillPhase = "idle";
	private muted = false;
	private micLevel = 0;
	private speakElapsedSec = 0;
	private lastAudioUrl?: string;
	private lastDurationSec?: number;
	private feedback?: SpeakingCoachFeedback;
	private feedbackError?: string;
	private passedIds = new Set<string>();
	private attemptsByItem: Record<string, number> = {};
	private savedFlashcards = new Set<string>();
	private speakingSampleText?: string;
	private notice?: string;

	// Drill recording state
	private audio?: SpeakingAudioDriver;
	private releaseMic?: () => void;
	private pcmChunks: Uint8Array[] = [];
	private captureSampleRate = DICTATION_SAMPLE_RATE;
	private speakTimer?: ReturnType<typeof setInterval>;
	private activeMs = 0;
	private lastTick = 0;
	private sampleAbort?: AbortController;

	// Persistent Bilingual Gemini 4 Live Tutor state
	private liveStage: SpeakingCoachLiveStage = "idle";
	private liveEnglishOnly = false;
	private liveCaption = "";
	private liveTurns: SpeakingCoachLiveTurn[] = [];
	private liveError?: string;
	private liveSocket?: WebSocket;
	private liveReady = false;
	private livePcmChunks: Uint8Array[] = [];
	private liveCaptureRate = DICTATION_SAMPLE_RATE;
	private liveGotTutorOutput = false;
	private liveActiveTutorIndex?: number;
	private liveCurrentLearnerRaw = "";
	private liveTrailingLearnerIndex?: number;
	private livePlaybackTimer?: ReturnType<typeof setTimeout>;
	private liveTurnTimeout?: ReturnType<typeof setTimeout>;
	private liveIntentionalClose = false;
	private disposed = false;

	constructor(
		private readonly config: SpeakingCoachConfig,
		private readonly onView: (view: SpeakingCoachView) => void,
		private readonly transport: VoiceTransport = desktopVoiceTransport,
		private readonly audioFactory?: (sampleRate: number, workletUrl: string) => SpeakingAudioDriver,
	) {
		this.scope = config.scope;
		this.items = buildSpeakingCoachDrills(config.test, config.scope, config.language, undefined);
	}

	init() {
		this.publish();
		void this.loadGuide(false);
	}

	async loadGuide(refresh = false) {
		if (this.disposed) return;
		this.guideLoading = true;
		this.guideError = undefined;
		this.publish();
		try {
			const res = await this.transport.request("/api/oral-exam/speaking-guide", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deckId: this.config.deckId,
					test: this.config.test,
					language: this.config.language,
					level: this.config.rubric.level ?? "A2",
					model: this.config.examinerModel,
					refresh,
				}),
				signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(50_000)]),
			});
			const data = (await res.json().catch(() => null)) as { guide?: SpeakingCoachGuide; error?: string } | null;
			if (!res.ok || !data?.guide) {
				throw new Error(data?.error || "Chưa tạo được khung bài nói.");
			}
			this.guide = data.guide;
			this.items = buildSpeakingCoachDrills(this.config.test, this.scope, this.config.language, this.guide);
			if (this.itemIndex >= this.items.length) this.itemIndex = 0;
		} catch (err) {
			if (!this.abort.signal.aborted) {
				this.guideError = err instanceof Error ? err.message : "Chưa tải được khung bài nói.";
			}
		} finally {
			this.guideLoading = false;
			this.publish();
		}
	}

	setTab(next: SpeakingCoachTab) {
		if (this.tab === next) return;
		if (this.drillPhase === "recording") this.cancelDrillRecording();
		if (this.tab === "live" && next !== "live") this.stopLiveTutor();
		this.tab = next;
		this.notice = undefined;
		this.publish();
	}

	setScope(next: SpeakingCoachScope) {
		if (this.scope === next) return;
		if (this.drillPhase === "recording") this.cancelDrillRecording();
		this.scope = next;
		this.items = buildSpeakingCoachDrills(this.config.test, next, this.config.language, this.guide);
		this.itemIndex = 0;
		this.resetDrillFeedback();
		this.publish();
	}

	selectItem(index: number) {
		if (index < 0 || index >= this.items.length) return;
		if (this.drillPhase === "recording") this.cancelDrillRecording();
		this.itemIndex = index;
		this.resetDrillFeedback();
		this.publish();
	}

	nextItem() {
		if (this.itemIndex + 1 < this.items.length) this.selectItem(this.itemIndex + 1);
	}

	prevItem() {
		if (this.itemIndex > 0) this.selectItem(this.itemIndex - 1);
	}

	toggleHint() {
		this.showHint = !this.showHint;
		this.publish();
	}

	setLiveEnglishOnly(englishOnly: boolean) {
		if (this.liveEnglishOnly === englishOnly) return;
		this.liveEnglishOnly = englishOnly;
		this.publish();
	}

	async speakSample(text: string) {
		const clean = text.trim();
		if (!clean) return;
		this.sampleAbort?.abort();
		const ctrl = new AbortController();
		this.sampleAbort = ctrl;
		const signal = AbortSignal.any([this.abort.signal, ctrl.signal]);
		this.speakingSampleText = clean;
		this.publish();
		try {
			const ok = await speakBrowserSample(clean, this.config.language, this.config.speed, signal);
			if (!ok && !signal.aborted) {
				const res = await this.transport.request("/api/voice-lesson/speech", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ text: clean.slice(0, 1_500), language: this.config.language, speed: this.config.speed }),
					signal,
				});
				if (res.ok && !signal.aborted) {
					const wav = await res.arrayBuffer();
					const ctx = new AudioContext();
					try {
						const decoded = await ctx.decodeAudioData(wav);
						const src = ctx.createBufferSource();
						src.buffer = decoded;
						src.connect(ctx.destination);
						await new Promise<void>((resolve) => {
							src.onended = () => resolve();
							signal.addEventListener("abort", () => { try { src.stop(); } catch {} resolve(); }, { once: true });
							src.start();
						});
					} finally {
						void ctx.close().catch(() => {});
					}
				}
			}
		} catch {
			// Ignore cancelled playback
		} finally {
			if (this.sampleAbort === ctrl) {
				this.sampleAbort = undefined;
				this.speakingSampleText = undefined;
				this.publish();
			}
		}
	}

	async saveToFlashcard(
		key: string,
		card: { name: string; question: string; answer: string; statement?: string },
	): Promise<boolean> {
		if (this.savedFlashcards.has(key)) return true;
		try {
			const res = await this.transport.request("/api/oral-exam/speaking-flashcard", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					deckName: `Speaking · ${this.config.deckTitle}`,
					...card,
				}),
				signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]),
			});
			const data = (await res.json().catch(() => null)) as { created?: boolean; deckName?: string; error?: string } | null;
			if (!res.ok) throw new Error(data?.error || "Chưa lưu được Flashcard.");
			this.savedFlashcards.add(key);
			this.notice = data?.created
				? `Đã lưu vào Flashcards (${data.deckName ?? "Speaking Practice"}).`
				: "Thẻ này đã có sẵn trong Flashcards.";
			this.publish();
			return true;
		} catch (err) {
			this.notice = err instanceof Error ? err.message : "Chưa lưu được Flashcard.";
			this.publish();
			return false;
		}
	}

	async startDrillRecording() {
		if (this.drillPhase === "recording" || this.drillPhase === "analyzing") return;
		this.stopLiveTutor();
		this.sampleAbort?.abort();
		try { if (typeof window !== "undefined") window.speechSynthesis?.cancel(); } catch {}
		this.feedbackError = undefined;
		this.notice = undefined;

		const lease = reserveOralMicrophone();
		if (!lease) {
			this.feedbackError = "Mic đang được dùng. Hãy dừng chế độ thu âm khác rồi thử lại.";
			this.publish();
			return;
		}
		this.releaseMic = lease;

		try {
			if (!this.audioFactory && (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode)) {
				throw new Error("Trình duyệt chưa hỗ trợ thu âm. Hãy mở bằng HTTPS (Mobile Companion) hoặc bản desktop.");
			}
			this.pcmChunks = [];
			this.captureSampleRate = DICTATION_SAMPLE_RATE;
			this.activeMs = 0;
			this.speakElapsedSec = 0;
			this.muted = false;
			this.micLevel = 0;

			this.audio = this.audioFactory
				? this.audioFactory(DICTATION_SAMPLE_RATE, this.transport.workletUrl)
				: new OralExamAudio(DICTATION_SAMPLE_RATE, this.transport.workletUrl);
			await this.audio.open(
				(b64, rate) => {
					if (this.drillPhase !== "recording" || this.muted) return;
					this.captureSampleRate = rate || DICTATION_SAMPLE_RATE;
					this.pcmChunks.push(decodeBase64Bytes(b64));
				},
				(rms) => {
					this.micLevel = Math.min(1, rms * 10);
				},
			);
			if (this.disposed) return;
			this.audio.mute(false);
			this.drillPhase = "recording";
			this.lastTick = performance.now();
			this.speakTimer = setInterval(() => {
				const now = performance.now();
				if (this.drillPhase === "recording" && !this.muted) {
					this.activeMs += now - this.lastTick;
					this.speakElapsedSec = Math.floor(this.activeMs / 1_000);
				}
				this.lastTick = now;
				this.publish();
			}, 250);
			this.publish();
		} catch (err) {
			this.releaseAudioOnly();
			this.feedbackError = err instanceof Error ? err.message : "Không mở được mic.";
			this.drillPhase = this.feedback ? "feedback" : "idle";
			this.publish();
		}
	}

	toggleMute() {
		if (this.drillPhase === "recording") {
			this.muted = !this.muted;
			this.audio?.mute(this.muted);
			this.publish();
			return;
		}
		if (this.liveStage === "listening") {
			this.muted = !this.muted;
			this.audio?.mute(this.muted);
			this.publish();
		}
	}

	cancelDrillRecording() {
		if (this.drillPhase !== "recording") return;
		this.releaseAudioOnly();
		this.pcmChunks = [];
		this.drillPhase = this.feedback ? "feedback" : "idle";
		this.publish();
	}

	async submitDrillRecording() {
		if (this.drillPhase !== "recording") return;
		const item = this.items[this.itemIndex];
		if (!item) return;

		const pcm = concatUint8(this.pcmChunks);
		const durationSec = Math.max(1, Math.round(this.activeMs / 1_000));
		this.releaseAudioOnly();
		this.pcmChunks = [];

		if (pcm.byteLength < 800) {
			this.feedbackError = "Chưa nghe rõ giọng nói (quá ngắn). Hãy bấm Bắt đầu nói và nói to rõ hơn nhé.";
			this.drillPhase = this.feedback ? "feedback" : "idle";
			this.publish();
			return;
		}

		// Local playable WAV + compact ~8kHz WAV for fast audio-native Gemini coaching
		if (this.lastAudioUrl) {
			try { URL.revokeObjectURL(this.lastAudioUrl); } catch {}
		}
		const fullWav = encodeWavBytes(pcm, this.captureSampleRate);
		this.lastAudioUrl = typeof URL?.createObjectURL === "function"
			? URL.createObjectURL(new Blob([fullWav], { type: "audio/wav" }))
			: "";
		this.lastDurationSec = durationSec;

		const compact = downsamplePcm16(pcm, this.captureSampleRate, 8_000);
		const compactWav = encodeWavBytes(compact.pcm, compact.sampleRate);
		const audioBase64 = bytesToBase64(compactWav);

		const attemptNumber = (this.attemptsByItem[item.id] ?? 0) + 1;
		this.attemptsByItem[item.id] = attemptNumber;
		this.drillPhase = "analyzing";
		this.feedbackError = undefined;
		this.publish();

		try {
			const res = await this.transport.request("/api/oral-exam/speaking-coach", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					topic: `${this.config.test.code}: ${this.config.test.title}`,
					language: this.config.language,
					level: this.config.rubric.level ?? "A2",
					item: {
						kind: item.kind,
						label: item.label,
						prompt: item.prompt,
						bullet: item.bullet,
						frameHint: item.frameHint,
					},
					audioBase64,
					audioMimeType: "audio/wav",
					durationSec,
					attemptNumber,
					model: this.config.examinerModel,
				}),
				signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(50_000)]),
			});
			const data = (await res.json().catch(() => null)) as { feedback?: SpeakingCoachFeedback; error?: string } | null;
			if (!res.ok || !data?.feedback) {
				throw new Error(data?.error || "Gia sư chưa phân tích được câu vừa nói.");
			}
			this.feedback = data.feedback;
			if (data.feedback.verdict === "great") {
				this.passedIds.add(item.id);
			}
			this.drillPhase = "feedback";
			this.publish();
		} catch (err) {
			if (!this.abort.signal.aborted) {
				this.feedbackError = err instanceof Error ? err.message : "Chưa sửa được bài nói.";
				this.drillPhase = this.feedback ? "feedback" : "idle";
				this.publish();
			}
		}
	}

	// ─── Persistent Streaming Bilingual Gemini 4 Live Tutor ─────────────────

	async startLiveTutor() {
		if (this.liveStage !== "idle" && this.liveStage !== "error") return;
		if (this.drillPhase === "recording") this.cancelDrillRecording();
		this.sampleAbort?.abort();
		this.liveError = undefined;
		this.liveCaption = "";
		this.liveTurns = [];
		this.liveStage = "connecting";
		this.publish();

		const lease = reserveOralMicrophone();
		if (!lease) {
			this.liveStage = "error";
			this.liveError = "Mic đang được dùng. Hãy dừng chế độ thu âm khác rồi thử lại.";
			this.publish();
			return;
		}
		this.releaseMic = lease;

		try {
			if (!this.audioFactory && (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode)) {
				throw new Error("Trình duyệt chưa hỗ trợ thu âm. Hãy mở bằng HTTPS (Mobile Companion) hoặc bản desktop.");
			}
			this.audio = this.audioFactory
				? this.audioFactory(DICTATION_SAMPLE_RATE, this.transport.workletUrl)
				: new OralExamAudio(DICTATION_SAMPLE_RATE, this.transport.workletUrl);

			// Parallel mic open + Gemini 4 Live handshake!
			// Buffer learner PCM locally while speaking and burst-flush on finishLiveTurn()
			// so server VAD (~700ms) NEVER fires unsolicited turns or drops clicks!
			this.livePcmChunks = [];
			this.liveCaptureRate = DICTATION_SAMPLE_RATE;
			const openAudioPromise = this.audio
				.open(
					(b64, rate) => {
						if (this.liveStage !== "listening" || this.muted) return;
						this.liveCaptureRate = rate || DICTATION_SAMPLE_RATE;
						this.livePcmChunks.push(decodeBase64Bytes(b64));
					},
					(rms) => {
						this.micLevel = Math.min(1, rms * 10);
					},
				)
				.then(() => this.audio?.mute(true));

			const connectPromise = this.connectLiveTutorSocket();
			await Promise.all([openAudioPromise, connectPromise]);
			if (this.disposed || this.liveIntentionalClose) return;

			this.speakTimer = setInterval(() => {
				if (this.liveStage === "listening") this.publish();
			}, 250);

			// Trigger opening welcome & first drill prompt immediately!
			const openingPrompt = buildSpeakingLiveCoachTurnPrompt(
				this.config.test,
				this.config.language,
				this.config.speed,
				this.items[this.itemIndex],
				true,
				this.liveEnglishOnly,
			);
			this.triggerLiveTutorReply(openingPrompt, null);
		} catch (err) {
			this.stopLiveTutor(err instanceof Error ? err.message : "Không kết nối được Gia sư Gemini 4 Live.");
		}
	}

	finishLiveTurn() {
		if (this.liveStage !== "listening") return;
		const pcm = concatUint8(this.livePcmChunks);
		this.livePcmChunks = [];
		if (pcm.byteLength < 800) {
			this.notice = "Chưa thu được giọng nói — hãy nói vào mic rồi bấm Nói xong.";
			this.publish();
			return;
		}
		this.audio?.mute(true);
		this.micLevel = 0;
		this.notice = undefined;

		const turnIdx = this.liveTurns.length;
		this.liveTurns.push({
			role: "learner",
			text: "(Đang nhận diện lời bạn nói…)",
		});
		this.liveTrailingLearnerIndex = turnIdx;
		this.liveCurrentLearnerRaw = "";
		this.liveCaption = "";

		const coachPrompt = buildSpeakingLiveCoachTurnPrompt(
			this.config.test,
			this.config.language,
			this.config.speed,
			this.items[this.itemIndex],
			false,
			this.liveEnglishOnly,
		);
		this.triggerLiveTutorReply(coachPrompt, { pcm, sampleRate: this.liveCaptureRate });
	}

	advanceLiveTutorToNextItem() {
		if (this.itemIndex + 1 < this.items.length) {
			this.itemIndex += 1;
			this.resetDrillFeedback();
		}
		if (this.liveSocket?.readyState === WebSocket.OPEN && this.liveReady && this.liveStage === "listening") {
			this.audio?.mute(true);
			this.livePcmChunks = [];
			const nextPrompt = buildSpeakingLiveCoachTurnPrompt(
				this.config.test,
				this.config.language,
				this.config.speed,
				this.items[this.itemIndex],
				true,
				this.liveEnglishOnly,
			);
			this.triggerLiveTutorReply(nextPrompt, null);
		} else {
			this.publish();
		}
	}

	stopLiveTutor(errorMessage?: string) {
		clearTimeout(this.livePlaybackTimer);
		clearTimeout(this.liveTurnTimeout);
		this.livePlaybackTimer = undefined;
		this.liveTurnTimeout = undefined;
		this.liveIntentionalClose = true;
		this.liveReady = false;
		this.livePcmChunks = [];
		this.liveGotTutorOutput = false;
		this.liveActiveTutorIndex = undefined;
		this.liveTrailingLearnerIndex = undefined;
		const socket = this.liveSocket;
		this.liveSocket = undefined;
		if (socket) {
			socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
			try { socket.close(); } catch {}
		}
		this.releaseAudioOnly();
		this.liveStage = errorMessage ? "error" : "idle";
		this.liveError = errorMessage;
		this.liveCaption = "";
		this.publish();
	}

	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.abort.abort();
		this.sampleAbort?.abort();
		this.stopLiveTutor();
		if (this.lastAudioUrl) {
			try { URL.revokeObjectURL(this.lastAudioUrl); } catch {}
			this.lastAudioUrl = undefined;
		}
	}

	private resetDrillFeedback() {
		this.feedback = undefined;
		this.feedbackError = undefined;
		this.drillPhase = "idle";
		this.speakElapsedSec = 0;
		if (this.lastAudioUrl) {
			try { URL.revokeObjectURL(this.lastAudioUrl); } catch {}
			this.lastAudioUrl = undefined;
		}
		this.lastDurationSec = undefined;
	}

	private releaseAudioOnly() {
		clearInterval(this.speakTimer);
		this.speakTimer = undefined;
		this.micLevel = 0;
		this.muted = false;
		this.audio?.close();
		this.audio = undefined;
		this.releaseMic?.();
		this.releaseMic = undefined;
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

	private async connectLiveTutorSocket(): Promise<void> {
		const { signal } = this.abort;
		const tokenRes = await this.transport.request("/api/oral-exam/token", {
			method: "POST",
			signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
		});
		const { token, code } = (await tokenRes.json().catch(() => ({}))) as { token?: string; code?: string };
		signal.throwIfAborted();
		if (!tokenRes.ok || !token) {
			throw new Error(
				code === "quota"
					? "Gemini 4 Live đang chạm hạn mức. Bạn vẫn dùng được tab Luyện từng câu (Sửa chi tiết)."
					: "Chưa mở được Gemini 4 Live. Kiểm tra Google API key trong Cài đặt.",
			);
		}

		this.liveIntentionalClose = false;
		const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(token)}`);
		socket.binaryType = "arraybuffer";
		this.liveSocket = socket;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) reject(err);
				else resolve();
			};
			const timer = setTimeout(() => finish(new Error("Gemini 4 Live không phản hồi kịp lúc.")), LIVE_CONNECT_TIMEOUT_MS);

			socket.onopen = () => {
				if (this.liveSocket !== socket) return;
				this.sendLive({
					setup: {
						model: `models/${ORAL_EXAM_MODEL}`,
						generationConfig: { responseModalities: ["AUDIO"] },
						inputAudioTranscription: this.config.language === "en" ? { languageCodes: ["en-US"] } : {},
						outputAudioTranscription: {},
						realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: LIVE_SILENCE_TOLERANCE_MS } },
						sessionResumption: {},
						contextWindowCompression: { slidingWindow: {} },
					},
				});
			};

			socket.onmessage = ({ data }) => {
				if (this.liveSocket !== socket) return;
				let evt: LiveEvent;
				try {
					evt = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as LiveEvent;
				} catch {
					return;
				}
				if (evt.setupComplete && !this.liveReady) {
					this.liveReady = true;
					finish();
				}
				this.handleLiveTutorEvent(evt);
			};

			socket.onerror = () => {
				if (!settled) finish(new Error("Không kết nối được Gia sư Gemini 4 Live."));
			};

			socket.onclose = ({ reason }) => {
				if (this.liveSocket !== socket) return;
				if (!settled) {
					finish(new Error(/quota|resource.exhausted/i.test(reason || "") ? "Gemini 4 Live đã chạm hạn mức." : "Kết nối Gemini 4 Live đã ngắt."));
					return;
				}
				if (!this.liveIntentionalClose && !this.disposed) {
					this.stopLiveTutor("Kết nối Gia sư Live đã ngắt. Bấm Bắt đầu lại để tiếp tục.");
				}
			};
		});
	}

	private triggerLiveTutorReply(text: string, recorded: { pcm: Uint8Array; sampleRate: number } | null) {
		clearTimeout(this.livePlaybackTimer);
		clearTimeout(this.liveTurnTimeout);
		this.liveStage = "tutor-thinking";
		this.liveActiveTutorIndex = undefined;
		this.liveGotTutorOutput = false;
		this.publish();

		if (recorded && recorded.pcm.byteLength > 0) {
			// Compact long clips (>45s) to 8kHz so burst-flush stays <0.5s even on 4G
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
		}
		this.sendLive({ realtimeInput: { text } });

		this.liveTurnTimeout = setTimeout(() => {
			if (this.liveStage === "tutor-thinking") {
				this.enterLiveListening();
			}
		}, 25_000);
	}

	private handleLiveTutorEvent(evt: LiveEvent) {
		if (evt.error) {
			this.stopLiveTutor(
				evt.error.code === 429 || evt.error.status === "RESOURCE_EXHAUSTED"
					? "Gemini 4 Live đã chạm hạn mức."
					: "Gemini 4 Live gặp lỗi kết nối.",
			);
			return;
		}
		const content = evt.serverContent;
		if (!content) return;

		if (content.inputTranscription?.text) {
			this.liveCurrentLearnerRaw = joinTranscriptChunk(this.liveCurrentLearnerRaw, content.inputTranscription.text);
			const clean = this.liveCurrentLearnerRaw.trim();
			if (this.liveTrailingLearnerIndex !== undefined && clean && this.liveTurns[this.liveTrailingLearnerIndex]) {
				this.liveTurns[this.liveTrailingLearnerIndex]!.text = clean;
				this.publish();
			} else if (this.liveStage === "listening" && clean) {
				this.liveCaption = clean;
				this.publish();
			}
		}

		// Ignore unsolicited model audio while learner is still speaking
		if (this.liveStage !== "tutor-thinking" && this.liveStage !== "tutor-speaking") return;

		if (content.outputTranscription?.text) {
			this.liveGotTutorOutput = true;
			if (this.liveActiveTutorIndex === undefined) {
				this.liveActiveTutorIndex = this.liveTurns.length;
				this.liveTurns.push({ role: "tutor", text: content.outputTranscription.text.trimStart() });
			} else {
				this.liveTurns[this.liveActiveTutorIndex]!.text = joinTranscriptChunk(
					this.liveTurns[this.liveActiveTutorIndex]!.text,
					content.outputTranscription.text,
				);
			}
			this.publish();
		}

		for (const part of content.modelTurn?.parts ?? []) {
			if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) {
				this.liveGotTutorOutput = true;
				this.audio?.play(part.inlineData.data);
				clearTimeout(this.liveTurnTimeout);
				this.liveTurnTimeout = setTimeout(() => {
					if (this.liveStage === "tutor-speaking") {
						const rem = this.audio?.remainingPlaybackMs() ?? 0;
						clearTimeout(this.livePlaybackTimer);
						this.livePlaybackTimer = setTimeout(() => this.enterLiveListening(), rem > 0 ? rem + 60 : 0);
					}
				}, 20_000);
				if (this.liveStage !== "tutor-speaking") {
					this.liveStage = "tutor-speaking";
					this.publish();
				}
			}
		}

		if (content.turnComplete) {
			// Guard against an empty turnComplete (e.g. from audioStreamEnd flush) before the actual reply streams!
			if (!this.liveGotTutorOutput) return;
			clearTimeout(this.liveTurnTimeout);
			this.liveTurnTimeout = undefined;
			const remaining = this.audio?.remainingPlaybackMs() ?? 0;
			const delay = remaining > 0 ? remaining + 60 : 0;
			clearTimeout(this.livePlaybackTimer);
			this.livePlaybackTimer = setTimeout(() => this.enterLiveListening(), delay);
		}
	}

	private enterLiveListening() {
		if (this.disposed || this.liveIntentionalClose || !this.liveReady) return;
		this.liveStage = "listening";
		this.livePcmChunks = [];
		this.liveCurrentLearnerRaw = "";
		this.liveCaption = "";
		this.liveGotTutorOutput = false;
		this.liveTrailingLearnerIndex = undefined;
		this.muted = false;
		this.audio?.mute(false);
		this.publish();
	}

	private publish() {
		if (this.disposed) return;
		this.onView({
			config: this.config,
			tab: this.tab,
			scope: this.scope,
			guideLoading: this.guideLoading,
			guide: this.guide,
			guideError: this.guideError,
			items: this.items,
			itemIndex: this.itemIndex,
			showHint: this.showHint,
			drillPhase: this.drillPhase,
			muted: this.muted,
			micLevel: this.micLevel,
			speakElapsedSec: this.speakElapsedSec,
			lastAudioUrl: this.lastAudioUrl,
			lastDurationSec: this.lastDurationSec,
			feedback: this.feedback,
			feedbackError: this.feedbackError,
			passedIds: Array.from(this.passedIds),
			attemptsByItem: { ...this.attemptsByItem },
			liveStage: this.liveStage,
			liveEnglishOnly: this.liveEnglishOnly,
			liveCaption: this.liveCaption,
			liveTurns: [...this.liveTurns],
			liveError: this.liveError,
			speakingSampleText: this.speakingSampleText,
			savedFlashcards: Array.from(this.savedFlashcards),
			notice: this.notice,
		});
	}
}
