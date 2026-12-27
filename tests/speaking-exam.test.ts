import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	buildEnglish2SpeakingDeck,
	buildSpeakingCoachDrills,
	DEFAULT_SPEAKING_RUBRIC,
	ENGLISH_2_DECK_ID,
	formatSpeakingReportMarkdown,
	normalizeSpeakingCoachFeedback,
	normalizeSpeakingCoachGuide,
	normalizeSpeakingGradeReport,
	parseSpeakingDeckFromText,
} from "../src/core/speaking-exam.ts";
import {
	SpeakingCoachSession,
	type SpeakingCoachView,
} from "../components/speaking-coach-session.ts";
import {
	buildLiveSystemInstruction,
	buildSpeakingExamSteps,
	SpeakingExamSession,
	type SpeakingAudioDriver,
	type SpeakingExamView,
} from "../components/speaking-exam-session.ts";
import { isAllowedBackupRelativePath } from "../src/server/backup.ts";
import {
	deleteSpeakingDeck,
	ensureBuiltinEnglish2Deck,
	listSpeakingDecks,
	readSpeakingCoachGuide,
	readSpeakingDeck,
	recordSpeakingAttempt,
	saveSpeakingCoachGuide,
	saveSpeakingDeck,
	saveSpeakingFlashcard,
} from "../src/server/speaking-decks.ts";
import { voiceLessonContext, voiceLessonFrame, voiceLessonInput } from "../src/core/voice-lesson.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { dispatchPhoneVoice } from "../src/server/phone-voice.ts";

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lh-speaking-test-"));
}

