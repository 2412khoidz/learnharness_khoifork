import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { encodePcm16, OralExamAudio } from "../components/oral-exam-audio.ts";
import { speakGeminiLive } from "../components/gemini-live-reader.ts";
import { OralExamSession, type OralExamView } from "../components/oral-exam-session.ts";
import { oralQuestionReferences } from "../components/oral-question-context.ts";
import { VoiceLessonSession, type VoiceLessonView } from "../components/voice-lesson-session.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { buildAnswer, compactAnswerForModel } from "../src/core/question-core.ts";
import { orderBankQuestions, questionsFromBank, type OralQuestionAnswer } from "../src/core/oral-exam.ts";
import { voiceLessonFrame, voiceLessonInput } from "../src/core/voice-lesson.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-oral-exam-"));
process.env.LH_DATA_DIR = path.join(tmp, "data");
process.env.LH_AUTH_FILE = path.join(tmp, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
delete process.env.GEMINI_API_KEY;
delete process.env.LH_IGNORE_ENV_KEYS;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { POST: mintToken } = await import("../app/api/oral-exam/token/route.ts");
const { POST: examinerReply } = await import("../app/api/oral-exam/follow-up/route.ts");
const { POST: createChat } = await import("../app/api/chats/route.ts");
const { PUT: saveTranscript } = await import("../app/api/chats/[id]/oral-exam/route.ts");
const { GET: exportMarkdown } = await import("../app/api/chats/[id]/markdown/route.ts");
const { chatStore } = await import("../src/store/chats.ts");

test("the microphone sends both bytes of each signed PCM sample", () => {
	const frame = new Int16Array([29, 0x1234, -2, 0x7fff, 30]).subarray(1, 4);
	assert.deepEqual([...Buffer.from(encodePcm16(frame), "base64")], [0x34, 0x12, 0xfe, 0xff, 0xff, 0x7f]);
});

test("a question bank keeps file order and strips solution blocks", () => {
	assert.deepEqual(questionsFromBank("Câu 4. Diệp lục là gì?\nĐáp án: sắc tố.\nGiải thích thêm về đáp án.\n**Câu 2.** Vai trò của ánh sáng?"),
		["Diệp lục là gì?", "Vai trò của ánh sáng?"]);
	assert.deepEqual(questionsFromBank("# Ôn tập\nQuang hợp là gì?\nNêu vai trò của diệp lục?"), ["Quang hợp là gì?", "Nêu vai trò của diệp lục?"]);
});

test("a question bank shuffles a copy and asks each supplied question once", t => {
	const questions = ["Câu 1?", "Câu 2?", "Câu 3?"];
	t.mock.method(Math, "random", () => 0);
	assert.deepEqual(orderBankQuestions(questions, "file"), questions);
	assert.deepEqual(orderBankQuestions(questions, "shuffle"), ["Câu 2?", "Câu 3?", "Câu 1?"]);
	assert.deepEqual(questions, ["Câu 1?", "Câu 2?", "Câu 3?"]);
});

test("the bank examiner returns feedback and a grounded follow-up, and rejects skipping or repeating the first question", async t => {
	process.env.GEMINI_API_KEY = "test-google-key";
	t.after(() => { delete process.env.GEMINI_API_KEY; });
	const question = "Diệp lục có tác dụng gì?";
	const turn = { feedback: "Đúng ở ý diệp lục hấp thụ ánh sáng.", followUp: "Năng lượng hấp thụ được chuyển thành dạng nào?" };
	let generated = turn;
	const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({
		candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: JSON.stringify(generated) }] } }],
	}));
	const turns = [{ question, answer: "Diệp lục giúp hấp thụ ánh sáng." }];
	const send = () => examinerReply(jsonRequest("POST", { question, turns }));

	assert.deepEqual(await (await send()).json(), turn);
	const [, request] = upstream.mock.calls[0]!.arguments as unknown as [string, RequestInit];
	assert.deepEqual(JSON.parse(JSON.parse(String(request.body)).contents[0].parts[0].text).turns, turns);
	generated = { ...turn, followUp: "" };
	assert.equal((await send()).status, 502);
	generated = { ...turn, followUp: question.toUpperCase() };
	assert.equal((await send()).status, 502);
	turns.push({ question: turn.followUp, answer: "Thành năng lượng hóa học." });
	generated = { feedback: "Đúng, em đã xác định được dạng năng lượng.", followUp: "" };
	assert.deepEqual(await (await send()).json(), generated);
	upstream.mock.mockImplementation(async () => new Response(null, { status: 429 }));
	assert.equal((await send()).status, 429);
});

