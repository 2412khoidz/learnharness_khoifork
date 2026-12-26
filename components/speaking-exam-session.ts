import {
	DICTATION_SAMPLE_RATE,
	ORAL_EXAM_MAX_ENTRY,
	ORAL_EXAM_SAVE_BATCH,
	VOICE_TRANSCRIBE_MODEL,
	type OralExamEntry,
	type SpeakingDeck,
	type SpeakingExamConfig,
	type SpeakingGradeReport,
	type SpeakingTurnRecord,
} from "@/src/core";
import { reserveOralMicrophone } from "./dictation-state";
import { speakGeminiLive } from "./gemini-live-reader";
import { OralExamAudio } from "./oral-exam-audio";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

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

/** Halve 16kHz signed 16-bit mono PCM -> 8kHz mono PCM to keep mobile grading uploads fast (~16 KB/s). */
function downsampleHalfPcm16(pcm16: Uint8Array): Uint8Array {
	const totalSamples = Math.floor(pcm16.byteLength / 2);
	const halfSamples = Math.floor(totalSamples / 2);
	if (!halfSamples) return pcm16;
	const src = new DataView(pcm16.buffer, pcm16.byteOffset, totalSamples * 2);
	const out = new Uint8Array(halfSamples * 2);
	const dst = new DataView(out.buffer);
	for (let i = 0; i < halfSamples; i++) {
		const a = src.getInt16(i * 4, true);
		const b = src.getInt16(i * 4 + 2, true);
		dst.setInt16(i * 2, (a + b) >> 1, true);
	}
	return out;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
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
			? `Thank you. Now let's move to Part 2. Look at the candidate card. ${test.part2Prompt} You have one minute to prepare. You may make short notes.`
			: `Cảm ơn bạn. Bây giờ sang Phần 2. ${test.part2Prompt} Bạn có một phút để chuẩn bị ghi chú ngắn.`,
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

interface LiveTranscribeSession {
	sendAudio: (b64Pcm: string, rate: number) => void;
	finish: () => Promise<string>;
	close: () => void;
}

export class SpeakingExamSession {
	private readonly abort = new AbortController();
	private readonly steps: SpeakingStepDescriptor[];
	private stage: SpeakingStage = "connecting";
	private chatId?: string;
	private stepIndex = 0;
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

	private audio?: OralExamAudio;
	private releaseMic?: () => void;
	private wakeLock?: { release(): Promise<void> };
	private prepTimer?: ReturnType<typeof setInterval>;
	private speakTimer?: ReturnType<typeof setInterval>;
	private resolvePrep?: () => void;
	private resolveListen?: (action: "submit" | "retry" | "skip") => void;
	private replaying = false;
	private captureHandler?: (b64: string, rate: number) => void;
	private levelHandler?: (rms: number) => void;
	private savedEntryCount = 0;
	private saveRevision = 0;
	private disposed = false;

	constructor(
		private readonly config: SpeakingExamConfig,
		private readonly onView: (view: SpeakingExamView) => void,
		private readonly transport: VoiceTransport = desktopVoiceTransport,
	) {
		this.steps = buildSpeakingExamSteps(config);
		this.showSubtitles = config.showSubtitles;
	}

	async start() {
		this.publish();
		const { signal } = this.abort;
		try {
			const lease = reserveOralMicrophone();
			if (!lease) throw new Error("Mic đang được dùng. Hãy dừng chế độ ghi âm khác rồi thử lại.");
			this.releaseMic = lease;
			if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) {
				throw new Error("Trình duyệt chưa hỗ trợ thu âm. Hãy mở bằng HTTPS (Mobile Companion) hoặc bản desktop.");
			}
			await this.acquireWakeLock();
			this.audio = new OralExamAudio(DICTATION_SAMPLE_RATE, this.transport.workletUrl);
			await this.audio.open(
				(data, rate) => this.captureHandler?.(data, rate),
				(rms) => {
					this.micLevel = Math.min(1, rms * 10);
					this.levelHandler?.(rms);
				},
			);
			signal.throwIfAborted();
			this.audio.mute(true);

			// Create oral exam session record in ChronoHarness history
			const chatRes = await this.transport.request("/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					oralExamTopic: `${this.config.test.code}: ${this.config.test.title}`,
				}),
				signal,
			});
			const chatData = (await chatRes.json().catch(() => null)) as { id?: string } | null;
			if (chatRes.ok && chatData?.id) {
				this.chatId = chatData.id;
			}
			signal.throwIfAborted();

			for (this.stepIndex = 0; this.stepIndex < this.steps.length; this.stepIndex++) {
				signal.throwIfAborted();
				const step = this.steps[this.stepIndex]!;
				await this.runStep(step);
			}

			// Wrap-up announcement + grading
			const wrapUp = this.config.language === "en"
				? "Thank you. That is the end of the speaking test. Please wait a moment while I prepare your score and feedback."
				: "Cảm ơn bạn. Bài thi nói đã kết thúc. Đang tổng hợp điểm và nhận xét chi tiết.";
			this.stage = "examiner-speaking";
			this.publish();
			await this.speakExaminer(wrapUp).catch(() => {});
			signal.throwIfAborted();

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
		if (this.stage === "listening") this.resolveListen?.("retry");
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
		this.publish();
		try {
			await this.speakExaminer(step.displayQuestion);
		} catch {
			// Ignore replay errors and return cleanly to listening
		} finally {
			this.replaying = false;
			if (!this.disposed && !this.abort.signal.aborted) {
				this.stage = "listening";
				this.muted = wasMuted;
				this.audio?.mute(this.muted);
				this.publish();
			}
		}
	}

	async finishEarlyAndGrade() {
		if (this.stage === "done" || this.stage === "grading") return;
		if (this.stage === "prep") this.resolvePrep?.();
		if (this.stage === "listening") this.resolveListen?.("submit");
		// Jump stepIndex to end so main loop proceeds directly to grading
		this.stepIndex = this.steps.length;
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
		this.releaseHardware();
		for (const clip of this.recordings) {
			try { URL.revokeObjectURL(clip.url); } catch {}
		}
		this.recordings = [];
	}

	private releaseHardware() {
		clearInterval(this.prepTimer);
		clearInterval(this.speakTimer);
		this.prepTimer = undefined;
		this.speakTimer = undefined;
		this.captureHandler = undefined;
		this.levelHandler = undefined;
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

	private async runStep(step: SpeakingStepDescriptor) {
		const { signal } = this.abort;
		this.stage = "examiner-speaking";
		this.liveCaption = "";
		this.speakElapsedSec = 0;
		this.publish();
		await this.speakExaminer(step.spokenPrompt);
		signal.throwIfAborted();

		if (step.needsPrep && this.config.test.part2PrepSeconds > 0) {
			await this.runPrep(this.config.test.part2PrepSeconds);
			signal.throwIfAborted();
			const startSpeak = this.config.language === "en"
				? "Your preparation time is up. Please begin speaking now. Speak for one to two minutes."
				: "Hết thời gian chuẩn bị. Mời bạn bắt đầu trình bày trong một đến hai phút.";
			this.stage = "examiner-speaking";
			this.publish();
			await this.speakExaminer(startSpeak);
			signal.throwIfAborted();
		}

		for (;;) {
			const result = await this.listenTurn(step);
			signal.throwIfAborted();
			if (result.action === "retry") continue;
			if (result.action === "skip") {
				this.turns.push({
					part: step.part,
					questionIndex: step.questionIndex,
					question: step.displayQuestion,
					answer: "(Thí sinh bỏ qua câu này)",
					durationSec: 0,
					...(step.part === 2 && this.notes.trim() ? { notes: this.notes.trim() } : {}),
				});
				return;
			}
			this.turns.push({
				part: step.part,
				questionIndex: step.questionIndex,
				question: step.displayQuestion,
				answer: result.transcript || "(Không nhận diện được lời nói rõ ràng)",
				durationSec: result.durationSec,
				...(step.part === 2 && this.notes.trim() ? { notes: this.notes.trim() } : {}),
			});
			await this.flushTranscriptEntries(false).catch(() => {});
			return;
		}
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

	private async speakExaminer(text: string): Promise<void> {
		const { signal } = this.abort;
		this.audio?.mute(true);
		if (this.config.engine === "gemini-live" && this.audio) {
			try {
				await speakGeminiLive(this.audio, text, signal, undefined, this.transport, {
					language: this.config.language,
					speed: this.config.speed,
				});
				return;
			} catch (error) {
				if (signal.aborted) throw error;
				this.notice = "Gemini Live tạm bận — đã tự chuyển sang giọng đọc trình duyệt để không gián đoạn.";
				this.publish();
			}
		}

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
					await new Promise<void>((resolve) => {
						const t = setTimeout(resolve, this.audio!.remainingPlaybackMs());
						signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
					});
				}
			} catch {
				// Proceed silently with subtitles shown if all TTS fails
				this.showSubtitles = true;
				this.publish();
			}
		}
	}

	private async openLiveTranscriber(): Promise<LiveTranscribeSession | null> {
		if (this.config.engine !== "gemini-live") return null;
		const { signal } = this.abort;
		try {
			const tokenRes = await this.transport.request("/api/voice-lesson/token", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "session" }),
				signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
			});
			if (!tokenRes.ok) return null;
			const { token } = (await tokenRes.json().catch(() => ({}))) as { token?: string };
			if (!token) return null;
			signal.throwIfAborted();

			const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(token)}`);
			socket.binaryType = "arraybuffer";
			const heard: string[] = [];
			let ready = false;
			let closed = false;
			let started = false;
			let finishResolve: ((text: string) => void) | undefined;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;

			const langCode = this.config.language === "en" ? "en-US" : "vi-VN";
			const openReady = new Promise<boolean>((resolve) => {
				const timeout = setTimeout(() => resolve(false), 7_000);
				socket.onopen = () => {
					try {
						socket.send(
							JSON.stringify({
								setup: {
									model: `models/${VOICE_TRANSCRIBE_MODEL}`,
									generationConfig: { responseModalities: ["TEXT"] },
									inputAudioTranscription: { languageCodes: [langCode] },
									realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
								},
							}),
						);
					} catch {
						clearTimeout(timeout);
						resolve(false);
					}
				};
				socket.onmessage = ({ data }) => {
					try {
						const evt = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as {
							setupComplete?: object;
							serverContent?: { inputTranscription?: { text?: string } };
						};
						if (evt.setupComplete && !ready) {
							ready = true;
							clearTimeout(timeout);
							resolve(true);
						}
						const chunk = evt.serverContent?.inputTranscription?.text?.trim();
						if (chunk) {
							heard.push(chunk);
							this.liveCaption = heard.join(" ").trim();
							this.publish();
							if (finishResolve) {
								clearTimeout(settleTimer);
								settleTimer = setTimeout(() => {
									const done = finishResolve;
									finishResolve = undefined;
									done?.(heard.join(" ").trim());
								}, 900);
							}
						}
					} catch {
						// Ignore malformed frame
					}
				};
				socket.onerror = () => {
					closed = true;
					clearTimeout(timeout);
					resolve(false);
					finishResolve?.(heard.join(" ").trim());
					finishResolve = undefined;
				};
				socket.onclose = () => {
					closed = true;
					clearTimeout(timeout);
					resolve(false);
					finishResolve?.(heard.join(" ").trim());
					finishResolve = undefined;
				};
			});

			const ok = await openReady;
			if (!ok || closed) {
				try { socket.close(); } catch {}
				return null;
			}
			return {
				sendAudio: (b64Pcm, rate) => {
					if (closed || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256 * 1024) return;
					if (!started) {
						started = true;
						socket.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
					}
					socket.send(JSON.stringify({ realtimeInput: { audio: { data: b64Pcm, mimeType: `audio/pcm;rate=${rate}` } } }));
				},
				finish: () =>
					new Promise<string>((resolve) => {
						if (closed || socket.readyState !== WebSocket.OPEN || !started) {
							resolve(heard.join(" ").trim());
							return;
						}
						finishResolve = resolve;
						try { socket.send(JSON.stringify({ realtimeInput: { activityEnd: {} } })); } catch {}
						settleTimer = setTimeout(() => {
							const done = finishResolve;
							finishResolve = undefined;
							done?.(heard.join(" ").trim());
						}, 2_200);
					}),
				close: () => {
					closed = true;
					clearTimeout(settleTimer);
					try { socket.close(); } catch {}
				},
			};
		} catch {
			return null;
		}
	}

	private async listenTurn(step: SpeakingStepDescriptor): Promise<{ action: "submit" | "retry" | "skip"; transcript: string; durationSec: number }> {
		const { signal } = this.abort;
		const pcmChunks: Uint8Array[] = [];
		this.liveCaption = "";
		this.muted = false;
		this.speakElapsedSec = 0;

		const liveTx = await this.openLiveTranscriber();
		signal.throwIfAborted();

		this.stage = "listening";
		this.audio?.mute(false);
		let activeMs = 0;
		let lastTick = performance.now();
		this.publish();

		this.captureHandler = (b64, rate) => {
			if (this.stage !== "listening" || this.muted) return;
			pcmChunks.push(decodeBase64Bytes(b64));
			liveTx?.sendAudio(b64, rate);
		};
		this.levelHandler = () => {
			// Refresh mic level cleanly via speakTimer tick rather than 50Hz React re-renders
		};

		const action = await new Promise<"submit" | "retry" | "skip">((resolve) => {
			let settled = false;
			const finish = (choice: "submit" | "retry" | "skip") => {
				if (settled) return;
				settled = true;
				clearInterval(this.speakTimer);
				this.speakTimer = undefined;
				this.resolveListen = undefined;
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

		if (action !== "submit") {
			liveTx?.close();
			return { action, transcript: "", durationSec: 0 };
		}

		this.stage = "transcribing";
		this.publish();
		const durationSec = Math.max(1, Math.round(activeMs / 1_000));
		const pcm = concatUint8(pcmChunks);

		// Build playable WAV recording + compact 8kHz WAV base64 for pronunciation grading
		if (pcm.byteLength > 0) {
			const fullWav = encodeWavBytes(pcm, DICTATION_SAMPLE_RATE);
			const url = URL.createObjectURL(new Blob([fullWav], { type: "audio/wav" }));
			const compactPcm = downsampleHalfPcm16(pcm);
			const compactWav = encodeWavBytes(compactPcm, Math.floor(DICTATION_SAMPLE_RATE / 2));
			this.recordings.push({
				part: step.part,
				questionIndex: step.questionIndex,
				question: step.displayQuestion,
				url,
				durationSec,
				wavBase64: bytesToBase64(compactWav),
			});
		}

		let transcript = "";
		if (liveTx) {
			transcript = (await liveTx.finish()).trim();
			liveTx.close();
		}

		// Batch STT for quota-saver mode OR fallback when Live didn't capture text
		if (!transcript && pcm.byteLength > 1_600) {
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

		return { action: "submit", transcript, durationSec };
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

	private async flushTranscriptEntries(finished: boolean, reportMarkdown?: string) {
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
		this.releaseHardware();
		this.publish();

		// Prioritize Part 2 (main 1-2 min talk) + Part 3 clips for audio-native pronunciation grading
		const orderedClips = [
			...this.recordings.filter((r) => r.part === 2),
			...this.recordings.filter((r) => r.part === 3),
			...this.recordings.filter((r) => r.part === 1),
		];
		const audioClips: Array<{ part: 1 | 2 | 3; questionIndex: number; mimeType: string; dataBase64: string }> = [];
		let totalB64 = 0;
		for (const clip of orderedClips) {
			if (audioClips.length >= 3) break;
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
			config: this.config,
			chatId: this.chatId,
			stepIndex: Math.min(this.stepIndex, Math.max(0, this.steps.length - 1)),
			totalSteps: this.steps.length,
			currentPart: step?.part ?? 1,
			stepLabel: step?.label ?? "",
			currentPrompt: step?.displayQuestion ?? "",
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