describe("English 2 Final Speaking Test deck and parser", () => {
	it("builds all 12 English 2 tests with 4 Part 2 bullets and 3 Part 3 examiner questions each", () => {
		const deck = buildEnglish2SpeakingDeck();
		assert.equal(deck.id, ENGLISH_2_DECK_ID);
		assert.equal(deck.language, "en");
		assert.equal(deck.tests.length, 12);
		assert.equal(deck.rubric.totalMax, 10);
		assert.equal(deck.rubric.convertTo, 2);
		for (const [idx, test] of deck.tests.entries()) {
			assert.equal(test.code, `TEST ${String(idx + 1).padStart(2, "0")}`);
			assert.equal(test.part1Questions.length, 3);
			assert.equal(test.part2Bullets.length, 4);
			assert.equal(test.part3Questions.length, 3);
			assert.equal(test.part2PrepSeconds, 60);
			assert.equal(test.part2MinSpeakSeconds, 60);
			assert.equal(test.part2MaxSpeakSeconds, 120);
		}
		assert.equal(deck.tests[0]!.title, "A PERSON YOU ADMIRE");
		assert.equal(deck.tests[0]!.part3Questions[0], "How often do you see this person?");
		assert.equal(deck.tests[11]!.title, "A PLACE YOU WANT TO VISIT");
		assert.equal(deck.tests[11]!.part3Questions[2], "How long would you like to stay there?");
	});

	it("parses Candidate Card + Examiner Section PDF text into structured 3-part tests", () => {
		const sample = `
ENGLISH 2 FINAL SPEAKING TEST

TEST 01 A PERSON YOU ADMIRE
Candidate card
You will speak with the examiner. You may make short notes during preparation.
Part 1 Personal questions
Answer three short questions about yourself.
Part 2 Topic talk
Talk about a person you admire. This can be a famous person or someone you know.
Speak for about 1–2 minutes. Include the following points:
1. who the person is
2. what the person looks like
3. what the person does or likes doing
4. why you admire this person
Part 3 Follow-up questions
Answer three short questions about the topic you have just presented.

TEST 04 YOUR FAVOURITE FOOD
Unit 4 Food | Individual test | Preparation: 1 minute | Speaking: about 5 minutes
Candidate card
Part 2 Topic talk
Talk about your favourite food.
1. what the food is
2. what ingredients it has
3. when and where you usually eat it
4. why you like it

PHẦN II. DÀNH CHO GIẢNG VIÊN
ĐỀ 1
Part 1 Personal questions (2 points)
Confirm the full name, then ask 3 questions: 1. Where are you from? 2. What do you study? 3. What do you like doing in your free time?
Part 3 Follow-up questions (3 points)
1. How often do you see this person?
2. Would you like to spend a day with this person? Why?
3. Do your friends like this person too?

ĐỀ 4
Part 1 Personal questions (2 points)
Confirm the full name, then ask 3 questions: 1. Where are you from? 2. What do you study? 3. What do you like doing in your free time?
Part 3 Follow-up questions (3 points)
1. Can you cook this food?
2. Who usually cooks it for you?
3. Do you like eating it at home or at a restaurant? Why?
`;
		const parsed = parseSpeakingDeckFromText(sample);
		assert.ok(parsed);
		assert.equal(parsed.language, "en");
		assert.equal(parsed.tests.length, 2);
		assert.equal(parsed.tests[0]!.code, "TEST 01");
		assert.deepEqual(parsed.tests[0]!.part1Questions, [
			"Where are you from?",
			"What do you study?",
			"What do you like doing in your free time?",
		]);
		assert.equal(parsed.tests[0]!.part2Bullets.length, 4);
		assert.deepEqual(parsed.tests[0]!.part3Questions, [
			"How often do you see this person?",
			"Would you like to spend a day with this person? Why?",
			"Do your friends like this person too?",
		]);
		assert.equal(parsed.tests[1]!.code, "TEST 04");
		assert.equal(parsed.tests[1]!.unit, "Unit 4 Food");
		assert.deepEqual(parsed.tests[1]!.part3Questions, [
			"Can you cook this food?",
			"Who usually cooks it for you?",
			"Do you like eating it at home or at a restaurant? Why?",
		]);
	});

	it("builds ordered exam steps with Part 2 prep enabled and normalizes grading reports", () => {
		const deck = buildEnglish2SpeakingDeck();
		const test = deck.tests[0]!;
		const steps = buildSpeakingExamSteps({
			deckId: deck.id,
			deckTitle: deck.title,
			test,
			rubric: deck.rubric,
			language: "en",
			engine: "gemini-live",
			speed: "slow",
			showSubtitles: false,
		});
		// 1 intro + 3 part1 + 1 part2 + 3 part3 = 8 steps
		assert.equal(steps.length, 8);
		assert.equal(steps[0]!.part, 1);
		assert.equal(steps[4]!.part, 2);
		assert.equal(steps[4]!.needsPrep, true);
		assert.equal(steps[5]!.part, 3);
		assert.equal(steps[7]!.displayQuestion, "Do your friends like this person too?");

		const report = normalizeSpeakingGradeReport(
			{
				part1Score: 1.8,
				part2Score: 4.2,
				part3Score: 2.5,
				total10: 8.5,
				part2Checklist: [
					{ point: "who the person is", covered: "full", note: "Nói rõ là mẹ." },
					{ point: "what the person looks like", covered: "partial", note: "Mới nhắc chiều cao." },
				],
				corrections: [
					{ said: "She cook very good.", better: "She cooks very well.", reason: "Thêm -s cho ngôi thứ 3 và dùng trạng từ well." },
				],
				pronunciationAndFluency: "Phát âm rõ ràng, cần chú ý thêm âm cuối -s.",
				sampleAnswer: "Today I would like to talk about my mother...",
				summaryVi: "Bài nói tự tin, đủ ý chính.",
			},
			test,
			DEFAULT_SPEAKING_RUBRIC,
			true,
		);
		assert.ok(report);
		assert.equal(report.total10, 8.5);
		assert.equal(report.converted2, 1.7);
		assert.equal(report.part2Checklist.length, 4);
		assert.equal(report.part2Checklist[0]!.covered, "full");
		assert.equal(report.part2Checklist[2]!.covered, "missing");
		assert.equal(report.usedAudio, true);

		const md = formatSpeakingReportMarkdown(test, DEFAULT_SPEAKING_RUBRIC, report, "mom, kind, cooking");
		assert.match(md, /8\.5\/10 \(quy đổi: 1\.7\/2\)/);
		assert.match(md, /She cooks very well\./);
		assert.match(md, /mom, kind, cooking/);
	});
});

