import { voiceLessonContext, voiceLessonFrame, voiceLessonInput } from "../core/voice-lesson.ts";
import { resolveConversationSpec } from "../core/settings-resolution.ts";
import { handleChatInput } from "./chat-handler.ts";
import { modelCatalog } from "./model-catalog.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

function invalid(message: string, status: number) {
	return Response.json({ error: message }, { status });
}

function lessonFrame(chatId: string) {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.oralExam) return null;
	const frame = voiceLessonFrame(record.messages);
	return {
		...frame, context: voiceLessonContext(record.messages, frame.question), busy: isTurnRunning(chatId),
		examinerModel: resolveConversationSpec(record.settings, effectiveSettings().models.strong),
	};
}

async function lessonTurn(chatId: string, request: Request) {
	const body = await request.json().catch(() => null) as { learner?: unknown; tailId?: unknown } | null;
	if (typeof body?.learner !== "string" || !body.learner.trim()) return invalid("Chưa có lời đáp để gửi.", 400);
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.oralExam) return invalid("Không tìm thấy phiên học.", 404);
	if (isTurnRunning(chatId) || (record.messages.at(-1)?.id ?? null) !== body.tailId) {
		return invalid("Phiên học vừa thay đổi. Hãy mở lại phiên rồi nói tiếp.", 409);
	}
	let input;
	try { input = voiceLessonInput(record.messages, body.learner.trim()); }
	catch (error) { return invalid(error instanceof Error ? error.message : "Chưa nhận được câu trả lời.", 400); }
	// The regular chat POST acknowledges the answer while the teacher works in the background.
	return handleChatInput(chatId, input);
}

const chatRoute = /^\/api\/chats\/([a-zA-Z0-9_-]{1,150})\/(oral-exam(?:\/feedback)?|voice-lesson)$/;
const deckItemRoute = /^\/api\/oral-exam\/decks\/([A-Za-z0-9_-]{1,80})$/;

/** Exact allowlist beneath the paired phone token. This is not a proxy for arbitrary desktop routes. */
export async function dispatchPhoneVoice(request: Request, ownedExams: Set<string>): Promise<Response> {
	const url = new URL(request.url);
	const { pathname } = url;
	const method = request.method;
	if (method === "GET" && pathname === "/api/models") return Response.json(modelCatalog());
	if (method === "GET" && pathname === "/api/oral-exam/decks") {
		return (await import("../../app/api/oral-exam/decks/route.ts")).GET();
	}
	const deckMatch = deckItemRoute.exec(pathname);
	if (deckMatch && (method === "GET" || method === "DELETE")) {
		const route = await import("../../app/api/oral-exam/decks/[id]/route.ts");
		const params = { params: Promise.resolve({ id: deckMatch[1]! }) };
		return method === "GET" ? route.GET(request, params) : route.DELETE(request, params);
	}

	if (pathname === "/api/voice-lesson/mobile" && (method === "GET" || method === "POST")) {
		const chatId = url.searchParams.get("chatId") ?? "";
		if (!/^[a-zA-Z0-9_-]{1,150}$/.test(chatId)) return invalid("Không tìm thấy phiên học.", 404);
		if (method === "POST") return lessonTurn(chatId, request);
		const frame = lessonFrame(chatId);
		return frame ? Response.json(frame) : invalid("Không tìm thấy phiên học.", 404);
	}

	if (method === "POST") {
		switch (pathname) {
			case "/api/oral-exam/token":
				return (await import("../../app/api/oral-exam/token/route.ts")).POST();
			case "/api/voice-lesson/token":
				return (await import("../../app/api/voice-lesson/token/route.ts")).POST(request);
			case "/api/voice-lesson/speech":
				return (await import("../../app/api/voice-lesson/speech/route.ts")).POST(request);
			case "/api/oral-exam/source":
				return (await import("../../app/api/oral-exam/source/route.ts")).POST(request);
			case "/api/oral-exam/follow-up":
				return (await import("../../app/api/oral-exam/follow-up/route.ts")).POST(request);
			case "/api/oral-exam/decks":
				return (await import("../../app/api/oral-exam/decks/route.ts")).POST(request);
			case "/api/oral-exam/speaking-stt":
				return (await import("../../app/api/oral-exam/speaking-stt/route.ts")).POST(request);
			case "/api/oral-exam/speaking-grade":
				return (await import("../../app/api/oral-exam/speaking-grade/route.ts")).POST(request);
			case "/api/oral-exam/speaking-guide":
				return (await import("../../app/api/oral-exam/speaking-guide/route.ts")).POST(request);
			case "/api/oral-exam/speaking-coach":
				return (await import("../../app/api/oral-exam/speaking-coach/route.ts")).POST(request);
			case "/api/oral-exam/speaking-flashcard":
				return (await import("../../app/api/oral-exam/speaking-flashcard/route.ts")).POST(request);
			case "/api/chats": {
				const body = await request.json().catch(() => null) as { oralExamTopic?: unknown; oralExamSourceChatId?: unknown } | null;
				if (typeof body?.oralExamTopic !== "string" || !body.oralExamTopic.trim()) return invalid("Thiếu chủ đề vấn đáp.", 400);
				const result = await (await import("../../app/api/chats/route.ts")).POST(new Request(request.url, {
					method: "POST", headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ oralExamTopic: body.oralExamTopic, oralExamSourceChatId: body.oralExamSourceChatId }),
				}));
				if (result.ok) {
					const { id } = await result.clone().json() as { id?: string };
					if (id) ownedExams.add(id);
				}
				return result;
			}
		}
	}

	const match = chatRoute.exec(pathname);
	if (match) {
		const [, id, action] = match;
		const params = { params: Promise.resolve({ id: id! }) };
		if (method === "POST" && action === "voice-lesson") {
			return (await import("../../app/api/chats/[id]/voice-lesson/route.ts")).POST(request, params);
		}
		if (!ownedExams.has(id!)) return invalid("Không tìm thấy buổi vấn đáp đã mở trên điện thoại này.", 404);
		if (method === "PUT" && action === "oral-exam") {
			return (await import("../../app/api/chats/[id]/oral-exam/route.ts")).PUT(request, params);
		}
		if (method === "POST" && action === "oral-exam/feedback") {
			return (await import("../../app/api/chats/[id]/oral-exam/feedback/route.ts")).POST(request, params);
		}
	}
	return invalid("Không tìm thấy chức năng giọng nói.", 404);
}
