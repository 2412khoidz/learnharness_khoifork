import { ORAL_EXAM_MODEL, spokenQuestionWords, voiceSpeechChunks } from "@/src/core";
import type { OralExamAudio } from "./oral-exam-audio";
import { desktopVoiceTransport, type VoiceTransport } from "./voice-transport";

const LIVE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const READ_VERBATIM_VI = "Bạn chỉ có nhiệm vụ đọc nguyên văn bằng tiếng Việt chuỗi JSON được gửi sau dòng 'Văn bản để đọc nguyên văn'. Đọc tự nhiên nhưng giữ đầy đủ từ ngữ và thứ tự, kể cả khi đó là câu hỏi. Không thêm lời dẫn, nhận xét hoặc tự giải đáp. Không đọc dấu ngoặc kép hay tiền tố yêu cầu.";
const READ_VERBATIM_EN_NORMAL = "You are a clear, friendly English speaking examiner. Read verbatim in natural, clear English the JSON string after 'Text to read verbatim'. Keep every word in order, including questions. Do not add introductions, comments, or answers. Do not read quotation marks or the prefix.";
const READ_VERBATIM_EN_SLOW = "You are a clear, friendly English speaking examiner for A2 learners. Read verbatim in clear, slightly slow, well-enunciated English the JSON string after 'Text to read verbatim'. Keep every word in order, including questions. Do not add introductions, comments, or answers. Do not read quotation marks or the prefix.";

export interface SpeakGeminiLiveOptions {
	language?: "vi" | "en";
	speed?: "slow" | "normal";
}

interface ReadEvent {
	setupComplete?: object;
	serverContent?: {
		generationComplete?: boolean;
		interrupted?: boolean;
		turnComplete?: boolean;
		outputTranscription?: { text?: string };
		modelTurn?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
	};
}

class ReadMismatch extends Error {}

function isAcceptableRead(transcript: string, expected: string, language: "vi" | "en"): boolean {
	const actual = spokenQuestionWords(transcript);
	if (actual === expected) return true;
	if (language !== "en") return false;
	// English output transcription occasionally normalizes spelling (favourite/favorite)
	// or numerals (1/one). Require high word-level overlap so truncated reads still retry.
	const expWords = expected.split(" ").filter(Boolean);
	const actWords = actual.split(" ").filter(Boolean);
	if (!expWords.length || !actWords.length) return false;
	const actSet = new Set(actWords);
	let matched = 0;
	for (const w of expWords) if (actSet.has(w)) matched++;
	return matched / expWords.length >= 0.8 && actWords.length <= expWords.length + 6;
}

