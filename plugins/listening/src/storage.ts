import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ListeningGradeResult } from "./grader.ts";

export interface ListeningSettings {
  libraryDirs: string[];
}

export interface ListeningAttemptRecord {
  timestamp: string;
  chatId: string;
  trackTitle: string;
  audioPath: string;
  mode: "dictation" | "gap-fill" | "comprehension";
  startSec: number;
  endSec: number;
  status: ListeningGradeResult["status"];
  accuracy: number | null;
  replayCount: number;
  playbackRate: number;
  usedHint: boolean;
  missedWords: string[];
  substitutedPairs: Array<{ expected: string; actual: string }>;
}

export interface WeakWordEntry {
  word: string;
  misses: number;
  lastHeardAs?: string;
  lastTrackTitle: string;
  lastSeenAt: string;
}

export interface ListeningProgress {
  totalAttempts: number;
  gradedAttempts: number;
  passedAttempts: number;
  averageAccuracy: number | null;
  weakWords: WeakWordEntry[];
  recentAttempts: ListeningAttemptRecord[];
}

const MAX_RECENT = 60;
const MAX_WEAK_WORDS = 80;

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    await rename(tmp, filePath);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export async function readListeningSettings(dataDirectory: string): Promise<ListeningSettings> {
  try {
    const raw = await readFile(path.join(dataDirectory, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<ListeningSettings>;
    const dirs = Array.isArray(parsed.libraryDirs)
      ? parsed.libraryDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map(d => path.resolve(d.trim()))
      : [];
    return { libraryDirs: [...new Set(dirs)] };
  } catch {
    return { libraryDirs: [] };
  }
}

export async function saveListeningSettings(dataDirectory: string, settings: ListeningSettings): Promise<ListeningSettings> {
  const unique = [...new Set(settings.libraryDirs.map(d => d.trim()).filter(Boolean).map(d => path.resolve(d)))];
  const next: ListeningSettings = { libraryDirs: unique };
  await atomicWriteJson(path.join(dataDirectory, "settings.json"), next);
  return next;
}

export async function rememberLibraryDir(dataDirectory: string, dirPath: string): Promise<void> {
  const current = await readListeningSettings(dataDirectory);
  const resolved = path.resolve(dirPath);
  if (current.libraryDirs.some(existing => existing.toLowerCase() === resolved.toLowerCase())) return;
  await saveListeningSettings(dataDirectory, { libraryDirs: [resolved, ...current.libraryDirs].slice(0, 10) });
}

function emptyProgress(): ListeningProgress {
  return {
    totalAttempts: 0,
    gradedAttempts: 0,
    passedAttempts: 0,
    averageAccuracy: null,
    weakWords: [],
    recentAttempts: [],
  };
}

export async function readListeningProgress(dataDirectory: string): Promise<ListeningProgress> {
  try {
    const raw = await readFile(path.join(dataDirectory, "progress.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<ListeningProgress>;
    return {
      totalAttempts: typeof parsed.totalAttempts === "number" ? parsed.totalAttempts : 0,
      gradedAttempts: typeof parsed.gradedAttempts === "number" ? parsed.gradedAttempts : 0,
      passedAttempts: typeof parsed.passedAttempts === "number" ? parsed.passedAttempts : 0,
      averageAccuracy: typeof parsed.averageAccuracy === "number" ? parsed.averageAccuracy : null,
      weakWords: Array.isArray(parsed.weakWords) ? parsed.weakWords : [],
      recentAttempts: Array.isArray(parsed.recentAttempts) ? parsed.recentAttempts : [],
    };
  } catch {
    return emptyProgress();
  }
}

export async function recordListeningAttempt(dataDirectory: string, record: ListeningAttemptRecord): Promise<ListeningProgress> {
  const current = await readListeningProgress(dataDirectory);
  const totalAttempts = current.totalAttempts + 1;
  const passedAttempts = current.passedAttempts + (record.status === "passed" ? 1 : 0);

  let gradedAttempts = current.gradedAttempts;
  let averageAccuracy = current.averageAccuracy;
  if (typeof record.accuracy === "number") {
    const priorSum = (averageAccuracy ?? 0) * gradedAttempts;
    gradedAttempts += 1;
    averageAccuracy = Math.round((priorSum + record.accuracy) / gradedAttempts);
  }

  const weakMap = new Map<string, WeakWordEntry>();
  for (const entry of current.weakWords) {
    weakMap.set(entry.word.toLowerCase(), { ...entry });
  }
  const bumpWeak = (expected: string, heardAs?: string) => {
    const key = expected.trim().toLowerCase();
    if (!key) return;
    const existing = weakMap.get(key);
    weakMap.set(key, {
      word: existing?.word ?? expected.trim(),
      misses: (existing?.misses ?? 0) + 1,
      ...(heardAs ? { lastHeardAs: heardAs.trim() } : existing?.lastHeardAs ? { lastHeardAs: existing.lastHeardAs } : {}),
      lastTrackTitle: record.trackTitle,
      lastSeenAt: record.timestamp,
    });
  };
  for (const w of record.missedWords) bumpWeak(w);
  for (const pair of record.substitutedPairs) bumpWeak(pair.expected, pair.actual);

  const weakWords = [...weakMap.values()]
    .sort((a, b) => b.misses - a.misses || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, MAX_WEAK_WORDS);

  const recentAttempts = [record, ...current.recentAttempts].slice(0, MAX_RECENT);
  const next: ListeningProgress = {
    totalAttempts,
    gradedAttempts,
    passedAttempts,
    averageAccuracy,
    weakWords,
    recentAttempts,
  };
  await atomicWriteJson(path.join(dataDirectory, "progress.json"), next);
  return next;
}
