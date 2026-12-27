import { activeProblemOf, activeProblemOccurrenceOf, pendingPluginQuestionOf, pendingQuestionOf, userFacingTextOf, type LhMessage } from "./native-messages.ts";
import { buildAnswer, optionLetterAt, questionDisplayOptions, resolveCorrect, type AskToolInput, type ExplainToolInput, type QuestionData, type QuizToolInput } from "./question-core.ts";
import { toolQuestionKind } from "./pending.ts";
import type { ChatInput } from "./input-events.ts";

export const VOICE_TRANSCRIBE_MODEL = "gemini-transcribe-live-1";
export const VOICE_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const VOICE_SPEECH_LIMIT = 1_600;
export type VoiceLessonMode = "session" | "gemini";
export type VoiceLessonLanguage = "vi" | "en" | "bilingual";

type LessonQuestion = {
	text: string;
	details?: string;
	data: QuestionData;
	occurrence: { messageId: string; contentIndex: number; toolCallId: string; toolName: string };
};

function lessonQuestion(messages: readonly LhMessage[]): LessonQuestion | undefined {
	const pending = pendingQuestionOf(messages);
	if (!pending) return;
	const kind = toolQuestionKind(pending.tool);
	const input = pending.input as ExplainToolInput & QuizToolInput & AskToolInput;
	const multi = input.multiSelect === true;
	const { options, optionOrder } = questionDisplayOptions(input.options, kind, multi, pending.toolCallId);
	const mode = kind === "quiz" || options.length ? multi ? "multi-select" : "single-select" : "text";
	const data: QuestionData = {
		id: pending.toolCallId, kind, question: input.question, context: input.details, mode, options, optionOrder,
		createdAt: new Date().toISOString(),
	};
	if (kind === "quiz") {
		data.correctIndices = resolveCorrect(input.correctAnswer, options).indices;
		data.explanation = input.explanation;
	} else if (kind === "explain" && typeof input.correctAnswer === "string") {
		data.committedAnswer = input.correctAnswer;
	}
	return {
		text: [input.question, input.details, ...options.map((option, index) => `Phương án ${optionLetterAt(index + 1) ?? index + 1}. ${option.label}`)].filter(Boolean).join("\n"),
		details: input.details, data,
		occurrence: { messageId: pending.messageId, contentIndex: pending.contentIndex, toolCallId: pending.toolCallId, toolName: pending.tool },
	};
}