test("the voice lesson reads the displayed question and uses the native answer occurrence", () => {
	const messages = [{
		id: "voice-card", role: "assistant", stopReason: "toolUse", content: [
			{ type: "text", text: "Hãy thử vận dụng." },
			{ type: "toolCall", id: "voice-question", name: "explain", arguments: { question: "Quang hợp là gì?", correctAnswer: "HIDDEN_ANSWER" } },
		],
	}] as unknown as LhMessage[];
	const frame = voiceLessonFrame(messages);
	assert.match(frame.speech, /Quang hợp là gì/);
	assert.doesNotMatch(frame.speech, /HIDDEN_ANSWER/);
	const input = voiceLessonInput(messages, "Cây chuyển năng lượng ánh sáng thành năng lượng hóa học.");
	assert.equal(input.type, "answer");
	if (input.type !== "answer") return;
	assert.equal(input.toolCallId, "voice-question");
	assert.equal(input.occurrence?.messageId, "voice-card");
	assert.equal(input.answer.text, "Cây chuyển năng lượng ánh sáng thành năng lượng hóa học.");
});

function jsonRequest(method: string, body: object) {
	return new Request("http://test/", {
		method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
	});
}

test("Live token mint uses the stored Google key server-side and preserves quota errors", async t => {
	assert.equal((await mintToken()).status, 503);
	process.env.GEMINI_API_KEY = "test-google-key";
	t.after(() => { delete process.env.GEMINI_API_KEY; });
	const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({ name: "auth_tokens/test-short-token" }));
	const result = await mintToken();
	assert.equal(result.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await result.json(), { token: "auth_tokens/test-short-token" });
	const [url, request] = upstream.mock.calls[0]!.arguments as unknown as [string, RequestInit];
	assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/auth_tokens");
	assert.equal(new Headers(request.headers).get("x-goog-api-key"), "test-google-key");
	const body = JSON.parse(String(request.body));
	assert.equal(body.uses, 1);
	assert.deepEqual(body.bidiGenerateContentSetup, {
		model: "models/gemini-4-live", generationConfig: { responseModalities: ["AUDIO"] },
	});
	upstream.mock.mockImplementation(async () => Response.json({ error: "private provider detail" }, { status: 429 }));
	const quota = await mintToken();
	assert.equal(quota.status, 429);
	assert.deepEqual(await quota.json(), { code: "quota" });
});

