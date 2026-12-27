import {
	normalizeSpeakingCoachGuide,
	type SpeakingLanguage,
	type SpeakingTestCard,
} from "@/src/core";
import {
	CustomBodyLimitError,
	inferOralExaminer,
	isProviderPaused,
	keyValue,
	oralExaminerModel,
	readBoundedJson,
	readSpeakingCoachGuide,
	saveSpeakingCoachGuide,
	usesDefaultGemini,
} from "@/src/server";

const headers = { "Cache-Control": "no-store" };

const GUIDE_JSON_SCHEMA = {
	type: "object",
	properties: {
		overviewVi: { type: "string" },
		openingFrame: { type: "string" },
		closingFrame: { type: "string" },
		vocabulary: {
			type: "array",
			items: {
				type: "object",
				properties: {
					phrase: { type: "string" },
					ipa: { type: "string" },
					meaningVi: { type: "string" },
					example: { type: "string" },
				},
				required: ["phrase", "ipa", "meaningVi", "example"],
			},
		},
		part2Plans: {
			type: "array",
			items: {
				type: "object",
				properties: {
					point: { type: "string" },
					frame: { type: "string" },
					sample: { type: "string" },
					tipVi: { type: "string" },
				},
				required: ["point", "frame", "sample", "tipVi"],
			},
		},
		pronunciationWatchouts: {
			type: "array",
			items: { type: "string" },
		},
		part3Tips: {
			type: "array",
			items: {
				type: "object",
				properties: {
					question: { type: "string" },
					starter: { type: "string" },
					ideaVi: { type: "string" },
				},
				required: ["question", "starter", "ideaVi"],
			},
		},
	},
	required: [
		"overviewVi",
		"openingFrame",
		"closingFrame",
		"vocabulary",
		"part2Plans",
		"pronunciationWatchouts",
		"part3Tips",
	],
};

function buildGuideSystemPrompt(language: SpeakingLanguage, level: string): string {
	if (language === "vi") {
		return [
			"Bạn là giáo viên luyện nói tiếng Việt tận tâm. Hãy soạn một khung ôn nhanh, thực dụng giúp học viên chuẩn bị bài nói tự tin.",
			"- overviewVi: 2–3 câu hướng dẫn chiến lược trình bày và giữ mạch logic.",
			"- openingFrame, closingFrame: 1 câu mở đầu và 1 câu kết gọn gàng.",
			"- vocabulary: 6–8 cụm từ/từ khóa chuyển ý hữu ích (ipa để rỗng, meaningVi giải thích cách dùng, example 1 câu ví dụ).",
			"- part2Plans: đúng thứ tự từng gạch đầu dòng Part 2, mỗi mục gồm frame (khung điền ý), sample (1–2 câu mẫu tự nhiên), tipVi (mẹo triển khai).",
			"- pronunciationWatchouts: 3–4 lỗi ngắt nghỉ/nói vấp cần tránh.",
			"- part3Tips: ứng với từng câu Part 3, mỗi mục gồm starter (câu mở đầu) và ideaVi (gợi ý 1 ý mở rộng).",
		].join("\n");
	}
	return [
		`Bạn là gia sư luyện nói tiếng Anh trình độ ${level}+/B1 dạy sinh viên Việt Nam. Hãy soạn bản HƯỚNG DẪN LÝ THUYẾT & KHUNG BÀI NÓI ngắn gọn, dễ thuộc, áp dụng được ngay cho đúng đề thi này (không dùng từ hàn lâm C2).`,
		"- overviewVi: 2–3 câu tiếng Việt chỉ cách ăn điểm cao bài này (thì động từ chính cần chú ý, cách nối ý cho đủ 1–2 phút).",
		"- openingFrame: 1 mẫu câu mở bài tiếng Anh tự nhiên (có chỗ trống `...`).",
		"- closingFrame: 1 mẫu câu kết bài tiếng Anh gọn đẹp.",
		"- vocabulary: 6–8 cụm từ/collocations tiếng Anh hay nhất cho đúng chủ đề này. Mỗi mục gồm: phrase (cụm tiếng Anh), ipa (phiên âm chuẩn ngắn gọn), meaningVi (nghĩa tiếng Việt dễ hiểu), example (1 câu ví dụ tiếng Anh ngắn gọn mức A2+/B1).",
		"- part2Plans: LẦN LƯỢT theo đúng thứ tự các ý trong test.part2Bullets. Mỗi mục gồm: point (chép nguyên văn ý), frame (khung câu tiếng Anh có chỗ trống `...` để thí sinh tự ghép ý cá nhân), sample (2 câu mẫu tiếng Anh tự nhiên dễ nói), tipVi (1 mẹo ngắn bằng tiếng Việt, nhắc thì/ngữ pháp hay sai).",
		"- pronunciationWatchouts: 3–4 lưu ý phát âm sinh viên Việt hay mắc nhất trong chủ đề này (ví dụ âm cuối -s/-ed/-t, trọng âm từ cụ thể, phiên âm dễ đọc nhầm).",
		"- part3Tips: LẦN LƯỢT theo đúng các câu test.part3Questions. Mỗi mục gồm: question (chép lại câu hỏi), starter (khung trả lời tiếng Anh 1–2 câu có `...`), ideaVi (gợi ý ý tưởng nhanh bằng tiếng Việt).",
	].join("\n");
}

