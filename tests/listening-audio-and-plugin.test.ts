import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { emit } from "../src/core/events.ts";
import { prewarmListeningClip, serveListeningAudio } from "../src/server/listening-audio.ts";
import { getMobileCompanionSessionDetail } from "../src/server/phone-companion.ts";
import { closePhoneUploadSession, createPhoneUploadSession } from "../src/server/phone-upload.ts";
import { buildMobileHtml } from "../src/server/phone-mobile-ui.ts";
import { closeWebShareSession, startWebShareSession } from "../src/server/web-share.ts";
import { readTool } from "../src/agent/tools/read.ts";
import { groupCuesIntoSegments, parseCaptions } from "../plugins/listening/src/vtt.ts";
import { gradeListeningAnswer, makeFirstLetterHint } from "../plugins/listening/src/grader.ts";
import { listListeningTracks, loadListeningTrack } from "../plugins/listening/src/library.ts";
import { activate as activateListeningBackend } from "../plugins/listening/src/backend.ts";
import type { PluginQuestionTypeDefinition, PluginProblemTypeDefinition } from "../src/core/plugins.ts";

const EMPOWER_SAMPLE_VTT = `WEBVTT

00:00:00.508 --> 00:00:02.508
Narrator: Track 11.01

00:00:04.308 --> 00:00:05.667
Stephen: How many quiz answers

00:00:05.691 --> 00:00:06.762
did you get right?

00:00:07.350 --> 00:00:08.972
Maggie: All of them except

00:00:08.972 --> 00:00:11.234
for numbers 1 and 5.

00:00:19.713 --> 00:00:20.643
Maggie: I remembered

00:00:20.683 --> 00:00:23.012
she was in The Legend of Tarzan,

00:00:23.368 --> 00:00:25.376
but I haven’t seen the film.
`;

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Core listening audio streaming & read guard", () => {
	it("streams audio with HTTP Range 206, ETag 304, HEAD, and enforces security checks", async () => {
		const dir = makeTempDir("lh-listening-audio-");
		const mp3Path = path.join(dir, "sample.mp3");
		const txtPath = path.join(dir, "notes.txt");
		const envPath = path.join(dir, ".env");
		const payload = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x000123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
		fs.writeFileSync(mp3Path, payload);
		fs.writeFileSync(txtPath, "hello");
		fs.writeFileSync(envPath, "SECRET=1");

		try {
			// Full GET
			const fullRes = await serveListeningAudio(new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(mp3Path)}`));
			assert.equal(fullRes.status, 200);
			assert.equal(fullRes.headers.get("content-type"), "audio/mpeg");
			assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
			assert.match(fullRes.headers.get("cache-control") ?? "", /no-transform/);
			const etag = fullRes.headers.get("etag");
			assert.ok(etag);
			const fullBytes = Buffer.from(await fullRes.arrayBuffer());
			assert.deepEqual(fullBytes, payload);

			// ETag 304
			const cachedRes = await serveListeningAudio(
				new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(mp3Path)}`, {
					headers: { "If-None-Match": etag },
				}),
			);
			assert.equal(cachedRes.status, 304);

			// Range 206
			const rangeRes = await serveListeningAudio(
				new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(mp3Path)}`, {
					headers: { Range: "bytes=10-19" },
				}),
			);
			assert.equal(rangeRes.status, 206);
			assert.equal(rangeRes.headers.get("content-range"), `bytes 10-19/${payload.length}`);
			assert.equal(rangeRes.headers.get("content-length"), "10");
			assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString("utf8"), "0123456789");

			// HEAD Range
			const headRes = await serveListeningAudio(
				new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(mp3Path)}`, {
					method: "HEAD",
					headers: { Range: "bytes=0-3" },
				}),
			);
			assert.equal(headRes.status, 206);
			assert.equal((await headRes.arrayBuffer()).byteLength, 0);

			// Out-of-bounds Range -> 416
			const badRange = await serveListeningAudio(
				new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(mp3Path)}`, {
					headers: { Range: "bytes=9999-10000" },
				}),
			);
			assert.equal(badRange.status, 416);

			// Non-audio -> 415
			const txtRes = await serveListeningAudio(new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(txtPath)}`));
			assert.equal(txtRes.status, 415);

			// Sensitive .env -> 403
			const envRes = await serveListeningAudio(new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(envPath)}`));
			assert.equal(envRes.status, 403);

			// readTool refuses binary MP3 and guides agent to listening_load_track
			const readRes = await readTool.execute("call-1", { path: mp3Path }, new AbortController().signal);
			const readText = readRes.content.map(c => (c.type === "text" ? c.text : "")).join("");
			assert.match(readText, /Audio file:/);
			assert.match(readText, /listening_load_track/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("streams audio Range 206 cleanly through the Web Share reverse proxy without recompression", async () => {
		const dir = makeTempDir("lh-listening-webshare-");
		const mp3Path = path.join(dir, "track-11-01.mp3");
		const payload = Buffer.from("ID3-AUDIO-STREAM-TEST-PAYLOAD-0123456789abcdefghijklmnopqrstuvwxyz");
		fs.writeFileSync(mp3Path, payload);

		const secret = "b".repeat(64);
		const prevDesktop = process.env.LH_DESKTOP_SERVER;
		const prevSecret = process.env.LH_DESKTOP_API_SECRET;
		process.env.LH_DESKTOP_SERVER = "1";
		process.env.LH_DESKTOP_API_SECRET = secret;

		const upstream = http.createServer(async (req, res) => {
			const headers = new Headers();
			for (const [k, v] of Object.entries(req.headers)) {
				if (typeof v === "string") headers.set(k, v);
				else if (Array.isArray(v)) headers.set(k, v.join(", "));
			}
			const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method, headers });
			const webRes = await serveListeningAudio(webReq);
			const outHeaders: Record<string, string> = {};
			webRes.headers.forEach((v, k) => { outHeaders[k] = v; });
			res.writeHead(webRes.status, outHeaders);
			res.end(Buffer.from(await webRes.arrayBuffer()));
		});

		await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
		const upstreamPort = (upstream.address() as { port: number }).port;
		const session = await startWebShareSession({
			targetPort: upstreamPort,
			desktopApiSecret: secret,
			tunnelSpawner: (_port, cb) => {
				cb.onReady("https://demo-listening.trycloudflare.com");
				return { close() {} };
			},
			configFilePath: path.join(dir, "web-share-config.json"),
		});

		try {
			const unauthAudio = await fetch(
				`http://127.0.0.1:${session.port}/api/listening/audio?path=${encodeURIComponent(mp3Path)}`,
			);
			assert.equal(unauthAudio.status, 403);

			const pairRes = await fetch(`http://127.0.0.1:${session.port}/__share/${encodeURIComponent(session.token!)}`, { redirect: "manual" });
			assert.equal(pairRes.status, 302);
			const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;
			assert.ok(cookie.startsWith("lh_web_share="));

			const audioRes = await fetch(
				`http://127.0.0.1:${session.port}/api/listening/audio?path=${encodeURIComponent(mp3Path)}`,
				{
					headers: {
						Cookie: cookie,
						Range: "bytes=4-15",
						"Accept-Encoding": "gzip, br",
					},
				},
			);
			assert.equal(audioRes.status, 206);
			assert.equal(audioRes.headers.get("content-type"), "audio/mpeg");
			assert.equal(audioRes.headers.get("content-encoding"), null);
			assert.equal(audioRes.headers.get("content-range"), `bytes 4-15/${payload.length}`);
			assert.equal(Buffer.from(await audioRes.arrayBuffer()).toString("utf8"), "AUDIO-STREAM");
		} finally {
			await closeWebShareSession();
			await new Promise<void>(resolve => upstream.close(() => resolve()));
			if (prevDesktop === undefined) delete process.env.LH_DESKTOP_SERVER; else process.env.LH_DESKTOP_SERVER = prevDesktop;
			if (prevSecret === undefined) delete process.env.LH_DESKTOP_API_SECRET; else process.env.LH_DESKTOP_API_SECRET = prevSecret;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Listening plugin VTT parser, grader, library, and backend", () => {
	it("parses Empower WebVTT captions, skips Track header, and merges split sentence cues", () => {
		const cues = parseCaptions(EMPOWER_SAMPLE_VTT);
		assert.equal(cues.length, 8);
		assert.equal(cues[0]?.isTrackHeader, true);

		const segments = groupCuesIntoSegments(cues);
		assert.equal(segments.length, 3);
		assert.equal(segments[0]?.speaker, "Stephen");
		assert.equal(segments[0]?.text, "How many quiz answers did you get right?");
		assert.equal(segments[0]?.startSec, 4.308);
		assert.equal(segments[0]?.endSec, 6.762);

		assert.equal(segments[1]?.speaker, "Maggie");
		assert.equal(segments[1]?.text, "All of them except for numbers 1 and 5.");

		assert.equal(segments[2]?.speaker, "Maggie");
		assert.equal(segments[2]?.text, "I remembered she was in The Legend of Tarzan, but I haven’t seen the film.");
	});

	it("grades dictation, gap-fill, and comprehension accurately with smart apostrophes, contractions, and numbers", () => {
		// Smart apostrophe + contraction equivalence
		const exact = gradeListeningAnswer(
			{ mode: "dictation", transcript: "but I haven’t seen the film." },
			{ text: "but I have not seen the film", replayCount: 2, playbackRate: 0.85 },
		);
		assert.equal(exact.status, "passed");
		assert.equal(exact.accuracy, 100);
		assert.equal(exact.replayCount, 2);
		assert.equal(exact.playbackRate, 0.85);

		// Numbers equivalence (1 and 5 vs one and five)
		const numRes = gradeListeningAnswer(
			{ mode: "dictation", transcript: "All of them except for numbers 1 and 5." },
			{ text: "All of them except for numbers one and five" },
		);
		assert.equal(numRes.status, "passed");
		assert.equal(numRes.accuracy, 100);

		// Substitution & missed words
		const partial = gradeListeningAnswer(
			{ mode: "dictation", transcript: "How many quiz answers did you get right?" },
			{ text: "How many quick answers you get right", replayCount: 3, usedHint: true },
		);
		assert.ok(partial.accuracy !== null && partial.accuracy < 100);
		assert.deepEqual(partial.substitutedPairs, [{ expected: "quiz", actual: "quick" }]);
		assert.deepEqual(partial.missedWords, ["did"]);
		assert.equal(partial.usedHint, true);

		// Gap-fill with smart apostrophe
		const gap = gradeListeningAnswer(
			{
				mode: "gap-fill",
				transcript: "she was in The Legend of Tarzan, but I haven’t seen the film.",
				expectedBlanks: ["was", "haven’t"],
			},
			{ blanks: ["was", "haven't"], replayCount: 1 },
		);
		assert.equal(gap.status, "passed");
		assert.equal(gap.accuracy, 100);

		// MCQ comprehension
		const mcq = gradeListeningAnswer(
			{ mode: "comprehension", transcript: "I haven't seen it.", choices: ["Yes", "No"], correctChoiceIndex: 1 },
			{ choiceIndex: 1, replayCount: 1 },
		);
		assert.equal(mcq.status, "passed");

		// First-letter hint
		assert.equal(makeFirstLetterHint("Stephen: How many quiz?"), "H__ m___ q___?");
	});

	it("discovers/loads Unit tracks and runs backend tools, grading, and progress tracking", async () => {
		const root = makeTempDir("lh-listening-lib-");
		const dataDir = path.join(root, "plugin-data");
		const libDir = path.join(root, "Empower A2");
		fs.mkdirSync(path.join(libDir, "Unit Welcome"), { recursive: true });
		fs.mkdirSync(path.join(libDir, "Unit 2"), { recursive: true });
		fs.mkdirSync(path.join(libDir, "Unit 11"), { recursive: true });
		fs.writeFileSync(path.join(libDir, "Unit Welcome", "Track 00-01.mp3"), "mp3");
		fs.writeFileSync(path.join(libDir, "Unit 2", "Track 02-01.mp3"), "mp3");
		const mp3Path = path.join(libDir, "Unit 11", "Empower Elementary Class Audio Track 11-01.mp3");
		const vttPath = path.join(libDir, "Unit 11", "Empower Elementary Class Audio Track 11-01.vtt");
		fs.writeFileSync(mp3Path, "mp3-bytes");
		fs.writeFileSync(vttPath, EMPOWER_SAMPLE_VTT);

		try {
			const listed = await listListeningTracks({ libraryDirs: [libDir] });
			assert.deepEqual(listed.units, ["Unit Welcome", "Unit 2", "Unit 11"]);
			assert.equal(listed.tracks.length, 3);

			const { track } = await loadListeningTrack({ pathOrQuery: "11-01", libraryDirs: [libDir] });
			assert.equal(track.audioPath, mp3Path);
			assert.equal(track.segmentCount, 3);

			// Activate backend against lightweight mock context
			let registeredQuestion: PluginQuestionTypeDefinition | undefined;
			let registeredProblem: PluginProblemTypeDefinition | undefined;
			const instructions = new Map<string, string>();
			const handlers = new Map<string, (input: unknown) => unknown>();
			const toolFactories: Array<() => Array<{ name: string; execute: (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text: string }> }> }>> = [];

			const mockCtx = {
				dataDirectory: dataDir,
				signal: new AbortController().signal,
				registerQuestionType(def: PluginQuestionTypeDefinition) {
					registeredQuestion = def;
					return () => {};
				},
				registerProblemType(def: PluginProblemTypeDefinition) {
					registeredProblem = def;
					return () => {};
				},
				registerInstructions(contrib: { agents: string[]; text: string }) {
					for (const agent of contrib.agents) instructions.set(agent, contrib.text);
					return () => {};
				},
				registerTools(contrib: { agents: string[]; create: () => unknown[] }) {
					toolFactories.push(contrib.create as never);
					return () => {};
				},
				handle(name: string, fn: (input: unknown) => unknown) {
					handlers.set(name, fn);
					return () => {};
				},
			} as unknown as Parameters<typeof activateListeningBackend>[0];

			const cleanup = activateListeningBackend(mockCtx);
			assert.ok(registeredQuestion?.probe?.toolName === "listening_probe");
			assert.ok(registeredQuestion?.teach?.toolName === "listening_question");
			assert.ok(registeredProblem?.tool.toolName === "listening_problem");
			assert.ok(instructions.has("prober") && instructions.has("teacher") && instructions.has("practice"));

			const tools = toolFactories[0]!();
			const listTool = tools.find(t => t.name === "listening_list_tracks")!;
			const loadTool = tools.find(t => t.name === "listening_load_track")!;
			const progTool = tools.find(t => t.name === "listening_get_progress")!;

			const listOut = await listTool.execute("c1", { directory: libDir, unit: "Unit 11" });
			assert.match(listOut.content[0]!.text, /Track 11-01/);

			const loadOut = await loadTool.execute("c2", { track: "11-01" });
			assert.match(loadOut.content[0]!.text, /How many quiz answers did you get right\?/);
			assert.doesNotMatch(loadOut.content[0]!.text, /Granular cues/);

			const loadWithCues = await loadTool.execute("c2b", { track: "11-01", includeCues: true });
			assert.match(loadWithCues.content[0]!.text, /Granular cues/);

			const rpcCues = await handlers.get("get-cues")!({ audioPath: mp3Path, startSec: 19.7, endSec: 25.4 }) as Array<{ text: string }>;
			assert.equal(rpcCues.length, 3);
			assert.match(rpcCues[2]!.text, /haven’t seen the film/);

			// Grade an imperfect dictation answer and verify progress records missed word
			const gradeOut = await registeredQuestion!.gradeAnswer!({
				chatId: "chat-listening-1",
				variant: "probe",
				contractVersion: 1,
				questionId: "q1",
				signal: new AbortController().signal,
				input: {
					question: "Nghe câu đầu tiên và điền từ còn thiếu",
					payload: {
						mode: "gap-fill",
						audioPath: mp3Path,
						trackTitle: "Unit 11 · Track 11-01",
						startSec: 19.713,
						endSec: 25.376,
						transcript: "I remembered she was in The Legend of Tarzan, but I haven’t seen the film.",
						gapTemplate: "I remembered she ___ in The Legend of Tarzan, but I ___ seen the film.",
						expectedBlanks: ["was", "haven’t"],
					},
				},
				answer: { blanks: ["was", "hadn't"], replayCount: 2, playbackRate: 0.75 },
			});
			assert.equal((gradeOut as { status: string }).status, "partial");

			const progOut = await progTool.execute("c3", {});
			assert.match(progOut.content[0]!.text, /haven’t/);
			assert.match(progOut.content[0]!.text, /hadn't/);

			const rpcLib = await handlers.get("get-library")!({ limit: 50 }) as { tracks: unknown[] };
			assert.equal(rpcLib.tracks.length, 3);
			cleanup();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Mobile Companion Listening integration", () => {
	it("serves Range 206 audio on /p/<token>/companion/listening-audio and blocks wrong tokens", async () => {
		const dir = makeTempDir("lh-mc-listening-");
		const mp3Path = path.join(dir, "empower-11-01.mp3");
		const payload = Buffer.from("ID3-MOBILE-COMPANION-AUDIO-0123456789ABCDEF");
		fs.writeFileSync(mp3Path, payload);
		const session = await createPhoneUploadSession({
			enableTunnel: false,
			attachmentsDir: dir,
			chatsDir: dir,
			flashcardsFile: path.join(dir, "fc.json"),
			examPrepFile: path.join(dir, "ep.json"),
		});
		try {
			const unauth = await fetch(`http://127.0.0.1:${session.port}/p/wrong-token/companion/listening-audio?path=${encodeURIComponent(mp3Path)}`);
			assert.equal(unauth.status, 404);

			const res = await fetch(
				`http://127.0.0.1:${session.port}/p/${session.token}/companion/listening-audio?path=${encodeURIComponent(mp3Path)}`,
				{ headers: { Range: "bytes=4-19" } },
			);
			assert.equal(res.status, 206);
			assert.equal(res.headers.get("content-type"), "audio/mpeg");
			assert.equal(res.headers.get("content-range"), `bytes 4-19/${payload.length}`);
			assert.equal(Buffer.from(await res.arrayBuffer()).toString("utf8"), "MOBILE-COMPANION");
		} finally {
			closePhoneUploadSession(session.sessionId);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("projects spoiler-free pendingListening and rich answered listening diff in session detail", () => {
		const dir = makeTempDir("lh-mc-detail-");
		const chatId = "chat-listen-detail";
		const payload = {
			mode: "gap-fill",
			audioPath: "C:\\Audio\\Track-11-01.mp3",
			trackTitle: "Unit 11 · Track 11-01",
			startSec: 19.713,
			endSec: 25.376,
			transcript: "I remembered she was in The Legend of Tarzan, but I haven’t seen the film.",
			gapTemplate: "I remembered she ___ in The Legend of Tarzan, but I ___ seen the film.",
			expectedBlanks: ["was", "haven’t"],
			cues: [{ startSec: 19.713, endSec: 25.376, speaker: "Maggie", text: "I remembered she was in The Legend of Tarzan, but I haven’t seen the film." }],
			focusPoints: ["weak form: haven't"],
		};
		const snapshot = {
			protocolVersion: 2,
			requiresGrading: true,
			pluginId: "listening",
			typeId: "listening",
			label: "Listening",
			variant: "probe",
			questionId: "q-listen-1",
			occurrence: { messageId: "m-1", contentIndex: 0, toolCallId: "tc-1", toolName: "listening_probe" },
			contractVersion: 1,
			input: { question: "Nghe và điền từ còn thiếu", payload },
			questionSchema: { type: "object" },
			answerSchema: { type: "object" },
			showThinking: false,
			requiresAnswerRefinement: false,
		};

		try {
			// Pending state: MUST NOT leak transcript or expectedBlanks!
			const pendingRecord = {
				id: chatId,
				title: "Tiếng Anh Hà Meo",
				kind: "teach",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				messages: [
					{
						id: "m-1",
						role: "assistant",
						timestamp: 1,
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "tc-1", name: "listening_probe", arguments: { question: "Nghe và điền từ còn thiếu", payload } }],
						lhQuestions: { "0": snapshot },
					},
				],
			};
			fs.writeFileSync(path.join(dir, `${chatId}.json`), JSON.stringify(pendingRecord));
			const detail = getMobileCompanionSessionDetail(chatId, { chatsDir: dir });
			assert.ok(detail.pendingListening, "pendingListening must be populated");
			assert.equal(detail.pendingListening?.mode, "gap-fill");
			assert.equal(detail.pendingListening?.blankCount, 2);
			assert.equal(detail.pendingListening?.blankHints?.length, 2);
			const serialized = JSON.stringify(detail.pendingListening);
			assert.equal(serialized.includes("haven’t"), false, "pending view must not leak expected blank answer");
			assert.equal(serialized.includes("transcript"), false, "pending view must not leak transcript");
			assert.equal(detail.pendingQuestionPrompt, null, "should not duplicate pending prompt");

			// Answered state: MUST include graded diff and transcript cues!
			const answeredRecord = {
				...pendingRecord,
				messages: [
					...pendingRecord.messages,
					{
						id: "m-2",
						role: "toolResult",
						toolCallId: "tc-1",
						toolName: "listening_probe",
						timestamp: 2,
						isError: false,
						lhQuestionOccurrence: snapshot.occurrence,
						content: [{ type: "text", text: "graded" }],
						details: {
							kind: "plugin-question",
							questionId: "q-listen-1",
							pluginId: "listening",
							typeId: "listening",
							contractVersion: 1,
							answer: { blanks: ["was", "hadn't"], replayCount: 2, playbackRate: 0.75 },
							grading: {
								result: {
									mode: "gap-fill",
									status: "partial",
									accuracy: 50,
									replayCount: 2,
									playbackRate: 0.75,
									usedHint: false,
									blankResults: [
										{ index: 0, expected: "was", actual: "was", correct: true },
										{ index: 1, expected: "haven’t", actual: "hadn't", correct: false },
									],
									summary: "1/2 blanks correct (50%) · replays: 2 · speed: 0.75x",
								},
							},
							answeredAt: new Date().toISOString(),
						},
					},
				],
			};
			fs.writeFileSync(path.join(dir, `${chatId}.json`), JSON.stringify(answeredRecord));
			const answeredDetail = getMobileCompanionSessionDetail(chatId, { chatsDir: dir });
			assert.equal(answeredDetail.pendingListening, null);
			const userMsg = answeredDetail.messages.find(m => m.id === "m-2");
			assert.ok(userMsg?.listening, "answered listening card metadata must be attached");
			assert.equal(userMsg?.listening?.transcript, payload.transcript);
			assert.equal(userMsg?.listening?.cues?.length, 1);
			assert.equal((userMsg?.listening?.grade as { accuracy?: number })?.accuracy, 50);

			// Answered state WITHOUT inline cues: auto-loads clickable cues from sibling .vtt on disk!
			const siblingAudioPath = path.join(dir, "Empower Track 11-01.mp3");
			const siblingVttPath = path.join(dir, "Empower Track 11-01.vtt");
			fs.writeFileSync(siblingAudioPath, "mp3");
			fs.writeFileSync(siblingVttPath, EMPOWER_SAMPLE_VTT);
			const noCuesRecord = structuredClone(answeredRecord);
			const posedSnap = (noCuesRecord.messages[0] as unknown as { lhQuestions: { "0": { input: { payload: Record<string, unknown> } } } }).lhQuestions["0"];
			posedSnap.input.payload.audioPath = siblingAudioPath;
			delete posedSnap.input.payload.cues;
			fs.writeFileSync(path.join(dir, `${chatId}.json`), JSON.stringify(noCuesRecord));
			const autoCuesDetail = getMobileCompanionSessionDetail(chatId, { chatsDir: dir });
			const autoMsg = autoCuesDetail.messages.find(m => m.id === "m-2");
			assert.equal(autoMsg?.listening?.cues?.length, 3, "should auto-load clickable cues from paired .vtt when payload.cues is omitted");
			assert.match(autoMsg?.listening?.cues?.[0]?.text ?? "", /I remembered/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("clips and caches speech MP3 excerpts with ffmpeg (or returns 501 for compact sources)", async () => {
		const dir = makeTempDir("lh-listening-clip-");
		const tinyPath = path.join(dir, "tiny.mp3");
		fs.writeFileSync(tinyPath, Buffer.alloc(1024, 0x41));
		try {
			const tinyRes = await serveListeningAudio(
				new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(tinyPath)}&start=0&end=5&strict=1`),
			);
			assert.equal(tinyRes.status, 501);

			let hasFfmpeg = false;
			try {
				execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
				hasFfmpeg = true;
			} catch {
				hasFfmpeg = false;
			}
			if (hasFfmpeg) {
				const longPath = path.join(dir, "long.mp3");
				execFileSync("ffmpeg", [
					"-hide_banner", "-loglevel", "error", "-y",
					"-f", "lavfi", "-i", "sine=frequency=440:duration=20",
					"-ac", "2", "-ar", "44100", "-b:a", "192k",
					longPath,
				]);
				const origBytes = fs.statSync(longPath).size;
				const clipUrl = `http://localhost:3000/api/listening/audio?path=${encodeURIComponent(longPath)}&start=2.0&end=7.0&strict=1`;
				const clipRes = await serveListeningAudio(new Request(clipUrl));
				assert.equal(clipRes.status, 200);
				assert.equal(clipRes.headers.get("x-lh-clip-applied"), "1");
				assert.equal(clipRes.headers.get("x-lh-clip-start"), "2.00");
				const clipBytes = (await clipRes.arrayBuffer()).byteLength;
				assert.ok(clipBytes > 0 && clipBytes < origBytes / 4, `expected clip (${clipBytes}B) much smaller than original (${origBytes}B)`);

				const clipRange = await serveListeningAudio(new Request(clipUrl, { headers: { Range: "bytes=0-15" } }));
				assert.equal(clipRange.status, 206);
				assert.equal(clipRange.headers.get("x-lh-clip-applied"), "1");

				// prewarmListeningClip should warm another range cleanly and ignore missing/tiny paths
				await prewarmListeningClip(longPath, 8.0, 12.0);
				await prewarmListeningClip(tinyPath, 0, 4);
				await prewarmListeningClip(path.join(dir, "missing.mp3"), 0, 4);
				const warmRes = await serveListeningAudio(
					new Request(`http://localhost:3000/api/listening/audio?path=${encodeURIComponent(longPath)}&start=8.0&end=12.0&strict=1`),
				);
				assert.equal(warmRes.status, 200);
				assert.equal(warmRes.headers.get("x-lh-clip-applied"), "1");
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exposes nextProblemReady on concluded practice sessions and lazy audio preload='none' in Mobile UI", () => {
		const dir = makeTempDir("lh-mc-next-");
		const chatId = "chat-practice-next";
		try {
			const activePractice = {
				id: chatId,
				title: "Practice Listening",
				kind: "practice",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				messages: [
					{
						id: "m-1",
						role: "assistant",
						timestamp: 1,
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "p-1", name: "problem", arguments: { statement: "Solve 1+1" } }],
					},
					{
						id: "m-2",
						role: "toolResult",
						toolCallId: "p-1",
						toolName: "problem",
						timestamp: 2,
						isError: false,
						content: [{ type: "text", text: "ok" }],
						details: { kind: "practice-pose" },
					},
				],
			};
			fs.writeFileSync(path.join(dir, `${chatId}.json`), JSON.stringify(activePractice));
			const activeDetail = getMobileCompanionSessionDetail(chatId, { chatsDir: dir });
			assert.equal(activeDetail.nextProblemReady, false);

			const concludedPractice = {
				...activePractice,
				messages: [
					...activePractice.messages,
					{
						id: "m-3",
						role: "assistant",
						timestamp: 3,
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "c-1", name: "conclude", arguments: { outcome: "solved" } }],
					},
					{
						id: "m-4",
						role: "toolResult",
						toolCallId: "c-1",
						toolName: "conclude",
						timestamp: 4,
						isError: false,
						content: [{ type: "text", text: "concluded" }],
						details: { kind: "practice-conclude" },
					},
				],
			};
			fs.writeFileSync(path.join(dir, `${chatId}.json`), JSON.stringify(concludedPractice));
			const concludedDetail = getMobileCompanionSessionDetail(chatId, { chatsDir: dir });
			assert.equal(concludedDetail.nextProblemReady, true);

			const html = buildMobileHtml("/p/tok");
			assert.match(html, /id="reader-next-problem"/);
			assert.match(html, /id="reader-live-stream"/);
			assert.match(html, /\/events\?chatId=/);
			assert.match(html, /preloadActive:\s*true/);
			assert.match(html, /audio\.preload\s*=\s*opts\.preloadActive\s*\?\s*"auto"\s*:\s*"none"/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("streams live busy and session updates over Mobile Companion SSE /companion/events", async () => {
		const session = await createPhoneUploadSession({ enableTunnel: false });
		try {
			const missingIdRes = await fetch(`http://127.0.0.1:${session.port}/p/${session.token}/companion/events`);
			assert.equal(missingIdRes.status, 400);

			const ac = new AbortController();
			const sseRes = await fetch(
				`http://127.0.0.1:${session.port}/p/${session.token}/companion/events?chatId=chat-sse-test`,
				{ signal: ac.signal },
			);
			assert.equal(sseRes.status, 200);
			assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
			assert.equal(sseRes.headers.get("x-accel-buffering"), "no");

			const reader = sseRes.body!.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			const readUntil = async (needle: string): Promise<string> => {
				const deadline = Date.now() + 3000;
				while (!buffer.includes(needle)) {
					if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle}; got:\n${buffer}`);
					const { value, done } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
				}
				return buffer;
			};

			await readUntil("event: ready");
			emit("turn-started", { chatId: "chat-sse-test" });
			await readUntil("event: busy");
			assert.match(buffer, /"chatId":"chat-sse-test"/);

			ac.abort();
			await reader.cancel().catch(() => {});
		} finally {
			await closePhoneUploadSession();
		}
	});
});
