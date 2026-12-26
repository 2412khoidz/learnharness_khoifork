import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import {
	buildEnglish2SpeakingDeck,
	ENGLISH_2_DECK_ID,
	type SpeakingDeck,
	type SpeakingTestProgress,
} from "../core/speaking-exam.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

const DECK_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export function speakingDecksDir(dataDir = PATHS.data): string {
	return path.join(/* turbopackIgnore: true */ dataDir, "speaking-decks");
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
