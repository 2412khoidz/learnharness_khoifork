import { questionsFromBank } from "@/src/core";
import { voiceLessonContext } from "@/src/core";
import { convertPdf, stores } from "@/src/server";

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

export async function POST(request: Request) {
	const size = Number(request.headers.get("content-length"));
	if (size > MAX_SOURCE_BYTES + 64 * 1024) return Response.json({ error: "Tệp vượt quá 20 MB." }, { status: 413 });
	const form = await request.formData().catch(() => null);
	if (!form) return Response.json({ error: "Không đọc được nguồn vấn đáp." }, { status: 400 });
	const source = form.get("chatId");
	const file = form.get("file");
	let context: string | undefined;
	if (typeof source === "string" && source) {
		const record = /^[A-Za-z0-9_-]+$/.test(source) ? stores.chatStore.getChat(source) : undefined;
		if (!record || record.oralExam) return Response.json({ error: "Không tìm thấy phiên học làm nguồn." }, { status: 404 });
		context = voiceLessonContext(record.messages);
	}
	let questions: string[] | undefined;
	if (file instanceof File) {
		if (file.size > MAX_SOURCE_BYTES) return Response.json({ error: "Tệp vượt quá 20 MB." }, { status: 413 });
		let text: string;
		if (/\.pdf$/i.test(file.name)) {
			const pdf = await convertPdf(new Uint8Array(await file.arrayBuffer()), 150, { signal: request.signal });
			if (pdf.kind !== "converted") return Response.json({ error: "Không đọc được PDF hoặc tệp vượt quá 150 trang." }, { status: 422 });
			text = pdf.pages.flatMap(page => page.kind === "text" ? [page.markdown] : []).join("\n");
		} else if (/\.(txt|md)$/i.test(file.name)) {
			text = await file.text();
		} else {
			return Response.json({ error: "Hãy chọn tệp PDF, TXT hoặc Markdown." }, { status: 415 });
		}
		questions = questionsFromBank(text);
		if (!questions.length) return Response.json({ error: "Không tìm thấy câu hỏi. Hãy dùng PDF có văn bản hoặc tệp TXT/Markdown, mỗi câu có số thứ tự hay dấu hỏi." }, { status: 422 });
	}
	return Response.json({ context, questions }, { headers: { "Cache-Control": "no-store" } });
}