function spokenWords(text: string) {
	return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function withoutLocalPaths(text: string): string {
	return text.replace(/\b[A-Za-z]:[\\/][^\r\n<>\"|]+/g, "");
}

export function voiceLessonInput(messages: readonly LhMessage[], text: string): Extract<ChatInput, { type: "text" | "answer" | "thinking" }> {
	if (pendingPluginQuestionOf(messages)) throw new Error("Thẻ câu hỏi mở rộng cần thao tác trong phiên học.");
	const question = lessonQuestion(messages);
	if (question) {
		const { data, occurrence } = question;
		const build = (request: Parameters<typeof buildAnswer>[1]) => ({
			type: "answer" as const, toolCallId: occurrence.toolCallId, occurrence, answer: buildAnswer(data, request, occurrence.toolName),
		});
		if (data.mode === "text") return build({ text });
		const spoken = spokenWords(text);
		if (data.kind === "quiz" && /^(?:em |toi |minh )?khong biet$/.test(spoken)) return build({ dontKnow: true });
		const stripLead = (value: string) => spokenWords(value).replace(/^(?:(?:em|toi|minh) )?(?:(?:lua )?chon )?(?:dap an |phuong an |cau )?/, "");
		const requested = text.split(/[,;]|\s+và\s+/iu).map(stripLead);
		const spokenLetter: Record<string, string> = { be: "b", xe: "c", ce: "c", de: "d", ep: "f" };
		const picks = requested.map(value => data.options.find((option, index) =>
			value === spokenWords(option.label) || (spokenLetter[value] ?? value) === optionLetterAt(index + 1)?.toLowerCase() || value === String(index + 1),
		));
		if (picks.every(pick => pick !== undefined) && (data.mode === "multi-select" || picks.length === 1)) {
			return build({ values: [...new Set(picks.map(option => option!.value))] });
		}
		if (data.kind === "ask") return build({ other: text });
		throw new Error("Mình chưa nhận ra phương án. Hãy nói “phương án A”, hoặc đọc tên phương án.");
	}
	const problem = activeProblemOf(messages);
	if (problem?.pluginProblem) return { type: "text", text };
	const occurrence = activeProblemOccurrenceOf(messages);
	if (occurrence) return { type: "thinking", problemCallId: occurrence.toolCallId, occurrence, text };
	return { type: "text", text };
}

export function voiceLessonFrame(messages: readonly LhMessage[]) {
	const question = lessonQuestion(messages);
	const lastAnswer = messages.findLastIndex(message => message.role === "user" || message.role === "toolResult" &&
		["ask_user_question", "quiz", "explain", "probe", "recall"].includes(message.toolName));
	const assistants = messages.slice(lastAnswer + 1).filter(message => message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted");
	const text = assistants.flatMap(message => userFacingTextOf(message.content));
	const activeProblem = activeProblemOccurrenceOf(messages);
	const activeProblemRecord = activeProblemOf(messages);
	const statement = activeProblem && messages.find(message => message.id === activeProblem.messageId);
	const problem = statement?.role === "assistant" && activeProblem && statement.content[activeProblem.contentIndex];
	const recordStatement =
		typeof (activeProblemRecord?.input as { statement?: unknown } | undefined)?.statement === "string"
			? (activeProblemRecord!.input as { statement: string }).statement
			: undefined;
	const problemText =
		(problem && problem.type === "toolCall" && typeof problem.arguments.statement === "string" ? problem.arguments.statement : undefined)
		?? activeProblemRecord?.pluginProblem?.input?.statement
		?? recordStatement;
	const activePluginProblemLabel = activeProblemRecord?.pluginProblem?.label;
	return {
		key: JSON.stringify([messages.at(lastAnswer)?.id, assistants.at(-1)?.id, question?.occurrence.toolCallId, activeProblem?.toolCallId ?? activeProblemRecord?.toolCallId]),
		tailId: messages.at(-1)?.id ?? null,
		speech: [...text, question?.text ?? problemText].filter(Boolean).join("\n\n"),
		question: question?.text ?? problemText,
		...(activePluginProblemLabel ? { activePluginProblemLabel } : {}),
	};
}

export function voiceLessonContext(messages: readonly LhMessage[], question?: string): string {
	const activeProblemRecord = activeProblemOf(messages);
	const activePluginProblem = activeProblemRecord?.pluginProblem?.label;
	const recent = messages.flatMap(message => message.role === "user" || message.role === "assistant"
		? userFacingTextOf(message.content).map(text => ({ speaker: message.role === "user" ? "Học viên" : "Giảng viên", text: withoutLocalPaths(text).slice(-600) }))
		: []).slice(-6);
	const documents = messages.flatMap(message => {
		if (message.role !== "custom" || message.customType !== "subagent-steer") return [];
		const details = message.details as { kind?: string; result?: { brief?: unknown } } | undefined;
		const brief = details?.result?.brief;
		return details?.kind === "pdf" && typeof brief === "string" && !/^PDF failed:/i.test(brief) ? [withoutLocalPaths(brief).slice(0, 1_000)] : [];
	}).slice(-2);
	// Keep the currently open question/problem FIRST so downstream context slices never truncate it.
	return JSON.stringify({
		...(question ? { activeQuestion: withoutLocalPaths(question).slice(0, 1_000) } : {}),
		...(activePluginProblem ? { activePluginProblem } : {}),
		recent,
		documents,
		question,
	});
}

export function voiceSpeechChunks(markdown: string): string[] {
	const plain = markdown.replace(/!\[[^\]]*\]\([^)]+\)/g, "")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/^\s*\|[\s:|-]+\|\s*$/gm, "")
		.replace(/^\s*(?:#{1,6}|>|[-*])\s+/gm, "")
		.replace(/[|`*_]/g, " ").replace(/ +/g, " ").trim();
	const chunks: string[] = [];
	for (let rest = plain; rest;) {
		const limit = rest.length <= VOICE_SPEECH_LIMIT ? rest.length : rest.lastIndexOf(" ", VOICE_SPEECH_LIMIT);
		const length = limit > 0 ? limit : VOICE_SPEECH_LIMIT;
		chunks.push(rest.slice(0, length).trim());
		rest = rest.slice(length).trimStart();
	}
	return chunks;
}
