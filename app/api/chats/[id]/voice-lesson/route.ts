import { inputAppends, ORAL_EXAM_MODEL, type LhMessage } from "@/src/core";
import { voiceLessonInput } from "@/src/core";
import { CustomBodyLimitError, isTurnRunning, readBoundedJson, stores } from "@/src/server";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let value: unknown;
	try {
		value = await readBoundedJson(request, 256 * 1024);
	} catch (error) {
		return Response.json({ error: "Lượt học không hợp lệ." }, { status: error instanceof CustomBodyLimitError ? 413 : 400 });
	}
	const { turnId, tailId, learner, tutor } = (value ?? {}) as Record<string, unknown>;
	if (typeof turnId !== "string" || !/^[a-f0-9-]{36}$/i.test(turnId) || (tailId !== null && typeof tailId !== "string") ||
		typeof learner !== "string" || !learner.trim() || typeof tutor !== "string" || !tutor.trim()) {
		return Response.json({ error: "Lượt học không hợp lệ." }, { status: 400 });
	}
	const record = stores.chatStore.getChat(id);
	if (!record || record.oralExam) return Response.json({ error: "Không tìm thấy phiên học." }, { status: 404 });
	const messageId = `voice_${turnId}`;
	if (record.messages.some(message => message.id === messageId)) return Response.json({ ok: true });
	if ((record.messages.at(-1)?.id ?? null) !== tailId || isTurnRunning(id)) {
		return Response.json({ error: "Phiên học vừa thay đổi. Hãy bắt đầu lại từ lượt hiện tại." }, { status: 409 });
	}
	try {
		const replies = inputAppends(record, voiceLessonInput(record.messages, learner.trim()));
		const reply: LhMessage = {
			id: messageId, role: "assistant", api: "google-generative-ai", provider: "google", model: ORAL_EXAM_MODEL,
			content: [{ type: "text", text: tutor.trim() }], timestamp: Date.now(), stopReason: "stop",
			usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		stores.chatStore.saveMessages(id, [...record.messages, ...replies, reply]);
		return Response.json({ ok: true });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "Không lưu được lượt học." }, { status: 409 });
	}
}
