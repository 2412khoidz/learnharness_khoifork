import { CustomBodyLimitError, readBoundedJson, saveSpeakingFlashcard } from "@/src/server";

const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	let body: {
		deckName?: unknown;
		name?: unknown;
		question?: unknown;
		answer?: unknown;
		statement?: unknown;
	};
	try {
		body = (await readBoundedJson(request, 64 * 1024) ?? {}) as typeof body;
	} catch (error) {
		return Response.json(
			{ error: "Nội dung thẻ Flashcard không hợp lệ." },
			{ status: error instanceof CustomBodyLimitError ? 413 : 400, headers },
		);
	}

	if (typeof body.name !== "string" || typeof body.question !== "string" || typeof body.answer !== "string") {
		return Response.json({ error: "Thiếu tên, câu hỏi hoặc đáp án cho thẻ Flashcard." }, { status: 400, headers });
	}

	try {
		const result = saveSpeakingFlashcard({
			deckName: typeof body.deckName === "string" ? body.deckName : undefined,
			name: body.name,
			question: body.question,
			answer: body.answer,
			statement: typeof body.statement === "string" ? body.statement : undefined,
		});
		return Response.json(result, { headers });
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : "Chưa lưu được thẻ Flashcard." },
			{ status: 400, headers },
		);
	}
}
