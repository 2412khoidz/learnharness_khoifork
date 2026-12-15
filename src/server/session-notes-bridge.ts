import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

const VALID_SESSION_NOTE_ID_RE = /^[A-Za-z0-9_-]{1,250}$/;
const RESERVED_WIN_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isValidSessionNoteId(sessionId: string): boolean {
	return (
		typeof sessionId === "string" &&
		VALID_SESSION_NOTE_ID_RE.test(sessionId) &&
		!RESERVED_WIN_NAME_RE.test(sessionId)
	);
}

export function resolveSessionNotesDir(sessionNotesDir?: string, chatsDir?: string): string {
	if (sessionNotesDir) return path.resolve(/* turbopackIgnore: true */ sessionNotesDir);
	if (chatsDir) {
		return path.join(/* turbopackIgnore: true */ path.dirname(path.resolve(/* turbopackIgnore: true */ chatsDir)), "core-plugin-data", "session-notes");
	}
	return path.join(/* turbopackIgnore: true */ PATHS.data, "core-plugin-data", "session-notes");
}

function noteFilePath(chatId: string, sessionNotesDir?: string, chatsDir?: string): string | null {
	if (!isValidSessionNoteId(chatId)) return null;
	return path.join(/* turbopackIgnore: true */ resolveSessionNotesDir(sessionNotesDir, chatsDir), `${chatId}.md`);
}

export function readBridgedSessionNote(
	chatId: string,
	fallbackNotes?: string,
	options?: { sessionNotesDir?: string; chatsDir?: string },
): string {
	const filePath = noteFilePath(chatId, options?.sessionNotesDir, options?.chatsDir);
	if (filePath) {
		try {
			const stat = fs.lstatSync(/* turbopackIgnore: true */ filePath);
			if (stat.isFile()) {
				return fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8");
			}
		} catch {
			// Fall back to legacy record.notes when no .md file exists yet.
		}
	}
	return typeof fallbackNotes === "string" ? fallbackNotes : "";
}

export function writeBridgedSessionNote(
	chatId: string,
	text: string,
	options?: { sessionNotesDir?: string; chatsDir?: string },
): void {
	const filePath = noteFilePath(chatId, options?.sessionNotesDir, options?.chatsDir);
	if (!filePath) return;
	if (text.length > 0) {
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(filePath), { recursive: true });
		writeFileAtomicSync(filePath, text, { allowInPlaceFallback: true });
	} else {
		fs.rmSync(/* turbopackIgnore: true */ filePath, { force: true });
	}
}

export function seedSessionNoteFromLegacyChat(
	chat: Pick<ChatRecord, "id" | "kind" | "notes" | "oralExam">,
	options?: { sessionNotesDir?: string; chatsDir?: string },
): void {
	if (chat.oralExam) return;
	if (chat.kind !== undefined && chat.kind !== "teach" && chat.kind !== "practice") return;
	if (typeof chat.notes !== "string" || chat.notes.trim().length === 0) return;
	const filePath = noteFilePath(chat.id, options?.sessionNotesDir, options?.chatsDir);
	if (!filePath) return;
	try {
		if (fs.existsSync(/* turbopackIgnore: true */ filePath)) return;
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(filePath), { recursive: true });
		writeFileAtomicSync(filePath, chat.notes, { allowInPlaceFallback: true });
	} catch {
		// Non-fatal: reading or API polling must never fail on notes migration.
	}
}