test("oral transcripts reject stale saves and reopen in history and Markdown export", async () => {
	const response = await createChat(jsonRequest("POST", { oralExamTopic: " Quang hợp " }));
	assert.equal(response.status, 200);
	const { id } = await response.json() as { id: string };
	const ctx = { params: Promise.resolve({ id }) };
	const entry = { role: "examiner", text: "Quang hợp có vai trò gì?" };
	const reply = { role: "learner", text: "Chuyển năng lượng ánh sáng thành năng lượng hóa học." };
	const usage = { input: 412, output: 105, peakInput: 412 };
	assert.equal((await saveTranscript(jsonRequest("PUT", { revision: 1, startIndex: 0, entries: [entry], finished: false }), ctx)).status, 200);
	assert.equal((await saveTranscript(jsonRequest("PUT", { revision: 2, startIndex: 2, entries: [reply], finished: false }), ctx)).status, 409);
	assert.equal((await saveTranscript(jsonRequest("PUT", { revision: 3, startIndex: 1, entries: [reply], finished: true, usage }), ctx)).status, 200);
	assert.equal((await saveTranscript(jsonRequest("PUT", { revision: 2, startIndex: 0, entries: [], finished: false }), ctx)).status, 200);
	assert.equal((await saveTranscript(jsonRequest("PUT", { revision: 4, startIndex: 0, entries: [{ ...entry, role: "system" }], finished: false }), ctx)).status, 400);
	assert.deepEqual(chatStore.getChat(id)?.oralExam, { topic: "Quang hợp", revision: 3, entries: [entry, reply], finished: true, usage });
	assert.equal(chatStore.listChats().find(row => row.id === id)?.oralExam, true);
	assert.match(await (await exportMarkdown(new Request("http://test"), ctx)).text(), /## Giám khảo AI\n\nQuang hợp có vai trò gì\?/);
});

class TestSocket {
	static OPEN = 1;
	static sockets: TestSocket[] = [];
	readyState = 1;
	bufferedAmount = 0;
	onopen?: () => void;
	onmessage?: (event: { data: string }) => void;
	readonly sent: Record<string, unknown>[] = [];

	constructor(readonly url: string) { TestSocket.sockets.push(this); }
	send(message: string) { this.sent.push(JSON.parse(message)); }
	receive(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
	close() { this.readyState = 3; }
}

function mockAudioGlobals(t: TestContext) {
	TestSocket.sockets = [];
	const globals = {
		WebSocket: TestSocket, AudioContext: class {}, AudioWorkletNode: class {},
		navigator: { mediaDevices: { getUserMedia: () => {} } },
	};
	for (const [key, value] of Object.entries(globals)) {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
		Object.defineProperty(globalThis, key, { configurable: true, value });
		t.after(() => {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
}

test("bank playback starts after exact generation and prepares transcription with the microphone muted", async t => {
	mockAudioGlobals(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const created = TestSocket.sockets.length;
	let micFrame!: (data: string, rate: number) => void;
	let micLevel!: (rms: number) => void;
	t.mock.method(OralExamAudio.prototype, "open", async (frame: typeof micFrame, level: typeof micLevel) => {
		micFrame = frame;
		micLevel = level;
	});
	const playback = t.mock.method(OralExamAudio.prototype, "play", () => {});
	const muted = t.mock.method(OralExamAudio.prototype, "mute", () => {});
	t.mock.method(OralExamAudio.prototype, "close", () => {});
	t.mock.method(OralExamAudio.prototype, "remainingPlaybackMs", () => 2_000);
	t.mock.method(globalThis, "fetch", async (url: string) => {
		assert.ok(url === "/api/oral-exam/token" || url === "/api/voice-lesson/token");
		return Response.json({ token: "auth_tokens/test" });
	});
	const question = "Quang hợp là gì?";
	const modelTurn = { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAA" } }] };
	let phase: VoiceLessonView["phase"] | undefined;
	const session = new VoiceLessonSession(
		"session", () => ({ speech: question, tailId: null, key: "first", context: "" }),
		async () => assert.fail("No learner has answered yet."),
		view => { phase = view.phase; }, speakGeminiLive, true,
	);
	const flush = () => new Promise<void>(resolve => setImmediate(resolve));
	const running = session.start();
	t.after(() => session.dispose());
	await flush();
	assert.equal(phase, "preparing-speech");
	const wrongReader = TestSocket.sockets[created]!;
	wrongReader.onopen?.();
	wrongReader.receive({ setupComplete: {} });
	wrongReader.receive({ serverContent: { modelTurn, outputTranscription: { text: "Quang hợp là quá trình…" }, generationComplete: true } });
	await flush();
	assert.equal(playback.mock.callCount(), 0);

	const reader = TestSocket.sockets[created + 1]!;
	reader.onopen?.();
	reader.receive({ setupComplete: {} });
	reader.receive({ serverContent: { modelTurn, outputTranscription: { text: question } } });
	assert.equal(playback.mock.callCount(), 0);
	reader.receive({ serverContent: { generationComplete: true } });
	await flush();
	assert.equal(playback.mock.callCount(), 1, "turnComplete is not needed after final verified generation");
	assert.equal(phase, "speaking");

	const listener = TestSocket.sockets[created + 2]!;
	listener.onopen?.();
	listener.receive({ setupComplete: {} });
	await flush();
	for (let i = 0; i < 4; i++) micLevel(1);
	micFrame("AAAA", 16_000);
	assert.equal(listener.sent.length, 1);
	assert.equal(phase, "speaking");
	assert.deepEqual(muted.mock.calls.at(-1)?.arguments, [true]);
	t.mock.timers.tick(2_000);
	await flush();
	assert.equal(phase, "listening");
	assert.deepEqual(muted.mock.calls.at(-1)?.arguments, [false]);
	for (let i = 0; i < 4; i++) micLevel(1);
	micFrame("AAAA", 16_000);
	assert.deepEqual(listener.sent.at(-1), { realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } } });
	session.dispose();
	await running;
});

test("Live session streams both ways, mutes input, interrupts playback, resumes and saves a summary", async t => {
	mockAudioGlobals(t);
	let micFrame: (data: string, rate: number) => void = () => assert.fail("Mic was not initialized");
	t.mock.method(OralExamAudio.prototype, "open", async (listener: typeof micFrame) => { micFrame = listener; });
	const playback = t.mock.method(OralExamAudio.prototype, "play", () => {});
	const stopped = t.mock.method(OralExamAudio.prototype, "stopPlayback", () => {});
	const muted = t.mock.method(OralExamAudio.prototype, "mute", () => {});
	const closed = t.mock.method(OralExamAudio.prototype, "close", () => {});
	t.mock.method(OralExamAudio.prototype, "remainingPlaybackMs", () => 0);
	let chatsCreated = 0;
	let tokensMinted = 0;
	const savedEntries: { role: string; text: string }[] = [];
	let saved: { startIndex: number; entries: typeof savedEntries; finished: boolean; usage?: OralExamView["usage"] } | undefined;
	t.mock.method(globalThis, "fetch", async (url: string, request?: RequestInit) => {
		if (url === "/api/oral-exam/token") {
			tokensMinted++;
			return Response.json({ token: "auth_tokens/short" });
		}
		if (url === "/api/chats") {
			chatsCreated++;
			return Response.json({ id: "chat_oral" });
		}
		assert.equal(url, "/api/chats/chat_oral/oral-exam");
		const patch = JSON.parse(String(request?.body)) as NonNullable<typeof saved>;
		savedEntries.splice(patch.startIndex, patch.entries.length, ...patch.entries);
		saved = patch;
		return Response.json({ ok: true });
	});
	let view: OralExamView | undefined;
	const session = new OralExamSession("Quang hợp", update => { view = update; });
	t.after(() => session.dispose());
	await session.start();
	const socket = TestSocket.sockets[0]!;
	assert.match(socket.url, /access_token=auth_tokens%2Fshort$/);
	socket.onopen?.();
	assert.match(JSON.stringify(socket.sent[0]), /gemini-4-live/);
	socket.receive({ setupComplete: {} });
	await delay(0);
	assert.equal(view?.stage, "active");
	assert.match(JSON.stringify(socket.sent.at(-1)), /Quang hợp/);

	micFrame("AAAA", 24000);
	assert.deepEqual(socket.sent.at(-1), { realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } } });
	session.toggleMute();
	micFrame("AAAA", 24000);
	assert.deepEqual(socket.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
	assert.deepEqual(muted.mock.calls.at(-1)?.arguments, [true]);
	session.toggleMute();
	const modelTurn = { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] };
	socket.receive({ serverContent: { outputTranscription: { text: "Câu hỏi đầu tiên." }, modelTurn } });
	socket.receive({ usageMetadata: { promptTokenCount: 500, responseTokenCount: 80 } });
	assert.equal(playback.mock.callCount(), 1);
	socket.receive({ serverContent: { interrupted: true, turnComplete: true } });
	assert.equal(stopped.mock.callCount(), 1);
	socket.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "restore-me" }, goAway: {} });
	await delay(0);
	const resumed = TestSocket.sockets[1]!;
	resumed.onopen?.();
	assert.match(JSON.stringify(resumed.sent[0]), /restore-me/);
	resumed.receive({ setupComplete: {} });
	assert.equal(view?.stage, "active");
	assert.equal(chatsCreated, 1);
	assert.equal(tokensMinted, 1);
	assert.equal(resumed.sent.length, 1);
	const longAnswer = "a".repeat(13 * 8000 + 50);
	resumed.receive({ serverContent: { inputTranscription: { text: longAnswer } } });
	session.finish();
	assert.match(JSON.stringify(resumed.sent.at(-1)), /Kết thúc buổi vấn đáp/);
	resumed.receive({ usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 42 }, serverContent: { outputTranscription: { text: "Tổng kết." }, modelTurn, turnComplete: true } });
	await delay(10);
	assert.equal(view?.stage, "done");
	assert.equal(view?.saved, true);
	assert.equal(closed.mock.callCount(), 1);
	assert.equal(saved?.finished, true);
	assert.deepEqual(saved?.usage, { input: 350, output: 42, peakInput: 500 });
	assert.deepEqual(view?.usage, saved?.usage);
	assert.equal(savedEntries[0]?.text, "Câu hỏi đầu tiên.");
	assert.equal(savedEntries.at(-1)?.text, "Tổng kết.");
	assert.equal(savedEntries.filter(entry => entry.role === "learner").map(entry => entry.text).join(""), longAnswer);
});

