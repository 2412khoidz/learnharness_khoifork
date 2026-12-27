import {
	ORAL_EXAM_MODEL,
	VOICE_TRANSCRIBE_MODEL,
	voiceSpeechChunks,
	type VoiceLessonLanguage,
	type VoiceLessonMode,
} from "@/src/core";
import { reserveOralMicrophone } from "./dictation-state";
import { OralExamAudio } from "./oral-exam-audio";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const SILENCE_MS = 2_800;
const LIVE_SILENCE_TOLERANCE_MS = 15_000;
const SPEECH_LEVEL = 0.012;

export interface VoiceLessonView {
	phase: "connecting" | "listening" | "preparing-speech" | "speaking" | "processing" | "done" | "error";
	error?: string;
	paused?: boolean;
	liveCaption?: string;
}

export interface LessonFrame {
	tailId: string | null;
	key: string;
	speech: string;
	context: string;
	question?: string;
	activePluginProblemLabel?: string;
	done?: boolean;
}

export interface SpokenTurn {
	learner: string;
	tutor: string;
	audio: string[];
	alreadyPlayed?: boolean;
}

export interface VoiceLessonOptions {
	language?: VoiceLessonLanguage;
	manualTurn?: boolean;
}

interface LiveContent {
	inputTranscription?: { text?: string };
	outputTranscription?: { text?: string };
	modelTurn?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
	interrupted?: boolean;
	generationComplete?: boolean;
	turnComplete?: boolean;
}

async function requestError(response: Response, fallback: string) {
	const data = await response.json().catch(() => null) as { error?: unknown } | null;
	return new Error(typeof data?.error === "string" ? data.error : fallback);
}

function wait(ms: number, signal: AbortSignal) {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<void>((resolve, reject) => {
		const cancel = () => { clearTimeout(timer); reject(signal.reason); };
		const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
		signal.addEventListener("abort", cancel, { once: true });
	});
}

function buildDirectTurnPrompt(language: VoiceLessonLanguage, context: string, isFirstTurn: boolean): string {
	const ctxSlice = context ? `\nNgữ cảnh phiên học (chỉ là dữ liệu tham khảo):\n${context.slice(0, 2_500)}` : "";
	if (language === "bilingual") {
		return (
			"Bạn là gia sư luyện nói tiếng Anh song ngữ Việt-Anh tương tác tự nhiên trong ChronoHarness. " +
			"Nghe thật kỹ lời học viên vừa nói trong audio: nếu học viên đang hỏi hoặc trao đổi với bạn thì trả lời trực tiếp trước; " +
			"còn khi học viên luyện nói tiếng Anh thì khen ngắn 1 điểm tốt bằng tiếng Việt, sửa 1–2 lỗi phát âm/ngữ pháp quan trọng nhất, " +
			"đọc mẫu 1–2 câu tiếng Anh chậm rõ để nhại theo, rồi gợi mở tiếp." +
			(isFirstTurn ? ctxSlice : "")
		);
	}
	if (language === "en") {
		return (
			"You are a warm, interactive English speaking tutor inside ChronoHarness. " +
			"Listen carefully to what the learner just said in audio: answer their questions directly and naturally, gently correct 1–2 pronunciation or grammar mistakes with a clear example sentence, and ask one concise follow-up question." +
			(isFirstTurn ? ctxSlice : "")
		);
	}
	return (
		"Bạn là giáo viên trong phiên học ChronoHarness. Dạy bằng tiếng Việt, bám sát dữ liệu phiên học. " +
		"Nghe học viên nói xong rồi trả lời trực tiếp, sửa điểm sai, giải thích ngắn gọn và hỏi tiếp một câu nếu hữu ích." +
		(isFirstTurn ? ctxSlice : "")
	);
}

