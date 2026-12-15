import { CustomBodyLimitError, readBoundedJson, stores } from "@/src/server";
import { isOralExamTokenCount, ORAL_EXAM_MAX_ENTRY, ORAL_EXAM_SAVE_BATCH, type OralExamEntry, type OralExamUsage } from "@/src/core";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let body: unknown;
	try {
		body = await readBoundedJson(request, 1024 * 1024);
	} catch (error) {
		return Response.json({ error: "Bản chép không hợp lệ." }, { status: error instanceof CustomBodyLimitError ? 413 : 400 });
	}
	const { revision, startIndex, entries, finished, usage } = (body ?? {}) as Record<string, unknown>;
	if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 ||
		!isOralExamTokenCount(startIndex) || typeof finished !== "boolean" || !Array.isArray(entries) || entries.length > ORAL_EXAM_SAVE_BATCH) {
		return Response.json({ error: "Bản chép không hợp lệ." }, { status: 400 });
	}
	const clean: OralExamEntry[] = [];
	for (const entry of entries) {
		const { role, text } = (entry ?? {}) as Record<string, unknown>;
		if ((role !== "learner" && role !== "examiner") || typeof text !== "string" || !text.trim() || text.length > ORAL_EXAM_MAX_ENTRY) {
			return Response.json({ error: "Mục bản chép không hợp lệ." }, { status: 400 });
		}
		clean.push({ role, text });
	}
	let checkedUsage: OralExamUsage | undefined;
	if (usage !== undefined) {
		const { input, output, peakInput } = (usage ?? {}) as Record<string, unknown>;
		if (!isOralExamTokenCount(input) || !isOralExamTokenCount(peakInput) || peakInput < input ||
			(output !== undefined && !isOralExamTokenCount(output))) {
			return Response.json({ error: "Số liệu phiên không hợp lệ." }, { status: 400 });
		}
		checkedUsage = output === undefined ? { input, peakInput } : { input, output, peakInput };
	}
	const result = stores.chatStore.saveOralExamTranscript(id, startIndex, { revision, entries: clean, finished, ...(checkedUsage ? { usage: checkedUsage } : {}) });
	if (result === "missing") {
		return Response.json({ error: "Không tìm thấy phiên ôn vấn đáp." }, { status: 404 });
	}
	if (result === "gap") return Response.json({ error: "Bản chép thiếu một phần trước đó." }, { status: 409 });
	return Response.json({ ok: true });
}