async function requestRead(
	text: string,
	signal: AbortSignal,
	transport: VoiceTransport,
	languageCodes?: string[],
	options?: SpeakGeminiLiveOptions,
): Promise<string[]> {
	const language = options?.language ?? "vi";
	const speed = options?.speed ?? "normal";
	const systemPrompt = language === "en"
		? (speed === "slow" ? READ_VERBATIM_EN_SLOW : READ_VERBATIM_EN_NORMAL)
		: READ_VERBATIM_VI;
	const promptPrefix = language === "en" ? "Text to read verbatim:\n" : "Văn bản để đọc nguyên văn:\n";
	const response = await transport.request("/api/oral-exam/token", { method: "POST", signal });
	const { token, code } = await response.json().catch(() => ({})) as { token?: string; code?: string };
	if (code === "quota") throw new Error("Gemini 4 Live đang chạm hạn mức. Hãy thử lại sau.");
	if (!response.ok || !token) throw new Error("Không mở được giọng Gemini 4 Live. Kiểm tra kết nối và cài đặt Google.");
	signal.throwIfAborted();
	const socket = new WebSocket(LIVE_URL + "?access_token=" + encodeURIComponent(token));
	socket.binaryType = "arraybuffer";
	try {
		return await new Promise<string[]>((resolve, reject) => {
			let transcript = "";
			let sent = false;
			let settle: ReturnType<typeof setTimeout> | undefined;
			const chunks: string[] = [];
			const expected = spokenQuestionWords(text);
			const deadline = setTimeout(() => fail(new Error("Gemini 4 Live chưa đọc xong. Hãy thử lại.")), 50_000);
			const cleanup = () => {
				clearTimeout(settle);
				clearTimeout(deadline);
				signal.removeEventListener("abort", cancel);
				socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
			};
			const fail = (error: unknown) => { cleanup(); reject(error); };
			const cancel = () => fail(signal.reason);
			const finish = () => {
				if (!chunks.length || !isAcceptableRead(transcript, expected, language)) return fail(new ReadMismatch());
				cleanup();
				resolve(chunks);
			};
			signal.addEventListener("abort", cancel, { once: true });
			const send = (payload: object) => {
				try { socket.send(JSON.stringify(payload)); }
				catch (error) { fail(error); }
			};
			socket.onopen = () => send({ setup: {
				model: "models/" + ORAL_EXAM_MODEL,
				generationConfig: { responseModalities: ["AUDIO"] },
				systemInstruction: { parts: [{ text: systemPrompt }] },
				outputAudioTranscription: languageCodes ? { languageCodes } : {},
			} });
			socket.onmessage = ({ data }) => {
				let event: ReadEvent;
				try { event = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)); }
				catch { return fail(new Error("Gemini 4 Live gửi âm thanh không hợp lệ.")); }
				if (event.setupComplete && !sent) {
					sent = true;
					send({ realtimeInput: { text: promptPrefix + JSON.stringify(text) } });
				}
				const content = event.serverContent;
				if (!sent || !content) return;
				if (content.interrupted) return fail(new ReadMismatch());
				transcript += content.outputTranscription?.text ?? "";
				for (const part of content.modelTurn?.parts ?? []) {
					if (part.inlineData?.mimeType?.startsWith("audio/pcm") && part.inlineData.data) chunks.push(part.inlineData.data);
				}
				// Live delivers the final output transcription before generationComplete.
				// turnComplete may additionally wait for presumed realtime playback.
				if (content.generationComplete) finish();
				else if (content.turnComplete) settle ??= setTimeout(finish, 1_200);
			};
			socket.onclose = ({ reason }) => fail(new Error(/quota|resource.exhausted|rate.limit/i.test(reason)
				? "Gemini 4 Live đang chạm hạn mức. Hãy thử lại sau." : "Gemini 4 Live đã ngắt kết nối."));
			socket.onerror = () => fail(new Error("Không kết nối được giọng Gemini 4 Live."));
		});
	} finally {
		socket.close();
	}
}

export async function speakGeminiLive(
	audio: OralExamAudio,
	text: string,
	signal: AbortSignal,
	onSpeaking?: () => void,
	transport = desktopVoiceTransport,
	options?: SpeakGeminiLiveOptions,
) {
	const fallbackLang = options?.language === "en" ? ["en-US"] : ["vi-VN"];
	// Keep the feedback and the next question independently verifiable. A
	// combined Live response can skip the start of a multi-paragraph prompt.
	for (const chunk of text.split(/\n\s*\n/).flatMap(voiceSpeechChunks)) {
		const parts = await requestRead(chunk, signal, transport, undefined, options).catch(error => {
			if (error instanceof ReadMismatch) return requestRead(chunk, signal, transport, fallbackLang, options);
			throw error;
		}).catch(error => {
			if (error instanceof ReadMismatch) throw new Error("Gemini 4 Live chưa đọc đúng lời giám khảo. Hãy thử lại.");
			throw error;
		});
		signal.throwIfAborted();
		for (const part of parts) audio.play(part);
		onSpeaking?.();
		await new Promise<void>((resolve, reject) => {
			const cancel = () => { clearTimeout(timer); reject(signal.reason); };
			const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, audio.remainingPlaybackMs());
			signal.addEventListener("abort", cancel, { once: true });
		});
	}
}
