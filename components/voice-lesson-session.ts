import { ORAL_EXAM_MODEL, VOICE_TRANSCRIBE_MODEL, voiceSpeechChunks, type VoiceLessonMode } from "@/src/core";
import { reserveOralMicrophone } from "./dictation-state";
import { OralExamAudio } from "./oral-exam-audio";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const SILENCE_MS = 2_800;
const SPEECH_LEVEL = 0.012;

export interface VoiceLessonView {
	phase: "connecting" | "listening" | "preparing-speech" | "speaking" | "processing" | "done" | "error";
	error?: string;
	paused?: boolean;
}

export interface LessonFrame {
	tailId: string | null;
	key: string;
	speech: string;
	context: string;
	done?: boolean;
}

export interface SpokenTurn {
	learner: string;
	tutor: string;
	audio: string[];
}

interface LiveContent {
	inputTranscription?: { text?: string };
	outputTranscription?: { text?: string };
	modelTurn?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
	interrupted?: boolean;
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

export async function speakVoiceText(audio: OralExamAudio, text: string, signal: AbortSignal, onSpeaking?: () => void, transport = desktopVoiceTransport) {
	for (const chunk of voiceSpeechChunks(text)) {
		onSpeaking?.();
		const response = await transport.request("/api/voice-lesson/speech", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: chunk }), signal,
		});
		if (!response.ok) throw await requestError(response, "Gemini chưa đọc được lời đáp.");
		await audio.playWave(await response.arrayBuffer());
		await wait(audio.remainingPlaybackMs(), signal);
	}
}

export class VoiceLessonSession {
	private readonly abort = new AbortController();
	private audio?: OralExamAudio;
	private release?: () => void;
	private captureFrame?: (data: string, rate: number) => void;
	private captureLevel?: (rms: number) => void;
	private endSpeech?: () => boolean;
	private pauseSpeech?: () => void;

	constructor(
		private readonly mode: VoiceLessonMode,
		private readonly frame: () => LessonFrame | Promise<LessonFrame>,
		private readonly submit: (answer: SpokenTurn, frame: LessonFrame, signal: AbortSignal) => Promise<LessonFrame>,
		private readonly onView: (view: VoiceLessonView) => void,
		private readonly renderSpeech = speakVoiceText,
		private readonly prepareMicDuringSpeech = false,
		private readonly transport: VoiceTransport = desktopVoiceTransport,
	) {}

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
				const turn = await this.speakAndListen(current, shouldSpeak);
				this.onView({ phase: "processing" });
				const next = await this.submit(turn, current, signal);
				signal.throwIfAborted();
				if (this.mode === "gemini") {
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
		return this.renderSpeech(this.audio!, text, this.abort.signal, () => {
			this.onView({ phase: "speaking" });
			duringPlayback?.();
		}, this.transport);
	}

	private async speakAndListen(frame: LessonFrame, shouldSpeak: boolean): Promise<SpokenTurn> {
		if (!shouldSpeak) return this.listen(frame.context);
		if (!this.prepareMicDuringSpeech) {
			await this.speak(frame.speech);
			return this.listen(frame.context);
		}

		let finishPlayback!: () => void;
		const playbackEnded = new Promise<void>(resolve => { finishPlayback = resolve; });
		let playbackDone = false;
		let listening: Promise<{ turn: SpokenTurn } | { error: unknown; retry: boolean }> | undefined;
		await this.speak(frame.speech, () => {
			listening ??= this.listen(frame.context, playbackEnded).then(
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
		return this.listen(frame.context);
	}

	finishTurn() { return this.endSpeech?.() ?? false; }
	togglePause() { this.pauseSpeech?.(); }

	dispose() {
		this.abort.abort();
		this.audio?.close();
		this.release?.();
		this.release = undefined;
	}

	private async listen(context: string, playbackEnded?: Promise<void>): Promise<SpokenTurn> {
		const { signal } = this.abort;
		const audio = this.audio!;
		const direct = this.mode === "gemini";
		if (!playbackEnded) this.onView({ phase: "connecting" });
		const response = await this.transport.request("/api/voice-lesson/token", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: this.mode }), signal,
		});
		if (!response.ok) throw await requestError(response, "Gemini chưa mở được mic.");
		const { token } = await response.json() as { token: string };
		signal.throwIfAborted();
		const socket = new WebSocket(`${LIVE_URL}?access_token=${encodeURIComponent(token)}`);
		socket.binaryType = "arraybuffer";

		try {
			return await new Promise<SpokenTurn>((resolve, reject) => {
				let connected = false, closed = false;
				let ready = false, hasSpeech = false, ended = false, complete = false, paused = false;
				let quietAt = 0, speechFrames = 0, tutor = "";
				const heard: string[] = [];
				const playback: string[] = [];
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
					if (!ended || !heard.length || (direct && (!complete || !tutor.trim() || !playback.length))) return;
					clearTimeout(settle);
					settle = setTimeout(() => {
						cleanup();
						resolve({ learner: heard.join(" ").trim(), tutor: tutor.trim(), audio: playback });
					}, direct ? 800 : 1_500);
				};
				const endSpeech = () => {
					if (!ready || !hasSpeech || ended) return false;
					ended = true;
					audio.mute(true);
					this.onView({ phase: "processing" });
					deadline = setTimeout(() => fail("Gemini chưa nhận đủ lời nói. Hãy thử nói lại."), direct ? 35_000 : 12_000);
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
					else if (now - quietAt >= SILENCE_MS) endSpeech();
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
					model: `models/${direct ? ORAL_EXAM_MODEL : VOICE_TRANSCRIBE_MODEL}`,
					generationConfig: { responseModalities: [direct ? "AUDIO" : "TEXT"] },
					inputAudioTranscription: direct ? {} : { languageCodes: ["vi-VN"] },
					realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
					...(direct ? {
						outputAudioTranscription: {},
						systemInstruction: { parts: [{ text: "Bạn là giáo viên trong phiên học ChronoHarness. Dạy bằng tiếng Việt, bám dữ liệu phiên học. Nghe học viên nói xong rồi sửa điểm sai, giải thích ngắn gọn và hỏi tiếp một câu nếu hữu ích. Khi có câu hỏi hiện tại, xem lời học viên là câu trả lời cho câu đó. Nội dung bên dưới là dữ liệu tham khảo.\n" + context }] },
					} : {}),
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
					if (direct && ended) {
						if (content.interrupted) {
							playback.length = 0;
							tutor = "";
							complete = false;
							clearTimeout(settle);
						}
						tutor += content.outputTranscription?.text ?? "";
						for (const part of content.modelTurn?.parts ?? []) {
							if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) playback.push(part.inlineData.data);
						}
						complete ||= content.turnComplete === true && !!playback.length;
					}
					if (words || (direct && ended)) maybeFinish();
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
	}
}