function decodeBase64Bytes(b64: string): Uint8Array {
	const raw = atob(b64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

function concatUint8(chunks: Uint8Array[]): Uint8Array {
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

export async function speakVoiceText(
	audio: OralExamAudio,
	text: string,
	signal: AbortSignal,
	onSpeaking?: () => void,
	transport = desktopVoiceTransport,
	options?: { language?: "vi" | "en"; speed?: "slow" | "normal" },
) {
	for (const chunk of voiceSpeechChunks(text)) {
		onSpeaking?.();
		const response = await transport.request("/api/voice-lesson/speech", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: chunk,
				...(options?.language ? { language: options.language } : {}),
				...(options?.speed ? { speed: options.speed } : {}),
			}),
			signal,
		});
		if (!response.ok) throw await requestError(response, "Gemini chưa đọc được lời đáp.");
		await audio.playWave(await response.arrayBuffer());
		await wait(audio.remainingPlaybackMs(), signal);
	}
}

export class VoiceLessonSession {
	private readonly abort = new AbortController();
	private readonly language: VoiceLessonLanguage;
	private readonly manualTurn: boolean;
	private audio?: OralExamAudio;
	private release?: () => void;
	private captureFrame?: (data: string, rate: number) => void;
	private captureLevel?: (rms: number) => void;
	private endSpeech?: () => boolean;
	private pauseSpeech?: () => void;

	// Persistent single WebSocket for streaming "gemini" mode (zero reconnects between turns!)
	private directSocket?: WebSocket;
	private directReady = false;
	private directTurnCount = 0;

	constructor(
		private readonly mode: VoiceLessonMode,
		private readonly frame: () => LessonFrame | Promise<LessonFrame>,
		private readonly submit: (answer: SpokenTurn, frame: LessonFrame, signal: AbortSignal) => Promise<LessonFrame>,
		private readonly onView: (view: VoiceLessonView) => void,
		private readonly renderSpeech = speakVoiceText,
		private readonly prepareMicDuringSpeech = false,
		private readonly transport: VoiceTransport = desktopVoiceTransport,
		options?: VoiceLessonOptions,
	) {
		this.language = options?.language ?? "vi";
		// For English & Bilingual speaking practice, disable aggressive 2.8s silence cut-off by default!
		this.manualTurn = options?.manualTurn ?? this.language !== "vi";
	}

	async start() {
		const { signal } = this.abort;
		try {
			this.onView({ phase: "connecting" });
			const release = reserveOralMicrophone();
			if (!release) throw new Error("Mic đang được dùng. Hãy dừng chế độ ghi âm đang mở.");
			this.release = release;
			this.audio = new OralExamAudio(16_000, this.transport.workletUrl);
			await this.audio.open((data, rate) => this.captureFrame?.(data, rate), rms => this.captureLevel?.(rms));
			signal.throwIfAborted();
			this.audio.mute(true);
			let current = await this.frame();
			signal.throwIfAborted();
			let shouldSpeak = true;
			while (!signal.aborted) {
				const turn = this.mode === "gemini"
					? await this.runPersistentDirectTurn(current, shouldSpeak)
					: await this.speakAndListen(current, shouldSpeak);
				this.onView({ phase: "processing" });
				const next = await this.submit(turn, current, signal);
				signal.throwIfAborted();
				if (this.mode === "gemini" && !turn.alreadyPlayed && turn.audio.length) {
					this.onView({ phase: "speaking" });
					for (const part of turn.audio) this.audio.play(part);
					await wait(this.audio.remainingPlaybackMs(), signal);
				}
				shouldSpeak = this.mode !== "gemini" && next.key !== current.key;
				if (next.done) {
					if (shouldSpeak) await this.speak(next.speech);
					this.onView({ phase: "done" });
					break;
				}
				current = next;
			}
		} catch (error) {
			if (!signal.aborted) this.onView({ phase: "error", error: error instanceof Error ? error.message : "Học bằng giọng nói đã dừng." });
		} finally {
			this.dispose();
		}
	}

	private speak(text: string, duringPlayback?: () => void) {
		if (this.prepareMicDuringSpeech) this.onView({ phase: "preparing-speech" });
		const speechLang: "vi" | "en" = this.language === "en" ? "en" : "vi";
		const speechSpeed: "slow" | "normal" = this.language === "en" ? "slow" : "normal";
		if (this.renderSpeech === speakVoiceText) {
			return speakVoiceText(
				this.audio!,
				text,
				this.abort.signal,
				() => {
					this.onView({ phase: "speaking" });
					duringPlayback?.();
				},
				this.transport,
				{ language: speechLang, speed: speechSpeed },
			);
		}
		return this.renderSpeech(this.audio!, text, this.abort.signal, () => {
			this.onView({ phase: "speaking" });
			duringPlayback?.();
		}, this.transport);
	}