function parseJsonObject(text: string): unknown {
	const cleaned = text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
	return JSON.parse(cleaned);
}

export async function POST(request: Request) {
	let body: {
		deckId?: unknown;
		test?: unknown;
		language?: unknown;
		level?: unknown;
		model?: unknown;
		refresh?: unknown;
	};
	try {
		body = (await readBoundedJson(request, 256 * 1024) ?? {}) as typeof body;
	} catch (error) {
		return Response.json(
			{ error: "Yêu cầu tạo khung bài nói không hợp lệ." },
			{ status: error instanceof CustomBodyLimitError ? 413 : 400, headers },
		);
	}

	const test = body.test as SpeakingTestCard | undefined;
	if (!test || typeof test !== "object" || typeof test.title !== "string" || !Array.isArray(test.part2Bullets)) {
		return Response.json({ error: "Thiếu thông tin đề thi nói." }, { status: 400, headers });
	}
	const deckId = typeof body.deckId === "string" && body.deckId.trim() ? body.deckId.trim() : "";
	const language: SpeakingLanguage = body.language === "vi" ? "vi" : "en";
	const level = typeof body.level === "string" && body.level.trim() ? body.level.trim().slice(0, 20) : "A2";
	const refresh = body.refresh === true;

	if (!refresh && deckId && typeof test.id === "string" && test.id) {
		const cached = readSpeakingCoachGuide(deckId, test.id);
		if (cached) return Response.json({ guide: cached, cached: true }, { headers });
	}

	const model = oralExaminerModel(body.model);
	if (!model) return Response.json({ error: "Model tạo khung bài nói không hợp lệ." }, { status: 400, headers });

	const payload = JSON.stringify({
		code: test.code,
		title: test.title,
		unit: test.unit,
		part1Questions: test.part1Questions,
		part2Prompt: test.part2Prompt,
		part2Bullets: test.part2Bullets,
		part3Questions: test.part3Questions,
	});

	const finish = (raw: unknown) => {
		const guide = normalizeSpeakingCoachGuide(raw, test, language);
		if (!guide) return null;
		if (deckId && typeof test.id === "string" && test.id) {
			try { saveSpeakingCoachGuide(deckId, test.id, guide); } catch {}
		}
		return Response.json({ guide, cached: false }, { headers });
	};

	const geminiKey = keyValue("GEMINI_API_KEY")?.trim();
	const canUseDirectGemini = (usesDefaultGemini(model) || model.provider === "google") && !!geminiKey && !isProviderPaused("google");
	const geminiModelId = model.provider === "google" ? model.id : "gemini-3.5-flash-lite";

	if (canUseDirectGemini) {
		try {
			const res = await fetch(
				`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModelId)}:generateContent`,
				{
					method: "POST",
					headers: { "x-goog-api-key": geminiKey, "Content-Type": "application/json" },
					body: JSON.stringify({
						systemInstruction: { parts: [{ text: buildGuideSystemPrompt(language, level) }] },
						contents: [{ parts: [{ text: payload }] }],
						generationConfig: {
							responseMimeType: "application/json",
							responseJsonSchema: GUIDE_JSON_SCHEMA,
						},
					}),
					cache: "no-store",
					signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
				},
			);
			if (res.status === 429) {
				return Response.json({ error: "Google đang chạm hạn mức tạo khung bài nói. Hãy thử đổi model hoặc thử lại sau." }, { status: 429, headers });
			}
			if (res.ok) {
				const data = (await res.json().catch(() => null)) as {
					candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
				} | null;
				const text = data?.candidates?.[0]?.content?.parts?.flatMap((p) => (p.thought ? [] : [p.text ?? ""])).join("").trim() ?? "";
				if (text) {
					const out = finish(parseJsonObject(text));
					if (out) return out;
				}
			}
		} catch {
			// Fall through to generic provider fallback
		}
	}

	if (!usesDefaultGemini(model)) {
		try {
			const sys =
				buildGuideSystemPrompt(language, level) +
				"\nTrả về DUY NHẤT 1 JSON object hợp lệ khớp các khóa: overviewVi, openingFrame, closingFrame, vocabulary ([{phrase, ipa, meaningVi, example}]), part2Plans ([{point, frame, sample, tipVi}]), pronunciationWatchouts ([string]), part3Tips ([{question, starter, ideaVi}]).";
			const text = await inferOralExaminer(model, sys, payload, request.signal);
			if (text) {
				const out = finish(parseJsonObject(text));
				if (out) return out;
			}
		} catch {
			// Fall through
		}
	}

	return Response.json(
		{ error: "Chưa tạo được khung bài nói. Kiểm tra API key hoặc thử bấm Tạo lại." },
		{ status: 502, headers },
	);
}