test("a standalone oral exam closes a silent session without requesting or playing feedback", async t => {
	mockAudioGlobals(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(OralExamAudio.prototype, "open", async () => {});
	t.mock.method(OralExamAudio.prototype, "mute", () => {});
	t.mock.method(OralExamAudio.prototype, "stopPlayback", () => {});
	t.mock.method(OralExamAudio.prototype, "close", () => {});
	const playback = t.mock.method(OralExamAudio.prototype, "play", () => {});
	let finished = false;
	t.mock.method(globalThis, "fetch", async (url: string, request?: RequestInit) => {
		if (url === "/api/oral-exam/token") return Response.json({ token: "auth_tokens/silent" });
		if (url === "/api/chats") return Response.json({ id: "chat_silent" });
		finished ||= JSON.parse(String(request?.body)).finished === true;
		return Response.json({ ok: true });
	});
	let view: OralExamView | undefined;
	const session = new OralExamSession("Đại số tuyến tính", value => { view = value; });
	t.after(() => session.dispose());
	await session.start();
	const socket = TestSocket.sockets.at(-1)!;
	socket.onopen?.();
	socket.receive({ setupComplete: {} });
	await new Promise<void>(resolve => setImmediate(resolve));
	socket.receive({ serverContent: { outputTranscription: { text: "Không gian vectơ là gì?" }, turnComplete: true } });
	session.finish();
	socket.receive({ serverContent: {
		outputTranscription: { text: "Bạn nắm khá chắc." },
		modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: "AAAA" } }] },
		turnComplete: true,
	} });
	t.mock.timers.tick(2_000);
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.equal(view?.stage, "done");
	assert.equal(finished, true);
	assert.equal(playback.mock.callCount(), 0);
	assert.deepEqual(view?.entries, [{ role: "examiner", text: "Không gian vectơ là gì?" }]);
	assert.equal(socket.sent.length, 3, "setup, initial question prompt and audioStreamEnd only");
});

