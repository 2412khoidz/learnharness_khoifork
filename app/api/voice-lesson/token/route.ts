import { isProviderPaused, keyValue } from "@/src/server";
import { ORAL_EXAM_MODEL } from "@/src/core";
import { VOICE_TRANSCRIBE_MODEL } from "@/src/core";

export async function POST(request: Request) {
	const key = keyValue("GEMINI_API_KEY");
	if (!key || isProviderPaused("google")) return Response.json({ error: "Bật nhà cung cấp Google và thêm key Free Tier trong Cài đặt." }, { status: 503 });
	const body = await request.json().catch(() => null);
	if (body?.mode !== "session" && body?.mode !== "gemini") return Response.json({ error: "Chế độ học không hợp lệ." }, { status: 400 });
	const direct = body.mode === "gemini";
	try {
		const response = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
			method: "POST",
			headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
			body: JSON.stringify({
				uses: 1,
				newSessionExpireTime: new Date(Date.now() + 60_000).toISOString(),
				bidiGenerateContentSetup: {
					model: `models/${direct ? ORAL_EXAM_MODEL : VOICE_TRANSCRIBE_MODEL}`,
					generationConfig: { responseModalities: [direct ? "AUDIO" : "TEXT"] },
				},
			}),
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
			cache: "no-store",
		});
		if (response.status === 429) return Response.json({ error: "Project Google đã chạm hạn mức. Hãy thử lại sau." }, { status: 429 });
		if (response.ok) {
			const token = (await response.json() as { name?: unknown }).name;
			if (typeof token === "string") return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
		}
	} catch {
		// Google errors can include details about the project's credentials.
	}
	return Response.json({ error: "Không mở được phiên âm thanh Gemini." }, { status: 502 });
}
