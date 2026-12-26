import { DICTATION_SAMPLE_RATE } from "@/src/core";
import { isProviderPaused, keyValue, transcribeParakeet } from "@/src/server";

const MAX_PCM_BYTES = 10 * 1024 * 1024; // ~5.5 min @ 16kHz mono 16-bit PCM
const headers = { "Cache-Control": "no-store" };

function buildWavBuffer(pcm: Uint8Array<ArrayBuffer>, sampleRate = DICTATION_SAMPLE_RATE): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + pcm.byteLength, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(pcm.byteLength, 40);
	return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

async function readPcmBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_PCM_BYTES) return null;
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > MAX_PCM_BYTES) {
			void reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/**
 * Turn-based speech-to-text for Speaking Exam Quota-Saver mode & Live fallback.
 * Priority: 1) Local offline Parakeet (free) -> 2) Groq Whisper -> 3) OpenAI -> 4) Gemini Flash Lite audio.
 */
export async function POST(request: Request) {
	const url = new URL(request.url);
	const language = url.searchParams.get("language") === "vi" ? "vi" : "en";
	const pcm = await readPcmBody(request);
	if (!pcm) return Response.json({ error: "Bản ghi âm vượt quá giới hạn 5 phút." }, { status: 413, headers });
	if (!pcm.byteLength || pcm.byteLength % 2 !== 0) {
		return Response.json({ error: "Dữ liệu âm thanh trống hoặc không hợp lệ." }, { status: 400, headers });
	}
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]);

	// 1. Local Parakeet offline (zero quota, English-optimized v3 model)
	if (language === "en") {
		try {
			const text = (await transcribeParakeet(pcm, signal)).trim();
			if (text) return Response.json({ text, engine: "parakeet" }, { headers });
		} catch {
			// Parakeet model may not be downloaded; fall through cleanly.
		}
	}

	const wavBuf = buildWavBuffer(pcm);

	// 2. Groq Whisper (fast & free-tier friendly)
	const groqKey = keyValue("GROQ_API_KEY")?.trim();
	if (groqKey) {
		try {
			const form = new FormData();
			form.append("file", new Blob([new Uint8Array(wavBuf)], { type: "audio/wav" }), "speaking.wav");
			form.append("model", "whisper-large-v3-turbo");
			form.append("response_format", "json");
			form.append("language", language);
			const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
				method: "POST",
				headers: { Authorization: `Bearer ${groqKey}` },
				body: form,
				cache: "no-store",
				signal,
			});
			if (res.ok) {
				const data = (await res.json().catch(() => null)) as { text?: unknown } | null;
				if (typeof data?.text === "string" && data.text.trim()) {
					return Response.json({ text: data.text.trim(), engine: "groq" }, { headers });
				}
			}
		} catch {
			// Fall through to next provider
		}
	}

	// 3. OpenAI Whisper / gpt-transcribe
	const openaiKey = keyValue("OPENAI_API_KEY")?.trim();
	if (openaiKey) {
		try {
			const form = new FormData();
			form.append("file", new Blob([new Uint8Array(wavBuf)], { type: "audio/wav" }), "speaking.wav");
			form.append("model", "gpt-transcribe");
			form.append("response_format", "json");
			form.append("language", language);
			const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
				method: "POST",
				headers: { Authorization: `Bearer ${openaiKey}` },
				body: form,
				cache: "no-store",
				signal,
			});
			if (res.ok) {
				const data = (await res.json().catch(() => null)) as { text?: unknown } | null;
				if (typeof data?.text === "string" && data.text.trim()) {
					return Response.json({ text: data.text.trim(), engine: "openai" }, { headers });
				}
			}
		} catch {
			// Fall through to Gemini
		}
	}

	// 4. Gemini Flash Lite multimodal transcription
	const geminiKey = keyValue("GEMINI_API_KEY")?.trim();
	if (geminiKey && !isProviderPaused("google")) {
		try {
			const res = await fetch(
				"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
				{
					method: "POST",
					headers: { "x-goog-api-key": geminiKey, "Content-Type": "application/json" },
					body: JSON.stringify({
						contents: [
							{
								parts: [
									{
										text:
											language === "en"
												? "Transcribe the learner's spoken English verbatim. Preserve grammar mistakes and hesitations accurately instead of fixing them. Output ONLY the raw transcript text with no markdown or commentary. If there is no intelligible speech, output an empty string."
												: "Chép lại nguyên văn lời nói tiếng Việt của người học. Chỉ trả về văn bản thuần, không thêm giải thích. Nếu không có tiếng nói, trả về chuỗi rỗng.",
									},
									{
										inlineData: {
											mimeType: "audio/wav",
											data: wavBuf.toString("base64"),
										},
									},
								],
							},
						],
					}),
					cache: "no-store",
					signal,
				},
			);
			if (res.ok) {
				const data = (await res.json().catch(() => null)) as {
					candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
				} | null;
				const text =
					data?.candidates?.[0]?.content?.parts
						?.flatMap((p) => (p.thought ? [] : [p.text ?? ""]))
						.join("")
						.trim() ?? "";
				return Response.json({ text, engine: "gemini" }, { headers });
			}
			if (res.status === 429) {
				return Response.json({ error: "Google STT đang chạm hạn mức. Hãy thử lại hoặc tải Parakeet offline trong Settings." }, { status: 429, headers });
			}
		} catch {
			// Fall through to error
		}
	}

	return Response.json(
		{ error: "Chưa có bộ nhận diện giọng nói khả dụng (hãy tải Parakeet offline trong Settings hoặc thêm API key Groq / OpenAI / Google)." },
		{ status: 503, headers },
	);
}