test("a question uses preceding PDF, learner and lesson excerpts without exporting hidden answers or other turns", () => {
	const text = (value: string) => ({ type: "text", text: value });
	const messages = [
		{ id: "user", role: "user", content: [text("Câu thi quang hợp và diệp lục.\nC:\\Private\\book.pdf")] },
		{ id: "pdf", role: "custom", customType: "subagent-steer", details: { kind: "pdf", result: { brief: "Trang 4: Diệp lục hấp thụ ánh sáng trong quá trình quang hợp." } } },
		{ id: "card", role: "assistant", content: [text("Diệp lục tham gia quang hợp."), { type: "toolCall", id: "call", name: "explain", arguments: { correctAnswer: "PRIVATE_ANSWER" } }, text("LATER_TEXT")] },
		{ id: "other", role: "user", content: [text("LATER_MESSAGE về quang hợp")] },
	] as unknown as LhMessage[];
	const source = oralQuestionReferences(messages, { messageId: "card", contentIndex: 1 }, "Vai trò của diệp lục trong quang hợp là gì?");
	assert.deepEqual(source.references.map(ref => ref.source), ["pdf", "learner", "lesson"]);
	assert.doesNotMatch(JSON.stringify(source), /PRIVATE_ANSWER|LATER_TEXT|LATER_MESSAGE|book\.pdf/);
});

