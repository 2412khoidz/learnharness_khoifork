import { keyValue, isProviderPaused } from "@/src/server";
import { ORAL_EXAM_MODEL } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

export async function POST() {
	const key = keyValue("GEMINI_API_KEY");
	if (!key || isProviderPaused("google")) {
		return Response.json({ code: "google_setup" }, { status: 503, headers });
	}

	try {
		const response = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
			method: "POST",
			headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
			body: JSON.stringify({
				uses: 1,
				newSessionExpireTime: new Date(Date.now() + 60_000).toISOString(),
				bidiGenerateContentSetup: {
					model: `models/${ORAL_EXAM_MODEL}`,
					generationConfig: { responseModalities: ["AUDIO"] },
				},
			}),
			cache: "no-store",
			signal: AbortSignal.timeout(12_000),
		});
		if (response.status === 429) return Response.json({ code: "quota" }, { status: 429, headers });
		if (response.status === 401 || response.status === 403) {
			return Response.json({ code: "google_access" }, { status: 403, headers });
		}
		if (response.ok) {
			const data = await response.json() as { name?: unknown };
			if (typeof data.name === "string" && data.name) {
				return Response.json({ token: data.name }, { headers });
			}
		}
	} catch {
		// The provider body can contain credential or project details.
	}
	return Response.json({ code: "unavailable" }, { status: 502, headers });
}
