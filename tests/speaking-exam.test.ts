import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	buildEnglish2SpeakingDeck,
	DEFAULT_SPEAKING_RUBRIC,
	ENGLISH_2_DECK_ID,
	formatSpeakingReportMarkdown,
	normalizeSpeakingGradeReport,
	parseSpeakingDeckFromText,
} from "../src/core/speaking-exam.ts";
import { buildSpeakingExamSteps } from "../components/speaking-exam-session.ts";
import { isAllowedBackupRelativePath } from "../src/server/backup.ts";
import {
	deleteSpeakingDeck,
	ensureBuiltinEnglish2Deck,
	listSpeakingDecks,
	readSpeakingDeck,
	recordSpeakingAttempt,
	saveSpeakingDeck,
} from "../src/server/speaking-decks.ts";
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
