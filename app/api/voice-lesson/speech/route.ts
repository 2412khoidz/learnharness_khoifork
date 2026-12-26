import { CustomBodyLimitError, isProviderPaused, keyValue, readBoundedJson } from "@/src/server";
import { VOICE_SPEECH_LIMIT, VOICE_TTS_MODEL } from "@/src/core";

export async function POST(request: Request) {
	const key = keyValue("GEMINI_API_KEY");
	if (!key || isProviderPaused("google")) return Response.json({ error: "Bật nhà cung cấp Google và thêm key Free Tier trong Cài đặt." }, { status: 503 });
	let body: { text?: unknown; language?: unknown; speed?: unknown };
	try {
		body = (await readBoundedJson(request, 16 * 1024) ?? {}) as { text?: unknown; language?: unknown; speed?: unknown };
	} catch (error) {
		return Response.json({ error: "Đoạn đọc không hợp lệ." }, { status: error instanceof CustomBodyLimitError ? 413 : 400 });
	}
	if (typeof body.text !== "string" || !body.text.trim() || body.text.length > VOICE_SPEECH_LIMIT) return Response.json({ error: "Đoạn đọc không hợp lệ." }, { status: 400 });
	const style = body.language === "en"
		? (body.speed === "slow" ? "Clear friendly English speaking examiner, slightly slow A2 pace" : "Clear friendly English speaking examiner, natural pace")
		: "Clear Vietnamese tutor, natural pace";
	try {
		const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
			method: "POST",
			headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: VOICE_TTS_MODEL, store: false,
				input: [{ type: "user_input", content: [{ type: "text", text: body.text, annotations: [{ type: "speech_metadata", style }] }] }],
				response_format: { type: "audio" },
				generation_config: { speech_config: [{ voice: "Kore" }] },
			}),
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(40_000)]),
			cache: "no-store",
		});
		if (response.status === 429) return Response.json({ error: "Giọng đọc Gemini đã chạm hạn mức Free Tier." }, { status: 429 });
		if (response.ok) {
			const result = await response.json() as { steps?: { type?: string; content?: { type?: string; data?: string }[] }[] };
			const audio = result.steps?.filter(step => step.type === "model_output").flatMap(step => step.content ?? []).find(part => part.type === "audio")?.data;
			if (typeof audio === "string") return new Response(Uint8Array.from(Buffer.from(audio, "base64")), {
				headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
			});
		}
	} catch {
		// Upstream error details stay on the server side.
	}
	return Response.json({ error: "Gemini chưa tạo được giọng đọc. Hãy thử lại." }, { status: 502 });
}
