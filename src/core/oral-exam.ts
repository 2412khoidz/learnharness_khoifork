import type { EffectiveModelSpec } from "./settings-resolution.ts";

export const ORAL_EXAM_MODEL = "gemini-4-live";
export const ORAL_EXAM_DEFAULT_EXAMINER: EffectiveModelSpec = { provider: "google", id: "gemini-3.5-flash-lite" };
export const ORAL_EXAM_MAX_TOPIC = 400;
export const ORAL_EXAM_MAX_ENTRY = 8_000;
export const ORAL_EXAM_SAVE_BATCH = 12;

export interface OralExamEntry {
	role: "learner" | "examiner";
	text: string;
}

export interface OralExamTranscript {
	revision: number;
	entries: OralExamEntry[];
	finished: boolean;
	usage?: OralExamUsage;
}

export interface OralExamRecord extends OralExamTranscript {
	topic: string;
	sourceChatId?: string;
}

export interface OralExamSetup {
	sourceChatId?: string;
	instructions?: string;
	context?: string;
	questions?: string[];
	examinerModel?: EffectiveModelSpec;
	language?: "vi" | "en";
}

export function spokenQuestionWords(text: string): string {
	const plain = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
	return (plain.normalize("NFC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ");
}

export type OralExamBankOrder = "file" | "shuffle";

export interface OralExamBankTurn {
	feedback: string;
	followUp: string;
}

export function orderBankQuestions(questions: readonly string[], order: OralExamBankOrder): string[] {
	const ordered = [...questions];
	if (order === "shuffle") {
		for (let last = ordered.length - 1; last > 0; last--) {
			const selected = Math.floor(Math.random() * (last + 1));
			[ordered[last], ordered[selected]] = [ordered[selected]!, ordered[last]!];
		}
	}
	return ordered;
}

export function readBankTurn(value: unknown, asked: readonly string[], requireFollowUp: boolean): OralExamBankTurn | undefined {
	if (!value || typeof value !== "object") return;
	const { feedback, followUp } = value as Partial<Record<keyof OralExamBankTurn, unknown>>;
	if (typeof feedback !== "string" || typeof followUp !== "string") return;
	const reply = feedback.trim();
	const question = followUp.trim();
	if (!reply || reply.length > 400) return;
	if (!question) return requireFollowUp ? undefined : { feedback: reply, followUp: "" };
	const normalize = (text: string) => text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
	if (question.length > 400 || !/^[^?\n]+\?$/.test(question) || asked.some(previous => normalize(previous) === normalize(question))) return;
	return { feedback: reply, followUp: question };
}

export function questionsFromBank(text: string): string[] {
	const start = /^(?:(?:câu|question)\s+\d+\s*[.:)–-]?\s*|\d+[.)]\s+)/iu;
	const answer = /^(?:đáp án|lời giải|answer|solution)\b\s*[:.]/iu;
	const lines = text.split(/\r?\n/).map(line => line.trim().replace(/^#+\s+/, "").replace(/\*\*/g, ""));
	if (!lines.some(line => start.test(line))) {
		return lines.filter(line => line.endsWith("?") && !answer.test(line));
	}
	const questions: string[] = [];
	let active: string[] = [];
	const flush = () => {
		const question = active.join(" ").trim();
		if (question) questions.push(question);
		active = [];
	};
	for (const line of lines) {
		if (start.test(line)) {
			flush();
			active.push(line.replace(start, ""));
		} else if (answer.test(line)) {
			flush();
		} else if (line && active.length) {
			active.push(line);
		}
	}
	flush();
	return questions;
}

export interface OralExamUsage {
	input: number;
	output?: number;
	peakInput: number;
}

export function isOralExamTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface OralQuestionSource {
	question: string;
	details?: string;
	references: Array<{ source: "lesson" | "learner" | "pdf"; text: string }>;
}

export interface OralQuestionFollowUp {
	question: string;
	answer: string;
}

export type OralQuestionEnd = "examiner" | "learner";

export interface OralQuestionSubmission {
	endedBy: OralQuestionEnd;
	followUps: OralQuestionFollowUp[];
}

export interface OralQuestionAnswer extends OralQuestionSubmission {
	answer: string;
}
