import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import {
	buildEnglish2SpeakingDeck,
	ENGLISH_2_DECK_ID,
	type SpeakingCoachGuide,
	type SpeakingDeck,
	type SpeakingTestProgress,
} from "../core/speaking-exam.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

const DECK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export function speakingDecksDir(dataDir = PATHS.data): string {
	return path.join(/* turbopackIgnore: true */ dataDir, "speaking-decks");
}

export function speakingGuidesDir(dataDir = PATHS.data): string {
	return path.join(/* turbopackIgnore: true */ speakingDecksDir(dataDir), "guides");
}

function guideFilePath(deckId: string, testId: string, dataDir = PATHS.data): string {
	if (!DECK_ID_RE.test(deckId) || !DECK_ID_RE.test(testId)) throw new Error("Invalid speaking guide id");
	return path.join(/* turbopackIgnore: true */ speakingGuidesDir(dataDir), `${deckId}__${testId}.json`);
}

function deckFilePath(id: string, dataDir = PATHS.data): string {
	if (!DECK_ID_RE.test(id)) throw new Error("Invalid speaking deck id");
	return path.join(/* turbopackIgnore: true */ speakingDecksDir(dataDir), `${id}.json`);
}

function isValidDeck(value: unknown): value is SpeakingDeck {
	if (!value || typeof value !== "object") return false;
	const d = value as Partial<SpeakingDeck>;
	return (
		typeof d.id === "string" &&
		DECK_ID_RE.test(d.id) &&
		typeof d.title === "string" &&
		Array.isArray(d.tests) &&
		d.tests.length > 0 &&
		(d.language === "en" || d.language === "vi")
	);
}

export function readSpeakingDeck(id: string, dataDir = PATHS.data): SpeakingDeck | null {
	if (!DECK_ID_RE.test(id)) return null;
	const file = deckFilePath(id, dataDir);
	if (!fs.existsSync(file)) return null;
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (!isValidDeck(parsed)) return null;
		return { ...parsed, progress: parsed.progress && typeof parsed.progress === "object" ? parsed.progress : {} };
	} catch {
		return null;
	}
}

export function saveSpeakingDeck(deck: SpeakingDeck, dataDir = PATHS.data): SpeakingDeck {
	const dir = speakingDecksDir(dataDir);
	fs.mkdirSync(dir, { recursive: true });
	const now = new Date().toISOString();
	const next: SpeakingDeck = {
		...deck,
		id: DECK_ID_RE.test(deck.id) ? deck.id : `deck_${randomUUID().slice(0, 8)}`,
		progress: deck.progress && typeof deck.progress === "object" ? deck.progress : {},
		createdAt: deck.createdAt || now,
		updatedAt: now,
	};
	writeFileAtomicSync(deckFilePath(next.id, dataDir), JSON.stringify(next, null, 2));
	return next;
}

export function ensureBuiltinEnglish2Deck(dataDir = PATHS.data): SpeakingDeck {
	const existing = readSpeakingDeck(ENGLISH_2_DECK_ID, dataDir);
	if (existing) return existing;
	const now = new Date().toISOString();
	const template = buildEnglish2SpeakingDeck();
	return saveSpeakingDeck(
		{
			...template,
			progress: {},
			createdAt: now,
			updatedAt: now,
		},
		dataDir,
	);
}

export function listSpeakingDecks(dataDir = PATHS.data, autoSeed = true): SpeakingDeck[] {
	const dir = speakingDecksDir(dataDir);
	if (!fs.existsSync(dir)) {
		if (!autoSeed) return [];
		return [ensureBuiltinEnglish2Deck(dataDir)];
	}
	const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
	const decks: SpeakingDeck[] = [];
	for (const file of files) {
		const id = file.slice(0, -5);
		const deck = readSpeakingDeck(id, dataDir);
		if (deck) decks.push(deck);
	}
	if (!decks.length && autoSeed) {
		return [ensureBuiltinEnglish2Deck(dataDir)];
	}
	return decks.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

export function deleteSpeakingDeck(id: string, dataDir = PATHS.data): boolean {
	if (!DECK_ID_RE.test(id)) return false;
	const file = deckFilePath(id, dataDir);
	if (!fs.existsSync(file)) return false;
	fs.unlinkSync(file);
	return true;
}

export function recordSpeakingAttempt(
	deckId: string,
	testId: string,
	result: { total10: number; converted2?: number; chatId?: string },
	dataDir = PATHS.data,
): SpeakingDeck | null {
	const deck = readSpeakingDeck(deckId, dataDir);
	if (!deck) return null;
	if (!deck.tests.some((t) => t.id === testId)) return null;
	const prev: SpeakingTestProgress | undefined = deck.progress[testId];
	const nextEntry: SpeakingTestProgress = {
		attempts: (prev?.attempts ?? 0) + 1,
		bestTotal10: Math.max(prev?.bestTotal10 ?? 0, result.total10),
		lastTotal10: result.total10,
		...(result.converted2 !== undefined ? { lastConverted2: result.converted2 } : {}),
		...(result.chatId ? { lastChatId: result.chatId } : {}),
		lastAttemptAt: new Date().toISOString(),
	};
	return saveSpeakingDeck(
		{
			...deck,
			progress: { ...deck.progress, [testId]: nextEntry },
		},
		dataDir,
	);
}

export function readSpeakingCoachGuide(
	deckId: string,
	testId: string,
	dataDir = PATHS.data,
): SpeakingCoachGuide | null {
	if (!DECK_ID_RE.test(deckId) || !DECK_ID_RE.test(testId)) return null;
	const file = guideFilePath(deckId, testId, dataDir);
	if (!fs.existsSync(file)) return null;
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SpeakingCoachGuide>;
		if (!parsed || typeof parsed !== "object" || typeof parsed.testId !== "string" || !Array.isArray(parsed.part2Plans)) {
			return null;
		}
		return parsed as SpeakingCoachGuide;
	} catch {
		return null;
	}
}