describe("Speaking decks server store, backup allowlist, and mobile voice dispatch", () => {
	it("auto-seeds English 2 deck, tracks attempt progress, and allows backup", () => {
		const dir = makeTempDir();
		try {
			const seeded = listSpeakingDecks(dir);
			assert.equal(seeded.length, 1);
			assert.equal(seeded[0]!.id, ENGLISH_2_DECK_ID);
			assert.equal(seeded[0]!.tests.length, 12);

			const updated = recordSpeakingAttempt(ENGLISH_2_DECK_ID, "test-04", { total10: 8.5, converted2: 1.7, chatId: "chat_1" }, dir);
			assert.ok(updated);
			assert.equal(updated.progress["test-04"]?.attempts, 1);
			assert.equal(updated.progress["test-04"]?.bestTotal10, 8.5);

			const second = recordSpeakingAttempt(ENGLISH_2_DECK_ID, "test-04", { total10: 7.0, converted2: 1.4, chatId: "chat_2" }, dir);
			assert.equal(second?.progress["test-04"]?.attempts, 2);
			assert.equal(second?.progress["test-04"]?.bestTotal10, 8.5);
			assert.equal(second?.progress["test-04"]?.lastTotal10, 7.0);

			const custom = saveSpeakingDeck(
				{
					...buildEnglish2SpeakingDeck(),
					id: "custom-ielts",
					title: "Custom IELTS",
					progress: {},
					createdAt: "",
					updatedAt: "",
				},
				dir,
			);
			assert.equal(readSpeakingDeck("custom-ielts", dir)?.title, custom.title);
			assert.equal(deleteSpeakingDeck("custom-ielts", dir), true);
			assert.equal(readSpeakingDeck("custom-ielts", dir), null);
			assert.equal(ensureBuiltinEnglish2Deck(dir).id, ENGLISH_2_DECK_ID);
			assert.equal(isAllowedBackupRelativePath("speaking-decks/english-2-final-speaking.json"), true);
			assert.equal(isAllowedBackupRelativePath("speaking-decks/../auth.json"), false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("serves speaking decks over Mobile Companion dispatchPhoneVoice", async () => {
		const res = await dispatchPhoneVoice(new Request("http://127.0.0.1/api/oral-exam/decks"), new Set());
		assert.equal(res.status, 200);
		const data = (await res.json()) as { decks?: Array<{ id: string; tests: unknown[] }> };
		assert.ok(Array.isArray(data.decks) && data.decks.length >= 1);
	});
});

describe("SpeakingExamSession persistent streaming Gemini 4 Live", () => {
	it("builds a complete numbered Live system instruction with all steps and Part 2 bullets", () => {
		const deck = buildEnglish2SpeakingDeck();
		const test = deck.tests[0]!;
		const config = {
			deckId: deck.id,
			deckTitle: deck.title,
			test,
			rubric: deck.rubric,
			language: "en" as const,
			engine: "gemini-live" as const,
			speed: "slow" as const,
			showSubtitles: false,
		};
		const steps = buildSpeakingExamSteps(config);
		const prompt = buildLiveSystemInstruction(config, steps);
		assert.match(prompt, /slightly slow/i);
		assert.match(prompt, /STEP 1 \[Part 1\]/);
		assert.match(prompt, /STEP 5 \[Part 2 — 60s prep BEFORE speaking\]/);
		assert.match(prompt, /STEP 8 \[Part 3\]/);
		assert.match(prompt, /CLOSING \[After STEP 8\]/);
		for (const bullet of test.part2Bullets) {
			assert.ok(prompt.includes(bullet), `missing bullet: ${bullet}`);
		}
		assert.match(prompt, /Stay completely silent while the candidate is speaking/i);
	});

	it("runs an entire 3-part exam over ONE persistent WebSocket with streaming audio, instant repeat, in-place retry, and zero blocking STT", async () => {
		const sentPayloads: Array<Record<string, unknown>> = [];
		const sockets: MockLiveSocket[] = [];
		const playedChunks: string[] = [];
		let emitMicAudio: ((data: string, rate: number) => void) | undefined;

		class MockLiveSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readyState = MockLiveSocket.CONNECTING;
			bufferedAmount = 0;
			binaryType = "arraybuffer";
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string }) => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(public readonly url: string) {
				sockets.push(this);
				queueMicrotask(() => {
					this.readyState = MockLiveSocket.OPEN;
					this.onopen?.();
				});
			}
			send(raw: string) {
				const parsed = JSON.parse(raw) as Record<string, unknown>;
				sentPayloads.push(parsed);
				if (parsed.setup) {
					queueMicrotask(() => this.emit({ setupComplete: {} }));
				}
			}
			emit(evt: object) {
				this.onmessage?.({ data: JSON.stringify(evt) });
			}
			close() {
				this.readyState = MockLiveSocket.CLOSED;
			}
		}

		const prevWebSocket = globalThis.WebSocket;
		(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockLiveSocket;

		const requestedPaths: string[] = [];
		let gradedPayload: { turns?: Array<{ part: number; answer: string }>; audioClips?: unknown[] } | undefined;

		const transport = {
			workletUrl: "/worklets/pcm-capture.js",
			request: async (urlPath: string, init?: RequestInit) => {
				requestedPaths.push(urlPath);
				if (urlPath === "/api/chats") {
					return Response.json({ id: "chat_live_test" });
				}
				if (urlPath === "/api/oral-exam/token") {
					return Response.json({ token: "ephemeral_token_1" });
				}
				if (urlPath.endsWith("/oral-exam")) {
					return Response.json({ ok: true });
				}
				if (urlPath === "/api/oral-exam/speaking-grade") {
					gradedPayload = JSON.parse(String(init?.body ?? "{}")) as typeof gradedPayload;
					return Response.json({
						report: {
							part1Score: 1.8,
							part2Score: 4.3,
							part3Score: 2.6,
							total10: 8.7,
							converted2: 1.7,
							part2Checklist: [{ point: "who the person is", covered: "full", note: "Rõ ràng." }],
							corrections: [],
							pronunciationAndFluency: "Tốt.",
							sampleAnswer: "Sample...",
							summaryVi: "Làm rất tốt.",
							usedAudio: true,
						},
						markdown: "## Report",
						deck: null,
					});
				}
				return Response.json({ error: `unexpected path ${urlPath}` }, { status: 404 });
			},
		};

		const audioDriver: SpeakingAudioDriver = {
			open: async (onAudio) => {
				emitMicAudio = onAudio;
			},
			mute: () => {},
			play: (encoded) => {
				playedChunks.push(encoded);
			},
			playWave: async () => {},
			stopPlayback: () => {},
			remainingPlaybackMs: () => 0,
			close: () => {},
		};

		const views: SpeakingExamView[] = [];
		const waitStage = (predicate: (v: SpeakingExamView) => boolean) =>
			new Promise<SpeakingExamView>((resolve, reject) => {
				const existing = views.at(-1);
				if (existing && predicate(existing)) return resolve(existing);
				const started = Date.now();
				const poll = setInterval(() => {
					const latest = views.at(-1);
					if (latest && predicate(latest)) {
						clearInterval(poll);
						resolve(latest);
					} else if (Date.now() - started > 3_000) {
						clearInterval(poll);
						reject(new Error(`Timed out waiting for stage; last=${latest?.stage}/${latest?.stepIndex}`));
					}
				}, 5);
			});

		const dummyPcmB64 = Buffer.from(new Int16Array(320).buffer).toString("base64");
		const waitPayloadCount = (pred: (p: Record<string, unknown>) => boolean, minCount: number) =>
			new Promise<void>((resolve, reject) => {
				const started = Date.now();
				const poll = setInterval(() => {
					if (sentPayloads.filter(pred).length >= minCount) {
						clearInterval(poll);
						resolve();
					} else if (Date.now() - started > 3_000) {
						clearInterval(poll);
						reject(new Error("Timed out waiting for WS payload"));
					}
				}, 5);
			});

		const session = new SpeakingExamSession(
			{
				deckId: ENGLISH_2_DECK_ID,
				deckTitle: "English 2",
				test: {
					id: "mini-test",
					code: "TEST 01",
					title: "MINI LIVE TEST",
					part1Questions: ["Where are you from?"],
					part2Prompt: "Talk about your hometown.",
					part2Bullets: ["where it is"],
					part3Questions: ["Do you like living there?"],
					part2PrepSeconds: 60,
					part2MinSpeakSeconds: 60,
					part2MaxSpeakSeconds: 120,
				},
				rubric: DEFAULT_SPEAKING_RUBRIC,
				language: "en",
				engine: "gemini-live",
				speed: "slow",
				showSubtitles: false,
			},
			(view) => views.push(view),
			transport,
			() => audioDriver,
		);

		try {
			const runPromise = session.start();

			// Step 1 opening [CONTROL] sent on socket #1
			await waitPayloadCount((p) => !!(p.realtimeInput as { text?: string } | undefined)?.text, 1);
			assert.equal(sockets.length, 1);
			const ws = sockets[0]!;

			// Verify setup uses proven 15s silence tolerance (never cuts off learner, guarantees <1s audioStreamEnd response)
			const setupMsg = sentPayloads[0]!.setup as {
				model?: string;
				realtimeInputConfig?: { automaticActivityDetection?: { silenceDurationMs?: number } };
				sessionResumption?: object;
				contextWindowCompression?: object;
			};
			assert.equal(setupMsg.model, "models/gemini-4-live");
			assert.equal(setupMsg.realtimeInputConfig?.automaticActivityDetection?.silenceDurationMs, 15_000);
			assert.ok(setupMsg.sessionResumption);
			assert.ok(setupMsg.contextWindowCompression);

			// Verify STREAMING playback: chunk plays immediately BEFORE turnComplete!
			ws.emit({
				serverContent: {
					modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "STEP1_PCM_A" } }] },
				},
			});
			assert.deepEqual(playedChunks, ["STEP1_PCM_A"]);
			ws.emit({ serverContent: { turnComplete: true } });

			await waitStage((v) => v.stage === "listening" && v.stepIndex === 0);

			// Verify 0ms instant local repeatPrompt() without touching the WebSocket!
			const sentBeforeRepeat = sentPayloads.length;
			await session.repeatPrompt();
			assert.equal(sentPayloads.length, sentBeforeRepeat);
			assert.deepEqual(playedChunks, ["STEP1_PCM_A", "STEP1_PCM_A"]);

			// Speak Part 1 answer, then click retryCurrentAnswer() in-place without reopening socket!
			emitMicAudio?.(dummyPcmB64, 16000);
			ws.emit({ serverContent: { inputTranscription: { text: "Uh wrong start" } } });
			session.retryCurrentAnswer();
			assert.equal(views.at(-1)?.liveCaption, "");
			assert.equal(sockets.length, 1);

			// Speak clean Part 1 answer (verify ZERO audio frames sent before finishAnswer -> no premature 700ms VAD!)
			const audioSentBeforeFinish = sentPayloads.filter((p) => !!(p.realtimeInput as { audio?: object } | undefined)?.audio).length;
			emitMicAudio?.(dummyPcmB64, 16000);
			assert.equal(
				sentPayloads.filter((p) => !!(p.realtimeInput as { audio?: object } | undefined)?.audio).length,
				audioSentBeforeFinish,
			);
			session.finishAnswer();

			// Proven burst-flush path: audio + audioStreamEnd:true + immediate concise next-step cue sent on SAME socket!
			await waitPayloadCount((p) => !!(p.realtimeInput as { audioStreamEnd?: boolean } | undefined)?.audioStreamEnd, 1);
			assert.ok(sentPayloads.some((p) => !!(p.realtimeInput as { audio?: object } | undefined)?.audio));
			assert.equal(views.some((v) => v.stage === "transcribing"), false);

			// inputTranscription arrives right after burst-flush -> populates Turn 1 automatically!
			ws.emit({
				serverContent: {
					inputTranscription: { text: "I am from Hanoi." },
					modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "STEP2_PREP_PCM" } }] },
					turnComplete: true,
				},
			});

			// Now in Part 2 60s prep with SAME socket still open
			await waitStage((v) => v.stage === "prep" && v.stepIndex === 1);
			session.setNotes("Hanoi, old quarter");
			session.skipPrep();

			// Concise cue sent for Part 2 begin speaking
			await waitPayloadCount((p) => !!(p.realtimeInput as { text?: string } | undefined)?.text, 3);
			ws.emit({
				serverContent: {
					modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "STEP2_BEGIN_PCM" } }] },
					turnComplete: true,
				},
			});

			await waitStage((v) => v.stage === "listening" && v.stepIndex === 1);
			emitMicAudio?.(dummyPcmB64, 16000);
			ws.emit({ serverContent: { inputTranscription: { text: "My hometown is Hanoi." } } });
			session.finishAnswer();

			// Part 2 audioStreamEnd -> Gemini immediately asks Part 3 Q1!
			await waitPayloadCount((p) => !!(p.realtimeInput as { audioStreamEnd?: boolean } | undefined)?.audioStreamEnd, 2);
			ws.emit({
				serverContent: {
					modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "STEP3_Q1_PCM" } }] },
					turnComplete: true,
				},
			});

			await waitStage((v) => v.stage === "listening" && v.stepIndex === 2);
			emitMicAudio?.(dummyPcmB64, 16000);
			ws.emit({ serverContent: { inputTranscription: { text: "Yes, I love the food." } } });
			session.finishAnswer();

			// Final Part 3 audioStreamEnd -> Gemini speaks closing remark!
			await waitPayloadCount((p) => !!(p.realtimeInput as { audioStreamEnd?: boolean } | undefined)?.audioStreamEnd, 3);
			ws.emit({
				serverContent: {
					modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "CLOSING_PCM" } }] },
					turnComplete: true,
				},
			});

			await runPromise;
			assert.equal(views.at(-1)?.stage, "done");
			assert.equal(views.at(-1)?.report?.total10, 8.7);

			// Crucial invariants:
			// 1) ONLY ONE WebSocket & ONE token for the entire 3-part exam!
			assert.equal(sockets.length, 1);
			assert.equal(requestedPaths.filter((p) => p === "/api/oral-exam/token").length, 1);
			// 2) ZERO separate transcriber token or blocking STT calls!
			assert.equal(requestedPaths.filter((p) => p === "/api/voice-lesson/token").length, 0);
			assert.equal(requestedPaths.filter((p) => p.startsWith("/api/oral-exam/speaking-stt")).length, 0);
			// 3) ZERO transcribing stage ever shown to user!
			assert.equal(views.some((v) => v.stage === "transcribing"), false);
			// 4) All 3 turns (including trailing inputTranscription!) + 3 audio clips delivered to grader!
			assert.deepEqual(
				gradedPayload?.turns?.map((t) => ({ part: t.part, answer: t.answer })),
				[
					{ part: 1, answer: "I am from Hanoi." },
					{ part: 2, answer: "My hometown is Hanoi." },
					{ part: 3, answer: "Yes, I love the food." },
				],
			);
			assert.equal(gradedPayload?.audioClips?.length, 3);
		} finally {
			session.dispose();
			(globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWebSocket;
		}
	});
});