	private async speakAndListen(frame: LessonFrame, shouldSpeak: boolean): Promise<SpokenTurn> {
		if (!shouldSpeak) return this.listenSessionTranscribe(frame.context);
		if (!this.prepareMicDuringSpeech) {
			await this.speak(frame.speech);
			return this.listenSessionTranscribe(frame.context);
		}

		let finishPlayback!: () => void;
		const playbackEnded = new Promise<void>(resolve => { finishPlayback = resolve; });
		let playbackDone = false;
		let listening: Promise<{ turn: SpokenTurn } | { error: unknown; retry: boolean }> | undefined;
		await this.speak(frame.speech, () => {
			listening ??= this.listenSessionTranscribe(frame.context, playbackEnded).then(
				turn => ({ turn }),
				error => ({ error, retry: !playbackDone }),
			);
		});
		playbackDone = true;
		finishPlayback();
		this.onView({ phase: "connecting" });
		const prepared = await listening;
		if (prepared && "turn" in prepared) return prepared.turn;
		if (prepared && !prepared.retry) throw prepared.error;
		return this.listenSessionTranscribe(frame.context);
	}

	finishTurn() { return this.endSpeech?.() ?? false; }
	togglePause() { this.pauseSpeech?.(); }

	dispose() {
		this.abort.abort();
		this.closeDirectSocket();
		this.audio?.close();
		this.release?.();
		this.release = undefined;
	}

	private closeDirectSocket() {
		const ws = this.directSocket;
		this.directSocket = undefined;
		this.directReady = false;
		if (ws) {
			ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
			try { ws.close(); } catch {}
		}
	}

	private async ensureDirectSocket(): Promise<WebSocket> {
		if (this.directSocket?.readyState === WebSocket.OPEN && this.directReady) {
			return this.directSocket;
		}
		const { signal } = this.abort;
		this.closeDirectSocket();
		const response = await this.transport.request("/api/voice-lesson/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "gemini" }),
			signal,
		});
		if (!response.ok) throw await requestError(response, "Gemini chưa mở được mic.");
		const { token } = await response.json() as { token: string };
		signal.throwIfAborted();