export function saveSpeakingCoachGuide(
	deckId: string,
	testId: string,
	guide: SpeakingCoachGuide,
	dataDir = PATHS.data,
): SpeakingCoachGuide {
	const dir = speakingGuidesDir(dataDir);
	fs.mkdirSync(dir, { recursive: true });
	writeFileAtomicSync(guideFilePath(deckId, testId, dataDir), JSON.stringify(guide, null, 2));
	return guide;
}

interface FlashcardsDeckRow {
	id: string;
	name: string;
	sourceId?: string;
	newLimit: number;
	propositionIds: string[];
}

interface FlashcardsFileShape {
	version: number;
	revision: number;
	settings: Record<string, unknown>;
	decks: FlashcardsDeckRow[];
	propositions: Record<
		string,
		{
			id: string;
			origin?: string;
			name: string;
			statement: string;
			cues: Array<{ id: string; question: string; answer: string; latestRating: number | null }>;
			schedule: {
				due: number;
				stability: number;
				difficulty: number;
				elapsed_days: number;
				scheduled_days: number;
				reps: number;
				lapses: number;
				learning_steps: number;
				state: number;
				last_review: null;
			};
			firstReviewedAt: null;
			learningCueId: null;
			version: number;
		}
	>;
	reviews: unknown[];
	batches: unknown[];
	creationReceipts?: unknown[];
}

const DEFAULT_FLASHCARD_SETTINGS = {
	retention: 0.9,
	learningSteps: [1, 10],
	relearningSteps: [10],
	dayStart: 4,
	fuzz: false,
	chunkBudget: 4000,
	modelOverride: null,
	language: "auto",
};

/**
 * Save a Speaking Coach phrase or correction directly into ChronoHarness's real FSRS Flashcards store
 * (`<dataDir>/core-plugin-data/flashcards/flashcards.json`), deduplicating identical cards cleanly.
 */
export function saveSpeakingFlashcard(
	input: {
		deckName?: string;
		name: string;
		question: string;
		answer: string;
		statement?: string;
	},
	dataDir = PATHS.data,
): { created: boolean; deckName: string; propositionId: string } {
	const deckName = (input.deckName?.trim() || "Speaking Practice").slice(0, 120);
	const name = input.name.trim().slice(0, 160);
	const question = input.question.trim().slice(0, 600);
	const answer = input.answer.trim().slice(0, 800);
	const statement = (input.statement?.trim() || "").slice(0, 800);
	if (!name || !question || !answer) {
		throw new Error("Thiếu nội dung thẻ Flashcard.");
	}

	const dir = path.join(/* turbopackIgnore: true */ dataDir, "core-plugin-data", "flashcards");
	const file = path.join(/* turbopackIgnore: true */ dir, "flashcards.json");
	fs.mkdirSync(dir, { recursive: true });

	let state: FlashcardsFileShape;
	if (fs.existsSync(file)) {
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<FlashcardsFileShape>;
		if (raw.version !== 1 || !Array.isArray(raw.decks) || !raw.propositions || typeof raw.propositions !== "object") {
			throw new Error("Tệp Flashcards hiện tại không hợp lệ.");
		}
		state = {
			version: 1,
			revision: Number.isSafeInteger(raw.revision) ? (raw.revision as number) : 0,
			settings: raw.settings && typeof raw.settings === "object" ? raw.settings : { ...DEFAULT_FLASHCARD_SETTINGS },
			decks: raw.decks,
			propositions: raw.propositions,
			reviews: Array.isArray(raw.reviews) ? raw.reviews : [],
			batches: Array.isArray(raw.batches) ? raw.batches : [],
			...(Array.isArray(raw.creationReceipts) ? { creationReceipts: raw.creationReceipts } : {}),
		};
	} else {
		state = {
			version: 1,
			revision: 0,
			settings: { ...DEFAULT_FLASHCARD_SETTINGS },
			decks: [],
			propositions: {},
			reviews: [],
			batches: [],
		};
	}

	let deck = state.decks.find((d) => d.name.trim().toLowerCase() === deckName.toLowerCase());
	if (!deck) {
		deck = { id: randomUUID(), name: deckName, newLimit: 20, propositionIds: [] };
		state.decks.push(deck);
	}

	const normQ = question.toLowerCase();
	const normA = answer.toLowerCase();
	for (const pid of deck.propositionIds) {
		const existing = state.propositions[pid];
		if (existing?.cues?.some((c) => c.question.trim().toLowerCase() === normQ && c.answer.trim().toLowerCase() === normA)) {
			return { created: false, deckName: deck.name, propositionId: pid };
		}
	}

	const propositionId = `manual:${randomUUID()}`;
	const now = Date.now();
	state.propositions[propositionId] = {
		id: propositionId,
		origin: "manual",
		name,
		statement,
		cues: [{ id: randomUUID(), question, answer, latestRating: null }],
		schedule: {
			due: now,
			stability: 0,
			difficulty: 0,
			elapsed_days: 0,
			scheduled_days: 0,
			reps: 0,
			lapses: 0,
			learning_steps: 0,
			state: 0,
			last_review: null,
		},
		firstReviewedAt: null,
		learningCueId: null,
		version: 1,
	};
	deck.propositionIds.push(propositionId);
	state.revision += 1;

	writeFileAtomicSync(file, JSON.stringify(state), { allowInPlaceFallback: true });
	return { created: true, deckName: deck.name, propositionId };
}
