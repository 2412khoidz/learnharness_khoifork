import { randomUUID } from "node:crypto";
import {
	DEFAULT_SPEAKING_RUBRIC,
	parseSpeakingDeckFromText,
	type SpeakingDeck,
	type SpeakingLanguage,
	type SpeakingTestCard,
} from "@/src/core";
import {
	convertPdf,
	ensureBuiltinEnglish2Deck,
	listSpeakingDecks,
	saveSpeakingDeck,
} from "@/src/server";

const MAX_DECK_BYTES = 20 * 1024 * 1024;
const headers = { "Cache-Control": "no-store" };

function slugId(title: string): string {
	const base = title
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return `${base || "speaking-deck"}-${randomUUID().slice(0, 6)}`;
}

export async function GET() {
	return Response.json({ decks: listSpeakingDecks() }, { headers });
}

export async function POST(request: Request) {
	const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
	if (contentType.includes("multipart/form-data")) {
		const size = Number(request.headers.get("content-length"));
		if (size > MAX_DECK_BYTES + 64 * 1024) {
			return Response.json({ error: "Tệp vượt quá 20 MB." }, { status: 413, headers });
		}
		const form = await request.formData().catch(() => null);
		if (!form) return Response.json({ error: "Không đọc được tệp bộ đề." }, { status: 400, headers });
		const file = form.get("file");
		const titleOverride = typeof form.get("title") === "string" ? String(form.get("title")).trim() : "";
		const langRaw = form.get("language");
		const language: SpeakingLanguage | undefined = langRaw === "en" || langRaw === "vi" ? langRaw : undefined;
		if (!(file instanceof File)) {
			return Response.json({ error: "Hãy chọn tệp PDF, TXT, MD hoặc JSON." }, { status: 400, headers });
		}
		if (file.size > MAX_DECK_BYTES) {
			return Response.json({ error: "Tệp vượt quá 20 MB." }, { status: 413, headers });
		}
		if (/\.json$/i.test(file.name)) {
			try {
				const raw = JSON.parse(await file.text()) as Partial<SpeakingDeck>;
				if (!Array.isArray(raw.tests) || !raw.tests.length) {
					return Response.json({ error: "Tệp JSON chưa có danh sách đề (tests)." }, { status: 422, headers });
				}
				const now = new Date().toISOString();
				const title = (titleOverride || raw.title || file.name.replace(/\.json$/i, "")).slice(0, 120);
				const deck = saveSpeakingDeck({
					id: slugId(title),
					title,
					description: typeof raw.description === "string" ? raw.description.slice(0, 400) : undefined,
					language: language ?? (raw.language === "vi" ? "vi" : "en"),
					rubric: raw.rubric ?? { ...DEFAULT_SPEAKING_RUBRIC },
					tests: raw.tests as SpeakingTestCard[],
					progress: {},
					createdAt: now,
					updatedAt: now,
				});
				return Response.json({ deck }, { status: 201, headers });
			} catch {
				return Response.json({ error: "Tệp JSON không hợp lệ." }, { status: 422, headers });
			}
		}
		let text: string;
		if (/\.pdf$/i.test(file.name)) {
			const pdf = await convertPdf(new Uint8Array(await file.arrayBuffer()), 150, { signal: request.signal });
			if (pdf.kind !== "converted") {
				return Response.json({ error: "Không đọc được PDF hoặc tệp vượt quá 150 trang." }, { status: 422, headers });
			}
			text = pdf.pages.flatMap((page) => (page.kind === "text" ? [page.markdown] : [])).join("\n");
		} else if (/\.(txt|md)$/i.test(file.name)) {
			text = await file.text();
		} else {
			return Response.json({ error: "Hãy chọn tệp PDF, TXT, MD hoặc JSON." }, { status: 415, headers });
		}
		const parsed = parseSpeakingDeckFromText(text, {
			title: titleOverride || file.name.replace(/\.(pdf|txt|md)$/i, ""),
			language,
		});
		if (!parsed || !parsed.tests.length) {
			return Response.json(
				{ error: "Không tách được cấu trúc đề nói (TEST / Part 1 / Part 2 / Part 3). Hãy kiểm tra định dạng tệp." },
				{ status: 422, headers },
			);
		}
		const now = new Date().toISOString();
		const deck = saveSpeakingDeck({
			...parsed,
			id: slugId(parsed.title),
			progress: {},
			createdAt: now,
			updatedAt: now,
		});
		return Response.json({ deck }, { status: 201, headers });
	}

	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) return Response.json({ error: "Yêu cầu không hợp lệ." }, { status: 400, headers });
	if (body.seedEnglish2 === true) {
		return Response.json({ deck: ensureBuiltinEnglish2Deck() }, { status: 200, headers });
	}
	if (typeof body.text === "string" && body.text.trim()) {
		const language: SpeakingLanguage | undefined = body.language === "en" || body.language === "vi" ? body.language : undefined;
		const parsed = parseSpeakingDeckFromText(body.text, {
			title: typeof body.title === "string" ? body.title : undefined,
			language,
		});
		if (!parsed || !parsed.tests.length) {
			return Response.json({ error: "Không tách được đề từ văn bản đã nhập." }, { status: 422, headers });
		}
		const now = new Date().toISOString();
		const deck = saveSpeakingDeck({
			...parsed,
			id: slugId(parsed.title),
			progress: {},
			createdAt: now,
			updatedAt: now,
		});
		return Response.json({ deck }, { status: 201, headers });
	}
	if (Array.isArray(body.tests) && body.tests.length && typeof body.title === "string" && body.title.trim()) {
		const now = new Date().toISOString();
		const title = body.title.trim().slice(0, 120);
		const deck = saveSpeakingDeck({
			id: slugId(title),
			title,
			description: typeof body.description === "string" ? body.description.slice(0, 400) : undefined,
			language: body.language === "vi" ? "vi" : "en",
			rubric: (body.rubric as SpeakingDeck["rubric"]) ?? { ...DEFAULT_SPEAKING_RUBRIC },
			tests: body.tests as SpeakingTestCard[],
			progress: {},
			createdAt: now,
			updatedAt: now,
		});
		return Response.json({ deck }, { status: 201, headers });
	}
	return Response.json({ error: "Thiếu dữ liệu bộ đề nói." }, { status: 400, headers });
}