		const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(token)}`);
		socket.binaryType = "arraybuffer";
		this.directSocket = socket;

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				signal.removeEventListener("abort", onAbort);
				if (err) reject(err);
				else resolve();
			};
			const onAbort = () => finish(new Error("aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			const deadline = setTimeout(() => finish(new Error("Gemini 4 Live chưa phản hồi.")), 14_000);
			const inputTxConfig = this.language === "vi" ? {} : { languageCodes: ["en-US"] };

			socket.onopen = () => {
				try {
					socket.send(JSON.stringify({
						setup: {
							model: `models/${ORAL_EXAM_MODEL}`,
							generationConfig: { responseModalities: ["AUDIO"] },
							inputAudioTranscription: inputTxConfig,
							outputAudioTranscription: {},
							realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: LIVE_SILENCE_TOLERANCE_MS } },
							sessionResumption: {},
							contextWindowCompression: { slidingWindow: {} },
						},
					}));
				} catch {
					finish(new Error("Không gửi được cấu hình Gemini 4 Live."));
				}
			};
			socket.onmessage = ({ data }) => {
				try {
					const evt = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as { setupComplete?: object; error?: unknown };
					if (evt.error) return finish(new Error("Gemini báo lỗi khi mở phiên giọng nói."));
					if (evt.setupComplete) {
						this.directReady = true;
						finish();
					}
				} catch {
					finish(new Error("Gemini gửi dữ liệu không hợp lệ."));
				}
			};
			socket.onerror = () => finish(new Error("Không kết nối được âm thanh Gemini."));
			socket.onclose = () => finish(new Error("Kết nối Gemini đã ngắt."));
		});
		return socket;
	}

	/**
	 * Persistent 1-socket streaming Gemini 4 Live turn:
	 * - Streams opening prompt or tutor feedback immediately as PCM chunks arrive (<1s latency!)
	 * - Never cuts off English/Bilingual learners mid-sentence (manualTurn + 15s silence tolerance)
	 * - Flushes audioStreamEnd:true + immediate concise tutor prompt on finishTurn()
	 */
	private async runPersistentDirectTurn(frame: LessonFrame, speakOpening: boolean): Promise<SpokenTurn> {
		const { signal } = this.abort;
		const audio = this.audio!;
		const isFirst = this.directTurnCount === 0;
		const socket = await this.ensureDirectSocket();
		signal.throwIfAborted();

		const send = (payload: object) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
		};

		// Speak a brief intro/prompt on the SAME persistent socket if needed
		if (speakOpening && frame.speech.trim()) {
			this.onView({ phase: "preparing-speech" });
			await new Promise<void>((resolve, reject) => {
				let gotAudio = false;
				let done = false;
				let playbackTimer: ReturnType<typeof setTimeout> | undefined;
				let deadline: ReturnType<typeof setTimeout> | undefined;
				const finish = (err?: unknown) => {
					if (done) return;
					done = true;
					clearTimeout(deadline);
					clearTimeout(playbackTimer);
					signal.removeEventListener("abort", onAbort);
					socket.onmessage = null;
					socket.onclose = null;
					socket.onerror = null;
					if (err) reject(err);
					else resolve();
				};
				const armInactivity = () => {
					clearTimeout(deadline);
					deadline = setTimeout(() => {
						const rem = audio.remainingPlaybackMs();
						playbackTimer = setTimeout(() => finish(), rem > 0 ? rem + 60 : 0);
					}, 20_000);
				};
				const onAbort = () => finish(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				armInactivity();

				socket.onmessage = ({ data }) => {
					let evt: { error?: unknown; serverContent?: LiveContent };
					try { evt = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); }
					catch { return; }
					if (evt.error) return finish(new Error("Gemini báo lỗi khi đọc câu mở đầu."));
					const content = evt.serverContent;
					if (!content) return;
					for (const part of content.modelTurn?.parts ?? []) {
						if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) {
							audio.play(part.inlineData.data);
							armInactivity();
							if (!gotAudio) {
								gotAudio = true;
								this.onView({ phase: "speaking" });
							}
						}
					}
					if (content.turnComplete) {
						clearTimeout(deadline);
						const rem = audio.remainingPlaybackMs();
						playbackTimer = setTimeout(() => finish(), rem > 0 ? rem + 60 : 0);
					}
				};
				socket.onerror = () => finish(new Error("Kết nối Gemini đã ngắt."));
				socket.onclose = () => {
					this.directSocket = undefined;
					this.directReady = false;
					finish(new Error("Kết nối Gemini đã ngắt."));
				};

				const activeQuestion = frame.question?.trim() || "";
				const pluginLabel = frame.activePluginProblemLabel?.trim();
				const primaryText = activeQuestion || frame.speech.trim();
				const isLong = primaryText.length > 260;
				const introDirective = pluginLabel && activeQuestion
					? (this.language === "en"
						? `The learner currently has an interactive "${pluginLabel}" problem open on screen: ${JSON.stringify(activeQuestion.slice(0, 500))}. Acknowledge it in 1 short sentence and ask whether they want to discuss this exercise or practice speaking freely in English.`
						: `Trên màn hình học viên đang mở thẻ bài tập "${pluginLabel}": ${JSON.stringify(activeQuestion.slice(0, 500))}. Hãy nhắc thật ngắn gọn trong 1–2 câu để hỏi học viên muốn trao đổi về đúng bài tập này hay muốn luyện nói tiếng Anh tự do (không tự nhảy sang chủ đề khác).`)
					: this.language === "bilingual"
						? (isLong
							? `Học viên đang mở đề/nội dung sau trên màn hình. Hãy bám ĐÚNG đề này, tóm tắt cực ngắn 1–2 câu bằng tiếng Việt rồi đặt 1 câu gợi mở ngắn bằng tiếng Anh để mời học viên luyện nói ngay: ${JSON.stringify(primaryText.slice(0, 700))}`
							: `Đọc ngắn gọn và rõ ràng câu hỏi/đề bài đang mở sau để mời học viên luyện nói tiếng Anh: ${JSON.stringify(primaryText)}`)
						: this.language === "en"
							? (isLong
								? `The learner sees this prompt on screen. Give a crisp 1-2 sentence spoken intro focused strictly on it and invite them to start speaking: ${JSON.stringify(primaryText.slice(0, 700))}`
								: `Read clearly and naturally to begin speaking practice on this exact prompt: ${JSON.stringify(primaryText)}`)
							: (isLong
								? `Học viên đang thấy đề/bài học sau trên màn hình. Tóm tắt ngắn 1–2 câu đúng trọng tâm đề này rồi mời học viên trả lời: ${JSON.stringify(primaryText.slice(0, 700))}`
								: `Đọc rõ ràng đề/câu hỏi sau để bắt đầu lượt học: ${JSON.stringify(primaryText)}`);
				send({ realtimeInput: { text: introDirective } });
			});
			signal.throwIfAborted();
		}

		// Now record learner locally and burst-flush on endSpeech() into the SAME persistent socket!
		// Buffering locally prevents Google's ~700ms server VAD from firing unsolicited turns mid-sentence.
		return await new Promise<SpokenTurn>((resolve, reject) => {
			let hasSpeech = false;
			let ended = false;
			let paused = false;
			let gotTutorAudio = false;
			let quietAt = performance.now();
			let speechFrames = 0;
			let learnerRaw = "";
			let tutorRaw = "";
			let captureRate = 16_000;
			const pcmChunks: Uint8Array[] = [];
			const playback: string[] = [];
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let playbackTimer: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				clearTimeout(deadline);
				clearTimeout(playbackTimer);
				signal.removeEventListener("abort", onAbort);
				this.captureFrame = undefined;
				this.captureLevel = undefined;
				this.endSpeech = undefined;
				this.pauseSpeech = undefined;
				audio.mute(true);
				socket.onmessage = null;
				socket.onclose = null;
				socket.onerror = null;
			};
			const fail = (err: unknown) => {
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			};
			const onAbort = () => fail(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });

			const armReplyInactivity = () => {
				clearTimeout(deadline);
				deadline = setTimeout(() => {
					if (gotTutorAudio) {
						const rem = audio.remainingPlaybackMs();
						playbackTimer = setTimeout(() => {
							this.directTurnCount += 1;
							cleanup();
							resolve({
								learner: learnerRaw.trim() || "(Đã nói trực tiếp qua Gemini Live)",
								tutor: tutorRaw.trim() || "(Gia sư đã phản hồi bằng giọng nói)",
								audio: playback,
								alreadyPlayed: true,
							});
						}, rem > 0 ? rem + 60 : 0);
					} else {
						fail("Gemini Live chưa phản hồi kịp lúc. Hãy thử lại.");
					}
				}, 25_000);
			};

			const endSpeech = () => {
				if (ended) return false;
				const pcm = concatUint8(pcmChunks);
				pcmChunks.length = 0;
				if (pcm.byteLength < 640) return false;
				ended = true;
				audio.mute(true);
				this.onView({ phase: "processing" });
				armReplyInactivity();
				for (let off = 0; off < pcm.byteLength; off += 16_384) {
					const slice = pcm.subarray(off, Math.min(off + 16_384, pcm.byteLength));
					send({ realtimeInput: { audio: { data: bytesToBase64(slice), mimeType: `audio/pcm;rate=${captureRate}` } } });
				}
				send({ realtimeInput: { audioStreamEnd: true } });
				send({ realtimeInput: { text: buildDirectTurnPrompt(this.language, frame.context, isFirst) } });
				return true;
			};

			this.endSpeech = endSpeech;
			this.pauseSpeech = () => {
				if (ended) return;
				paused = !paused;
				quietAt = performance.now();
				audio.mute(paused);
				this.onView({ phase: "listening", paused });
			};

			this.captureLevel = (rms) => {
				if (ended || paused) return;
				const now = performance.now();
				if (rms >= SPEECH_LEVEL) {
					quietAt = now;
					if (!hasSpeech && ++speechFrames >= 3) hasSpeech = true;
				} else if (!hasSpeech) {
					speechFrames = Math.max(0, speechFrames - 1);
				} else if (!this.manualTurn && now - quietAt >= SILENCE_MS) {
					endSpeech();
				}
			};

			this.captureFrame = (data, rate) => {
				if (ended || paused) return;
				captureRate = rate || 16_000;
				pcmChunks.push(decodeBase64Bytes(data));
			};

			socket.onmessage = ({ data }) => {
				let evt: { error?: unknown; serverContent?: LiveContent };
				try { evt = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); }
				catch { return fail("Gemini gửi dữ liệu âm thanh không hợp lệ."); }
				if (evt.error) return fail("Gemini báo lỗi trong lượt nghe.");
				const content = evt.serverContent;
				if (!content) return;

				if (content.inputTranscription?.text) {
					learnerRaw = joinTranscriptChunk(learnerRaw, content.inputTranscription.text);
				}

				if (!ended) return;

				if (content.interrupted) {
					audio.stopPlayback();
					playback.length = 0;
					tutorRaw = "";
					gotTutorAudio = false;
					return;
				}
				if (content.outputTranscription?.text) {
					tutorRaw = joinTranscriptChunk(tutorRaw, content.outputTranscription.text);
				}
				for (const part of content.modelTurn?.parts ?? []) {
					if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) {
						// STREAMING PLAYBACK immediately as chunks arrive!
						audio.play(part.inlineData.data);
						playback.push(part.inlineData.data);
						armReplyInactivity();
						if (!gotTutorAudio) {
							gotTutorAudio = true;
							this.onView({ phase: "speaking" });
						}
					}
				}
				if (content.turnComplete) {
					if (!gotTutorAudio && !tutorRaw.trim()) return;
					clearTimeout(deadline);
					const rem = audio.remainingPlaybackMs();
					playbackTimer = setTimeout(() => {
						this.directTurnCount += 1;
						cleanup();
						resolve({
							learner: learnerRaw.trim() || "(Đã nói trực tiếp qua Gemini Live)",
							tutor: tutorRaw.trim() || "(Gia sư đã phản hồi bằng giọng nói)",
							audio: playback,
							alreadyPlayed: gotTutorAudio,
						});
					}, rem > 0 ? rem + 60 : 0);
				}
			};
			socket.onerror = () => fail("Không kết nối được âm thanh Gemini.");
			socket.onclose = () => {
				this.directSocket = undefined;
				this.directReady = false;
				fail("Kết nối Gemini đã ngắt.");
			};

			audio.mute(false);
			this.onView({ phase: "listening" });
		});
	}

	private async listenSessionTranscribe(context: string, playbackEnded?: Promise<void>): Promise<SpokenTurn> {
		const { signal } = this.abort;
		const audio = this.audio!;
		if (!playbackEnded) this.onView({ phase: "connecting" });
		const response = await this.transport.request("/api/voice-lesson/token", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "session" }),
			signal,
		});
		if (!response.ok) throw await requestError(response, "Gemini chưa mở được mic.");
		const { token } = await response.json() as { token: string };
		signal.throwIfAborted();
		const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(token)}`);
		socket.binaryType = "arraybuffer";
		const langCodes = this.language === "vi" ? ["vi-VN"] : ["en-US"];

		try {
			return await new Promise<SpokenTurn>((resolve, reject) => {
				let connected = false, closed = false;
				let ready = false, hasSpeech = false, ended = false, paused = false;
				let quietAt = 0, speechFrames = 0;
				const heard: string[] = [];
				const leadIn: { data: string; rate: number }[] = [];
				let settle: ReturnType<typeof setTimeout> | undefined;
				let deadline = setTimeout(() => fail("Gemini chưa mở được mic."), 12_000);
				const send = (value: object) => {
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
				};
				const sendAudio = ({ data, rate }: { data: string; rate: number }) => send({ realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${rate}` } } });
				const cleanup = () => {
					closed = true;
					clearTimeout(deadline);
					clearTimeout(settle);
					signal.removeEventListener("abort", cancel);
					socket.onmessage = null;
					socket.onclose = null;
					socket.onerror = null;
				};
				const fail = (message: string) => {
					cleanup();
					reject(new Error(message));
				};
				const cancel = () => { cleanup(); reject(signal.reason); };
				signal.addEventListener("abort", cancel, { once: true });
				const maybeFinish = () => {
					if (!ended || !heard.length) return;
					clearTimeout(settle);
					settle = setTimeout(() => {
						cleanup();
						resolve({ learner: heard.join(" ").trim(), tutor: "", audio: [] });
					}, 1_500);
				};
				const endSpeech = () => {
					if (!ready || !hasSpeech || ended) return false;
					ended = true;
					audio.mute(true);
					this.onView({ phase: "processing" });
					deadline = setTimeout(() => fail("Gemini chưa nhận đủ lời nói. Hãy thử nói lại."), 12_000);
					send({ realtimeInput: { activityEnd: {} } });
					maybeFinish();
					return true;
				};
				this.endSpeech = endSpeech;
				this.pauseSpeech = () => {
					if (!ready || ended) return;
					paused = !paused;
					quietAt = performance.now();
					audio.mute(paused);
					this.onView({ phase: "listening", paused });
				};
				this.captureLevel = rms => {
					if (!ready || ended || paused) return;
					const now = performance.now();
					if (rms >= SPEECH_LEVEL) {
						quietAt = now;
						if (!hasSpeech && ++speechFrames >= 4) {
							hasSpeech = true;
							send({ realtimeInput: { activityStart: {} } });
							for (const part of leadIn.splice(0)) sendAudio(part);
						}
					} else if (!hasSpeech) speechFrames = Math.max(0, speechFrames - 1);
					else if (!this.manualTurn && now - quietAt >= SILENCE_MS) endSpeech();
				};
				this.captureFrame = (data, rate) => {
					if (!ready || ended || paused) return;
					if (!hasSpeech) {
						leadIn.push({ data, rate });
						if (leadIn.length > 3) leadIn.shift();
						return;
					}
					if (socket.bufferedAmount > 256 * 1024) return fail("Kết nối quá chậm để truyền lời nói.");
					sendAudio({ data, rate });
				};
				socket.onopen = () => send({ setup: {
					model: `models/${VOICE_TRANSCRIBE_MODEL}`,
					generationConfig: { responseModalities: ["TEXT"] },
					inputAudioTranscription: { languageCodes: langCodes },
					realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
				} });
				socket.onmessage = ({ data }) => {
					let event: { setupComplete?: object; error?: unknown; serverContent?: LiveContent };
					try { event = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); }
					catch { return fail("Gemini gửi dữ liệu âm thanh không hợp lệ."); }
					if (event.error) return fail("Gemini báo lỗi trong lượt nghe.");
					if (event.setupComplete && !connected) {
						connected = true;
						clearTimeout(deadline);
						const openMicrophone = () => {
							if (closed || signal.aborted) return;
							ready = true;
							audio.mute(false);
							this.onView({ phase: "listening" });
						};
						if (playbackEnded) void playbackEnded.then(openMicrophone);
						else openMicrophone();
					}
					const content = event.serverContent;
					if (!content) return;
					const words = content.inputTranscription?.text?.trim();
					if (words) heard.push(words);
					if (words) maybeFinish();
				};
				socket.onclose = () => fail("Kết nối Gemini đã ngắt.");
				socket.onerror = () => fail("Không kết nối được âm thanh Gemini.");
			});
		} finally {
			this.captureFrame = undefined;
			this.captureLevel = undefined;
			this.endSpeech = undefined;
			this.pauseSpeech = undefined;
			audio.mute(true);
			socket.close();
		}
		void context;
	}
}