describe("Guided Speaking Coach (Direction 1) guides, drills, flashcards, and session", () => {
	it("normalizes guides & feedback, builds scoped drills, caches guides, and writes deduplicated FSRS flashcards", () => {
		const deck = buildEnglish2SpeakingDeck();
		const test = deck.tests[0]!;
		const guide = normalizeSpeakingCoachGuide(
			{
				overviewVi: "Dùng thì hiện tại đơn và nhớ âm cuối -s.",
				openingFrame: "Today I would like to talk about ...",
				closingFrame: "That is why I really admire this person.",
				vocabulary: [
					{ phrase: "hard-working", ipa: "/ˌhɑːdˈwɜːkɪŋ/", meaningVi: "chăm chỉ", example: "She is very hard-working." },
				],
				part2Plans: [
					{ point: "who the person is", frame: "The person I admire is ...", sample: "The person I admire is my mother.", tipVi: "Nêu rõ mối quan hệ." },
				],
				pronunciationWatchouts: ["Nhớ phát âm âm cuối -s trong works, cooks."],
				part3Tips: [{ question: test.part3Questions[0], starter: "I see her every ...", ideaVi: "Nêu tần suất cụ thể." }],
			},
			test,
			"en",
		);
		assert.ok(guide);
		assert.equal(guide.part2Plans.length, 4);
		assert.equal(guide.part3Tips.length, 3);

		const guidedDrills = buildSpeakingCoachDrills(test, "part2-guided", "en", guide);
		assert.equal(guidedDrills.length, 5); // 4 bullets + full talk
		assert.equal(guidedDrills[0]!.frameHint, "The person I admire is ...");
		assert.equal(guidedDrills[4]!.kind, "part2-full");

		const allDrills = buildSpeakingCoachDrills(test, "all", "en", guide);
		assert.equal(allDrills.length, 11); // 3 P1 + 4 P2 bullets + 1 P2 full + 3 P3

		const fb = normalizeSpeakingCoachFeedback(
			{
				verdict: "almost",
				scoreLabel: "Gần đạt — sửa nhẹ",
				heardTranscript: "She cook very good.",
				praiseVi: "Ý rõ ràng và tự tin!",
				pronunciationNotes: ["Chú ý bật âm /s/ cuối từ cooks."],
				grammarFixes: [{ said: "She cook very good.", better: "She cooks very well.", reason: "Ngôi 3 số ít thêm -s và dùng trạng từ well." }],
				modelSentence: "My mother cooks very well every day.",
				nextStepHintVi: "Nghe mẫu rồi nói lại 1 lần nhé.",
			},
			true,
		);
		assert.ok(fb);
		assert.equal(fb.verdict, "almost");
		assert.equal(fb.usedAudio, true);

		const dir = makeTempDir();
		try {
			saveSpeakingCoachGuide(ENGLISH_2_DECK_ID, test.id, guide, dir);
			const loaded = readSpeakingCoachGuide(ENGLISH_2_DECK_ID, test.id, dir);
			assert.equal(loaded?.openingFrame, guide.openingFrame);
			assert.equal(isAllowedBackupRelativePath(`speaking-decks/guides/${ENGLISH_2_DECK_ID}__${test.id}.json`), true);
			assert.equal(isAllowedBackupRelativePath("speaking-decks/guides/../auth.json"), false);

			const firstCard = saveSpeakingFlashcard(
				{
					deckName: "Speaking · English 2",
					name: "TEST 01 · hard-working",
					question: 'Nói cụm "chăm chỉ" bằng tiếng Anh',
					answer: "hard-working /ˌhɑːdˈwɜːkɪŋ/",
				},
				dir,
			);
			assert.equal(firstCard.created, true);
			const dupCard = saveSpeakingFlashcard(
				{
					deckName: "Speaking · English 2",
					name: "TEST 01 · hard-working",
					question: 'Nói cụm "chăm chỉ" bằng tiếng Anh',
					answer: "hard-working /ˌhɑːdˈwɜːkɪŋ/",
				},
				dir,
			);
			assert.equal(dupCard.created, false);
			assert.equal(dupCard.propositionId, firstCard.propositionId);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runs SpeakingCoachSession guide loading, audio-native drill coaching, flashcard saving, and persistent live tutor", async () => {
		const deck = buildEnglish2SpeakingDeck();
		const test = deck.tests[0]!;
		const views: SpeakingCoachView[] = [];
		let emitMic: ((b64: string, rate: number) => void) | undefined;
		let coachAudioSent = false;

		const transport = {
			workletUrl: "/worklets/pcm-capture.js",
			request: async (urlPath: string, init?: RequestInit) => {
				if (urlPath === "/api/oral-exam/speaking-guide") {
					return Response.json({
						guide: normalizeSpeakingCoachGuide(
							{
								overviewVi: "Nói chậm rãi rõ ý.",
								openingFrame: "Today I'd like to talk about ...",
								closingFrame: "That's why I admire her.",
								vocabulary: [{ phrase: "kind and helpful", meaningVi: "tốt bụng và hay giúp đỡ", example: "She is kind and helpful." }],
								part2Plans: [{ point: "who the person is", frame: "I admire my ...", sample: "I admire my mother.", tipVi: "Rõ quan hệ." }],
								pronunciationWatchouts: ["Bật âm cuối /t/."],
								part3Tips: [],
							},
							test,
							"en",
						),
					});
				}
				if (urlPath === "/api/oral-exam/speaking-coach") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { audioBase64?: string };
					coachAudioSent = !!body.audioBase64 && body.audioBase64.length > 40;
					return Response.json({
						feedback: {
							verdict: "great",
							scoreLabel: "Đạt tốt!",
							heardTranscript: "The person I admire is my mother.",
							praiseVi: "Phát âm rõ, câu mạch lạc!",
							pronunciationNotes: ["Âm cuối rõ ràng."],
							grammarFixes: [],
							modelSentence: "The person I really admire is my mother.",
							nextStepHintVi: "Bạn có thể sang ý 2 ngay.",
							usedAudio: true,
						},
					});
				}
				if (urlPath === "/api/oral-exam/speaking-flashcard") {
					return Response.json({ created: true, deckName: "Speaking · English 2", propositionId: "manual:1" });
				}
				return Response.json({ error: "unexpected" }, { status: 404 });
			},
		};

		const audioDriver: SpeakingAudioDriver = {
			open: async (onAudio) => { emitMic = onAudio; },
			mute: () => {},
			play: () => {},
			playWave: async () => {},
			stopPlayback: () => {},
			remainingPlaybackMs: () => 0,
			close: () => {},
		};

		const coach = new SpeakingCoachSession(
			{
				deckId: deck.id,
				deckTitle: deck.title,
				test,
				rubric: deck.rubric,
				language: "en",
				speed: "slow",
				scope: "part2-guided",
			},
			(v) => views.push(v),
			transport,
			() => audioDriver,
		);
		try {
			await coach.loadGuide(false);
			assert.ok(views.at(-1)?.guide);
			coach.setTab("drill");
			await coach.startDrillRecording();
			const pcmChunk = Buffer.from(new Int16Array(1200).buffer).toString("base64");
			emitMic?.(pcmChunk, 16000);
			await coach.submitDrillRecording();

			const latest = views.at(-1)!;
			assert.equal(coachAudioSent, true);
			assert.equal(latest.drillPhase, "feedback");
			assert.equal(latest.feedback?.verdict, "great");
			assert.ok(latest.passedIds.includes("p2-b-0"));

			const saved = await coach.saveToFlashcard("k1", {
				name: "TEST 01 · kind",
				question: "tốt bụng",
				answer: "kind and helpful",
			});
			assert.equal(saved, true);
			assert.ok(views.at(-1)?.savedFlashcards.includes("k1"));
		} finally {
			coach.dispose();
		}
	});

	it("allows voiceLessonInput to post a regular chat message and prioritizes the open plugin problem in frame/context", () => {
		const payloadSchema = { type: "object", properties: { track: { type: "string" } }, required: ["track"], additionalProperties: false };
		const pluginProblem = {
			protocolVersion: 1,
			problemId: "listening-problem-1",
			pluginId: "listening",
			typeId: "listening",
			label: "Listening",
			contractVersion: 1,
			input: {
				statement: "Track 11-16 — After the Concert",
				mode: "composition",
				modelSolution: "1A 2C",
				payload: { track: "11-16" },
			},
			problemSchema: payloadSchema,
			submissionSchema: payloadSchema,
			requiresSubmissionRefinement: false,
			requiresProcessing: false,
		};
		const messages = [
			{
				id: "m1",
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "call_1", name: "listening_problem", arguments: pluginProblem.input }],
			},
			{
				id: "m2",
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "listening_problem",
				content: [{ type: "text", text: "Problem posed" }],
				details: { pluginProblem },
				isError: false,
			},
			{
				id: "m3",
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "An Unforgettable Trip with My Family: Last year I went to Da Nang." }],
			},
		] as unknown as LhMessage[];
		assert.deepEqual(voiceLessonInput(messages, "Last year I went to Da Nang."), {
			type: "text",
			text: "Last year I went to Da Nang.",
		});
		const frame = voiceLessonFrame(messages);
		assert.equal(frame.question, "Track 11-16 — After the Concert");
		assert.equal(frame.activePluginProblemLabel, "Listening");
		const ctx = voiceLessonContext(messages, frame.question);
		assert.ok(ctx.startsWith('{"activeQuestion":"Track 11-16 — After the Concert","activePluginProblem":"Listening"'));
	});
});