test("a question rejects an answer in the opening, reads the source and returns the draft without creating a chat", async t => {
	mockAudioGlobals(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let micFrame: (data: string, rate: number) => void = () => assert.fail("No mic");
	t.mock.method(OralExamAudio.prototype, "open", async (listener: typeof micFrame) => { micFrame = listener; });
	const play = t.mock.method(OralExamAudio.prototype, "play", () => {});
	t.mock.method(OralExamAudio.prototype, "mute", () => {});
	t.mock.method(OralExamAudio.prototype, "close", () => {});
	t.mock.method(OralExamAudio.prototype, "remainingPlaybackMs", () => 0);
	const fetchMock = t.mock.method(globalThis, "fetch", async (url: string) => {
		assert.equal(url, "/api/oral-exam/token");
		return Response.json({ token: "auth_tokens/question" });
	});
	let view: OralExamView | undefined;
	const answers: OralQuestionAnswer[] = [];
	const newSession = () => new OralExamSession("", update => { view = update; }, {
		source: {
			question: "Quang hợp là gì? **Vai trò của diệp lục là gì?**",
			details: "Trả lời ngắn.",
			references: [{ source: "pdf", text: "Trang 4 nói về năng lượng ánh sáng." }],
		},
		onAnswer: answer => answers.push(answer),
	});
	const modelTurn = { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] };
	const rejected = newSession();
	t.after(() => rejected.dispose());
	await rejected.start();
	const invalidSocket = TestSocket.sockets.at(-1)!;
	invalidSocket.onopen?.();
	invalidSocket.receive({ setupComplete: {} });
	invalidSocket.receive({ serverContent: { modelTurn, outputTranscription: { text: "Quang hợp là gì? Vai trò của diệp lục là gì?" } } });
	assert.equal(play.mock.callCount(), 0, "a matching prefix does not allow playback");
	invalidSocket.receive({ serverContent: { turnComplete: true } });
	invalidSocket.receive({ serverContent: { outputTranscription: { text: " Quang hợp là quá trình cây hấp thụ ánh sáng." } } });
	t.mock.timers.tick(1_210);
	await new Promise<void>(resolve => setImmediate(resolve));
	const openingRetry = TestSocket.sockets.at(-1)!;
	assert.notEqual(openingRetry, invalidSocket);
	openingRetry.onopen?.();
	openingRetry.receive({ setupComplete: {} });
	openingRetry.receive({ serverContent: { modelTurn, turnComplete: true } });
	t.mock.timers.tick(1_210);
	assert.equal(view?.stage, "error");
	assert.equal(play.mock.callCount(), 0);
	assert.equal(invalidSocket.sent.length, 2, "the microphone never opens after a leaked answer");

	const session = newSession();
	t.after(() => session.dispose());
	await session.start();
	const socket = TestSocket.sockets.at(-1)!;
	socket.onopen?.();
	assert.match(JSON.stringify(socket.sent[0]), /automaticActivityDetection.*disabled.*true/);
	socket.receive({ setupComplete: {} });
	assert.match(JSON.stringify(socket.sent.at(-1)), /Quang hợp là gì/);
	assert.doesNotMatch(JSON.stringify(socket.sent.at(-1)), /Trang 4|Trả lời ngắn/);
	micFrame("AAAA", 24000);
	assert.equal(socket.sent.length, 2);
	socket.receive({ serverContent: { modelTurn, turnComplete: true } });
	socket.receive({ serverContent: { outputTranscription: { text: "Quang hợp là gì? Vai trò của diệp lục là gì?" } } });
	t.mock.timers.tick(1_200);
	t.mock.timers.tick(10);
	assert.equal(view?.questionStep, "answering");
	assert.deepEqual(socket.sent.at(-1), { realtimeInput: { activityStart: {} } });
	session.toggleQuestionPause();
	assert.equal(view?.questionPaused, true);
	const pausedFrames = socket.sent.length;
	micFrame("AAAA", 24000);
	assert.equal(socket.sent.length, pausedFrames, "pause suppresses the mic without ending the answer");
	session.toggleQuestionPause();
	assert.equal(view?.questionPaused, false);
	micFrame("AAAA", 24000);
	assert.equal(play.mock.callCount(), 1);
	assert.equal(socket.sent.filter(frame => JSON.stringify(frame).includes("activityEnd")).length, 0);
	session.finish();
	assert.deepEqual(socket.sent.at(-1), { realtimeInput: { activityEnd: {} } });
	socket.receive({ serverContent: { inputTranscription: { text: "Cây dùng ánh sáng." }, modelTurn, turnComplete: true } });
	assert.equal(play.mock.callCount(), 1, "unsolicited provider audio stays muted");
	t.mock.timers.tick(2_100);
	assert.match(JSON.stringify(socket.sent.at(-1)), /Hãy hỏi bằng lời đúng một câu xoáy/);
	assert.match(JSON.stringify(socket.sent.at(-1)), /Trang 4.*Cây dùng ánh sáng/);
	socket.receive({ serverContent: { turnComplete: true } });
	t.mock.timers.tick(10_000);
	await new Promise<void>(resolve => setImmediate(resolve));
	const retry = TestSocket.sockets.at(-1)!;
	assert.notEqual(retry, socket);
	retry.onopen?.();
	retry.receive({ setupComplete: {} });
	assert.match(JSON.stringify(retry.sent.at(-1)), /Trang 4.*Cây dùng ánh sáng/);
	retry.receive({ serverContent: { modelTurn, outputTranscription: { text: "Ánh sáng được chuyển thành gì?" }, turnComplete: true } });
	t.mock.timers.tick(1_200);
	t.mock.timers.tick(10);
	assert.equal(view?.followUpNumber, 1);
	assert.equal(answers.length, 0);
	session.finish();
	retry.receive({ serverContent: { inputTranscription: { text: "Năng lượng hóa học." } } });
	t.mock.timers.tick(2_100);
	assert.match(JSON.stringify(retry.sent.at(-1)), /Hỏi một câu xoáy khác/);
	assert.equal(answers.length, 0);
	retry.receive({ serverContent: { modelTurn, outputTranscription: { text: "Năng lượng đó được cây dùng ra sao?" }, turnComplete: true } });
	t.mock.timers.tick(1_200);
	t.mock.timers.tick(10);
	assert.equal(view?.followUpNumber, 2);
	session.finish();
	retry.receive({ serverContent: { inputTranscription: { text: "Để tổng hợp chất hữu cơ." } } });
	t.mock.timers.tick(2_100);
	retry.receive({ serverContent: { modelTurn, outputTranscription: { text: "Câu trả lời đã đủ ý. Kết thúc vấn đáp." }, turnComplete: true } });
	t.mock.timers.tick(1_200);
	t.mock.timers.tick(10);
	assert.equal(view?.stage, "done");
	assert.equal(play.mock.callCount(), 3, "the three verified questions are spoken and the extra closing commentary stays muted");
	assert.deepEqual(answers, [{ answer: "Cây dùng ánh sáng.", endedBy: "examiner", followUps: [
		{ question: "Ánh sáng được chuyển thành gì?", answer: "Năng lượng hóa học." },
		{ question: "Năng lượng đó được cây dùng ra sao?", answer: "Để tổng hợp chất hữu cơ." },
	] }]);
	const { answer, ...oralExam } = answers[0]!;
	const result = buildAnswer({
		id: "oral-question", kind: "explain", question: "Quang hợp là gì?",
		mode: "text", options: [], createdAt: new Date().toISOString(),
	}, { text: answer, oralExam });
	assert.deepEqual(compactAnswerForModel(result), { kind: "explain", text: answer, oralExam });
	assert.equal(fetchMock.mock.callCount(), 4);

	const manual = newSession();
	t.after(() => manual.dispose());
	await manual.start();
	const lastSocket = TestSocket.sockets.at(-1)!;
	lastSocket.onopen?.();
	lastSocket.receive({ setupComplete: {} });
	lastSocket.receive({ serverContent: { modelTurn, turnComplete: true, outputTranscription: { text: "Quang hợp là gì? Vai trò của diệp lục là gì?" } } });
	t.mock.timers.tick(1_200);
	t.mock.timers.tick(10);
	manual.endQuestionEarly();
	lastSocket.receive({ serverContent: { inputTranscription: { text: "Ánh sáng giúp cây tạo chất hữu cơ." } } });
	t.mock.timers.tick(2_100);
	t.mock.timers.tick(10);
	assert.equal(view?.stage, "done");
	assert.equal(view?.questionEndedBy, "learner");
	assert.deepEqual(answers.at(-1), { answer: "Ánh sáng giúp cây tạo chất hữu cơ.", endedBy: "learner", followUps: [] });
});
