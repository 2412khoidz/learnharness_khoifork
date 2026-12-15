import { userFacingTextOf, type LhMessage, type OralQuestionSource } from "@/src/core";

const COMMON = new Set("the and that for with from have hay mot cac cua trong cho voi duoc nhu bang cau hoi dung cua nhung theo thi nao nay".split(" "));

function words(text: string): Set<string> {
	const normalized = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");
	return new Set((normalized.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !COMMON.has(word)));
}

function excerpts(text: string): string[] {
	// Uploaded files arrive as paths in learner prompts. The PDF brief carries the academic content.
	const clean = text.replace(/\b[A-Za-z]:[\\/][^\r\n`<>"|]+/g, "").trim();
	return clean.split(/\n\s*\n/u).flatMap(block => block.match(/[\s\S]{1,1000}(?:\s|$)/gu) ?? [block.slice(0, 1000)]);
}

export function oralQuestionReferences(
	messages: readonly LhMessage[],
	occurrence: { messageId: string; contentIndex: number },
	question: string,
	details?: string,
): OralQuestionSource {
	const references: OralQuestionSource["references"] = [];
	const boundary = messages.findIndex(message => message.id === occurrence.messageId);
	if (boundary < 0) return { question, details, references };
	const query = words(`${question} ${details ?? ""}`);
	const best = new Map<OralQuestionSource["references"][number]["source"], { score: number; text: string }>();
	for (let index = 0; index <= boundary; index++) {
		const message = messages[index]!;
		let source: OralQuestionSource["references"][number]["source"];
		let text: string;
		if (message.role === "user" || message.role === "assistant") {
			source = message.role === "user" ? "learner" : "lesson";
			const content = index === boundary && message.role === "assistant" ? message.content.slice(0, occurrence.contentIndex) : message.content;
			text = userFacingTextOf(content).join("\n\n");
		} else if (message.role === "custom" && message.customType === "subagent-steer") {
			const details = message.details as { kind?: string; result?: { brief?: unknown } } | null;
			if (details?.kind !== "pdf" || typeof details.result?.brief !== "string" || /^PDF failed:/i.test(details.result.brief)) continue;
			source = "pdf";
			text = details.result.brief;
		} else continue;

		for (const excerpt of excerpts(text)) {
			let overlap = 0;
			const terms = words(excerpt);
			for (const term of terms) if (query.has(term)) overlap++;
			if (!overlap) continue;
			const score = overlap / Math.sqrt(terms.size);
			if (score >= (best.get(source)?.score ?? 0)) best.set(source, { score, text: excerpt.trim() });
		}
	}
	for (const source of ["pdf", "learner", "lesson"] as const) {
		const match = best.get(source);
		if (match) references.push({ source, text: match.text });
	}
	return { question, details, references };
}
