import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ImageContent } from "@earendil-works/pi-ai";
import { prepareSubmissionImages } from "./submission-images.ts";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { ModelRole } from "../../config.ts";
import { LEDGER_FILES, PATHS } from "../../config.ts";
import { extractionStatuses } from "../agent/subagents/extraction.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { SETTINGS_SECTIONS, type SettingsSectionName } from "./settings-body.ts";
import { getGraph } from "../core/graph.ts";
import { sanitizeUserSettings, type AgentSettings, type AppearanceSettings, type ModelsSettings, type UserSettings } from "../core/settings.ts";
import type { ChatSettings } from "../core/contracts/chat.ts";
import { isBuiltinThemeId } from "../core/themes.ts";
import { validateChatSettings, validateModelsSettings, clampChatLevel, clampModelsLevels } from "./model-catalog.ts";
import { themeStore } from "../store/themes.ts";
import { promptOverrides } from "../store/prompt-overrides.ts";
import { allSegmentPaths } from "../agent/prompt-segments.ts";
import { refreshWorkerRequestAdmission } from "../agent/worker-request-admission.ts";
import {
	addDaysToDate,
	archivePlannerPlan,
	applyHabitCheckIn,
	applyJournalEvaluationToConfig,
	applyLlmPlanOutput,
	buildCompactPlannerDigest,
	buildJournalAutoDraft,
	clipPreservingLatex,
	clipPlannerBlocksFromNow,
	computeHabitStrengthSummary,
	computeLocalPlannerPlan,
	computeSleepAnchorForDate,
	computePersonalizedMilestoneEstimate,
	DEFAULT_PLANNER_CONFIG,
	evaluatePlanVsActualLocal,
	formatClockMin,
	formatPlainMathPreview,
	INTENSITY_STUDY_BOUNDS,
	isValidDateString,
	journalClockPoints,
	localDateString,
	normalizeSubjectKey,
	parseClockMin,
	parseIcsWeeklyEvents,
	parseJournalTextLocal,
	parseLocalSyllabusOutline,
	parseSimpleWeeklyText,
	redactSensitiveJournalText,
	resolveActiveBlockStatus,
	sanitizeFormattedJournalText,
	sanitizePlannerConfig,
	studyBlocksForAudit,
	WEEKDAYS,
	type ActiveBlockStatus,
	type CoachChatAppliedChange,
	type CoachChatMessage,
	type CoachUndoSnapshot,
	type CoachSessionMetadata,
	type CoachGraphChange,
	type CognitiveLoad,
	type DailyStudyPlan,
	type DayOverride,
	type FixedWeeklyEvent,
	type ExamTimetableEntry,
	type CoachAttachment,
	type HabitCheckInPatch,
	type JournalActivityEntry,
	type JournalDraftItem,
	type LifestyleConfig,
	type LlmCoachPlanPayload,
	type MealSlot,
	type PeakFocusWindow,
	type PersonalizedWorkloadEstimate,
	type PlanComplianceReport,
	type PlannedBlock,
	type PlannerConfig,
	type PlannerEngineMode,
	type PlannerIntensity,
	type PlannerLearningProfile,
	type PlannerPersonalSignals,
	type PlannerSessionSummary,
	type PlannerSubjectSignal,
	type PresenceDaySummary,
	type StudyMilestone,
	type SubjectLearningMetrics,
	type SyllabusTopic,
} from "../core/planner.ts";
import {
	computeLearningCapacityReport,
	type LearningCapacityReport,
	type CapacityAiDiagnosis,
	type PracticeOutcomeSample,
	type QuizConfidenceSample,
	type SubjectRecallEvidence,
} from "../core/learning-capacity.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import type { PlanTree } from "../core/contracts/plan.ts";
import { parseFilePaths } from "../core/file-paths.ts";
import { computeGraphFsrsSummary, emptyGraphFsrsSummary, type GraphFsrsSummary } from "../core/fsrs-graph.ts";
import { collectRecallCandidates, type MistakeDraft, type MistakeRecord, type RecallScanResult, type RecallScanState } from "../core/mistakes.ts";
import type { RecallObservation, RecallVerdict } from "../core/recall-insights.ts";
import { projectRecallGroups, type RecallGroupSource } from "../core/recall-groups.ts";
import { readRecallGroups } from "./recall-groups-store.ts";
import { readRecallOverrides, recallFingerprint } from "./recall-overrides.ts";
import { birthSessionPartition } from "../core/session-clusters.ts";
import { resolveRoleSpec, resolveSettings } from "../core/settings-resolution.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { emit } from "../core/events.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { convertPdf } from "../agent/subagents/pdf-ops.ts";
import { joinPages } from "../agent/subagents/pdf-markdown.ts";
import { healToolRecord } from "../agent/tools/heal.ts";
import { invalidInputResult, toToolResult } from "../agent/tool-execute.ts";
import { createWebTools } from "../agent/tools/web.ts";
import { healEncodedArguments } from "../core/argument-heal.ts";
import { readMistakes } from "../store/mistakes.ts";
import { buildOutlineDigestIfNeeded, extractEpubText } from "./epub-import.ts";
import { providerKeyPresent } from "./keys.ts";
import { readExamPrepConfig, readExamPrepStatus, writeExamPrepConfig } from "./exam-prep.ts";
import { sanitizeExamPrepConfig, type ExamPrepConfig } from "../core/exam-prep.ts";
import { graphView } from "./graph.ts";
import { readFlashcardsSnapshot } from "./graph-fsrs.ts";
import { loadCoachAttachments, pruneUnreferencedCoachAttachments, readCoachAttachment } from "./coach-attachments.ts";
import { searchAvailable, searchProvider } from "./search.ts";
import { stores } from "./stores.ts";

/**
 * Server-side Planner orchestration:
 * - Atomic persistence in `<data>/planner.json`
 * - Compact personal context builder (Graph FSRS + Weak foundations + Mistakes + Chat metadata)
 * - Token-optimized 1-shot AI workflows (Coach Schedule, Multimodal TKB Parser, Exam Syllabus Researcher)
 */

export class PlannerAiUnavailable extends Error {}

export function defaultPlannerPath(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.data, "planner.json");
}

function writeFileAtomic(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, content, "utf8");
	fs.renameSync(tmp, filePath);
}

export function readPlannerConfig(filePath = defaultPlannerPath()): PlannerConfig {
	try {
		if (!fs.existsSync(/* turbopackIgnore: true */ filePath)) {
			return sanitizePlannerConfig(DEFAULT_PLANNER_CONFIG);
		}
		const parsed = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8")) as unknown;
		return sanitizePlannerConfig(parsed, DEFAULT_PLANNER_CONFIG);
	} catch {
		return sanitizePlannerConfig(DEFAULT_PLANNER_CONFIG);
	}
}

export function savePlannerConfig(config: PlannerConfig, filePath = defaultPlannerPath()): PlannerConfig {
	const sanitized = sanitizePlannerConfig(config);
	writeFileAtomic(filePath, JSON.stringify(sanitized, null, 2));
	if (path.resolve(/* turbopackIgnore: true */ filePath) === path.resolve(/* turbopackIgnore: true */ defaultPlannerPath())) {
		emit("planner-changed", {});
	}
	return sanitized;
}

export interface PlannerPatch {
	engineMode?: PlannerEngineMode;
	intensity?: PlannerIntensity;
	fixedEvents?: FixedWeeklyEvent[];
	examTimetable?: ExamTimetableEntry[];
	milestones?: StudyMilestone[];
	lifestyle?: PlannerConfig["lifestyle"];
	dayOverrides?: PlannerConfig["dayOverrides"];
	dismissedExamProfileIds?: string[];
	mutedSubjects?: string[];
	pinnedSubjects?: string[];
	dailyMaxSubjects?: number;
	realismFactor?: number;
}

export interface PlannerReadOptions {
	plannerFile?: string;
	examPrepFile?: string;
	flashcardsFile?: string;
	mistakesFile?: string;
	now?: number;
}

function resolveChatsFallback(chatsDir?: string, limit = 14): PlannerSessionSummary[] {
	try {
		if (!chatsDir) {
			return stores.chatStore.listChats().slice(0, limit).map((c) => ({
				id: c.id,
				title: c.title,
				kind: c.kind,
				updatedAt: c.updatedAt,
			}));
		}
		if (!fs.existsSync(/* turbopackIgnore: true */ chatsDir)) return [];
		const out: PlannerSessionSummary[] = [];
		for (const name of fs.readdirSync(/* turbopackIgnore: true */ chatsDir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const raw = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ chatsDir, name), "utf8")) as Record<string, unknown>;
				const id = typeof raw.id === "string" ? raw.id : name.replace(/\.json$/, "");
				const title = typeof raw.title === "string" ? raw.title : "Untitled";
				const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
				out.push({ id, title, updatedAt });
			} catch {
				// ignore malformed file
			}
		}
		return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
	} catch {
		return [];
	}
}

const ROLE_DISPLAY_NAMES: Partial<Record<ModelRole, string>> = {
	researcher: "Researcher",
	prober: "Prober",
	analyst: "Analyst",
	sideQuestion: "Coach / Side Q&A",
	visualMaker: "Vision / Diagram",
	pdfReader: "PDF Reader",
};

const SUBJECT_MATCH_NOISE = new Set([
	"day",
	"luyen",
	"tap",
	"bai",
	"on",
	"thi",
	"hoc",
	"mon",
	"cua",
	"va",
	"cho",
	"voi",
	"sinh",
	"vien",
	"olympic",
	"viet",
	"nam",
	"practice",
	"teach",
	"study",
	"nang",
	"cao",
	"co",
]);

function expandSubjectMatchAliases(norm: string): string {
	let out = norm;
	if (out.includes("tri tue nhan tao")) out += " ai";
	if (/\bai\b/.test(out)) out += " tri tue nhan tao";
	if (/\bdse\b/.test(out)) out += " lap trinh xu ly du lieu data science";
	if (out.includes("lap trinh xu ly du lieu")) out += " dse";
	if (/\bxstk\b/.test(out)) out += " xac suat thong ke";
	if (out.includes("xac suat thong ke")) out += " xstk";
	return out;
}

function tokenizeSubjectMatch(norm: string): string[] {
	const raw = expandSubjectMatchAliases(norm)
		.split(/\s+/)
		.filter((t) => t.length >= 2 && !SUBJECT_MATCH_NOISE.has(t));
	return [...new Set(raw)];
}

function extractFirstUserMessageText(chat: ChatRecord): string {
	const msgs = Array.isArray(chat.messages) ? (chat.messages as Array<Record<string, unknown>>) : [];
	for (const m of msgs) {
		if (m.role !== "user") continue;
		if (typeof m.content === "string") return m.content.slice(0, 500);
		if (Array.isArray(m.content)) {
			const parts = (m.content as Array<Record<string, unknown>>)
				.filter((b) => b.type === "text" && typeof b.text === "string")
				.map((b) => String(b.text));
			if (parts.length > 0) return parts.join(" ").slice(0, 500);
		}
		break;
	}
	return "";
}

/** Recall must not assign an ambiguous session to whichever subject happens to be first. */
export function matchRecallSubject(title: string, knownSubjects: readonly string[], contextText: string): string | undefined {
	const distinct = [...new Map(knownSubjects.filter(Boolean).map((subject) => [normalizeSubjectKey(subject), subject])).values()];
	const normalizedTitle = normalizeSubjectKey(title);
	const exact = distinct.filter((subject) => normalizeSubjectKey(subject) === normalizedTitle);
	if (exact.length === 1) return exact[0];
	const contained = distinct.filter((subject) => { const normalized = normalizeSubjectKey(subject); return normalized.length >= 4 && normalizedTitle.includes(normalized); });
	if (contained.length === 1) return contained[0];
	const possible = distinct.filter((subject) => Boolean(matchKnownSubject(title, [subject], contextText)));
	return possible.length === 1 ? possible[0] : undefined;
}

function matchKnownSubject(
	title: string,
	knownSubjects: readonly string[],
	contextText = "",
): string | undefined {
	const normTitle = normalizeSubjectKey(title);
	const normCtx = normalizeSubjectKey(contextText);
	if (!normTitle && !normCtx) return undefined;

	const expandedTitle = expandSubjectMatchAliases(normTitle);
	const expandedCombined = expandSubjectMatchAliases(`${normTitle} ${normCtx}`.trim());
	const combinedTokens = new Set(tokenizeSubjectMatch(`${normTitle} ${normCtx}`.trim()));

	let best: string | undefined;
	let bestScore = 0;

	for (const sub of knownSubjects) {
		const nk = normalizeSubjectKey(sub);
		if (nk.length < 2) continue;
		const expandedSub = expandSubjectMatchAliases(nk);

		if (normTitle && (normTitle.includes(nk) || nk.includes(normTitle))) {
			const sc = 200 + nk.length;
			if (sc > bestScore) {
				best = sub;
				bestScore = sc;
			}
			continue;
		}
		if (expandedTitle && (expandedTitle.includes(nk) || expandedSub.includes(normTitle))) {
			const sc = 160 + nk.length;
			if (sc > bestScore) {
				best = sub;
				bestScore = sc;
			}
			continue;
		}
		if (normCtx && expandedCombined.includes(nk)) {
			const sc = 140 + nk.length;
			if (sc > bestScore) {
				best = sub;
				bestScore = sc;
			}
			continue;
		}

		const subTokens = tokenizeSubjectMatch(nk);
		if (subTokens.length === 0) continue;
		let matchedTokens = 0;
		for (const tok of subTokens) {
			if (combinedTokens.has(tok)) matchedTokens++;
		}
		const coverage = matchedTokens / subTokens.length;
		const meetsThreshold =
			(subTokens.length === 1 && matchedTokens === 1) ||
			(matchedTokens >= 2 && coverage >= 0.55);
		if (meetsThreshold) {
			const sc = 60 + matchedTokens * 15 + Math.round(coverage * 20);
			if (sc > bestScore) {
				best = sub;
				bestScore = sc;
			}
		}
	}
	return best;
}

function resolveProblemDurationMin(
	concludeTs: number | null,
	lastProblemTs: number | null,
	firstAttemptAfterProblemTs: number | null,
): number | null {
	if (concludeTs === null || lastProblemTs === null || concludeTs <= lastProblemTs) return null;
	const directDeltaMs = concludeTs - lastProblemTs;
	if (directDeltaMs <= 180 * 60_000) {
		const mins = Math.round(Math.min(directDeltaMs, 90 * 60_000) / 60_000);
		return mins >= 2 ? mins : null;
	}
	if (firstAttemptAfterProblemTs !== null && concludeTs > firstAttemptAfterProblemTs) {
		const activeDeltaMs = concludeTs - firstAttemptAfterProblemTs;
		if (activeDeltaMs <= 180 * 60_000) {
			const mins = Math.round(Math.min(activeDeltaMs, 90 * 60_000) / 60_000);
			return mins >= 2 ? mins : null;
		}
	}
	return null;
}

function computeActiveSessionStudyMinutes(chat: ChatRecord): {
	activeMin: number;
	solvedCount: number;
	hintsCount: number;
	unsolvedCount: number;
	problemDurationsMin: number[];
} {
	const msgs = Array.isArray(chat.messages) ? chat.messages : [];
	let activeMs = 0;
	let prevTs: number | null = null;
	let lastProblemTs: number | null = null;
	let firstAttemptTs: number | null = null;
	let solvedCount = 0;
	let hintsCount = 0;
	let unsolvedCount = 0;
	const problemDurationsMin: number[] = [];

	for (const m of msgs as Array<Record<string, unknown>>) {
		const ts = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : null;
		if (ts !== null && prevTs !== null) {
			const delta = ts - prevTs;
			if (delta > 0) activeMs += Math.min(delta, 25 * 60_000);
		}
		if (ts !== null) prevTs = ts;
		if (m.role === "user" && lastProblemTs !== null && firstAttemptTs === null && ts !== null && ts > lastProblemTs) {
			firstAttemptTs = ts;
		}

		const blocks = Array.isArray(m.content) ? m.content : [];
		for (const blk of blocks as Array<Record<string, unknown>>) {
			if (blk.type !== "toolCall") continue;
			const name = typeof blk.name === "string" ? blk.name : "";
			const args = (blk.arguments && typeof blk.arguments === "object" ? blk.arguments : {}) as Record<string, unknown>;
			if (name === "problem") {
				if (ts !== null) {
					lastProblemTs = ts;
					firstAttemptTs = null;
				}
			} else if (name === "conclude") {
				const outcome = typeof args.outcome === "string" ? args.outcome : "";
				if (outcome === "solved") solvedCount++;
				else if (outcome === "solvedWithHints") hintsCount++;
				else if (outcome === "movedOn" || outcome === "surrendered") unsolvedCount++;
				const durMin = resolveProblemDurationMin(ts, lastProblemTs, firstAttemptTs);
				if (durMin !== null) problemDurationsMin.push(durMin);
				lastProblemTs = null;
				firstAttemptTs = null;
			}
		}
	}

	const turnCount = Array.isArray(chat.turns) ? chat.turns.length : msgs.length;
	const fallbackMin = Math.min(120, Math.max(5, turnCount * 4));
	const activeMin = activeMs > 0 ? Math.max(5, Math.round(activeMs / 60_000)) : fallbackMin;
	return { activeMin, solvedCount, hintsCount, unsolvedCount, problemDurationsMin };
}

function buildPlannerLearningProfile(opts: {
	config: PlannerConfig;
	subjectSignals: readonly PlannerSubjectSignal[];
	flashcards: ReturnType<typeof readFlashcardsSnapshot> | null;
	propIdToSubject: Map<string, string>;
	sessions: readonly PlannerSessionSummary[];
	chatsDir?: string;
}): PlannerLearningProfile {
	const { config, subjectSignals, flashcards, propIdToSubject, sessions, chatsDir } = opts;
	const buckets = new Map<string, {
		subject: string;
		clusterId?: string;
		fsrsReviews: number;
		fsrsPasses: number;
		fsrsLapses: number;
		diffSum: number;
		stabSum: number;
		trackedNodes: number;
		practiceSessions: number;
		teachSessions: number;
		solvedCount: number;
		hintsCount: number;
		unsolvedCount: number;
		problemMins: number[];
		sessionMins: number[];
		loggedMinutes: number;
	}>();

	const ensureBucket = (subject: string, clusterId?: string) => {
		const key = normalizeSubjectKey(subject);
		let b = buckets.get(key);
		if (!b) {
			b = {
				subject,
				...(clusterId ? { clusterId } : {}),
				fsrsReviews: 0,
				fsrsPasses: 0,
				fsrsLapses: 0,
				diffSum: 0,
				stabSum: 0,
				trackedNodes: 0,
				practiceSessions: 0,
				teachSessions: 0,
				solvedCount: 0,
				hintsCount: 0,
				unsolvedCount: 0,
				problemMins: [],
				sessionMins: [],
				loggedMinutes: 0,
			};
			buckets.set(key, b);
		}
		return b;
	};

	for (const sig of subjectSignals) ensureBucket(sig.label, sig.clusterId);
	for (const ms of config.milestones) ensureBucket(ms.subject);

	let totalFsrsReviews = 0;
	let totalFsrsPasses = 0;
	const rawReviews = Array.isArray(flashcards?.reviews) ? flashcards!.reviews : [];
	for (const r of rawReviews as Array<Record<string, unknown>>) {
		const rating = Number(r.rating);
		if (!Number.isFinite(rating) || rating < 1 || rating > 4) continue;
		totalFsrsReviews++;
		if (rating >= 3) totalFsrsPasses++;
		const propId = typeof r.propositionId === "string" ? r.propositionId : "";
		const subj = propId ? propIdToSubject.get(propId) : undefined;
		if (subj) {
			const b = ensureBucket(subj);
			b.fsrsReviews++;
			if (rating >= 3) b.fsrsPasses++;
			if (rating === 1) b.fsrsLapses++;
		}
	}

	if (flashcards?.propositions) {
		for (const [propId, entry] of Object.entries(flashcards.propositions)) {
			const sched = entry?.schedule;
			if (!sched || !sched.reps) continue;
			const subj = propIdToSubject.get(propId);
			if (!subj) continue;
			const b = ensureBucket(subj);
			b.trackedNodes++;
			if (typeof sched.difficulty === "number") b.diffSum += sched.difficulty;
			if (typeof sched.stability === "number") b.stabSum += sched.stability;
		}
	}

	let totalPracticeSessions = 0;
	let totalTeachSessions = 0;
	let totalSolved = 0;
	let totalProblemsConcluded = 0;
	const allProblemMins: number[] = [];
	const allTeachMins: number[] = [];

	const knownBucketSubjects = [...buckets.values()].map((b) => b.subject);
	for (const s of sessions) {
		const chat = readChatSafe(s.id, chatsDir);
		if (!chat) continue;
		const stats = computeActiveSessionStudyMinutes(chat);
		const isPractice = (chat.kind ?? s.kind) === "practice" || stats.solvedCount + stats.hintsCount + stats.unsolvedCount > 0;
		if (isPractice) totalPracticeSessions++;
		else {
			totalTeachSessions++;
			allTeachMins.push(stats.activeMin);
		}
		totalSolved += stats.solvedCount;
		totalProblemsConcluded += stats.solvedCount + stats.hintsCount + stats.unsolvedCount;
		allProblemMins.push(...stats.problemDurationsMin);

		const matchedSubj = matchKnownSubject(
			chat.title || s.title,
			knownBucketSubjects,
			extractFirstUserMessageText(chat),
		);
		if (matchedSubj) {
			const b = ensureBucket(matchedSubj);
			if (isPractice) b.practiceSessions++;
			else b.teachSessions++;
			b.solvedCount += stats.solvedCount;
			b.hintsCount += stats.hintsCount;
			b.unsolvedCount += stats.unsolvedCount;
			b.problemMins.push(...stats.problemDurationsMin);
			b.sessionMins.push(stats.activeMin);
		}
	}

	let loggedStudyDays = 0;
	const dailyHoursList: number[] = [];
	for (const log of Object.values(config.logs)) {
		const loggedSum = Object.values(log.loggedStudyMinBySubject).reduce((a, b) => a + b, 0);
		const journalStudy = (log.actualEntries ?? [])
			.filter((e) => e.category === "study")
			.reduce((a, b) => a + b.minutes, 0);
		const dayMin = Math.max(loggedSum, journalStudy);
		if (dayMin >= 15) {
			loggedStudyDays++;
			dailyHoursList.push(dayMin / 60);
		}
		for (const [subj, mins] of Object.entries(log.loggedStudyMinBySubject)) {
			const b = ensureBucket(subj);
			b.loggedMinutes += mins;
		}
	}

	const sufficientData =
		(totalFsrsReviews >= 8 || totalProblemsConcluded >= 8) &&
		(totalPracticeSessions + totalTeachSessions >= 2 || loggedStudyDays >= 2);
	const sufficiencyReason = sufficientData
		? `Calibrated from ${totalFsrsReviews} FSRS reviews · ${totalProblemsConcluded} concluded problems · ${totalPracticeSessions + totalTeachSessions} sessions`
		: `Baseline only: need ≥8 FSRS reviews or ≥8 concluded Practice problems and ≥2 sessions/days (currently ${totalFsrsReviews} FSRS, ${totalProblemsConcluded} problems, ${totalPracticeSessions + totalTeachSessions} sessions)`;

	const bySubject: Record<string, SubjectLearningMetrics> = {};
	for (const b of buckets.values()) {
		const retentionRatePct = b.fsrsReviews > 0 ? Math.round((b.fsrsPasses / b.fsrsReviews) * 100) : null;
		const lapseRatePct = b.fsrsReviews > 0 ? Math.round((b.fsrsLapses / b.fsrsReviews) * 100) : null;
		const avgDifficulty = b.trackedNodes > 0 ? Math.round((b.diffSum / b.trackedNodes) * 10) / 10 : null;
		const avgStabilityDays = b.trackedNodes > 0 ? Math.round((b.stabSum / b.trackedNodes) * 10) / 10 : null;
		const totalProb = b.solvedCount + b.hintsCount + b.unsolvedCount;
		const practiceSolveRatePct = totalProb > 0 ? Math.round((b.solvedCount / totalProb) * 100) : null;
		const avgMinutesPerProblem =
			b.problemMins.length > 0
				? Math.round(b.problemMins.reduce((a, v) => a + v, 0) / b.problemMins.length)
				: null;
		const avgMinutesPerSession =
			b.sessionMins.length > 0
				? Math.round(b.sessionMins.reduce((a, v) => a + v, 0) / b.sessionMins.length)
				: null;

		let paceFactor = 1.0;
		const subjectEvidence = b.fsrsReviews + totalProb * 2;
		if (b.fsrsReviews >= 4 || totalProb >= 2) {
			const confScale = sufficientData ? 1 : Math.min(1, subjectEvidence / 8);
			const diffAdjust = avgDifficulty !== null ? (avgDifficulty - 5.2) * 0.045 : 0;
			const solveAdjust = practiceSolveRatePct !== null ? (72 - practiceSolveRatePct) * 0.004 : 0;
			const lapseAdjust = lapseRatePct !== null ? Math.max(0, lapseRatePct - 15) * 0.004 : 0;
			const rawPace = 1 + (diffAdjust + solveAdjust + lapseAdjust) * confScale;
			paceFactor = Math.min(1.65, Math.max(0.75, Math.round(rawPace * 100) / 100));
		}

		bySubject[b.subject] = {
			subject: b.subject,
			...(b.clusterId ? { clusterId: b.clusterId } : {}),
			fsrsReviews: b.fsrsReviews,
			fsrsTrackedNodes: b.trackedNodes,
			retentionRatePct,
			lapseRatePct,
			avgDifficulty,
			avgStabilityDays,
			practiceSessions: b.practiceSessions,
			practiceSolvedCount: b.solvedCount,
			practiceHintsCount: b.hintsCount,
			practiceUnsolvedCount: b.unsolvedCount,
			practiceSolveRatePct,
			avgMinutesPerProblem,
			avgMinutesPerSession,
			teachSessions: b.teachSessions,
			loggedPlannerMinutes: b.loggedMinutes,
			paceFactor,
		};
	}

	const overallRetentionPct = totalFsrsReviews > 0 ? Math.round((totalFsrsPasses / totalFsrsReviews) * 100) : null;
	const overallSolveRatePct = totalProblemsConcluded > 0 ? Math.round((totalSolved / totalProblemsConcluded) * 100) : null;
	const avgMinutesPerProblem =
		allProblemMins.length > 0 ? Math.round(allProblemMins.reduce((a, v) => a + v, 0) / allProblemMins.length) : null;
	const avgMinutesPerTopic =
		allTeachMins.length > 0 ? Math.round(allTeachMins.reduce((a, v) => a + v, 0) / allTeachMins.length) : null;
	const sustainableDailyHours =
		dailyHoursList.length >= 2
			? Math.round((dailyHoursList.reduce((a, v) => a + v, 0) / dailyHoursList.length) * 10) / 10
			: null;

	return {
		sufficientData,
		sufficiencyReason,
		totalFsrsReviews,
		totalPracticeSessions,
		totalTeachSessions,
		loggedStudyDays,
		overallRetentionPct,
		overallSolveRatePct,
		avgMinutesPerProblem,
		avgMinutesPerTopic,
		sustainableDailyHours,
		realismFactor: config.realismFactor ?? 1.0,
		bySubject,
	};
}

function collectSessionWorkItemsForSubject(
	matchingSessions: readonly PlannerSessionSummary[],
	chatsDir?: string,
): {
	attachedFiles: string[];
	activePlanTopics: string[];
	pendingProblems: string[];
	sessionNotesPreview?: string;
} {
	const filesSet = new Set<string>();
	const planTopics: string[] = [];
	const pendingProblems: string[] = [];
	const notesList: string[] = [];

	const addFileMatches = (raw: string) => {
		for (const fp of parseFilePaths(raw)) {
			if (fp.kind !== "path") continue;
			const base = path.basename(fp.path || "").trim();
			if (base && base.length <= 70) filesSet.add(base);
		}
		const docMatches = raw.match(/[\wÀ-ỹ.\- ()]+\.(?:pdf|epub|md|txt|csv|docx?|tex)/gi) ?? [];
		for (const dm of docMatches) {
			const clean = path.basename(dm.trim()).slice(0, 70);
			if (clean) filesSet.add(clean);
		}
	};

	const walkPlanTree = (tree: PlanTree | undefined) => {
		if (!tree?.nodes || !Array.isArray(tree.nodes)) return;
		for (const node of tree.nodes) {
			const label = (node.title || "").trim();
			if (label && !planTopics.includes(label) && planTopics.length < 5) {
				planTopics.push(clipPreservingLatex(label, 90));
			}
		}
	};

	for (const s of matchingSessions.slice(0, 3)) {
		addFileMatches(s.title);
		const chat = readChatSafe(s.id, chatsDir);
		if (!chat) continue;
		if (chat.notes?.trim()) {
			addFileMatches(chat.notes);
			if (notesList.length < 2) notesList.push(clipPreservingLatex(chat.notes, 110));
		}
		walkPlanTree(chat.tree);

		const msgs = Array.isArray(chat.messages) ? chat.messages : [];
		const problemStems = new Map<string, string>();
		const concludedClean = new Set<string>();
		let lastProblemStem = "";
		let lastConcludedOutcome = "";

		for (const m of msgs as Array<Record<string, unknown>>) {
			if (m.role === "user") {
				if (typeof m.content === "string") addFileMatches(m.content);
				else if (Array.isArray(m.content)) {
					for (const b of m.content as Array<{ type?: string; text?: string }>) {
						if (b.type === "text" && b.text) addFileMatches(b.text);
					}
				}
			}
			const blocks = Array.isArray(m.content) ? m.content : [];
			for (const blk of blocks as Array<Record<string, unknown>>) {
				if (blk.type !== "toolCall") continue;
				const name = typeof blk.name === "string" ? blk.name : "";
				const id = typeof blk.id === "string" ? blk.id : "";
				const args = (blk.arguments && typeof blk.arguments === "object" ? blk.arguments : {}) as Record<string, unknown>;
				if (name === "problem") {
					const rawStmt = typeof args.statement === "string" ? args.statement : typeof args.title === "string" ? args.title : "";
					const cleanStmt = clipPreservingLatex(rawStmt.split(/\r?\n/)[0] ?? rawStmt, 95);
					if (cleanStmt) {
						if (id) problemStems.set(id, cleanStmt);
						lastProblemStem = cleanStmt;
						lastConcludedOutcome = "";
					}
				} else if (name === "conclude") {
					const out = typeof args.outcome === "string" ? args.outcome : "";
					lastConcludedOutcome = out;
					if (out === "solved" && id) concludedClean.add(id);
				}
			}
		}
		if (lastProblemStem && lastConcludedOutcome !== "solved" && pendingProblems.length < 3) {
			pendingProblems.push(lastProblemStem);
		} else {
			for (const [id, stmt] of problemStems) {
				if (!concludedClean.has(id) && pendingProblems.length < 3 && !pendingProblems.includes(stmt)) {
					pendingProblems.push(stmt);
				}
			}
		}
	}

	return {
		attachedFiles: [...filesSet].slice(0, 4),
		activePlanTopics: planTopics,
		pendingProblems,
		...(notesList.length > 0 ? { sessionNotesPreview: notesList.join(" | ").slice(0, 160) } : {}),
	};
}

function readPresenceDaySummary(date: string, dataDir = PATHS.data): PresenceDaySummary | undefined {
	try {
		const filePath = path.join(/* turbopackIgnore: true */ dataDir, "presence-log.json");
		if (!fs.existsSync(/* turbopackIgnore: true */ filePath)) return undefined;
		const parsed = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8")) as { days?: Record<string, unknown> };
		const rawDay = parsed?.days?.[date];
		if (!rawDay || typeof rawDay !== "object" || Array.isArray(rawDay)) return undefined;
		const rec = rawDay as Record<string, unknown>;
		const firstMin = typeof rec.firstActiveAt === "string" ? parseClockMin(rec.firstActiveAt) : null;
		const lastMin = typeof rec.lastActiveAt === "string" ? parseClockMin(rec.lastActiveAt) : null;
		const awayIntervals: PresenceDaySummary["awayIntervals"] = [];
		if (Array.isArray(rec.awayIntervals)) {
			for (const item of rec.awayIntervals) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const aw = item as Record<string, unknown>;
				const sMin = typeof aw.startTime === "string" ? parseClockMin(aw.startTime) : null;
				const eMin = typeof aw.endTime === "string" ? parseClockMin(aw.endTime) : null;
				const reason = aw.reason === "sleep" || aw.reason === "lock" || aw.reason === "idle" ? aw.reason : null;
				if (sMin !== null && eMin !== null && eMin > sMin && reason) {
					awayIntervals.push({
						startTime: formatClockMin(sMin),
						endTime: formatClockMin(eMin),
						reason,
					});
				}
			}
		}
		if (firstMin === null && lastMin === null && awayIntervals.length === 0) return undefined;
		return {
			date,
			...(firstMin !== null ? { firstActiveAt: formatClockMin(firstMin) } : {}),
			...(lastMin !== null ? { lastActiveAt: formatClockMin(lastMin) } : {}),
			awayIntervals,
		};
	} catch {
		return undefined;
	}
}

function collectTodaySessionActivity(
	sessions: readonly PlannerSessionSummary[],
	date: string,
	chatsDir: string | undefined,
	isolatedNoChats: boolean,
	matchers: ReadonlyArray<{ subject: string; needles: string[] }>,
): Array<{ title: string; subject?: string; timestamps: number[] }> {
	if (isolatedNoChats) return [];
	const prevDate = addDaysToDate(date, -1);
	const out: Array<{ title: string; subject?: string; timestamps: number[] }> = [];
	for (const s of sessions) {
		if (!s.updatedAt || s.updatedAt.slice(0, 10) < prevDate) continue;
		const chat = readChatSafe(s.id, chatsDir);
		if (!chat || !Array.isArray(chat.messages)) continue;
		const timestamps: number[] = [];
		for (const m of chat.messages as Array<Record<string, unknown>>) {
			const ts = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : null;
			if (ts !== null && localDateString(ts) === date) timestamps.push(ts);
		}
		if (timestamps.length === 0) continue;
		const chatTitle = chat.title || s.title;
		const titleLower = chatTitle.toLowerCase();
		const hit = matchers.find((m) =>
			m.needles.some((needle) => needle.length >= 2 && (titleLower.includes(needle) || needle.includes(titleLower))),
		);
		out.push({
			title: chatTitle,
			...(hit ? { subject: hit.subject } : {}),
			timestamps,
		});
	}
	return out;
}

function collectTodayFsrsReviewTimestamps(
	flashcards: ReturnType<typeof readFlashcardsSnapshot>,
	date: string,
): number[] {
	if (!flashcards) return [];
	const seen = new Set<number>();
	const addIfDate = (ts: unknown) => {
		if (typeof ts !== "number" || !Number.isFinite(ts)) return;
		if (localDateString(ts) === date) seen.add(ts);
	};
	if (Array.isArray(flashcards.reviews)) {
		for (const raw of flashcards.reviews) {
			if (!raw || typeof raw !== "object") continue;
			const r = raw as Record<string, unknown>;
			addIfDate(r.reviewedAt ?? r.ts ?? r.timestamp);
		}
	}
	if (flashcards.propositions && typeof flashcards.propositions === "object") {
		for (const prop of Object.values(flashcards.propositions)) {
			addIfDate(prop.schedule?.last_review);
			if (Array.isArray(prop.cues)) {
				for (const cue of prop.cues) {
					if (!cue || typeof cue !== "object") continue;
					addIfDate((cue as Record<string, unknown>).lastReviewedAt);
				}
			}
		}
	}
	return [...seen].sort((a, b) => a - b);
}

export function buildPlannerPersonalSignals(
	config: PlannerConfig,
	opts?: PlannerReadOptions & { chatsDir?: string; date?: string },
): PlannerPersonalSignals {
	const now = opts?.now ?? Date.now();
	const date = isValidDateString(opts?.date) ? opts!.date : localDateString(now);

	const examPrep = opts?.examPrepFile || opts?.flashcardsFile || opts?.mistakesFile
		? readExamPrepStatus({
			examPrepFile: opts?.examPrepFile,
			flashcardsFile: opts?.flashcardsFile,
			mistakesFile: opts?.mistakesFile,
			now,
		})
		: readExamPrepStatus({ now });

	const allSessions = resolveChatsFallback(opts?.chatsDir, Number.MAX_SAFE_INTEGER);
	const sessions = allSessions.slice(0, 14);

	// Per-cluster detailed graph + FSRS metrics (compact metadata only)
	const subjectSignals: PlannerSubjectSignal[] = [];
	const propIdToSubject = new Map<string, string>();
	let loadedFlashcards: ReturnType<typeof readFlashcardsSnapshot> | null = null;
	try {
		const isolatedTestMode = Boolean(opts?.plannerFile && !opts.flashcardsFile);
		const graph = isolatedTestMode ? { propositions: [], chains: [], clusters: [], sessions: {} } : graphView();
		const flashcards = isolatedTestMode ? null : readFlashcardsSnapshot(opts?.flashcardsFile);
		loadedFlashcards = flashcards;

		if (graph.propositions.length > 0 && examPrep.availableScopes.length > 0) {
			const nodesById = new Map(graph.propositions.map((n) => [n.id, n]));
			const clusterLookup = new Map((graph.clusters ?? []).map((c) => [c.id, c]));
			const birthLookup = new Map(birthSessionPartition(graph.propositions).map((c) => [c.id, c.members]));

			for (const scope of examPrep.availableScopes) {
				const explicitCluster = clusterLookup.get(scope.id);
				const memberIds = explicitCluster?.members ?? birthLookup.get(scope.id) ?? [];
				for (const nid of memberIds) {
					if (!propIdToSubject.has(nid)) propIdToSubject.set(nid, scope.label);
				}
				const memberNodes = memberIds
					.map((id) => nodesById.get(id))
					.filter((n): n is NonNullable<typeof n> => Boolean(n));
				if (memberNodes.length === 0) continue;

				const memberSet = new Set(memberNodes.map((n) => n.id));
				const memberChains = graph.chains.filter((c) => memberSet.has(c.conclusion));
				const fsrs = flashcards
					? computeGraphFsrsSummary({ nodes: memberNodes, chains: memberChains }, flashcards, now)
					: emptyGraphFsrsSummary();

				const dueSampleNames: string[] = [];
				const weakSampleNames: string[] = [];
				const untrackedSampleNames: string[] = [];
				for (const n of memberNodes) {
					const info = fsrs.nodes[n.id];
					if (!info) continue;
					if (info.due && dueSampleNames.length < 4) dueSampleNames.push(n.name);
					if ((info.isFoundation && info.memoryBand !== "untracked" && info.retrievability !== null && info.retrievability < 0.7) && weakSampleNames.length < 4) {
						weakSampleNames.push(n.name);
					}
					if (info.state === "untracked" && untrackedSampleNames.length < 5) {
						untrackedSampleNames.push(n.name);
					}
				}

				const needle = scope.label.toLowerCase();
				const matchingSessions = sessions.filter((s) => s.title.toLowerCase().includes(needle) || needle.includes(s.title.toLowerCase()));
				const sessionItems = isolatedTestMode && !opts?.chatsDir
					? { attachedFiles: [], activePlanTopics: [], pendingProblems: [] }
					: collectSessionWorkItemsForSubject(matchingSessions, opts?.chatsDir);

				subjectSignals.push({
					clusterId: scope.id,
					label: scope.label,
					nodeCount: scope.nodeCount,
					trackedCount: scope.trackedCount,
					dueCount: scope.dueCount,
					weakCount: fsrs.counts.weakFoundations,
					untrackedCount: fsrs.counts.untrackedFoundations,
					readinessPct: scope.readinessPct,
					dueSampleNames,
					weakSampleNames,
					...(untrackedSampleNames.length > 0 ? { untrackedSampleNames } : {}),
					...(sessionItems.attachedFiles.length > 0 ? { attachedFiles: sessionItems.attachedFiles } : {}),
					...(sessionItems.activePlanTopics.length > 0 ? { activePlanTopics: sessionItems.activePlanTopics } : {}),
					...(sessionItems.pendingProblems.length > 0 ? { pendingProblems: sessionItems.pendingProblems } : {}),
					...(sessionItems.sessionNotesPreview ? { sessionNotesPreview: sessionItems.sessionNotesPreview } : {}),
					recentChatTitles: matchingSessions.slice(0, 3).map((s) => s.title),
					lastStudiedAt: matchingSessions[0]?.updatedAt ?? null,
				});
			}
		} else {
			for (const scope of examPrep.availableScopes) {
				subjectSignals.push({
					clusterId: scope.id,
					label: scope.label,
					nodeCount: scope.nodeCount,
					trackedCount: scope.trackedCount,
					dueCount: scope.dueCount,
					weakCount: 0,
					untrackedCount: Math.max(0, scope.nodeCount - scope.trackedCount),
					readinessPct: scope.readinessPct,
					dueSampleNames: [],
					weakSampleNames: [],
					recentChatTitles: [],
					lastStudiedAt: null,
				});
			}
		}
	} catch {
		// Never fail planner read if graph isn't initialized
	}

	const recentLogs = Object.values(config.logs)
		.sort((a, b) => b.date.localeCompare(a.date))
		.slice(0, 7);
	const energyVals = recentLogs.map((l) => l.energyScore).filter((e): e is 1 | 2 | 3 | 4 | 5 => typeof e === "number");
	const avgEnergy = energyVals.length > 0
		? Math.round((energyVals.reduce((a, b) => a + b, 0) / energyVals.length) * 10) / 10
		: null;
	const latestBedtime = recentLogs.find((l) => l.actualBedtime)?.actualBedtime ?? null;
	const avgStudyMin = recentLogs.length > 0
		? Math.round(
			recentLogs.reduce(
				(acc, l) => acc + Object.values(l.loggedStudyMinBySubject).reduce((s, v) => s + v, 0),
				0,
			) / recentLogs.length,
		)
		: 0;

	// ActivityWatch-inspired passive session tracking: credit active chats updated today to matching subjects
	const autoTrackedStudyMinBySubject: Record<string, number> = {};
	const matchers: Array<{ subject: string; needles: string[] }> = [];
	const seenSubj = new Set<string>();
	for (const m of config.milestones) {
		const key = m.subject.toLowerCase();
		if (seenSubj.has(key)) continue;
		seenSubj.add(key);
		matchers.push({ subject: m.subject, needles: [key, m.title.toLowerCase()].filter(Boolean) });
	}
	for (const sig of subjectSignals) {
		const key = sig.label.toLowerCase();
		if (seenSubj.has(key)) continue;
		seenSubj.add(key);
		matchers.push({ subject: sig.label, needles: [key] });
	}
	for (const s of sessions) {
		if (!s.updatedAt || s.updatedAt.slice(0, 10) !== date) continue;
		const titleLower = s.title.toLowerCase();
		const hit = matchers.find((m) =>
			m.needles.some((needle) => needle.length >= 2 && (titleLower.includes(needle) || needle.includes(titleLower))),
		);
		if (hit) {
			autoTrackedStudyMinBySubject[hit.subject] = (autoTrackedStudyMinBySubject[hit.subject] ?? 0) + 25;
		}
	}

	const cleanedMistakeHints = examPrep.mistakeHints
		? {
			...examPrep.mistakeHints,
			recentRules: examPrep.mistakeHints.recentRules.map((r) => clipPreservingLatex(r, 200)).filter(Boolean),
		}
		: undefined;

	const isolatedNoChats = Boolean(opts?.plannerFile && !opts.chatsDir);
	const learningProfile = buildPlannerLearningProfile({
		config,
		subjectSignals,
		flashcards: loadedFlashcards,
		propIdToSubject,
		sessions: isolatedNoChats ? [] : allSessions,
		chatsDir: opts?.chatsDir,
	});

	const presenceDataDir = opts?.plannerFile ? path.dirname(opts.plannerFile) : PATHS.data;
	const presenceSummary = readPresenceDaySummary(date, presenceDataDir);
	const sessionActivity = collectTodaySessionActivity(allSessions, date, opts?.chatsDir, isolatedNoChats, matchers);
	const fsrsReviewTimestamps = collectTodayFsrsReviewTimestamps(loadedFlashcards, date);
	const autoDraftItems = buildJournalAutoDraft({
		date,
		now,
		plan: config.plans[date],
		log: config.logs[date],
		fixedEvents: config.fixedEvents,
		examTimetable: config.examTimetable,
		sessionActivity,
		fsrsReviewTimestamps,
		presence: presenceSummary,
	});

	return {
		date,
		examPrep,
		subjectSignals,
		...(cleanedMistakeHints ? { mistakeHints: cleanedMistakeHints } : {}),
		recentSessions: sessions,
		autoTrackedStudyMinBySubject,
		...(autoDraftItems.length > 0 ? { autoDraftItems } : {}),
		...(presenceSummary ? { presenceSummary } : {}),
		learningProfile,
		habitTrend: {
			loggedDays: recentLogs.length,
			avgEnergy,
			latestBedtime,
			avgStudyMin,
		},
	};
}

export interface PlannerSnapshotResponse {
	config: PlannerConfig;
	plan: DailyStudyPlan;
	activeStatus: ActiveBlockStatus;
	signals: PlannerPersonalSignals;
	/** Set when saving an exam actually shortened or split planned study. */
	examAdjustmentNotice?: string;
	aiAvailability: {
		coach: { available: boolean; modelLabel: string | null };
		vision: { available: boolean; modelLabel: string | null };
		research: { available: boolean; modelLabel: string | null; webSearch: boolean };
		availableRoles: Array<{ role: ModelRole; label: string; modelLabel: string }>;
	};
}

interface ResolvedPlannerEngine {
	role: ModelRole;
	modelLabel: string;
	engine: PiEngine;
}

export function resolvePlannerEngine(
	kind: "coach" | "vision" | "research",
	preferredRole?: ModelRole,
): ResolvedPlannerEngine | null {
	const settings = stores.settingsStore.readSettings();
	const defaultOrder: ModelRole[] =
		kind === "vision"
			? ["visualMaker", "pdfReader", "prober", "researcher", "analyst"]
			: kind === "research"
				? ["researcher", "prober", "analyst"]
				: ["prober", "sideQuestion", "researcher", "analyst"];
	const roleOrder: ModelRole[] = preferredRole ? [preferredRole, ...defaultOrder.filter((r) => r !== preferredRole)] : defaultOrder;

	for (const role of roleOrder) {
		const spec = resolveRoleSpec(role, settings);
		if (!spec) continue;
		if (!providerKeyPresent(spec.provider)) continue;
		const engine = piEngineForSpec(spec, true);
		return {
			role,
			modelLabel: `${spec.provider}:${spec.id}`,
			engine,
		};
	}
	return null;
}

export function listAvailablePlannerRoles(): Array<{ role: ModelRole; label: string; modelLabel: string }> {
	const settings = stores.settingsStore.readSettings();
	const roles: ModelRole[] = ["researcher", "prober", "analyst", "sideQuestion", "visualMaker", "pdfReader"];
	const out: Array<{ role: ModelRole; label: string; modelLabel: string }> = [];
	for (const role of roles) {
		const spec = resolveRoleSpec(role, settings);
		if (!spec || !providerKeyPresent(spec.provider)) continue;
		out.push({
			role,
			label: ROLE_DISPLAY_NAMES[role] ?? role,
			modelLabel: `${spec.provider}:${spec.id}`,
		});
	}
	return out;
}

export function getPlannerAiAvailability() {
	const coach = resolvePlannerEngine("coach");
	const vision = resolvePlannerEngine("vision");
	const research = resolvePlannerEngine("research");
	return {
		coach: { available: Boolean(coach), modelLabel: coach?.modelLabel ?? null },
		vision: { available: Boolean(vision), modelLabel: vision?.modelLabel ?? null },
		research: {
			available: Boolean(research),
			modelLabel: research?.modelLabel ?? null,
			webSearch: searchAvailable(),
		},
		availableRoles: listAvailablePlannerRoles(),
	};
}

function syncExamPrepProfilesIntoConfig(
	config: PlannerConfig,
	signals: PlannerPersonalSignals,
	date: string,
): { config: PlannerConfig; changed: boolean } {
	const exams = signals.examPrep.config.exams ?? [];
	const activeExamIds = new Set(exams.map((ex) => ex.id));
	const dismissedList = (config.dismissedExamProfileIds ?? []).filter((id) => activeExamIds.has(id));
	const dismissed = new Set(dismissedList);
	let changed = dismissedList.length !== (config.dismissedExamProfileIds ?? []).length;

	const milestones = config.milestones
		.filter((m) => !m.examProfileId || activeExamIds.has(m.examProfileId))
		.map((m) => ({
			...m,
			clusterIds: [...m.clusterIds],
			syllabusTopics: m.syllabusTopics.map((t) => ({ ...t })),
		}));
	if (milestones.length !== config.milestones.length) {
		changed = true;
	}

	for (const ex of exams) {
		if (dismissed.has(ex.id)) continue;
		const scopeLabels = signals.examPrep.availableScopes
			.filter((s) => ex.clusterIds.includes(s.id))
			.map((s) => s.label);
		const joinedScopes = scopeLabels.join(" + ");
		const syncedSubject = (
			scopeLabels.length === 0
				? ex.title
				: joinedScopes.length <= 80
					? joinedScopes
					: `${scopeLabels[0]} +${scopeLabels.length - 1}`
		).slice(0, 80);
		const dueDate = ex.date && isValidDateString(ex.date) ? ex.date : addDaysToDate(date, 21);
		const existing = milestones.find((m) => m.examProfileId === ex.id || m.id === `ep_${ex.id}`);
		if (!existing) {
			milestones.push({
				id: `ep_${ex.id}`,
				kind: /olympic|olp|contest|competition|hsg/i.test(ex.title) ? "competition" : "exam",
				title: ex.title,
				subject: syncedSubject,
				dueDate,
				priority: ex.pace === "crash-course" ? 3 : 2,
				cognitiveLoad: "heavy",
				clusterIds: [...ex.clusterIds],
				estimatedHours: ex.pace === "thorough" ? 24 : ex.pace === "efficient" ? 16 : 10,
				completedHours: 0,
				syllabusTopics: [],
				notes: "",
				sourceSummary: "Synced from Exam Prep profile",
				examProfileId: ex.id,
			});
			changed = true;
		} else {
			if (existing.title !== ex.title) {
				existing.title = ex.title;
				changed = true;
			}
			if (ex.date && isValidDateString(ex.date) && existing.dueDate !== ex.date) {
				existing.dueDate = ex.date;
				changed = true;
			}
			const clustersChanged =
				existing.clusterIds.length !== ex.clusterIds.length ||
				existing.clusterIds.some((id, idx) => id !== ex.clusterIds[idx]);
			if (clustersChanged) {
				existing.clusterIds = [...ex.clusterIds];
				changed = true;
			}
			const isAutoSynced = existing.id === `ep_${ex.id}` || existing.sourceSummary === "Synced from Exam Prep profile";
			if (scopeLabels.length > 0 && (clustersChanged || isAutoSynced) && existing.subject !== syncedSubject) {
				existing.subject = syncedSubject;
				changed = true;
			}
			if (!existing.examProfileId) {
				existing.examProfileId = ex.id;
				changed = true;
			}
		}
	}

	if (!changed) return { config, changed: false };
	return {
		config: sanitizePlannerConfig({ ...config, milestones, dismissedExamProfileIds: dismissedList }),
		changed: true,
	};
}

function isPreservedTodayPlan(plan: DailyStudyPlan | undefined, config: PlannerConfig, date: string): boolean {
	return Boolean(
		plan &&
			(plan.engineUsed === "llm" ||
				plan.modelUsed ||
				plan.isCustomEdited ||
				config.dayOverrides?.[date]?.customBlocks !== undefined),
	);
}

function clearCustomBlocksForDate(cfg: PlannerConfig, date: string): PlannerConfig {
	const ov = cfg.dayOverrides?.[date];
	if (!ov || ov.customBlocks === undefined) return cfg;
	const { customBlocks: _dropped, ...rest } = ov;
	const hasRemainingFields = Object.keys(rest).some((k) => k !== "date" && rest[k as keyof typeof rest] !== undefined);
	const nextOverrides = { ...(cfg.dayOverrides ?? {}) };
	if (hasRemainingFields) {
		nextOverrides[date] = rest as DayOverride;
	} else {
		delete nextOverrides[date];
	}
	return { ...cfg, dayOverrides: nextOverrides };
}

export function readPlannerSnapshot(opts?: PlannerReadOptions & { chatsDir?: string; date?: string }): PlannerSnapshotResponse {
	const now = opts?.now ?? Date.now();
	const date = isValidDateString(opts?.date) ? opts!.date : localDateString(now);
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	let config = readPlannerConfig(filePath);
	const signals = buildPlannerPersonalSignals(config, { ...opts, date, now });
	const synced = syncExamPrepProfilesIntoConfig(config, signals, date);
	if (synced.changed) {
		config = synced.config;
	}

	// Preserve existing AI/Coach-tailored plan across background Exam Prep metadata syncs;
	// only auto-rebuild when no plan exists or an unsaved local baseline was affected by Exam Prep sync.
	const existingPlan = config.plans[date];
	let plan = synced.changed && !isPreservedTodayPlan(existingPlan, config, date) ? undefined : existingPlan;
	if (!plan) {
		config = archivePlannerPlan(config, date, now);
		plan = computeLocalPlannerPlan(config, signals, now);
		config = savePlannerConfig(
			{
				...config,
				plans: { ...config.plans, [date]: plan },
			},
			filePath,
		);
	} else {
		if (!plan.habitStrength) {
			plan = {
				...plan,
				habitStrength: computeHabitStrengthSummary(config, date),
			};
			config = {
				...config,
				plans: { ...config.plans, [date]: plan },
			};
		}
		if (synced.changed) {
			config = savePlannerConfig(config, filePath);
		}
	}

	return {
		config,
		plan,
		activeStatus: resolveActiveBlockStatus(plan, config.logs[date], now),
		signals,
		aiAvailability: getPlannerAiAvailability(),
	};
}

export function syncExamPrepToPlanner(opts?: PlannerReadOptions & { chatsDir?: string; date?: string }): PlannerSnapshotResponse {
	const snap = readPlannerSnapshot(opts);
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	if (path.resolve(/* turbopackIgnore: true */ filePath) === path.resolve(/* turbopackIgnore: true */ defaultPlannerPath())) {
		emit("planner-changed", {});
	}
	return snap;
}

/** Update only saved days whose actual exam commitments changed. Do not
 * discard an AI-tailored plan or its checklist just to add an unrelated exam. */
function reconcileExamPlans(
	config: PlannerConfig,
	previous: readonly ExamTimetableEntry[],
	now: number,
): { plans: PlannerConfig["plans"]; notice?: string; changedDates: Set<string> } {
	const today = localDateString(now);
	const dates = new Set([...previous, ...config.examTimetable].flatMap((exam) => exam.date && exam.date >= today ? [exam.date] : []));
	const complete = (entries: readonly ExamTimetableEntry[], date: string) => entries
		.filter((exam) => exam.date === date && exam.startTime && exam.endTime)
		.map((exam) => ({ id: exam.id, title: exam.title, startTime: exam.startTime!, endTime: exam.endTime! }))
		.sort((a, b) => a.id.localeCompare(b.id));
	const changedDates = new Set([...dates].filter((date) => JSON.stringify(complete(previous, date)) !== JSON.stringify(complete(config.examTimetable, date))));
	const plans = { ...config.plans };
	const adjustedDates: string[] = [];
	for (const date of changedDates) {
		const plan = plans[date];
		if (!plan) continue;
		const exams = complete(config.examTimetable, date).map((exam) => ({ ...exam, startMin: parseClockMin(exam.startTime)!, endMin: parseClockMin(exam.endTime)! }));
		const clock = new Date(now);
		const cutoff = date === today ? clock.getHours() * 60 + clock.getMinutes() : 0;
		const completed = new Set(config.logs[date]?.completedBlockIds ?? []);
		const lostBySubject = new Map<string, number>();
		let adjusted = false;
		const blocks = plan.blocks.filter((block) => !block.id.startsWith("blk_exam_")).flatMap((block) => {
			if (block.type !== "study" || completed.has(block.id) || block.endMin <= cutoff) return [block];
			let pieces = [{ startMin: block.startMin, endMin: block.endMin }];
			for (const exam of exams) pieces = pieces.flatMap((piece) => {
				const examStart = Math.max(exam.startMin, cutoff);
				if (exam.endMin <= examStart || exam.endMin <= piece.startMin || examStart >= piece.endMin) return [piece];
				return [
					...(piece.startMin < examStart ? [{ startMin: piece.startMin, endMin: examStart }] : []),
					...(exam.endMin < piece.endMin ? [{ startMin: exam.endMin, endMin: piece.endMin }] : []),
				];
			});
			const remaining = pieces.reduce((sum, piece) => sum + piece.endMin - piece.startMin, 0);
			if (remaining < block.durationMin) {
				adjusted = true;
				if (block.subject) lostBySubject.set(normalizeSubjectKey(block.subject), (lostBySubject.get(normalizeSubjectKey(block.subject)) ?? 0) + block.durationMin - remaining);
			}
			return pieces.map((piece, index) => ({ ...block, id: index ? `${block.id}_after_exam_${index}` : block.id, ...piece, startTime: formatClockMin(piece.startMin), endTime: formatClockMin(piece.endMin), durationMin: piece.endMin - piece.startMin }));
		});
		for (const exam of exams) blocks.push({ id: `blk_exam_${exam.id}`, date, startTime: exam.startTime, endTime: exam.endTime, startMin: exam.startMin, endMin: exam.endMin, durationMin: exam.endMin - exam.startMin, type: "fixed", title: exam.title, reason: "Exam" });
		blocks.sort((a, b) => a.startMin - b.startMin);
		const quotas = plan.quotas.map((quota) => ({ ...quota, targetMin: Math.max(0, quota.targetMin - (lostBySubject.get(normalizeSubjectKey(quota.subject)) ?? 0)) }));
		const plannedStudyHours = Math.round(blocks.filter((block) => block.type === "study").reduce((sum, block) => sum + block.durationMin, 0) / 6) / 10;
		plans[date] = {
			...plan, blocks, quotas, plannedStudyHours,
			...(adjusted ? { minDailyStudyHours: Math.min(plan.minDailyStudyHours, plannedStudyHours) } : {}),
			...(adjusted ? { coachSummary: "Một số phiên học được rút ngắn do trùng giờ thi; xem lịch thực tế bên dưới." } : {}),
			...(plan.weeklyForecast ? { weeklyForecast: plan.weeklyForecast.map((day) => day.date !== date ? day : { ...day, plannedHours: plannedStudyHours, ...(day.subjects ? { subjects: day.subjects.map((subject) => ({ ...subject, plannedMinutes: Math.max(0, subject.plannedMinutes - (lostBySubject.get(normalizeSubjectKey(subject.subject)) ?? 0)) })) } : {}) }) } : {}),
		};
		if (adjusted) adjustedDates.push(date);
	}
	return { plans, changedDates, ...(adjustedDates.length ? { notice: `Đã cắt phần phiên học trùng giờ thi vào ${adjustedDates.join(", ")}; các phần còn lại được giữ nguyên.` } : {}) };
}

export function patchPlannerConfig(
	patch: PlannerPatch,
	opts?: PlannerReadOptions & { chatsDir?: string },
): PlannerSnapshotResponse {
	const now = opts?.now ?? Date.now();
	const date = localDateString(now);
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	const current = readPlannerConfig(filePath);

	let dismissedExamProfileIds = current.dismissedExamProfileIds ?? [];
	if (patch.dismissedExamProfileIds !== undefined) {
		dismissedExamProfileIds = patch.dismissedExamProfileIds;
	} else if (patch.milestones !== undefined) {
		const nextExamIds = new Set(patch.milestones.map((m) => m.examProfileId).filter((id): id is string => Boolean(id)));
		const dropped = current.milestones
			.map((m) => m.examProfileId)
			.filter((id): id is string => Boolean(id))
			.filter((id) => !nextExamIds.has(id));
		if (dropped.length > 0) {
			dismissedExamProfileIds = [...new Set([...dismissedExamProfileIds, ...dropped])];
		}
	}

	const next: PlannerConfig = sanitizePlannerConfig({
		...current,
		...(patch.engineMode !== undefined ? { engineMode: patch.engineMode } : {}),
		...(patch.intensity !== undefined ? { intensity: patch.intensity } : {}),
		...(patch.fixedEvents !== undefined ? { fixedEvents: patch.fixedEvents } : {}),
		...(patch.examTimetable !== undefined ? { examTimetable: patch.examTimetable } : {}),
		...(patch.milestones !== undefined ? { milestones: patch.milestones } : {}),
		...(patch.lifestyle !== undefined ? { lifestyle: patch.lifestyle } : {}),
		...(patch.dayOverrides !== undefined ? { dayOverrides: patch.dayOverrides } : {}),
		...(patch.mutedSubjects !== undefined ? { mutedSubjects: patch.mutedSubjects } : {}),
		...(patch.pinnedSubjects !== undefined ? { pinnedSubjects: patch.pinnedSubjects } : {}),
		...(patch.dailyMaxSubjects !== undefined ? { dailyMaxSubjects: patch.dailyMaxSubjects } : {}),
		...(patch.realismFactor !== undefined ? { realismFactor: patch.realismFactor } : {}),
		dismissedExamProfileIds,
		updatedAt: new Date(now).toISOString(),
	});

	const signals = buildPlannerPersonalSignals(next, { ...opts, date, now });
	const synced = syncExamPrepProfilesIntoConfig(next, signals, date);
	const resolvedNext = synced.config;
	const examChanges = patch.examTimetable !== undefined ? reconcileExamPlans(resolvedNext, current.examTimetable, now) : undefined;
	if (examChanges) resolvedNext.plans = examChanges.plans;

	const directSchedulePatch =
		patch.intensity !== undefined ||
		patch.fixedEvents !== undefined ||
		patch.lifestyle !== undefined ||
		patch.dayOverrides !== undefined ||
		patch.mutedSubjects !== undefined ||
		patch.dailyMaxSubjects !== undefined;
	const metadataSchedulePatch =
		patch.milestones !== undefined ||
		patch.pinnedSubjects !== undefined ||
		patch.realismFactor !== undefined ||
		synced.changed;
	const existingTodayPlan = resolvedNext.plans[date];
	const preserveExistingPlan = isPreservedTodayPlan(existingTodayPlan, resolvedNext, date) && !directSchedulePatch;

	if (!existingTodayPlan || directSchedulePatch || (metadataSchedulePatch && !preserveExistingPlan)) {
		resolvedNext.planHistory = archivePlannerPlan(resolvedNext, date, now).planHistory;
		const useFromNow = Boolean(
			patch.dayOverrides !== undefined &&
			(current.plans[date]?.engineUsed === "llm" || current.plans[date]?.modelUsed),
		);
		const freshLocal = computeLocalPlannerPlan(resolvedNext, signals, now, useFromNow ? { fromNow: true } : undefined);
		resolvedNext.plans = { ...resolvedNext.plans, [date]: freshLocal };
	}

	const saved = savePlannerConfig(resolvedNext, filePath);
	const activePlan = saved.plans[date]!;
	return {
		config: saved,
		plan: activePlan,
		...(examChanges?.notice ? { examAdjustmentNotice: examChanges.notice } : {}),
		activeStatus: resolveActiveBlockStatus(activePlan, saved.logs[date], now),
		signals,
		aiAvailability: getPlannerAiAvailability(),
	};
}

export function checkInPlannerHabit(
	patch: HabitCheckInPatch,
	opts?: PlannerReadOptions & { chatsDir?: string },
): PlannerSnapshotResponse {
	const now = opts?.now ?? Date.now();
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	const current = readPlannerConfig(filePath);
	const updated = applyHabitCheckIn(current, patch, now);
	const saved = savePlannerConfig(updated, filePath);
	return readPlannerSnapshot({ ...opts, date: isValidDateString(patch.snapshotDate) ? patch.snapshotDate : patch.date ?? localDateString(now), now });
}

// ─── Shared Single-Submit Runner (supports optional vision images + extra tools) ───

async function runPlannerSubmit<T>(opts: {
	role: ModelRole;
	engine: PiEngine;
	systemPrompt: string;
	promptText: string;
	images?: ImageContent[];
	toolName: string;
	toolDescription: string;
	parameters: ReturnType<typeof Type.Object>;
	extraTools?: Record<string, AgentTool<any>>;
	maxTurns?: number;
	signal?: AbortSignal;
	validate?: (value: T) => string | null;
	fill: (raw: unknown) => T;
}): Promise<T> {
	let submitted: T | undefined;
	const tools: AgentTool<any, any>[] = [
		...(opts.extraTools ? Object.values(healToolRecord(opts.extraTools)) : []),
		{
			name: opts.toolName,
			label: opts.toolName,
			description: opts.toolDescription,
			parameters: opts.parameters,
			prepareArguments: (args) => healEncodedArguments(args, opts.parameters) as never,
			execute: async (_toolCallId, input) => {
				const value = opts.fill(input);
				const problem = opts.validate?.(value) ?? null;
				if (problem) return invalidInputResult(opts.toolName, [problem]);
				submitted = value;
				return toToolResult(submitted);
			},
		},
	];

	const messages: AgentMessage[] | undefined = opts.images && opts.images.length > 0
		? [
			{
				role: "user",
				content: [{ type: "text", text: opts.promptText }, ...opts.images],
				timestamp: Date.now(),
			},
		]
		: undefined;

	await runSubagent(tools, {
		role: opts.role,
		engine: opts.engine,
		systemPrompt: opts.systemPrompt,
		...(messages ? { messages } : { prompt: opts.promptText }),
		maxTurns: opts.maxTurns ?? 4,
		abortSignal: opts.signal,
		shouldStop: (_msg, toolResults) => toolResults.some((r) => r.toolName === opts.toolName && !r.isError),
	});

	if (!submitted) throw new Error("Model completed without submitting structured output.");
	return submitted;
}

/** Current, saved facts for a replan. A free-form draft remains text: do not infer
 * invented timestamps for lines without explicit times. Clock values are local. */
function buildReplanContext(config: PlannerConfig, plan: DailyStudyPlan, date: string, now: number) {
	const log = config.logs[date];
	const isToday = date === localDateString(now);
	const clock = new Date(now);
	const currentMinute = clock.getHours() * 60 + clock.getMinutes();
	const sleep = computeSleepAnchorForDate(config.lifestyle.sleep, config.logs, date, config.intensity, config.dayOverrides?.[date]);
	return {
		date,
		isToday,
		currentLocalTime: isToday ? formatClockMin(currentMinute) : null,
		recommendedBedtime: plan.recommendedBedtime,
		remainingMinutesUntilBedtime: isToday ? Math.max(0, sleep.tonightBedMin - currentMinute) : null,
		energyScore: log?.energyScore ?? null,
		energyScale: "1-5",
		actualWakeTime: log?.actualWakeTime ?? null,
		sleepQuality: log?.sleepQuality ?? null,
		journalText: log?.journalText ?? null,
		actualEntries: log?.actualEntries ?? [],
		habitCounts: log?.habitCounts ?? [],
		loggedStudyMinBySubject: log?.loggedStudyMinBySubject ?? {},
		completedBlockIds: log?.completedBlockIds ?? [],
		earlierPlanStudyBlocks: studyBlocksForAudit(config, date, plan).filter((block) => !plan.blocks.some((current) => current.id === block.id && current.startMin === block.startMin && current.endMin === block.endMin)).map((block) => ({ id: block.id, startTime: block.startTime, endTime: block.endTime, title: block.title, subject: block.subject, completed: log?.completedBlockIds.includes(block.id) ?? false })),
		previousPlanVersions: config.planHistory?.[date]?.length ?? 0,
		mealsOk: log?.mealsOk ?? null,
		hobbyDone: log?.hobbyDone ?? null,
		note: log?.note ?? null,
		upcomingFixedBlocks: plan.blocks.filter((b) => b.type === "fixed" || b.type === "meal" || b.type === "sleep")
			.map((b) => ({ startTime: b.startTime, endTime: b.endTime, type: b.type, title: b.title })),
	};
}

/** Keep supportive prose but remove sentences that cite times absent from the
 * applied schedule. The actual list below is the source of truth. */
function groundedScheduleAdvice(advice: string, blocks: PlannedBlock[]): string {
	const allowedTimes = new Set(blocks.flatMap((block) => [block.startTime, block.endTime]));
	return advice.split(/(?<=[.!?])\s+|\n+/).filter((sentence) => {
		const mentioned = sentence.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
		return mentioned.every((time) => allowedTimes.has(formatClockMin(parseClockMin(time)!)));
	}).join(" ").trim();
}

function actualScheduleText(blocks: PlannedBlock[]): string {
	return blocks.length
		? `Lịch thực tế đã áp dụng: ${blocks.map((b) => `${b.startTime}–${b.endTime} ${b.title}`).join("; ")}.`
		: "Hiện không có khung nào được xếp trong thời gian còn lại.";
}

// ─── 1. AI Smart Planner Coach (Token-Optimized Digest) ──────────────────────

const llmPlanSchema = Type.Object({
	coachSummary: Type.String({ description: "2-3 concise sentences of actionable coaching & sleep/subject balance rationale." }),
	minDailyStudyHours: Type.Number({ description: "Recommended minimum study hours today." }),
	quotas: Type.Array(
		Type.Object({
			subject: Type.String(),
			targetMin: Type.Number(),
			checklist: Type.Array(Type.String()),
		}),
	),
	blocks: Type.Array(
		Type.Object({
			startTime: Type.String({ description: "HH:MM 24h" }),
			endTime: Type.String({ description: "HH:MM 24h" }),
			type: Type.Union([Type.Literal("study"), Type.Literal("hobby"), Type.Literal("break")]),
			subject: Type.Optional(Type.String()),
			title: Type.String(),
			cognitiveLoad: Type.Optional(Type.Union([Type.Literal("heavy"), Type.Literal("medium"), Type.Literal("light")])),
			reason: Type.Optional(Type.String()),
			actionTopic: Type.Optional(Type.String()),
		}),
	),
});

export async function generatePlannerSchedule(opts: {
	mode?: PlannerEngineMode;
	preferredRole?: ModelRole;
	date?: string;
	focusNote?: string;
	plannerFile?: string;
	examPrepFile?: string;
	flashcardsFile?: string;
	mistakesFile?: string;
	now?: number;
	engineOverride?: PiEngine;
	signal?: AbortSignal;
}): Promise<{ snapshot: PlannerSnapshotResponse; warning?: string }> {
	const now = opts.now ?? Date.now();
	const date = isValidDateString(opts.date) ? opts.date : localDateString(now);
	const filePath = opts.plannerFile ?? defaultPlannerPath();
	let config = clearCustomBlocksForDate(readPlannerConfig(filePath), date);
	const signals = buildPlannerPersonalSignals(config, { ...opts, date, now });
	const effectiveMode = opts.mode ?? config.engineMode;
	const baseline = computeLocalPlannerPlan(config, signals, now, { fromNow: effectiveMode === "llm" });
	if (effectiveMode === "local") {
		const latest = clearCustomBlocksForDate(readPlannerConfig(filePath), date);
		config = savePlannerConfig(
			{
				...archivePlannerPlan(latest, date, now),
				engineMode: opts.mode ? "local" : latest.engineMode,
				plans: { ...latest.plans, [date]: baseline },
				updatedAt: new Date(now).toISOString(),
			},
			filePath,
		);
		return {
			snapshot: {
				config,
				plan: baseline,
				activeStatus: resolveActiveBlockStatus(baseline, config.logs[date], now),
				signals,
				aiAvailability: getPlannerAiAvailability(),
			},
		};
	}

	const resolved = opts.engineOverride
		? { role: "prober" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts.preferredRole);

	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured for AI Coach (open Settings -> Models).");
	}

	const rawDigest = buildCompactPlannerDigest(config, signals, baseline);
	const capacity = readPlannerLearningCapacityServer({ ...opts, date, now }).report;
	const replanContext = buildReplanContext(config, baseline, date, now);
	const digest = {
		...rawDigest,
		intensityEnvelope: {
			...(rawDigest.intensityEnvelope as Record<string, unknown>),
			minStudyHours: 0,
			strictRule: "The minimum is 0 when replanning: fit study to the remaining available time and current energy. Do not force a daily quota.",
		},
		replanContext,
		personalLearningProfile: signals.learningProfile ?? null,
		calibratedLearningCapacity: {
			compositeScore: capacity.compositeScore,
			tierLabel: capacity.tierLabel,
			confidenceLevel: capacity.confidenceLevel,
			recommendedPaceFactor: capacity.recommendedPaceFactor,
			recommendedRealismFactor: capacity.recommendedRealismFactor,
			sustainableDailyHours: capacity.recommendedDailyHours,
			subjectBreakdown: capacitySubjectsForAi(capacity).slice(0, 8),
		},
		recentSessions: signals.recentSessions.slice(0, 8),
	};
	const systemPrompt = `You are a hyper-specific, disciplined, empathetic Student Study & Wellness Coach inside ChronoHarness.
Analyze the compact daily student digest and call submit_daily_plan ONCE.

STRICT RULES:
1. Intensity Envelope (NON-NEGOTIABLE): Read \`intensityEnvelope\` ({ mode, minStudyHours, targetStudyHours, maxStudyHours, minHobbyMin, maxSubjectsToday }).
   - Treat minStudyHours as a flexible whole-day goal, never as an obligation for the remaining day. Never exceed maxStudyHours. When energy or time is low, plan less or no study, allowing rest and meals.
   - Suggest recharge without forcing minimum minutes when there is not enough time.
2. Hyper-Specific Tasks (NO GENERIC FILLER):
   - NEVER write vague filler like "Chọn một chủ đề chưa theo dõi", "Bài tập toán AI", "Làm bài tập ghi lỗ hổng", or "Khảo sát kiến thức mới".
   - Instead, EVERY study block title, actionTopic, and quota checklist item MUST reference the EXACT theorems, files, open PlanTree chapters, unfinished problems, or mistake rules from \`knowledgeSignals\` (\`attachedFiles\`, \`activePlanTopics\`, \`pendingProblems\`, \`dueSample\`, \`weakSample\`, \`untrackedSample\`) and \`milestones\` (\`openTopics\`, \`notesHint\`).
   - Do NOT invent problem numbers that aren't in the digest; cite what is present cleanly.
3. No Overlaps & Subject Focus: Never overlap \`fixedEventsToday\`, meals, or sleep. Obey \`mutedSubjects\` (omit them) and prioritize \`focusSubjectsToday\` if set. Interleave at most \`maxSubjectsToday\` subjects.
4. Sleep Continuity, Food Coma Shield & Early-Waking Care:
   - Check \`awakeWindow.earlyWakingDetected\` & \`actualLastSleepHours\`. Soften the load if sleep was short. A midday nap is only an option if its time is still in the future. Protect wind-down before \`recommendedBedtime\`.
   - Check \`lifestyleBalance.postDinnerComaProtection\` and \`eveningDipWindow\`: immediately after Dinner, place a 15m \`Post-Meal Walk & Hydration\` break; NEVER schedule \`heavy\` cognitive blocks inside \`eveningDipWindow\` (~20:00-21:15) — reserve that window for active/offline hobbies or \`light\` flashcards/review.
5. Hobbies, Gaming & Discreet Wellness Guardrails: Check \`lifestyleBalance\`.
   - If \`gameBudgetMin > 0\`, schedule a clean bounded gaming slot STRICTLY BEFORE \`recommendedBedtime - gameCutoffBeforeBedMin\`.
   - If \`wellnessGuardrail.enabled\` is true, subtly protect the listed \`riskWindows\` (\`post_nap_wake\`, \`early_morning_wake\`, \`post_dinner_slump\`, \`late_night\`, \`idle_afternoon\`, \`alone_in_room\`) by placing a 10m upright transition reset right after waking / midday nap and structured wind-down or offline hobby blocks with **100% discreet, neutral labels** on the timeline (never mention sensitive biological details on visible block titles).
6. Match the user's language (Vietnamese if subjects/milestones are Vietnamese). Max 11 dynamic blocks.
7. Current-day replan: replanContext.currentLocalTime is the computer's real local clock. Schedule only remaining time, allow an ongoing block to start at the current minute, and never present earlier hours as upcoming. The journal is first-hand evidence; do not invent times for untimed entries. Consider current energy (1–5, never /10), actual sleep, completed study, fixed events, meals, habits, learning profile and the user's requests. The remaining minutes until bedtime include meals, rest and fixed commitments and are NOT all available for study. If a user-mentioned clock differs, state the computer time clearly. Do not claim specific changes were applied unless actually submitted.`;

	const promptText = [
		"Compact student state digest:",
		JSON.stringify(digest),
		opts.focusNote?.trim() ? `Extra request for today: ${opts.focusNote.trim()}` : null,
	]
		.filter(Boolean)
		.join("\n\n");

	const payload = await runPlannerSubmit<LlmCoachPlanPayload>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt,
		promptText,
		toolName: "submit_daily_plan",
		toolDescription: "Submit the structured daily study schedule.",
		parameters: llmPlanSchema,
		signal: opts.signal,
		fill: (raw) => raw as LlmCoachPlanPayload,
		validate: (val) =>
			Array.isArray(val.blocks) && val.coachSummary.trim()
				? null
				: "Provide a coachSummary and an array of blocks (which may be empty when rest is appropriate).",
	});

	const aiPlan = applyLlmPlanOutput(baseline, payload, config, resolved.modelLabel, { now });
	const rawAdvice = aiPlan.coachSummary ?? "";
	const advice = rawAdvice.startsWith("Adjusted to available time.")
		? "Một số khung đã được điều chỉnh cho phù hợp với thời gian còn lại."
		: groundedScheduleAdvice(rawAdvice, aiPlan.blocks).slice(0, 260);
	aiPlan.coachSummary = `${advice}${advice ? "\n\n" : ""}${actualScheduleText(aiPlan.blocks)}`.slice(0, 800);
	const saveNow = opts.now ?? Date.now();
	const latest = clearCustomBlocksForDate(readPlannerConfig(filePath), date);
	config = savePlannerConfig(
		{
			...archivePlannerPlan(latest, date, saveNow),
			engineMode: "llm",
			plans: { ...latest.plans, [date]: aiPlan },
			updatedAt: new Date(saveNow).toISOString(),
		},
		filePath,
	);

	return {
		snapshot: {
			config,
			plan: aiPlan,
			activeStatus: resolveActiveBlockStatus(aiPlan, config.logs[date], now),
			signals,
			aiAvailability: getPlannerAiAvailability(),
		},
	};
}

// ─── 2. Fixed Weekly Schedule Parser (Text + Multimodal Timetable Photo) ─────

const weeklyScheduleSchema = Type.Object({
	events: Type.Array(
		Type.Object({
			dayOfWeek: Type.Union(WEEKDAYS.map((d) => Type.Literal(d)) as never),
			startTime: Type.String({ description: "HH:MM 24h" }),
			endTime: Type.String({ description: "HH:MM 24h" }),
			title: Type.String(),
			category: Type.Union([
				Type.Literal("class"),
				Type.Literal("club"),
				Type.Literal("work"),
				Type.Literal("commute"),
				Type.Literal("other"),
			]),
		}),
	),
	notes: Type.Optional(Type.String()),
});

export async function parseWeeklyScheduleInput(opts: {
	rawText?: string;
	images?: ImageContent[];
	preferLocal?: boolean;
	engineOverride?: PiEngine;
	signal?: AbortSignal;
}): Promise<{ events: FixedWeeklyEvent[]; used: "local" | "ai"; modelLabel?: string; notes?: string }> {
	const rawText = opts.rawText?.trim() ?? "";
	const images = opts.images ?? [];
	if (!rawText && images.length === 0) {
		throw new Error("Provide schedule text or a timetable image.");
	}

	// Zero-token `.ics` RFC 5545 parser
	if (images.length === 0 && /BEGIN:V(?:CALENDAR|EVENT)/i.test(rawText)) {
		return {
			events: parseIcsWeeklyEvents(rawText),
			used: "local",
			notes: "Parsed .ics calendar locally (0 tokens).",
		};
	}

	// 0-token local path if requested OR text-only without any configured AI key
	if (opts.preferLocal && images.length === 0) {
		return { events: parseSimpleWeeklyText(rawText), used: "local" };
	}

	const resolved = opts.engineOverride
		? { role: "visualMaker" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine(images.length > 0 ? "vision" : "research");

	if (!resolved) {
		if (images.length === 0 && rawText) {
			const parsed = parseSimpleWeeklyText(rawText);
			if (parsed.length > 0) return { events: parsed, used: "local", notes: "Parsed locally (no AI model configured)." };
		}
		throw new PlannerAiUnavailable(
			images.length > 0
				? "Configure a Vision/Strong model in Settings -> Models to read timetable images."
				: "No AI model configured, and text lines did not match pattern like 'T2 07:30-09:30 Giai tich'.",
		);
	}

	const systemPrompt = `You extract a student's recurring weekly fixed timetable (TKB, classes, labs, clubs, part-time work) from free-form text and/or a timetable screenshot.
Call submit_weekly_schedule ONCE.
Map Vietnamese days (Thứ 2/T2=mon, Thứ 3/T3=tue, Thứ 4/T4=wed, Thứ 5/T5=thu, Thứ 6/T6=fri, Thứ 7/T7=sat, Chủ nhật/CN=sun).
Convert tiết học / period numbers to realistic clock times if needed (e.g. Tiết 1-3 -> 07:00-09:30, Tiết 4-6 -> 09:35-12:00 unless explicit times appear in the timetable). Keep 24h HH:MM format.`;

	const promptText = rawText
		? `Extract all fixed weekly recurring blocks from this schedule:\n\n${rawText}`
		: "Extract all fixed weekly recurring classes/events visible in this timetable image.";

	const result = await runPlannerSubmit<{
		events: Array<Omit<FixedWeeklyEvent, "id">>;
		notes?: string;
	}>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt,
		promptText,
		images,
		toolName: "submit_weekly_schedule",
		toolDescription: "Submit extracted weekly fixed events.",
		parameters: weeklyScheduleSchema,
		signal: opts.signal,
		fill: (raw) => raw as { events: Array<Omit<FixedWeeklyEvent, "id">>; notes?: string },
		validate: (val) => (Array.isArray(val.events) ? null : "Provide an events array."),
	});

	const stamped: FixedWeeklyEvent[] = result.events.map((e, idx) => ({
		...e,
		id: `fix_ai_${Date.now()}_${idx}`,
	}));
	// Run through planner sanitizer to guarantee strict valid times/days
	const cleaned = sanitizePlannerConfig({ fixedEvents: stamped }).fixedEvents;
	return {
		events: cleaned,
		used: "ai",
		modelLabel: resolved.modelLabel,
		notes: result.notes,
	};
}

// ─── 3. 1-Shot Exam / Competition Syllabus & Workload Researcher ──────────────

const MAX_MATERIAL_BYTES = 25 * 1024 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * Reuse ChronoHarness's native PDF/EPUB/Markdown extractors so Milestone materials
 * accept `.pdf`, `.epub`, `.md`, `.txt`, `.tex`, and `.ics` directly inside `/planner`.
 */
export async function extractPlannerMaterialFile(
	fileName: string,
	bytes: Uint8Array,
): Promise<{ text: string; notice?: string }> {
	if (bytes.byteLength === 0) throw new Error("Empty file.");
	if (bytes.byteLength > MAX_MATERIAL_BYTES) throw new Error("File exceeds 25 MB limit.");
	const lower = fileName.toLowerCase();

	if (lower.endsWith(".epub")) {
		const epub = extractEpubText(bytes);
		if (epub.kind === "unreadable") throw new Error(epub.error);
		const digested = buildOutlineDigestIfNeeded(epub.text);
		return {
			text: digested.text.slice(0, 24_000),
			notice: `Extracted EPUB (${epub.chapterCount} ${epub.chapterCount === 1 ? "section" : "sections"}).`,
		};
	}

	const isPdf = lower.endsWith(".pdf") || PDF_MAGIC.every((b, i) => bytes[i] === b);
	if (isPdf) {
		const pdf = await convertPdf(bytes, 400);
		if (pdf.kind === "unreadable") throw new Error("Could not read this PDF file.");
		if (pdf.kind === "too-long") throw new Error("PDF exceeds 400 pages.");
		const text = joinPages(pdf.pages);
		if (!text.trim()) throw new Error("This PDF contains image-only scanned pages without selectable text.");
		const digested = buildOutlineDigestIfNeeded(text);
		return {
			text: digested.text.slice(0, 24_000),
			notice: `Extracted PDF (${pdf.pages.length} pages).`,
		};
	}

	if (bytes.subarray(0, 8192).includes(0)) {
		throw new Error("Unsupported binary file. Upload PDF, EPUB, MD, TXT, TEX, or ICS.");
	}
	const decoded = new TextDecoder().decode(bytes);
	const digested = buildOutlineDigestIfNeeded(decoded);
	return {
		text: digested.text.slice(0, 24_000),
		...(digested.outlined ? { notice: `Generated outline digest (${digested.sectionCount} sections).` } : {}),
	};
}

function readChatSafe(chatId: string, chatsDir?: string): ChatRecord | null {
	try {
		if (chatsDir) {
			const filePath = path.join(/* turbopackIgnore: true */ chatsDir, `${chatId}.json`);
			if (!fs.existsSync(/* turbopackIgnore: true */ filePath)) return null;
			return JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ filePath, "utf8")) as ChatRecord;
		}
		return stores.chatStore.getChat(chatId) ?? null;
	} catch {
		return null;
	}
}

export function buildLinkedClusterContext(opts: {
	clusterIds?: readonly string[];
	examProfileId?: string;
	examPrepFile?: string;
	flashcardsFile?: string;
	chatsDir?: string;
}): {
	resolvedClusterIds: string[];
	resolvedSubject: string;
	summaryText: string;
	topicHints: SyllabusTopic[];
	linkedLabels: string[];
} {
	const resolvedSet = new Set(opts.clusterIds ?? []);
	let resolvedSubject = "";

	if (opts.examProfileId) {
		const epCfg = readExamPrepConfig(opts.examPrepFile);
		const profile = (epCfg.exams ?? []).find((e) => e.id === opts.examProfileId);
		if (profile) {
			if (!resolvedSubject) resolvedSubject = profile.title;
			for (const cid of profile.clusterIds) resolvedSet.add(cid);
		}
	}

	const resolvedClusterIds = [...resolvedSet];
	if (resolvedClusterIds.length === 0) {
		return { resolvedClusterIds: [], resolvedSubject, summaryText: "", topicHints: [], linkedLabels: [] };
	}

	const sections: string[] = [];
	const topicHints: SyllabusTopic[] = [];
	const seenTopics = new Set<string>();
	const linkedLabels: string[] = [];

	let graphPropositions: ReturnType<typeof graphView>["propositions"] = [];
	let graphClusters: ReturnType<typeof graphView>["clusters"] = [];
	let fileSources: Record<string, string> = {};
	try {
		const isolatedTest = Boolean((opts.chatsDir || opts.examPrepFile) && !opts.flashcardsFile);
		if (!isolatedTest) {
			const g = graphView();
			graphPropositions = g.propositions;
			graphClusters = g.clusters ?? [];
			fileSources = g.fileSources ?? {};
		}
	} catch {
		// Graph not initialized
	}

	const propById = new Map(graphPropositions.map((p) => [p.id, p]));
	const birthMap = new Map(birthSessionPartition(graphPropositions).map((c) => [c.id, c.members]));
	const explicitMap = new Map(graphClusters.map((c) => [c.id, c]));

	for (const cid of resolvedClusterIds.slice(0, 10)) {
		const chat = !cid.startsWith("src_") ? readChatSafe(cid, opts.chatsDir) : null;
		const label = chat?.title || fileSources[cid] || explicitMap.get(cid)?.label || cid;
		linkedLabels.push(label);
		if (!resolvedSubject && label && label !== cid) resolvedSubject = label;

		const memberIds = explicitMap.get(cid)?.members ?? birthMap.get(cid) ?? [];
		const concepts = memberIds
			.map((id) => propById.get(id))
			.filter((n): n is NonNullable<typeof n> => Boolean(n))
			.slice(0, 20);

		const lines: string[] = [`[Session/Cluster: ${label}]`];
		if (concepts.length > 0) {
			lines.push(`Graph concepts (${concepts.length}): ${concepts.map((c) => c.name).join(", ")}`);
		}

		const tree: PlanTree | undefined = chat?.tree;
		if (tree?.nodes && tree.nodes.length > 0) {
			lines.push(`Lesson plan topics: ${tree.nodes.map((n) => n.title).join(" -> ")}`);
			for (const node of tree.nodes.slice(0, 8)) {
				const key = node.title.trim().toLowerCase();
				if (key && !seenTopics.has(key) && topicHints.length < 12) {
					seenTopics.add(key);
					topicHints.push({ id: `lnk_${topicHints.length}`, title: node.title.trim().slice(0, 100), estHours: 2.5, done: false });
				}
			}
		}

		if (chat?.notes?.trim()) {
			lines.push(`Learner notes:\n${chat.notes.trim().slice(0, 1000)}`);
		}

		if (chat?.messages && chat.messages.length > 0) {
			const docRefs: string[] = [];
			for (const msg of chat.messages) {
				if (msg.role !== "user") continue;
				const contentArr = Array.isArray(msg.content) ? msg.content : [];
				for (const part of contentArr) {
					if (part.type !== "text") continue;
					for (const fp of parseFilePaths(part.text)) {
						if (fp.kind === "path" && !docRefs.includes(fp.path)) docRefs.push(fp.path);
					}
				}
			}
			if (docRefs.length > 0) {
				lines.push(`Referenced files: ${docRefs.slice(0, 6).join(", ")}`);
			}
		}

		if (topicHints.length < 12 && concepts.length > 0) {
			for (const concept of concepts.slice(0, 6)) {
				const key = concept.name.trim().toLowerCase();
				if (key && !seenTopics.has(key) && topicHints.length < 12) {
					seenTopics.add(key);
					topicHints.push({ id: `grp_${topicHints.length}`, title: concept.name.trim().slice(0, 100), estHours: 2, done: false });
				}
			}
		}
		sections.push(lines.join("\n"));
	}

	return {
		resolvedClusterIds,
		resolvedSubject,
		summaryText: sections.join("\n\n").slice(0, 5000),
		topicHints,
		linkedLabels,
	};
}

const examSyllabusSchema = Type.Object({
	subject: Type.String({ description: "Clean subject/area name (e.g. 'Olympic Giải tích', 'Linear Algebra')." }),
	cognitiveLoad: Type.Union([Type.Literal("heavy"), Type.Literal("medium"), Type.Literal("light")]),
	priority: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
	estimatedHours: Type.Number({ description: "Realistic total study hours needed to prepare thoroughly." }),
	syllabusTopics: Type.Array(
		Type.Object({
			title: Type.String(),
			estHours: Type.Number(),
		}),
	),
	sourceSummary: Type.String({ description: "Brief note on competition format / syllabus scope / citations." }),
});

export interface ResearchTraceStep {
	id: string;
	phase: "linked_context" | "web_search" | "web_fetch" | "synthesizing" | "done" | "error";
	message: string;
	detail?: string;
	urls?: string[];
	timestamp: string;
}

export async function researchExamSyllabus(opts: {
	title: string;
	kind?: StudyMilestone["kind"];
	dueDate?: string;
	materialsText?: string;
	clusterIds?: string[];
	examProfileId?: string;
	pullOnly?: boolean;
	preferLocal?: boolean;
	preferredRole?: ModelRole;
	examPrepFile?: string;
	flashcardsFile?: string;
	chatsDir?: string;
	engineOverride?: PiEngine;
	signal?: AbortSignal;
	onStep?: (step: ResearchTraceStep) => void;
}): Promise<{
	subject: string;
	cognitiveLoad: CognitiveLoad;
	priority: 1 | 2 | 3;
	estimatedHours: number;
	syllabusTopics: SyllabusTopic[];
	sourceSummary: string;
	pulledContext?: string;
	modelLabel: string;
	usedWebSearch: boolean;
	trace: ResearchTraceStep[];
}> {
	const trace: ResearchTraceStep[] = [];
	const pushStep = (step: Omit<ResearchTraceStep, "id" | "timestamp">) => {
		const entry: ResearchTraceStep = {
			...step,
			id: `tr_${Date.now()}_${trace.length}`,
			timestamp: new Date().toISOString(),
		};
		trace.push(entry);
		opts.onStep?.(entry);
	};

	const linked = buildLinkedClusterContext({
		clusterIds: opts.clusterIds,
		examProfileId: opts.examProfileId,
		examPrepFile: opts.examPrepFile,
		flashcardsFile: opts.flashcardsFile,
		chatsDir: opts.chatsDir,
	});
	const title = opts.title.trim() || linked.resolvedSubject || "Study Milestone";

	pushStep({
		phase: "linked_context",
		message: linked.linkedLabels.length > 0
			? `Probed ${linked.linkedLabels.length} linked graph/session cluster(s): ${linked.linkedLabels.join(", ")}`
			: `Prepared prompt context for "${title}"`,
		...(linked.topicHints.length > 0 ? { detail: `Found ${linked.topicHints.length} topic hints from Graph & PlanTree` } : {}),
	});

	if (opts.pullOnly) {
		const manualParsed = opts.materialsText?.trim() ? parseLocalSyllabusOutline(opts.materialsText) : { syllabusTopics: [], estimatedHours: 0 };
		const combinedTopics = [...linked.topicHints];
		const seen = new Set(combinedTopics.map((t) => t.title.toLowerCase()));
		for (const mt of manualParsed.syllabusTopics) {
			if (!seen.has(mt.title.toLowerCase()) && combinedTopics.length < 20) {
				seen.add(mt.title.toLowerCase());
				combinedTopics.push(mt);
			}
		}
		const sumH = Math.max(1, Math.round(combinedTopics.reduce((a, t) => a + t.estHours, 0) * 10) / 10);
		pushStep({ phase: "done", message: `Pulled ${combinedTopics.length} linked topics (~${sumH}h) with 0 tokens.` });
		return {
			subject: (linked.resolvedSubject || title).slice(0, 80),
			cognitiveLoad: opts.kind === "competition" ? "heavy" : "medium",
			priority: opts.kind === "competition" ? 3 : 2,
			estimatedHours: combinedTopics.length > 0 ? sumH : 12,
			syllabusTopics: combinedTopics,
			sourceSummary: linked.linkedLabels.length > 0
				? `Pulled ${linked.linkedLabels.length} linked session/graph cluster(s): ${linked.linkedLabels.join(", ")}`
				: "No linked sessions/graph clusters selected yet.",
			pulledContext: linked.summaryText,
			modelLabel: "local:linked-context",
			usedWebSearch: false,
			trace,
		};
	}

	const combinedMaterial = [linked.summaryText, opts.materialsText?.trim()].filter(Boolean).join("\n\n");
	const resolved = opts.engineOverride
		? { role: "researcher" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("research", opts.preferredRole);
	if (opts.preferLocal || (!resolved && combinedMaterial)) {
		const parsed = parseLocalSyllabusOutline(opts.materialsText?.trim() || title);
		const topics = parsed.syllabusTopics.length > 0 && opts.materialsText?.trim() ? parsed.syllabusTopics : linked.topicHints;
		const finalTopics = topics.length > 0 ? topics : parsed.syllabusTopics;
		const sumH = Math.max(1, Math.round(finalTopics.reduce((a, t) => a + t.estHours, 0) * 10) / 10);
		pushStep({ phase: "done", message: `Parsed outline locally into ${finalTopics.length} topics (~${sumH}h).` });
		return {
			subject: (linked.resolvedSubject || title).slice(0, 80),
			cognitiveLoad: opts.kind === "competition" ? "heavy" : "medium",
			priority: opts.kind === "competition" ? 3 : 2,
			estimatedHours: sumH,
			syllabusTopics: finalTopics,
			sourceSummary: linked.linkedLabels.length > 0
				? `Parsed locally + linked (${linked.linkedLabels.join(", ")}).`
				: "Parsed outline locally (0 tokens).",
			modelLabel: "local:outline-parser",
			usedWebSearch: false,
			trace,
		};
	}
	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured in Settings -> Models to research syllabus.");
	}

	const canSearch = !opts.engineOverride && searchAvailable();
	const rawTools = canSearch ? createWebTools(() => searchProvider()) : undefined;
	const extraTools: Record<string, AgentTool<any, any>> | undefined = rawTools
		? Object.fromEntries(
			Object.entries(rawTools).map(([toolName, tool]) => {
				const origExecute = tool.execute.bind(tool) as AgentTool<any, any>["execute"];
				const wrapped: AgentTool<any, any> = {
					...tool,
					execute: async (toolCallId, params, signal, onUpdate) => {
						const p = (params ?? {}) as Record<string, unknown>;
						if (toolName === "web_search") {
							const q = typeof p?.query === "string" ? p.query : "";
							pushStep({ phase: "web_search", message: `Searching web: "${q}"` });
						} else if (toolName === "web_fetch") {
							const u = typeof p?.url === "string" ? p.url : "";
							pushStep({ phase: "web_fetch", message: `Reading webpage: ${u}`, urls: u ? [u] : undefined });
						}
						const result = await origExecute(toolCallId, params, signal, onUpdate);
						try {
							const txt =
								result && typeof result === "object" && "content" in result && Array.isArray((result as { content: unknown[] }).content)
									? ((result as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join(" "))
									: String(result ?? "");
							if (toolName === "web_search") {
								const urlMatches = [...txt.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].map((m) => m[0]).slice(0, 4);
								pushStep({
									phase: "web_search",
									message: `Web search returned results${urlMatches.length > 0 ? ` (${urlMatches.length} source URLs)` : ""}`,
									...(urlMatches.length > 0 ? { urls: urlMatches, detail: urlMatches.join(" · ") } : {}),
								});
							} else if (toolName === "web_fetch") {
								pushStep({
									phase: "web_fetch",
									message: `Extracted readable page content (${txt.length} chars)`,
								});
							}
						} catch {
							// Trace logging must never abort tool execution
						}
						return result;
					},
				};
				return [toolName, wrapped];
			}),
		)
		: undefined;

	pushStep({
		phase: "synthesizing",
		message: `Running ${resolved.modelLabel}${canSearch ? " with Web Search & Page Reader" : " (offline/context mode)"}...`,
	});

	const systemPrompt = `You are an Academic Competition & Exam Syllabus Estimator.
Given an exam/competition/project name (for example "Olympic Toán Giải tích Sinh viên", "ICPC Regional", "OS Midterm") and any linked Knowledge Graph / chat session context / uploaded PDF/notes, produce a realistic structured study breakdown and hour estimate, then call submit_exam_syllabus ONCE.
${canSearch ? "You have web_search and web_fetch tools: run 1-2 targeted queries ONLY if you want to verify the official syllabus/format of a specific competition or course, then submit." : "Web search is unavailable — rely on the user's linked graph/sessions, uploaded materials, and canonical syllabus structure."}
Break down into 5-10 concrete syllabus topics with realistic estHours whose sum matches estimatedHours.`;

	const promptText = [
		`Target (${opts.kind ?? "exam"}): ${title}`,
		opts.dueDate ? `Target date: ${opts.dueDate}` : null,
		combinedMaterial ? `Linked Graph / Sessions / Uploaded Materials:\n${combinedMaterial.slice(0, 6000)}` : null,
	]
		.filter(Boolean)
		.join("\n\n");

	const res = await runPlannerSubmit<{
		subject: string;
		cognitiveLoad: CognitiveLoad;
		priority: 1 | 2 | 3;
		estimatedHours: number;
		syllabusTopics: Array<{ title: string; estHours: number }>;
		sourceSummary: string;
	}>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt,
		promptText,
		toolName: "submit_exam_syllabus",
		toolDescription: "Submit the researched exam syllabus breakdown and workload hours.",
		parameters: examSyllabusSchema,
		extraTools,
		maxTurns: canSearch ? 6 : 3,
		signal: opts.signal,
		fill: (raw) => raw as {
			subject: string;
			cognitiveLoad: CognitiveLoad;
			priority: 1 | 2 | 3;
			estimatedHours: number;
			syllabusTopics: Array<{ title: string; estHours: number }>;
			sourceSummary: string;
		},
		validate: (v) => (v.subject.trim() && v.syllabusTopics.length > 0 ? null : "Include subject and syllabusTopics."),
	});

	const topics: SyllabusTopic[] = res.syllabusTopics.slice(0, 20).map((t, i) => ({
		id: `top_${Date.now()}_${i}`,
		title: t.title.trim().slice(0, 100),
		estHours: Math.max(0.5, Math.round((Number(t.estHours) || 2) * 10) / 10),
		done: false,
	}));
	const sumHours = topics.reduce((a, t) => a + t.estHours, 0);
	const estimatedHours = Math.max(1, Math.round((Number(res.estimatedHours) || sumHours) * 10) / 10);

	pushStep({
		phase: "done",
		message: `Synthesized ${topics.length} syllabus topics (~${estimatedHours}h total) via ${resolved.modelLabel}.`,
	});

	return {
		subject: res.subject.trim().slice(0, 80),
		cognitiveLoad: res.cognitiveLoad,
		priority: res.priority,
		estimatedHours,
		syllabusTopics: topics,
		sourceSummary: res.sourceSummary.trim().slice(0, 600),
		modelLabel: resolved.modelLabel,
		usedWebSearch: canSearch,
		trace,
	};
}

// ─── Personalized Workload Estimator & 24h Plan-vs-Actual Compliance Evaluator ─

const workloadEstimateSchema = Type.Object({
	estimatedHours: Type.Number(),
	recommendedDailyHours: Type.Number(),
	reasoning: Type.String(),
});

export async function estimateMilestoneWorkloadServer(
	opts: PlannerReadOptions & {
		chatsDir?: string;
		title: string;
		subject?: string;
		kind?: StudyMilestone["kind"];
		dueDate?: string;
		baseHours?: number;
		syllabusTopics?: SyllabusTopic[];
		clusterIds?: string[];
		useAi?: boolean;
		preferredRole?: ModelRole;
		engineOverride?: PiEngine;
		signal?: AbortSignal;
	},
): Promise<PersonalizedWorkloadEstimate & { modelLabel: string }> {
	const now = opts.now ?? Date.now();
	const date = localDateString(now);
	const config = readPlannerConfig(opts.plannerFile);
	const signals = buildPlannerPersonalSignals(config, { ...opts, date, now });
	const localEstimate = computePersonalizedMilestoneEstimate({
		title: opts.title,
		subject: opts.subject || opts.title,
		kind: opts.kind,
		dueDate: opts.dueDate,
		todayDate: date,
		baseHours: opts.baseHours,
		syllabusTopics: opts.syllabusTopics,
		clusterIds: opts.clusterIds,
		signals,
	});

	if (!opts.useAi) {
		return { ...localEstimate, modelLabel: "local:learning-profile" };
	}

	const resolved = opts.engineOverride
		? { role: "analyst" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts.preferredRole);
	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured for AI workload estimation.");
	}

	const prompt = JSON.stringify({
		target: { title: opts.title, subject: opts.subject, kind: opts.kind, dueDate: opts.dueDate },
		localBaseline: localEstimate,
		learningProfile: signals.learningProfile,
	});

	const aiRes = await runPlannerSubmit<{
		estimatedHours: number;
		recommendedDailyHours: number;
		reasoning: string;
	}>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt: "Calibrate realistic study workload hours using the learner's measured FSRS retention, Practice solve rate, problem solve speed, and remaining days. Call submit_workload_estimate once.",
		promptText: prompt,
		toolName: "submit_workload_estimate",
		toolDescription: "Submit calibrated workload hours and daily study target.",
		parameters: workloadEstimateSchema,
		signal: opts.signal,
		fill: (raw) => raw as { estimatedHours: number; recommendedDailyHours: number; reasoning: string },
		validate: (v) => (Number.isFinite(v.estimatedHours) && v.estimatedHours > 0 ? null : "Invalid estimatedHours."),
	});

	return {
		...localEstimate,
		estimatedHours: Math.max(1, Math.round(aiRes.estimatedHours * 2) / 2),
		recommendedDailyHours: Math.max(0.5, Math.round(aiRes.recommendedDailyHours * 10) / 10),
		breakdownReasons: [...localEstimate.breakdownReasons, aiRes.reasoning.trim().slice(0, 260)],
		modelLabel: resolved.modelLabel,
	};
}

const journalEvaluationSchema = Type.Object({
	adherencePct: Type.Number(),
	actualStudyMin: Type.Number(),
	summary: Type.String(),
	strengths: Type.Array(Type.String()),
	frictionPoints: Type.Array(Type.String()),
	nextDayAdvice: Type.String(),
	entries: Type.Array(
		Type.Object({
			startTime: Type.String(),
			endTime: Type.String(),
			category: Type.Union([
				Type.Literal("study"),
				Type.Literal("class"),
				Type.Literal("sleep"),
				Type.Literal("meal"),
				Type.Literal("hobby"),
				Type.Literal("rest"),
				Type.Literal("distraction"),
				Type.Literal("other"),
			]),
			subject: Type.Optional(Type.String()),
			title: Type.String(),
			minutes: Type.Number(),
		}),
	),
	formattedJournal: Type.Optional(
		Type.String({
			description:
				"Clean multi-line rewrite of the learner's journal using 'HH:MM - HH:MM : <activity>' for explicit/chained time ranges and 'HH:MM : <activity>' for single clock points, preserving every activity and note in the learner's language without inventing times.",
		}),
	),
});

export async function evaluateDailyJournalServer(
	opts: PlannerReadOptions & {
		chatsDir?: string;
		date?: string;
		journalText?: string;
		manualEntries?: JournalActivityEntry[];
		mode?: "local" | "llm";
		discreet?: boolean;
		formatJournal?: boolean;
		preferredRole?: ModelRole;
		engineOverride?: PiEngine;
		signal?: AbortSignal;
	},
): Promise<{
	snapshot: PlannerSnapshotResponse;
	report: PlanComplianceReport;
	parsedEntries: JournalActivityEntry[];
	modelLabel: string;
	formattedJournalApplied?: boolean;
}> {
	const now = opts.now ?? Date.now();
	const date = isValidDateString(opts.date) ? opts.date : localDateString(now);
	const filePath = opts.plannerFile ?? defaultPlannerPath();
	const current = readPlannerConfig(filePath);
	const signals = buildPlannerPersonalSignals(current, { ...opts, date, now });
	const plan = current.plans[date] ?? computeLocalPlannerPlan(current, signals, now);
	const log = current.logs[date];
	const knownSubjects = [
		...current.milestones.map((m) => m.subject),
		...plan.quotas.map((q) => q.subject),
		...signals.subjectSignals.map((s) => s.label),
	];

	const localEval = evaluatePlanVsActualLocal({
		date,
		plan,
		log,
		config: current,
		journalText: opts.journalText,
		manualEntries: opts.manualEntries,
		knownSubjects,
		now,
	});

	const discreet = opts.discreet !== false;
	const localEntries = localEval.parsedEntries;

	if ((opts.mode ?? "local") === "local") {
		const updated = applyJournalEvaluationToConfig(current, date, {
			journalText: opts.journalText,
			entries: localEntries,
			report: localEval.report,
			suggestedRealismFactor: localEval.suggestedRealismFactor,
			now,
		});
		savePlannerConfig(updated, filePath);
		return {
			snapshot: readPlannerSnapshot({ ...opts, date, now }),
			report: localEval.report,
			parsedEntries: localEntries,
			modelLabel: "local:journal-auditor",
			formattedJournalApplied: false,
		};
	}

	const resolved = opts.engineOverride
		? { role: "analyst" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts.preferredRole);
	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured for AI journal evaluation.");
	}

	const journalBodyRaw = (opts.journalText ?? log?.journalText ?? "").trim();
	// Discreet mode protects the visible output, not the context sent to the AI.
	// Preserve the student's own words so the auditor can understand the day.
	const journalBodyForAi = journalBodyRaw;
	const entriesForAi = opts.manualEntries ?? log?.actualEntries ?? [];

	const plannedStudyBlocks = studyBlocksForAudit(current, date, plan);
	const isToday = date === localDateString(now);
	const nowObj = new Date(now);
	const nowClockMin = nowObj.getHours() * 60 + nowObj.getMinutes();
	const cutoffMin = isToday ? nowClockMin : 24 * 60;
	const remainingPlannedBlocks = isToday ? plannedStudyBlocks.filter((b) => b.endMin > cutoffMin) : [];
	const remainingPlannedMin = remainingPlannedBlocks.reduce((a, b) => a + Math.max(0, b.endMin - Math.max(b.startMin, cutoffMin)), 0);
	const plannedSoFarMin = isToday
		? plannedStudyBlocks.filter((b) => b.endMin <= cutoffMin).reduce((a, b) => a + b.durationMin, 0)
		: localEval.report.plannedStudyMin;
	const isPartialMiddayLog = isToday && remainingPlannedMin > 0;
	const shouldFormatJournal = opts.formatJournal !== false;

	const prompt = JSON.stringify({
		date,
		formatJournal: shouldFormatJournal,
		isPartialMiddayLog,
		scorable: localEval.report.scorable !== false,
		currentClockTime: formatClockMin(cutoffMin),
		actualClockTime: formatClockMin(nowClockMin),
		plannedStudyHoursTotal: localEval.report.plannedStudyMin / 60,
		plannedSoFarMin,
		remainingPlannedStudyBlocks: remainingPlannedBlocks.map((b) => `${b.startTime}-${b.endTime} ${b.title}`),
		plannedQuotas: plan.quotas.map((q) => ({ subject: q.subject, targetMin: q.targetMin })),
		plannedBlocks: plan.blocks.map((b) => `${b.startTime}-${b.endTime} [${b.type}] ${b.title}`),
		earlierPlanStudyBlocks: plannedStudyBlocks.filter((block) => !plan.blocks.some((current) => current.id === block.id && current.startMin === block.startMin && current.endMin === block.endMin)).map((block) => `${block.startTime}-${block.endTime} [study] ${block.title}`),
		checkedBlocksCount: log?.completedBlockIds.length ?? 0,
		manualEntries: entriesForAi,
		journalText: journalBodyForAi.slice(0, 3500),
		knownSubjects,
	});

	interface AiJournalEvalOut {
		adherencePct: number;
		actualStudyMin: number;
		summary: string;
		strengths: string[];
		frictionPoints: string[];
		nextDayAdvice: string;
		entries: Array<{
			startTime: string;
			endTime: string;
			category: JournalActivityEntry["category"];
			subject?: string;
			title: string;
			minutes: number;
		}>;
		formattedJournal?: string;
	}

	const aiOut = await runPlannerSubmit<AiJournalEvalOut>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt:
			"You are a candid, supportive Student Study Auditor. Parse free-form journal text into timeline entries and give concise practical advice. Write summary, strengths, friction points, advice and formattedJournal in the primary language of the learner’s journal. Acknowledge feelings without inventing causes. Treat recorded numbers as provisional. Clock abbreviations such as 8r, 8h rưỡi or 8 giờ 30 mean 08:30. Use only explicitly stated time points: do not invent start or end times or fill gaps. Chained sequential time markers in natural prose (e.g. 'từ 11r đến 13h30, rồi ... đến 14h25, rồi ngủ đến 15h30, dậy tắm rửa ... đến 16h30') form valid explicit intervals (11:30-13:30, 13:30-14:25, 14:25-15:30, 15:30-16:30) using only stated clock points, whereas standalone single clock markers (e.g. 'dậy từ 8h, 9h ăn sáng') do NOT get invented end times. When the journal says until now on the current day, actualClockTime may be the endpoint. Preserve meaningful activity descriptions and do not collapse a whole activity into a generic private label. If formatJournal is true and the journal contains clock times, ALWAYS fill formattedJournal by rewriting the learner’s journal cleanly in chronological order with one item per line: 'HH:MM - HH:MM : <activity>' for bounded intervals, 'HH:MM : <activity>' for single clock points (such as wake-up, meal start, bedtime), and concise plain lines for untimed reflections, keeping every event in the learner’s language without inventing any times. If scorable is false, say there is not enough data to rate adherence and do not invent a percentage in your explanation. If isPartialMiddayLog is true, score only elapsed planned study and never treat upcoming blocks as skipped; focus advice on the remaining blocks. Call submit_journal_evaluation once.",
		promptText: prompt,
		toolName: "submit_journal_evaluation",
		toolDescription: "Submit 24h Plan vs Actual compliance evaluation and extracted timeline.",
		parameters: journalEvaluationSchema,
		signal: opts.signal,
		fill: (raw) => raw as AiJournalEvalOut,
		validate: (v) => (v.summary?.trim() ? null : "Provide evaluation summary."),
	});

	const maskOut = (s: string) => (discreet ? redactSensitiveJournalText(s) : s);

	// Accept natural-language ranges only when both clock points are explicitly present.
	const groundedRanges = new Set(localEval.parsedEntries.map((entry) => `${entry.startTime}-${entry.endTime}`));
	const groundedClocks = journalClockPoints(journalBodyRaw);
	if (isToday && /\b(?:toi gio|den gio|toi bay gio|den bay gio|until now|up to now)\b/.test(normalizeSubjectKey(journalBodyRaw))) groundedClocks.add(formatClockMin(nowClockMin));
	const seenRanges = new Set<string>();
	const groundedAi = aiOut.entries.flatMap((entry) => {
		const start = parseClockMin(entry.startTime), end = parseClockMin(entry.endTime);
		if (start === null || end === null || start === end) return [];
		if (isToday && (start > nowClockMin || end > nowClockMin || end < start)) return [];
		const startTime = formatClockMin(start), endTime = formatClockMin(end), key = `${startTime}-${endTime}`;
		if ((!groundedRanges.has(key) && !(groundedClocks.has(startTime) && groundedClocks.has(endTime))) || seenRanges.has(key)) return [];
		seenRanges.add(key);
		return [{ ...entry, startTime, endTime, minutes: Math.min(720, (end - start + 1440) % 1440) }];
	});
	const aiEntries: JournalActivityEntry[] = (groundedAi.length ? groundedAi : localEval.parsedEntries).map((e, i) => ({
		id: `jai_${date}_${i}`,
		startTime: e.startTime,
		endTime: e.endTime,
		category: e.category,
		...(typeof e.subject === "string" && e.subject.trim() ? { subject: e.subject.trim().slice(0, 80) } : {}),
		title: String(e.title || "Logged activity").trim().slice(0, 140),
		minutes: Math.max(5, Math.min(720, Math.round(Number(e.minutes) || 30))),
		source: "ai_extracted",
	}));

	// Preserve editable manual entries and their IDs; models often return them again.
	const manualEntries = (opts.manualEntries ?? log?.actualEntries ?? []).filter((entry) => entry.source === "manual");
	const combinedEntries = [
		...manualEntries,
		...aiEntries.filter((entry) => !manualEntries.some((manual) =>
			manual.startTime === entry.startTime && manual.endTime === entry.endTime)),
		...localEntries.filter((entry) => entry.source !== "manual" && !aiEntries.some((item) => item.startTime === entry.startTime && item.endTime === entry.endTime) && !manualEntries.some((item) => item.startTime === entry.startTime && item.endTime === entry.endTime)),
	];

	const groundedEval = evaluatePlanVsActualLocal({ date, plan, log, config: current, journalText: "", manualEntries: combinedEntries.map((entry) => ({ ...entry, source: "manual" as const })), knownSubjects, now });
	const actualStudyMin = groundedEval.report.actualStudyMin;
	const scorable = groundedEval.report.scorable !== false;
	const mismatchedStudyMinutes = Math.round(Number(aiOut.actualStudyMin) || 0) !== actualStudyMin || (scorable && Math.round(Number(aiOut.adherencePct) || 0) !== groundedEval.report.adherencePct);
	const observedRealism = groundedEval.report.realismRatio;
	const suggestedRealismFactor = groundedEval.suggestedRealismFactor;

	const report: PlanComplianceReport = {
		date,
		evaluatedAt: new Date(now).toISOString(),
		evaluatedBy: "llm",
		modelLabel: resolved.modelLabel,
		adherencePct: groundedEval.report.adherencePct,
		scorable,
		plannedStudyMin: groundedEval.report.plannedStudyMin,
		actualStudyMin,
		realismRatio: Math.round(observedRealism * 100) / 100,
		...(mismatchedStudyMinutes ? { numericMismatch: true } : {}),
		summary: maskOut(aiOut.summary.trim()).slice(0, 600),
		strengths: aiOut.strengths.slice(0, 6).map((s) => maskOut(String(s).trim()).slice(0, 180)).filter(Boolean),
		frictionPoints: aiOut.frictionPoints.slice(0, 6).map((s) => maskOut(String(s).trim()).slice(0, 180)).filter(Boolean),
		nextDayAdvice: maskOut(aiOut.nextDayAdvice.trim()).slice(0, 260),
	};

	const latest = readPlannerConfig(filePath);
	const latestManual = opts.manualEntries === undefined
		? (latest.logs[date]?.actualEntries ?? []).filter((entry) => entry.source === "manual")
		: [];
	const mergedEntries = latestManual.length
		? [
			...combinedEntries,
			...latestManual.filter((entry) => !combinedEntries.some((item) => item.id === entry.id)),
		]
		: combinedEntries;
	const allowedExtraClocks = [...groundedClocks, ...manualEntries.flatMap((entry) => [entry.startTime, entry.endTime])];
	const sanitizedFormatted = shouldFormatJournal
		? sanitizeFormattedJournalText(aiOut.formattedJournal, journalBodyRaw, { allowedExtraClocks, discreet })
		: null;
	const updated = applyJournalEvaluationToConfig(latest, date, {
		journalText: sanitizedFormatted ?? (opts.journalText ?? latest.logs[date]?.journalText),
		entries: mergedEntries,
		report,
		suggestedRealismFactor,
		now,
	});
	savePlannerConfig(updated, filePath);

	return {
		snapshot: readPlannerSnapshot({ ...opts, date, now }),
		report,
		parsedEntries: mergedEntries,
		modelLabel: resolved.modelLabel,
		formattedJournalApplied: Boolean(sanitizedFormatted),
	};
}

// ─── 6. AI / Smart Lifestyle, Hobby, Gaming & Sleep Balance Optimizer ────────

const lifestyleSuggestionSchema = Type.Object({
	hobbies: Type.Array(Type.String()),
	dailyHobbyMin: Type.Number(),
	gameBudgetMin: Type.Number(),
	gameCutoffBeforeBedMin: Type.Number(),
	windDownBufferMin: Type.Number(),
	allowMiddayRecoveryNap: Type.Boolean(),
	postDinnerComaProtection: Type.Optional(Type.Boolean()),
	rationale: Type.String(),
	tips: Type.Array(Type.String()),
});

export async function suggestLifestyleBalanceServer(
	opts: PlannerReadOptions & {
		useAi?: boolean;
		preferredRole?: ModelRole;
		engineOverride?: PiEngine;
		signal?: AbortSignal;
	},
): Promise<{
	hobbies: string[];
	dailyHobbyMin: number;
	gameBudgetMin: number;
	gameCutoffBeforeBedMin: number;
	windDownBufferMin: number;
	allowMiddayRecoveryNap: boolean;
	postDinnerComaProtection: boolean;
	rationale: string;
	tips: string[];
	modelLabel: string;
}> {
	const now = opts.now ?? Date.now();
	const date = localDateString(now);
	const config = readPlannerConfig(opts.plannerFile);
	const band = INTENSITY_STUDY_BOUNDS[config.intensity];
	const sleep = config.lifestyle.sleep;
	const earlyWake = Boolean(sleep.earlyWakingIssue);
	const guard = config.lifestyle.wellnessGuardrail;
	const recentFoodComa = Object.values(config.logs).some((l) => Boolean(l.foodComaHitToday));
	const postDinnerShield = Boolean(sleep.postDinnerComaProtection || recentFoodComa || guard?.riskWindows?.includes("post_dinner_slump"));

	const localDailyHobby = Math.max(config.lifestyle.dailyHobbyMin, band.minHobbyMin);
	const localGame = Math.min(config.lifestyle.gameBudgetMin ?? 30, config.intensity === "healthy" ? 45 : config.intensity === "balanced" ? 30 : 20);
	const localCutoff = earlyWake ? 120 : 90;
	const localWindDown = earlyWake ? 45 : 30;
	const localTips: string[] = [
		`Keep ${localGame > 0 ? `gaming <= ${localGame}m and stop at least ${localCutoff}m` : "screens off"} before bed (${sleep.targetBedtime}).`,
		earlyWake
			? "Waking early at 4-5 AM: keep morning light exposure early, allow a 20-25m nap around 13:00 (seated or alarm across room), and avoid napping past 14:15."
			: "Protect your midday break right after lunch instead of forcing extra afternoon screen time.",
	];
	if (postDinnerShield) {
		localTips.push(
			"Post-dinner food coma (~20:00-21:00): keep dinner lighter in refined carbs, take a 15m brisk walk + cold water immediately after eating, and assign offline hobbies or light flashcards during the 20:00-21:15 dip.",
		);
	}
	if (guard?.enabled) {
		const wins = guard.riskWindows ?? ["late_night"];
		if (wins.includes("post_nap_wake") || wins.includes("early_morning_wake")) {
			localTips.push(
				`Post-nap / early-wake surge shield: prefrontal brakes lag 10-15m after waking (sleep inertia). Feet on floor <60s, phone outside bed, wash face cold water, and follow: ${guard.wakeUpAnchorProtocol || guard.replacementProtocol || "10m walk & start first desk micro-task standing"}.`,
			);
		} else {
			localTips.push(
				`Pre-commit high-risk windows (${wins.join(", ")}): replace immediately with ${guard.replacementProtocol || "10m walk, water & phone outside bedroom"}.`,
			);
		}
	}

	if (!opts.useAi) {
		return {
			hobbies: config.lifestyle.hobbies.length > 0 ? config.lifestyle.hobbies : ["Outdoor Walk / Sport", "Offline Reading"],
			dailyHobbyMin: localDailyHobby,
			gameBudgetMin: localGame,
			gameCutoffBeforeBedMin: localCutoff,
			windDownBufferMin: localWindDown,
			allowMiddayRecoveryNap: true,
			postDinnerComaProtection: postDinnerShield,
			rationale: `Calibrated for ${config.intensity} intensity${earlyWake ? " + early-waking continuity care" : ""}${postDinnerShield ? " + post-dinner coma buffer" : ""}${guard?.enabled ? " + wake/impulse transition anchors" : ""}.`,
			tips: localTips,
			modelLabel: "local:lifestyle-optimizer",
		};
	}

	const resolved = opts.engineOverride
		? { role: "prober" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts.preferredRole);
	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured for AI lifestyle optimization.");
	}

	const recentNotes = Object.values(config.logs)
		.sort((a, b) => b.date.localeCompare(a.date))
		.slice(0, 7)
		.map((l) => ({
			date: l.date,
			slept: l.actualBedtime,
			woke: l.actualWakeTime,
			energy: l.energyScore,
			early: l.wokeEarlyUnintended,
			foodComa: l.foodComaHitToday,
			urgesSurfed: l.urgesSurfed,
			urgeTriggerWindows: l.urgeTriggerWindows,
		}));

	interface LifestyleSuggestionOut {
		hobbies: string[];
		dailyHobbyMin: number;
		gameBudgetMin: number;
		gameCutoffBeforeBedMin: number;
		windDownBufferMin: number;
		allowMiddayRecoveryNap: boolean;
		postDinnerComaProtection?: boolean;
		rationale: string;
		tips: string[];
	}

	const res = await runPlannerSubmit<LifestyleSuggestionOut>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt:
			"You are an evidence-based behavioral, circadian & metabolic study coach. Design a sustainable balance covering hobbies, bounded gaming cutoff, post-dinner food coma prevention (post-meal 15m walk, lighter 20:00-21:15 cognitive load), sleep-inertia wake/post-nap impulse stabilization (<60s feet-on-floor anchor, phone outside bed, 10-15m urge surfing delay), and early-waking consolidation. Call submit_lifestyle_balance once. Keep outward timeline advice practical, non-judgmental, and discreet.",
		promptText: JSON.stringify({
			intensity: config.intensity,
			currentLifestyle: config.lifestyle,
			recentSleepLogs: recentNotes,
		}),
		toolName: "submit_lifestyle_balance",
		toolDescription: "Submit calibrated lifestyle, food coma buffer, gaming cutoff, and sleep/impulse transition settings.",
		parameters: lifestyleSuggestionSchema,
		signal: opts.signal,
		fill: (raw) => raw as LifestyleSuggestionOut,
		validate: (v) => (v.rationale?.trim() ? null : "Provide rationale."),
	});

	return {
		hobbies: res.hobbies.slice(0, 8).map((h) => String(h).trim()).filter(Boolean),
		dailyHobbyMin: Math.max(20, Math.min(180, Math.round(res.dailyHobbyMin || localDailyHobby))),
		gameBudgetMin: Math.max(0, Math.min(120, Math.round(res.gameBudgetMin || 0))),
		gameCutoffBeforeBedMin: Math.max(45, Math.min(180, Math.round(res.gameCutoffBeforeBedMin || 90))),
		windDownBufferMin: Math.max(20, Math.min(60, Math.round(res.windDownBufferMin || 35))),
		allowMiddayRecoveryNap: Boolean(res.allowMiddayRecoveryNap),
		postDinnerComaProtection: Boolean(res.postDinnerComaProtection ?? postDinnerShield),
		rationale: res.rationale.trim().slice(0, 450),
		tips: res.tips.slice(0, 6).map((t) => String(t).trim()).filter(Boolean),
		modelLabel: resolved.modelLabel,
	};
}

// ─── 7. Scientific Cognitive & Learning Capacity Diagnostics ─────────────────

const QUIZ_RESULT_TOOLS = new Set(["quiz", "probe", "mcq", "mcq_batch", "explain", "recall"]);

function collectQuizAndPracticeSamples(opts: {
	sessions: readonly PlannerSessionSummary[];
	knownSubjects: readonly string[];
	chatsDir?: string;
}): {
	quizSamples: QuizConfidenceSample[];
	practiceSamples: PracticeOutcomeSample[];
	recallExplainCount: number;
	recallBySubject: Record<string, SubjectRecallEvidence>;
	subjectBySessionId: Map<string, string>;
	recallAnswerIds: Set<string>;
	recallFlags: Array<{ id: string; chatId: string; verdict: RecallScanResult["verdict"] }>;
	recallObservations: Map<string, { observation: RecallObservation; draft?: MistakeDraft }>;
	recallUnassignedExamples: Array<{ chatId: string; sourceMessageId?: string; toolCallId?: string }>;
} {
	const quizSamples: QuizConfidenceSample[] = [];
	const practiceSamples: PracticeOutcomeSample[] = [];
	let recallExplainCount = 0;
	const recallBySubject: Record<string, SubjectRecallEvidence> = {};
	const subjectBySessionId = new Map<string, string>();
	const recallAnswerIds = new Set<string>();
	const recallFlags: Array<{ id: string; chatId: string; verdict: RecallScanResult["verdict"] }> = [];
	const recallObservations = new Map<string, { observation: RecallObservation; draft?: MistakeDraft }>();
	const unassigned = new Map<string, { chatId: string; sourceMessageId?: string; toolCallId?: string }>();
	const evidenceFor = (subject: string) => recallBySubject[normalizeSubjectKey(subject)] ??= { responses: 0, assessed: 0, correct: 0, partial: 0, wrong: 0, dontKnow: 0, uncertain: 0 };

	const pushQuizDetail = (detail: Record<string, unknown>, origin: string, subject: string | undefined, sessionTitle: string, answerId?: string) => {
		if (detail.dismissed || detail.byVoice) return;
		if (origin === "explain" || origin === "recall" || origin === "coding_question") {
			recallExplainCount++;
		}
		const dontKnow = Boolean(detail.dontKnow);
		const isGraded = detail.correct === true || detail.correct === false || dontKnow;
		if (!isGraded) return;
		const conf =
			!dontKnow && typeof detail.confidence === "number" && Number.isFinite(detail.confidence)
				? Math.max(0, Math.min(100, Math.round(detail.confidence)))
				: null;
		quizSamples.push({
			...(subject ? { subject } : {}),
			sessionTitle,
			confidencePct: conf,
			correct: detail.correct === true,
			dontKnow,
			origin,
			answerId,
		});
	};

	for (const s of opts.sessions) {
		const chat = readChatSafe(s.id, opts.chatsDir);
		if (!chat) continue;
		const sessionTitle = chat.title || s.title;
		const contextText = extractFirstUserMessageText(chat);
		const subject = matchKnownSubject(sessionTitle, opts.knownSubjects, contextText);
		const recallSubject = matchRecallSubject(sessionTitle, opts.knownSubjects, contextText);
		if (recallSubject) subjectBySessionId.set(s.id, recallSubject);
		const msgs = Array.isArray(chat.messages) ? chat.messages : [];
		const drafts = new Map(collectRecallCandidates(s.id, chat.messages).map((candidate) => [candidate.draft.id, candidate.draft]));
		const questionTimes = new Map<string, { time: number | null; sourceMessageId?: string }>();
		let lastProblemTs: number | null = null;
		let firstAttemptTs: number | null = null;
		const concludedCallIds = new Set<string>();

		for (const m of msgs as Array<Record<string, unknown>>) {
			const ts = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : null;
			if (m.role === "user" && lastProblemTs !== null && firstAttemptTs === null && ts !== null && ts > lastProblemTs) {
				firstAttemptTs = ts;
			}
			const content = Array.isArray(m.content) ? m.content : [];
			for (const blk of content as Array<Record<string, unknown>>) {
				if (blk.type !== "toolCall") continue;
				const callName = typeof blk.name === "string" ? blk.name : "";
				if ((callName === "recall" || callName === "explain") && typeof blk.id === "string") questionTimes.set(blk.id, { time: ts, ...(typeof m.id === "string" ? { sourceMessageId: m.id } : {}) });
				if (callName === "problem" && ts !== null) {
					lastProblemTs = ts;
					firstAttemptTs = null;
				} else if (callName === "conclude") {
					const args = (blk.arguments && typeof blk.arguments === "object" ? blk.arguments : {}) as Record<string, unknown>;
					const outcome = typeof args.outcome === "string" ? args.outcome : "";
					if (outcome === "solved" || outcome === "solvedWithHints" || outcome === "movedOn" || outcome === "surrendered") {
						if (typeof blk.id === "string" && blk.id) concludedCallIds.add(blk.id);
						const durMin = resolveProblemDurationMin(ts, lastProblemTs, firstAttemptTs);
						practiceSamples.push({
							...(subject ? { subject } : {}),
							sessionTitle,
							outcome,
							rung: typeof args.rung === "string" ? args.rung : null,
							missClass: typeof args.missClass === "string" ? args.missClass : null,
							durationMin: durMin,
						});
						lastProblemTs = null;
						firstAttemptTs = null;
					}
				}
			}

			if (m.role !== "toolResult") continue;
			const toolName = typeof m.toolName === "string" ? m.toolName : "";
			if (m.isError) continue;
			const details = m.details as Record<string, unknown> | undefined;
			if ((toolName === "recall" || toolName === "explain") && typeof m.toolCallId === "string" && details && !details.dismissed && !details.byVoice) {
				const id = `${s.id}:${m.toolCallId}`;
				recallAnswerIds.add(id);
				if (recallSubject) {
					const draft = drafts.get(id), start = questionTimes.get(m.toolCallId);
					const elapsedMs = start?.time != null && ts !== null && ts >= start.time ? ts - start.time : undefined;
					const timing = details.recallTiming as { timerMs?: unknown; interrupted?: unknown } | undefined;
					const timerMs = timing && timing.interrupted !== true && typeof timing.timerMs === "number" && Number.isFinite(timing.timerMs) && timing.timerMs >= 0 ? timing.timerMs : undefined;
					const help = details.recallHelp === "independent" || details.recallHelp === "assisted" ? details.recallHelp : "unknown";
					if (!recallObservations.has(id)) evidenceFor(recallSubject).responses++;
					const question = draft?.question.normalize("NFC").trim();
					const promptKey = question ? createHash("sha256").update(question).digest("hex") : undefined;
					recallObservations.set(id, { observation: { id, chatId: s.id, toolCallId: m.toolCallId, askedAt: start?.time ?? undefined, promptKey, ...(start?.sourceMessageId ? { sourceMessageId: start.sourceMessageId } : {}), subject: recallSubject, answeredAt: draft?.answeredAt ?? (typeof details.answeredAt === "string" ? details.answeredAt : ts !== null ? new Date(ts).toISOString() : ""), ...(elapsedMs !== undefined ? { elapsedMs } : {}), ...(timerMs !== undefined ? { timerMs } : {}), help }, ...(draft ? { draft } : {}) });
				} else { const start = questionTimes.get(m.toolCallId); unassigned.set(id, { chatId: s.id, toolCallId: m.toolCallId, ...(start?.sourceMessageId ? { sourceMessageId: start.sourceMessageId } : {}) }); }
			}
			if (toolName === "flag_mistake" && details && typeof details.targetToolCallId === "string" && typeof details.verdict === "string" && ["correct", "partial", "wrong", "dont_know", "uncertain"].includes(details.verdict)) {
				recallFlags.push({ id: `${s.id}:${details.targetToolCallId}`, chatId: s.id, verdict: details.verdict as RecallScanResult["verdict"] });
			}

			if (QUIZ_RESULT_TOOLS.has(toolName) || toolName === "coding_question") {
				if (!details || typeof details !== "object") continue;
				if (Array.isArray(details.batch)) {
					for (const item of details.batch as Array<Record<string, unknown>>) {
						if (item && typeof item === "object") pushQuizDetail(item, toolName, subject, sessionTitle, typeof m.toolCallId === "string" ? `${s.id}:${m.toolCallId}` : undefined);
					}
				} else {
					pushQuizDetail(details, toolName, subject, sessionTitle, typeof m.toolCallId === "string" ? `${s.id}:${m.toolCallId}` : undefined);
				}
			} else if (toolName === "conclude") {
				const callId = typeof m.toolCallId === "string" ? m.toolCallId : "";
				if (callId && concludedCallIds.has(callId)) continue;
				if (!details || typeof details !== "object") continue;
				const outcome = typeof details.outcome === "string" ? details.outcome : "";
				if (outcome === "solved" || outcome === "solvedWithHints" || outcome === "movedOn" || outcome === "surrendered") {
					const durMin = resolveProblemDurationMin(ts, lastProblemTs, firstAttemptTs);
					practiceSamples.push({
						...(subject ? { subject } : {}),
						sessionTitle,
						outcome,
						rung: typeof details.rung === "string" ? details.rung : null,
						missClass: typeof details.missClass === "string" ? details.missClass : null,
						durationMin: durMin,
					});
					lastProblemTs = null;
					firstAttemptTs = null;
				}
			}
		}
	}

	return { quizSamples, practiceSamples, recallExplainCount, recallBySubject, subjectBySessionId, recallAnswerIds, recallFlags, recallObservations, recallUnassignedExamples: [...unassigned.values()] };
}

export function readPlannerLearningCapacityServer(
	opts?: PlannerReadOptions & { chatsDir?: string; date?: string },
): {
	report: LearningCapacityReport;
	signals: PlannerPersonalSignals;
	config: PlannerConfig;
	aiAvailability: ReturnType<typeof getPlannerAiAvailability>;
	/** Internal sources for the opt-in, per-subject grouping preview. */
	recallSources: RecallGroupSource[];
} {
	const now = opts?.now ?? Date.now();
	const date = isValidDateString(opts?.date) ? opts!.date : localDateString(now);
	const config = readPlannerConfig(opts?.plannerFile);
	const signals = buildPlannerPersonalSignals(config, { ...opts, date, now });

	const isolatedTestMode = Boolean(opts?.plannerFile && !opts.flashcardsFile);
	let graphNodeCount = 0;
	let graphChainCount = 0;
	let graphFsrs: GraphFsrsSummary = emptyGraphFsrsSummary();
	let fsrsWeights: number[] | undefined;
	let fsrsReviewRatings: number[] = [];
	let fsrsRecallAnswerIds: string[] = [];

	try {
		const flashcards = isolatedTestMode ? null : readFlashcardsSnapshot(opts?.flashcardsFile);
		if (flashcards) {
			if (Array.isArray(flashcards.settings?.weights)) {
				fsrsWeights = flashcards.settings.weights.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
			}
			if (Array.isArray(flashcards.reviews)) {
				fsrsRecallAnswerIds = (flashcards.reviews as Array<Record<string, unknown>>).flatMap((review) => review?.source === "recall" && typeof review.requestId === "string" && review.requestId.startsWith("recall:") ? [review.requestId.slice(7)] : []);
				fsrsReviewRatings = (flashcards.reviews as Array<Record<string, unknown>>)
					.map((r) => Number(r?.rating))
					.filter((n) => Number.isFinite(n) && n >= 1 && n <= 4);
			}
		}
		if (!isolatedTestMode) {
			const g = graphView();
			graphNodeCount = g.propositions.length;
			graphChainCount = g.chains.length;
			if (flashcards && graphNodeCount > 0) {
				graphFsrs = computeGraphFsrsSummary({ nodes: g.propositions, chains: g.chains }, flashcards, now);
			}
		}
	} catch {
		// ignore uninitialized graph/flashcards
	}

	const sessions = opts?.plannerFile && !opts.chatsDir ? [] : resolveChatsFallback(opts?.chatsDir, Number.MAX_SAFE_INTEGER);
	const knownSubjects = [
		...signals.subjectSignals.map((s) => s.label),
		...config.milestones.map((m) => m.subject),
	];
	const { quizSamples, practiceSamples, recallExplainCount, recallBySubject, subjectBySessionId, recallAnswerIds, recallFlags, recallObservations, recallUnassignedExamples } = collectQuizAndPracticeSamples({
		sessions,
		knownSubjects,
		chatsDir: opts?.chatsDir,
	});
	// Scan assessments stay separate from FSRS/quiz scores and are attributed
	// through the original session ID, never guessed from the answer text.
	const evidenceDir = path.dirname(opts?.plannerFile ?? defaultPlannerPath());
	const assessments = new Map<string, { chatId: string; verdict: RecallScanResult["verdict"]; draft?: MistakeDraft; topic?: string; errorType?: string; feedback?: string }>();
	try {
		const scan = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ evidenceDir, "recall-scan.json"), "utf8")) as Partial<RecallScanState>;
		for (const result of Array.isArray(scan.results) ? scan.results : []) {
			if (result.id && result.draft?.chatId) assessments.set(result.id, { chatId: result.draft.chatId, verdict: result.verdict, draft: result.draft, topic: result.topic, errorType: result.errorType, feedback: result.missing });
		}
	} catch { /* optional scan */ }
	try {
		const live = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ evidenceDir, "recall-live-grades.json"), "utf8")) as Array<{ result?: RecallScanResult }>;
		for (const entry of Array.isArray(live) ? live : []) {
			const result = entry.result;
			if (result?.id && result.draft?.chatId) assessments.set(result.id, { chatId: result.draft.chatId, verdict: result.verdict, draft: result.draft, topic: result.topic, errorType: result.errorType, feedback: result.missing });
		}
	} catch { /* optional live assessments */ }
	for (const flag of recallFlags) assessments.set(flag.id, { ...assessments.get(flag.id), chatId: flag.chatId, verdict: flag.verdict });
	for (const [id, { chatId, verdict, draft, topic, errorType, feedback }] of assessments) {
			const subject = subjectBySessionId.get(chatId);
			if (!subject || !recallAnswerIds.has(id) || !["correct", "partial", "wrong", "dont_know", "uncertain"].includes(verdict)) continue;
			const row = recallObservations.get(id);
			if (draft && row && (!row.draft || recallFingerprint(draft) !== recallFingerprint(row.draft))) { row.observation.staleAssessment = true; continue; }
			if (row) Object.assign(row.observation, { verdict, source: "ai", ...(topic ? { topic } : {}), ...(errorType ? { errorType } : {}), ...(feedback ? { feedback: feedback.slice(0, 700) } : {}) });
			const key = normalizeSubjectKey(subject);
			const evidence = recallBySubject[key] ??= { responses: 0, assessed: 0, correct: 0, partial: 0, wrong: 0, dontKnow: 0, uncertain: 0 };
			evidence.assessed++;
			if (verdict === "dont_know") evidence.dontKnow++;
			else evidence[verdict]++;
	}
	for (const override of readRecallOverrides(evidenceDir)) {
		const row = recallObservations.get(override.id);
		if (!row) continue;
		if (!row.draft || recallFingerprint(row.draft) !== override.fingerprint) { row.observation.staleAssessment = true; continue; }
		if (override.verdict) {
			const evidence = recallBySubject[normalizeSubjectKey(row.observation.subject)];
			const previous = row.observation.verdict;
			if (evidence) {
				if (previous) { const key = previous === "dont_know" ? "dontKnow" : previous; evidence[key] = Math.max(0, evidence[key] - 1); }
				else evidence.assessed++;
				const key = override.verdict === "dont_know" ? "dontKnow" : override.verdict; evidence[key]++;
			}
			row.observation.verdict = override.verdict as RecallVerdict; row.observation.source = "user"; row.observation.confirmedAt = Date.parse(override.updatedAt); row.observation.staleAssessment = false;
		}
		if (override.help) row.observation.help = override.help;
		if (override.timerMs !== undefined) row.observation.timerMs = override.timerMs;
	}
	const recallObservationsBySubject: Record<string, RecallObservation[]> = {};
	for (const { observation } of recallObservations.values()) (recallObservationsBySubject[normalizeSubjectKey(observation.subject)] ??= []).push(observation);
	const mistakes: MistakeRecord[] = opts?.mistakesFile
		? readMistakes(opts.mistakesFile)
		: isolatedTestMode
			? []
			: readMistakes();

	const report = computeLearningCapacityReport({
		config,
		signals,
		graphFsrs,
		fsrsWeights,
		fsrsReviewRatings,
		fsrsRecallAnswerIds,
		graphNodeCount,
		graphChainCount,
		quizSamples,
		practiceSamples,
		recallExplainCount,
		recallBySubject,
		recallObservationsBySubject,
		pastChatSessionCount: sessions.length,
		mistakes,
		now,
	});
	const recallSources: RecallGroupSource[] = [...recallObservations.values()].map(({ observation, draft }) => ({ observation, fingerprint: createHash("sha256").update(JSON.stringify([draft ? recallFingerprint(draft) : null, observation.verdict, observation.source, observation.topic, observation.errorType, observation.feedback, observation.staleAssessment])).digest("hex") }));
	report.dataCoverage.recallAnswers = recallAnswerIds.size;
	report.dataCoverage.recallAssigned = recallObservations.size;
	report.dataCoverage.recallUnassigned = Math.max(0, recallAnswerIds.size - recallObservations.size);
	report.dataCoverage.recallUnassignedExamples = recallUnassignedExamples;
	const approved = readRecallGroups(evidenceDir);
	for (const row of report.subjectBreakdown) {
		const groups = approved.find((entry) => entry.subject === row.subject)?.groups ?? [];
		const sources = recallSources.filter((entry) => normalizeSubjectKey(entry.observation.subject) === normalizeSubjectKey(row.subject));
		row.approvedRecallGroups = { last30: projectRecallGroups(groups, sources, "last30", now), allTime: projectRecallGroups(groups, sources, "allTime", now) };
	}

	return {
		report,
		signals,
		config,
		aiAvailability: getPlannerAiAvailability(),
		recallSources,
	};
}

/** AI receives only approved, still-current semantic groups; raw statistics stay descriptive. */
export function capacitySubjectsForAi(report: LearningCapacityReport): LearningCapacityReport["subjectBreakdown"] {
	return report.subjectBreakdown.map((row) => ({
		...row,
		recallInsights: { ...row.recallInsights, patterns: [], allTimePatterns: [] },
		approvedRecallGroups: row.approvedRecallGroups ? {
			last30: row.approvedRecallGroups.last30.filter((group) => !group.stale),
			allTime: row.approvedRecallGroups.allTime.filter((group) => !group.stale),
		} : undefined,
	}));
}

export function calibratePlannerFromCapacityServer(
	opts?: PlannerReadOptions & { chatsDir?: string; date?: string },
): { snapshot: PlannerSnapshotResponse; report: LearningCapacityReport } {
	const now = opts?.now ?? Date.now();
	const date = isValidDateString(opts?.date) ? opts!.date : localDateString(now);
	const { report } = readPlannerLearningCapacityServer({ ...opts, date, now });
	const snapshot = patchPlannerConfig({ realismFactor: report.recommendedRealismFactor }, { ...opts, now });
	return { snapshot, report };
}

const capacityDiagnosisSchema = Type.Object({
	summary: Type.String(),
	strengths: Type.Array(Type.String()),
	bottlenecks: Type.Array(Type.String()),
	neuroProtocols: Type.Array(Type.String()),
	suggestedPaceNote: Type.String(),
	suggestedScore: Type.Optional(Type.Object({
		score: Type.Number({ minimum: 0, maximum: 100 }),
		reason: Type.String(),
		evidenceIds: Type.Array(Type.String(), { maxItems: 8 }),
	})),
});

type CapacityDiagnosisOptions = PlannerReadOptions & {
	chatsDir?: string;
	date?: string;
	preferredRole?: ModelRole;
	engineOverride?: PiEngine;
	signal?: AbortSignal;
	previewRevision?: string;
};

const CAPACITY_DIAGNOSIS_PROMPT = `Interpret this learner's Learning Capacity report. Submit one short diagnosis with strengths, bottlenecks and practical study suggestions. Reply in the primary language of the learner's subjects.
Recall accounts for a small, evidence-weighted adjustment to the composite. Topic groups can overlap. Distinguish provisional AI grades, learner confirmations, and help status. A sample does not measure independent performance when help is unknown. No numbers, file names or answer IDs may be invented.
Optionally offer a separate advisory score on the same 0–100 scale with a reason and IDs from the supplied examples. Omit the score when the evidence is insufficient. Evidence IDs let the learner open original answers and review their ratings. The score is advisory and cannot change the planner or grades.`;

function prepareCapacityDiagnosis(opts?: CapacityDiagnosisOptions) {
	const now = opts?.now ?? Date.now();
	const date = isValidDateString(opts?.date) ? opts!.date : localDateString(now);
	const { report, recallSources } = readPlannerLearningCapacityServer({ ...opts, date, now });
	const resolved = opts?.engineOverride
		? { role: "prober" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts?.preferredRole);
	if (!resolved || (opts?.preferredRole && !opts.engineOverride && resolved.role !== opts.preferredRole)) {
		throw new PlannerAiUnavailable("The selected AI model is unavailable (open Settings → Models).");
	}
	const examples = recallSources
		.filter(({ observation }) => observation.verdict && !observation.staleAssessment)
		.sort((a, b) => b.observation.answeredAt.localeCompare(a.observation.answeredAt) || a.observation.id.localeCompare(b.observation.id))
		.slice(0, 8)
		.map(({ observation }, i) => ({
			id: `answer-${i + 1}`,
			sourceId: observation.id,
			subject: observation.subject,
			topic: observation.topic?.slice(0, 160),
			grade: observation.verdict,
			gradedBy: observation.source,
			help: observation.help ?? "unknown",
			feedback: observation.feedback?.slice(0, 250),
		}));
	const payload = {
		composite: report.compositeScore,
		legacyComposite: report.legacyCompositeScore,
		recallContribution: report.recallContribution,
		dimensions: report.dimensions.map(({ title, score, sampleCount, primaryMetric }) => ({ title, score, sampleCount, primaryMetric })),
		subjects: capacitySubjectsForAi(report).slice(0, 8).map((row) => ({
			subject: row.subject,
			recall: row.recallCapacity,
			practiceSolveRate: row.solveRatePct,
			fsrsRetention: row.retentionPct,
			groups: row.approvedRecallGroups?.last30.slice(0, 5).map(({ name, count, distribution }) => ({ name, count, distribution })),
		})),
		examples: examples.map(({ sourceId, ...example }) => { void sourceId; return example; }),
	};
	const promptText = JSON.stringify(payload, null, 2);
	const revision = createHash("sha256").update(JSON.stringify([
		date, resolved.modelLabel, resolved.role, CAPACITY_DIAGNOSIS_PROMPT, capacityDiagnosisSchema, payload,
		examples.map(({ sourceId }) => sourceId),
	])).digest("hex");
	const cost = resolved.engine.model.cost;
	const inputTokens = Math.ceil((CAPACITY_DIAGNOSIS_PROMPT.length + promptText.length + JSON.stringify(capacityDiagnosisSchema).length) / 3);
	const outputTokens = 700;
	const estimateUsd = cost?.input > 0 && cost?.output > 0 ? (inputTokens * cost.input + outputTokens * cost.output) / 1_000_000 : null;
	return { report, resolved, examples, promptText, preview: {
		revision, modelLabel: resolved.modelLabel, systemPrompt: CAPACITY_DIAGNOSIS_PROMPT, payload,
		responseSchema: capacityDiagnosisSchema, estimateUsd, inputTokens, outputTokens,
	} };
}

export function previewLearningCapacityDiagnosisServer(opts?: CapacityDiagnosisOptions) {
	return prepareCapacityDiagnosis(opts).preview;
}

export async function diagnoseLearningCapacityWithAiServer(
	opts?: CapacityDiagnosisOptions,
): Promise<{ report: LearningCapacityReport; diagnosis: CapacityAiDiagnosis }> {
	const { report, resolved, examples, promptText, preview } = prepareCapacityDiagnosis(opts);
	if (opts?.previewRevision !== undefined && opts.previewRevision !== preview.revision) {
		throw new Error("The report or model changed. Preview the request again before sending.");
	}
	const sourceIds = new Map(examples.map(({ id, sourceId }) => [id, sourceId]));
	const res = await runPlannerSubmit<Omit<CapacityAiDiagnosis, "modelLabel">>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt: CAPACITY_DIAGNOSIS_PROMPT,
		promptText,
		toolName: "submit_capacity_diagnosis",
		toolDescription: "Submit the diagnosis and optionally an advisory score with evidence.",
		parameters: capacityDiagnosisSchema,
		signal: opts?.signal,
		fill: (raw) => raw as Omit<CapacityAiDiagnosis, "modelLabel">,
		validate: (v) => {
			if (!v.summary?.trim()) return "Provide a diagnosis summary.";
			if (v.suggestedScore && (!v.suggestedScore.reason.trim() || !v.suggestedScore.evidenceIds.length ||
				v.suggestedScore.evidenceIds.some((id) => !sourceIds.has(id)))) return "Use only the supplied evidence IDs, or omit the score.";
			return null;
		},
	});
	return {
		report,
		diagnosis: {
			summary: res.summary.trim().slice(0, 700),
			strengths: (res.strengths ?? []).slice(0, 4).map((item) => item.trim()).filter(Boolean),
			bottlenecks: (res.bottlenecks ?? []).slice(0, 4).map((item) => item.trim()).filter(Boolean),
			neuroProtocols: (res.neuroProtocols ?? []).slice(0, 4).map((item) => item.trim()).filter(Boolean),
			suggestedPaceNote: String(res.suggestedPaceNote ?? "").trim().slice(0, 260),
			modelLabel: resolved.modelLabel,
			...(res.suggestedScore ? { suggestedScore: {
				score: res.suggestedScore.score,
				reason: res.suggestedScore.reason.trim().slice(0, 400),
				evidenceIds: [...new Set(res.suggestedScore.evidenceIds)].map((id) => sourceIds.get(id)!),
			} } : {}),
		},
	};
}

// ─── 8. Conversational AI Coach Side Chat (Auto-Patch Schedule & Routine) ────

const coachTurnSchema = Type.Object({
	reply: Type.String({ description: "Warm, concrete coaching reply citing actual user metrics, files, sleep or graph state." }),
	shouldApplyChanges: Type.Boolean({ description: "True if applying edits to today's schedule/routine, today check-in log, or persistent lifestyle/habits." }),
	changesSummary: Type.Optional(Type.String({ description: "Concise summary of applied updates." })),
	sessionOperations: Type.Optional(Type.Array(Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), notes: Type.Optional(Type.String()), pinned: Type.Optional(Type.Boolean()), archived: Type.Optional(Type.Boolean()) }))),
	graphNodeOperations: Type.Optional(Type.Array(Type.Object({ id: Type.String(), name: Type.Optional(Type.String()), statement: Type.Optional(Type.String()) }))),
	settingsOperations: Type.Optional(Type.Array(Type.Object({ section: Type.Union([Type.Literal("general"), Type.Literal("chat"), Type.Literal("agent"), Type.Literal("appearance"), Type.Literal("graph"), Type.Literal("compaction"), Type.Literal("models"), Type.Literal("dictation"), Type.Literal("claudeCode")]), patchJson: Type.String({ description: "JSON object containing only the settings to change." }) }))),
	habitCountOperations: Type.Optional(Type.Array(Type.Object({ action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")]), date: Type.String(), id: Type.Optional(Type.String()), name: Type.Optional(Type.String()), count: Type.Optional(Type.Number()) }))),
	regenerateTodaySchedule: Type.Optional(Type.Boolean({ description: "Recompute today's blocks smoothly with updated settings/focus/hours." })),
	examTimetableOperations: Type.Optional(Type.Array(Type.Object({
		action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")]),
		id: Type.Optional(Type.String()), title: Type.Optional(Type.String()), date: Type.Optional(Type.String()),
		startTime: Type.Optional(Type.String()), endTime: Type.Optional(Type.String()), location: Type.Optional(Type.String()),
		courseCode: Type.Optional(Type.String()), examType: Type.Optional(Type.String()), format: Type.Optional(Type.String()),
		session: Type.Optional(Type.String()), seat: Type.Optional(Type.String()), notes: Type.Optional(Type.String()),
	}))),
	weeklyEventOperations: Type.Optional(Type.Array(Type.Object({
		action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")]),
		id: Type.Optional(Type.String()), dayOfWeek: Type.Optional(Type.Union(WEEKDAYS.map((d) => Type.Literal(d)) as never)),
		startTime: Type.Optional(Type.String()), endTime: Type.Optional(Type.String()), title: Type.Optional(Type.String()),
		category: Type.Optional(Type.Union([Type.Literal("class"), Type.Literal("club"), Type.Literal("work"), Type.Literal("commute"), Type.Literal("other")])),
	}))),
	milestoneOperations: Type.Optional(Type.Array(Type.Object({
		action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")]), id: Type.Optional(Type.String()),
		title: Type.Optional(Type.String()), subject: Type.Optional(Type.String()), dueDate: Type.Optional(Type.String()),
		kind: Type.Optional(Type.Union([Type.Literal("exam"), Type.Literal("competition"), Type.Literal("project"), Type.Literal("deadline")])),
		priority: Type.Optional(Type.Number()), cognitiveLoad: Type.Optional(Type.Union([Type.Literal("heavy"), Type.Literal("medium"), Type.Literal("light")])),
		estimatedHours: Type.Optional(Type.Number()), completedHours: Type.Optional(Type.Number()), notes: Type.Optional(Type.String()),
		clusterIds: Type.Optional(Type.Array(Type.String())),
		syllabusTopics: Type.Optional(Type.Array(Type.Object({ id: Type.String(), title: Type.String(), estHours: Type.Number(), done: Type.Boolean() }))),
	}))),
	journalOperations: Type.Optional(Type.Array(Type.Object({
		action: Type.Union([Type.Literal("update"), Type.Literal("delete")]), date: Type.String(),
		deleteTarget: Type.Optional(Type.Union([Type.Literal("journal"), Type.Literal("audit"), Type.Literal("entry")])), entryId: Type.Optional(Type.String()),
		journalText: Type.Optional(Type.String()), note: Type.Optional(Type.String()),
		energyScore: Type.Optional(Type.Number()), sleepQuality: Type.Optional(Type.Number()),
		auditSummary: Type.Optional(Type.String()), auditAdvice: Type.Optional(Type.String()), auditAdherencePct: Type.Optional(Type.Number()),
		auditStrengths: Type.Optional(Type.Array(Type.String())), auditFriction: Type.Optional(Type.Array(Type.String())),
		entries: Type.Optional(Type.Array(Type.Object({ id: Type.String(), startTime: Type.String(), endTime: Type.String(), title: Type.String(), category: Type.Union([Type.Literal("study"), Type.Literal("class"), Type.Literal("sleep"), Type.Literal("meal"), Type.Literal("hobby"), Type.Literal("rest"), Type.Literal("distraction"), Type.Literal("other")]), minutes: Type.Number(), subject: Type.Optional(Type.String()), source: Type.Union([Type.Literal("manual"), Type.Literal("parsed_text"), Type.Literal("ai_extracted")]) }))),
	}))),
	todayOverridePatch: Type.Optional(
		Type.Object({
			wakeTime: Type.Optional(Type.String({ description: "HH:MM" })),
			sleepTime: Type.Optional(Type.String({ description: "HH:MM" })),
			meals: Type.Optional(
				Type.Array(
					Type.Object({
						label: Type.String(),
						startTime: Type.String(),
						durationMin: Type.Number(),
					}),
				),
			),
			focusSubjects: Type.Optional(Type.Array(Type.String())),
			studyTargetHoursOverride: Type.Optional(Type.Number()),
			note: Type.Optional(Type.String()),
			blocks: Type.Optional(
				Type.Array(
					Type.Object({
						startTime: Type.String({ description: "HH:MM" }),
						endTime: Type.String({ description: "HH:MM" }),
						type: Type.Union([
							Type.Literal("study"),
							Type.Literal("hobby"),
							Type.Literal("break"),
							Type.Literal("meal"),
							Type.Literal("fixed"),
							Type.Literal("sleep"),
						]),
						subject: Type.Optional(Type.String()),
						title: Type.String(),
						cognitiveLoad: Type.Optional(Type.Union([Type.Literal("heavy"), Type.Literal("medium"), Type.Literal("light")])),
						reason: Type.Optional(Type.String()),
						actionTopic: Type.Optional(Type.String()),
					}),
				),
			),
		}),
	),
	todayLogPatch: Type.Optional(
		Type.Object({
			energyScore: Type.Optional(Type.Number()),
			sleepQuality: Type.Optional(Type.Number()),
			hobbyDone: Type.Optional(Type.Boolean()), mealsOk: Type.Optional(Type.Boolean()), sleepOnTarget: Type.Optional(Type.Boolean()),
			note: Type.Optional(Type.String()),
			actualBedtime: Type.Optional(Type.String()),
			actualWakeTime: Type.Optional(Type.String()),
			wokeEarlyUnintended: Type.Optional(Type.Boolean()),
			foodComaHitToday: Type.Optional(Type.Boolean()),
			urgesSurfed: Type.Optional(Type.Number()),
			urgeTriggerWindows: Type.Optional(Type.Array(Type.String())),
		}),
	),
	lifestylePatch: Type.Optional(
		Type.Object({
			intensity: Type.Optional(Type.Union([Type.Literal("healthy"), Type.Literal("balanced"), Type.Literal("intensive")])),
			sleep: Type.Optional(
				Type.Object({
					currentBedtime: Type.Optional(Type.String()),
					targetBedtime: Type.Optional(Type.String()),
					targetSleepHours: Type.Optional(Type.Number()),
					shiftStepMinPerDay: Type.Optional(Type.Number()),
					peakFocusWindow: Type.Optional(
						Type.Union([Type.Literal("auto"), Type.Literal("morning"), Type.Literal("afternoon"), Type.Literal("evening")]),
					),
					earlyWakingIssue: Type.Optional(Type.Boolean()),
					preferredWakeTime: Type.Optional(Type.String()),
					windDownBufferMin: Type.Optional(Type.Number()),
					allowMiddayRecoveryNap: Type.Optional(Type.Boolean()),
					postDinnerComaProtection: Type.Optional(Type.Boolean()),
					eveningDrowsyStart: Type.Optional(Type.String()),
				}),
			),
			meals: Type.Optional(
				Type.Array(
					Type.Object({
						label: Type.String(),
						startTime: Type.String(),
						durationMin: Type.Number(),
					}),
				),
			),
			hobbies: Type.Optional(Type.Array(Type.String())),
			dailyHobbyMin: Type.Optional(Type.Number()),
			blockDurationMin: Type.Optional(Type.Number()), breakDurationMin: Type.Optional(Type.Number()), strictSwitchWarning: Type.Optional(Type.Boolean()), dailyMaxSubjects: Type.Optional(Type.Number()),
			gameBudgetMin: Type.Optional(Type.Number()),
			gameCutoffBeforeBedMin: Type.Optional(Type.Number()),
			wellnessGuardrail: Type.Optional(
				Type.Object({
					enabled: Type.Optional(Type.Boolean()),
					riskWindows: Type.Optional(Type.Array(Type.String())),
					replacementProtocol: Type.Optional(Type.String()),
					wakeUpAnchorProtocol: Type.Optional(Type.String()),
					cravingReframeNote: Type.Optional(Type.String()),
					deviceFrictionRules: Type.Optional(Type.Array(Type.String())),
					targetWeeklyFreq: Type.Optional(Type.Number()),
				}),
			),
			mutedSubjects: Type.Optional(Type.Array(Type.String())),
			pinnedSubjects: Type.Optional(Type.Array(Type.String())),
		}),
	),
});

interface CoachTurnOut {
	reply: string;
	shouldApplyChanges: boolean;
	changesSummary?: string;
	sessionOperations?: Array<{ id: string; title?: string; notes?: string; pinned?: boolean; archived?: boolean }>;
	graphNodeOperations?: Array<{ id: string; name?: string; statement?: string }>;
	settingsOperations?: Array<{ section: SettingsSectionName; patchJson: string }>;
	habitCountOperations?: Array<{ action: "add" | "update" | "delete"; date: string; id?: string; name?: string; count?: number }>;
	regenerateTodaySchedule?: boolean;
	examTimetableOperations?: Array<Partial<ExamTimetableEntry> & { action: "add" | "update" | "delete" }>;
	weeklyEventOperations?: Array<{ action: "add" | "update" | "delete"; id?: string; dayOfWeek?: FixedWeeklyEvent["dayOfWeek"]; startTime?: string; endTime?: string; title?: string; category?: FixedWeeklyEvent["category"] }>;
	milestoneOperations?: Array<{ action: "add" | "update" | "delete"; id?: string; title?: string; subject?: string; dueDate?: string; kind?: StudyMilestone["kind"]; priority?: number; cognitiveLoad?: CognitiveLoad; estimatedHours?: number; completedHours?: number; notes?: string; clusterIds?: string[]; syllabusTopics?: SyllabusTopic[] }>;
	journalOperations?: Array<{ action: "update" | "delete"; date: string; deleteTarget?: "journal" | "audit" | "entry"; entryId?: string; journalText?: string; note?: string; energyScore?: number; sleepQuality?: number; auditSummary?: string; auditAdvice?: string; auditAdherencePct?: number; auditStrengths?: string[]; auditFriction?: string[]; entries?: JournalActivityEntry[] }>;
	todayOverridePatch?: {
		wakeTime?: string;
		sleepTime?: string;
		meals?: Array<{ label: string; startTime: string; durationMin: number }>;
		focusSubjects?: string[];
		studyTargetHoursOverride?: number;
		note?: string;
		blocks?: Array<{
			startTime: string;
			endTime: string;
			type: PlannedBlock["type"];
			subject?: string;
			title: string;
			cognitiveLoad?: CognitiveLoad;
			reason?: string;
			actionTopic?: string;
		}>;
	};
	todayLogPatch?: {
		energyScore?: number;
		sleepQuality?: number;
		hobbyDone?: boolean;
		mealsOk?: boolean;
		sleepOnTarget?: boolean;
		note?: string;
		actualBedtime?: string;
		actualWakeTime?: string;
		wokeEarlyUnintended?: boolean;
		foodComaHitToday?: boolean;
		urgesSurfed?: number;
		urgeTriggerWindows?: string[];
	};
	lifestylePatch?: {
		intensity?: PlannerIntensity;
		sleep?: Partial<LifestyleConfig["sleep"]>;
		meals?: Array<{ label: string; startTime: string; durationMin: number }>;
		hobbies?: string[];
		dailyHobbyMin?: number;
		blockDurationMin?: number;
		breakDurationMin?: number;
		strictSwitchWarning?: boolean;
		dailyMaxSubjects?: number;
		gameBudgetMin?: number;
		gameCutoffBeforeBedMin?: number;
		wellnessGuardrail?: {
			enabled?: boolean;
			riskWindows?: string[];
			replacementProtocol?: string;
			wakeUpAnchorProtocol?: string;
			cravingReframeNote?: string;
			deviceFrictionRules?: string[];
			targetWeeklyFreq?: number;
		};
		mutedSubjects?: string[];
		pinnedSubjects?: string[];
	};
}

function buildMealsFromCoachPatch(raw: Array<{ label: string; startTime: string; durationMin: number }>): MealSlot[] {
	const out: MealSlot[] = [];
	for (let i = 0; i < raw.length && out.length < 6; i++) {
		const m = raw[i];
		if (!m || parseClockMin(m.startTime) === null) continue;
		out.push({
			id: `meal_coach_${i}_${Date.now().toString(36).slice(-4)}`,
			label: String(m.label || `Meal ${i + 1}`).trim().slice(0, 50),
			startTime: formatClockMin(parseClockMin(m.startTime)!),
			durationMin: Math.max(15, Math.min(120, Math.round(Number(m.durationMin) || 35))),
		});
	}
	return out;
}

function coachUndoPlannerState(config: PlannerConfig): PlannerConfig {
	return sanitizePlannerConfig({ ...config, coachChat: undefined, lastCoachUndo: undefined, updatedAt: "" });
}

function coachExamState(config: ExamPrepConfig): ExamPrepConfig {
	return { ...sanitizeExamPrepConfig(config), updatedAt: "" };
}

export interface PlannerCoachProposalPreview {
	id: string;
	summary: string;
	advice?: string;
	changes: Record<string, { before: unknown; after: unknown }>;
}

interface PendingPlannerCoachProposal {
	preview: PlannerCoachProposalPreview;
	createdAt: number;
	referenceAt: number;
	date: string;
	plannerFile: string;
	examPrepFile?: string;
	before: PlannerConfig;
	after: PlannerConfig;
	beforeExam?: ExamPrepConfig;
	afterExam?: ExamPrepConfig;
	sessionChanges?: NonNullable<CoachUndoSnapshot["sessionChanges"]>;
	graphChanges?: CoachGraphChange[];
	beforeSettings?: UserSettings;
	afterSettings?: UserSettings;
	settingsRequests?: Array<{ section: SettingsSectionName; patch: Record<string, unknown> }>;
	userMessage: CoachChatMessage;
	assistantMessage: CoachChatMessage;
}

function sessionMetadata(id: string): CoachSessionMetadata | null {
	const chat = stores.chatStore.getChat(id);
	return chat ? { title: chat.title, notes: chat.notes ?? "", pinned: Boolean(chat.pinned), archived: Boolean(chat.archived) } : null;
}

function writeSessionMetadata(id: string, value: CoachSessionMetadata): void {
	if (!stores.chatStore.updateChatMeta) throw new Error("Session editing is unavailable.");
	const current = sessionMetadata(id);
	if (!current) throw new Error("Session no longer exists.");
	try {
		if (current.title !== value.title) stores.chatStore.renameChat(id, value.title);
		if (current.notes !== value.notes || current.pinned !== value.pinned || current.archived !== value.archived) stores.chatStore.updateChatMeta(id, { notes: value.notes, pinned: value.pinned, archived: value.archived });
	} catch (error) {
		try { stores.chatStore.renameChat(id, current.title); stores.chatStore.updateChatMeta(id, { notes: current.notes, pinned: current.pinned, archived: current.archived }); } catch { /* surface the original failure */ }
		throw error;
	}
}

function graphRowsHash(rows: ReturnType<typeof stores.graphStore.readNodes>): string {
	return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** Refuse to rewrite a partially unreadable ledger, preserving every original line. */
function readableGraphNodes() {
	const raw = fs.existsSync(/* turbopackIgnore: true */ LEDGER_FILES.nodes) ? fs.readFileSync(/* turbopackIgnore: true */ LEDGER_FILES.nodes, "utf8") : "";
	const lines = raw.split(/\r?\n/).filter((line) => line.trim());
	const nodes = stores.graphStore.readNodes();
	if (lines.length !== nodes.length) throw new Error("Graph ledger contains unreadable records; it cannot be edited safely.");
	return nodes;
}

function writeGraphChanges(changes: readonly CoachGraphChange[], direction: "apply" | "undo"): void {
	if (!changes.length) return;
	if (extractionStatuses().length) throw new Error("Graph extraction is running. Try again when it finishes.");
	const nodes = readableGraphNodes();
	for (const change of changes) {
		const rows = nodes.filter((node) => node.id === change.id);
		if (!rows.length || graphRowsHash(rows) !== (direction === "apply" ? change.beforeHash : change.afterHash)) throw new Error("A graph concept changed since this proposal.");
		const index = nodes.findIndex((node) => node.id === change.id);
		nodes[index] = { ...nodes[index]!, ...(direction === "apply" ? change.after : change.before) };
		if (graphRowsHash(nodes.filter((node) => node.id === change.id)) !== (direction === "apply" ? change.afterHash : change.beforeHash)) throw new Error("Graph proposal no longer matches the saved concept.");
	}
	stores.graphStore.rewriteLedgers({ nodes });
}

function mergeSettingsPatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		if (["__proto__", "prototype", "constructor"].includes(key)) throw new Error("Invalid settings field.");
		const prior = result[key];
		result[key] = value && typeof value === "object" && !Array.isArray(value)
			? mergeSettingsPatch(prior && typeof prior === "object" && !Array.isArray(prior) ? prior as Record<string, unknown> : {}, value as Record<string, unknown>) : value;
	}
	return result;
}

function containsSettingsPatch(patch: Record<string, unknown>, value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const output = value as Record<string, unknown>;
	return Object.entries(patch).every(([key, part]) => Object.hasOwn(output, key) && (!(part && typeof part === "object" && !Array.isArray(part)) || containsSettingsPatch(part as Record<string, unknown>, output[key])));
}

/** The same shape and catalog gates used by the Settings screen, without writing. */
function prepareCoachSettings(section: SettingsSectionName, patch: Record<string, unknown>, record: UserSettings): UserSettings {
	const previous = record[section] ?? {};
	const parsed = SETTINGS_SECTIONS[section](mergeSettingsPatch(previous as Record<string, unknown>, patch));
	if (!parsed.ok || !containsSettingsPatch(patch, parsed.settings)) throw new Error("Unsupported or invalid setting.");
	let value: unknown = parsed.settings;
	if (section === "chat") {
		const verdict = validateChatSettings(value as ChatSettings); if (!verdict.ok) throw new Error(verdict.error);
		value = clampChatLevel(value as ChatSettings, resolveSettings(record).models.strong);
	} else if (section === "models") {
		const verdict = validateModelsSettings(value as ModelsSettings, record.models); if (!verdict.ok) throw new Error(verdict.error);
		value = clampModelsLevels(value as ModelsSettings);
	} else if (section === "appearance") {
		const appearance = value as AppearanceSettings;
		if (appearance.theme !== undefined && !isBuiltinThemeId(appearance.theme) && themeStore.readTheme(appearance.theme) === null) {
			if (appearance.theme !== record.appearance?.theme) throw new Error("Unknown theme.");
			value = { ...appearance, theme: "default" };
		}
	} else if (section === "agent") {
		const agent = value as AgentSettings, segments = new Set(allSegmentPaths());
		if (Object.entries(agent.prompts ?? {}).some(([key, enabled]) => enabled && (!segments.has(key) || promptOverrides.readOverride(key) === null))) throw new Error("A selected prompt override is unavailable.");
	}
	const result = sanitizeUserSettings({ ...record, [section]: value });
	if (!result || !containsSettingsPatch(patch, result[section])) throw new Error("Unsupported or invalid setting.");
	return result;
}

const coachProposals = (): Map<string, PendingPlannerCoachProposal> => {
	const state = globalThis as typeof globalThis & { __lhCoachProposals?: Map<string, PendingPlannerCoachProposal> };
	return state.__lhCoachProposals ??= new Map();
};

function proposalChanges(before: PlannerConfig, after: PlannerConfig): PlannerCoachProposalPreview["changes"] {
	const changes: PlannerCoachProposalPreview["changes"] = {};
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof PlannerConfig>) {
		if (key === "coachChat" || key === "lastCoachUndo" || key === "updatedAt") continue;
		if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
		if (key === "logs" || key === "plans" || key === "planHistory" || key === "dayOverrides") {
			const oldMap = (before[key] ?? {}) as Record<string, unknown>, newMap = (after[key] ?? {}) as Record<string, unknown>;
			const dates = [...new Set([...Object.keys(oldMap), ...Object.keys(newMap)])].filter((date) => JSON.stringify(oldMap[date]) !== JSON.stringify(newMap[date]));
			changes[key] = { before: Object.fromEntries(dates.map((date) => [date, oldMap[date] ?? null])), after: Object.fromEntries(dates.map((date) => [date, newMap[date] ?? null])) };
		} else changes[key] = { before: before[key] ?? null, after: after[key] ?? null };
	}
	return changes;
}

/** Dated entries are selected from a small index; never silently claim the model saw all logs. */
function coachJournalContext(config: PlannerConfig, message: string, date: string) {
	const dates = Object.keys(config.logs).sort().reverse();
	const mentioned = new Set<string>([date]);
	for (const match of message.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) if (isValidDateString(match[1])) mentioned.add(match[1]);
	for (const match of message.matchAll(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/g)) {
		const candidate = `${match[3]}-${match[2]!.padStart(2, "0")}-${match[1]!.padStart(2, "0")}`;
		if (isValidDateString(candidate)) mentioned.add(candidate);
	}
	for (const recent of dates.slice(0, 10)) mentioned.add(recent);
	return { availableDates: dates, includedDates: [...mentioned].filter((d) => Boolean(config.logs[d])), logs: Object.fromEntries([...mentioned].filter((d) => Boolean(config.logs[d])).map((d) => [d, config.logs[d]])) };
}

function normalizeDeleteString(value: string): string {
	return value
		.toLocaleLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/đ/g, "d")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function extractClauseDateMatches(clause: string, targetDate?: string): { hasDate: boolean; matchesTarget: boolean } {
	if (!targetDate || !isValidDateString(targetDate)) return { hasDate: false, matchesTarget: true };
	const [, yr, mo, dy] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetDate) ?? [];
	if (!yr || !mo || !dy) return { hasDate: false, matchesTarget: true };
	const targetMonth = Number(mo);
	const targetDay = Number(dy);
	const isoMatches = [...clause.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)];
	const dmMatches = [...clause.matchAll(/(?:^|[\s,(])(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?=$|[\s,.)])/g)];
	if (isoMatches.length === 0 && dmMatches.length === 0) return { hasDate: false, matchesTarget: true };
	const matchesTarget =
		isoMatches.some((m) => Number(m[1]) === Number(yr) && Number(m[2]) === targetMonth && Number(m[3]) === targetDay) ||
		dmMatches.some((m) => Number(m[1]) === targetDay && Number(m[2]) === targetMonth && (!m[3] || Number(m[3]) === Number(yr) || Number(m[3]) === Number(yr.slice(-2))));
	return { hasDate: true, matchesTarget };
}

function stripDeleteFiller(after: string): string {
	let s = after.trim();
	const keepCut = s.search(/\b(?:giu lai|giu|keep|except|tru)\b/);
	if (keepCut > 0) s = s.slice(0, keepCut).trim();
	let prev = "";
	while (s !== prev) {
		prev = s;
		s = s
			.replace(/^(?:het|toan bo|toan|tat ca|cai|muc|moc|lich thi|lich|ky thi|mon|ho so|the|this|that|entry|item|milestone|exam)\b\s*/, "")
			.replace(/\s*\b(?:hom nay|ngay nay|bay gio|nua|nhe|nha|di|giup minh|giup toi|giup|ho minh|ho toi|ho|voi|nhe ban|ban oi|please|now)\b$/, "")
			.replace(/\s*(?:hom|ngay)?\s*\b\d{4}\s+\d{1,2}\s+\d{1,2}\b$/, "")
			.replace(/\s*(?:hom|ngay)?\s*\b\d{1,2}\s+\d{1,2}(?:\s+\d{2,4})?\b$/, "")
			.trim();
	}
	return s;
}

function partialDeletePhraseMatches(query: string, candidateTitle: string): boolean {
	if (!query || query.length < 8) return false;
	const qTokens = query.split(" ").filter((t) => t.length >= 2);
	const tTokens = candidateTitle.split(" ").filter(Boolean);
	if (qTokens.length < 2 || tTokens.length === 0) return false;
	if (candidateTitle.includes(query)) return true;
	return qTokens.every((qt) => tTokens.includes(qt));
}

function hasExplicitDeleteRequest(text: string): boolean {
	const normalized = normalizeDeleteString(text);
	return /\b(?:delete|remove|erase|drop|xoa(?:\s+bo)?|go(?:\s+bo)?|loai\s+bo|huy\s+bo)\b|(?:^|\s)bo(?!\s+(?:qua|lo|bot|nghi))(?=\s|$)/.test(normalized);
}

function isExplicitDeleteTarget(
	text: string,
	title: string,
	peerTitles: readonly string[] = [],
	opts?: { targetDate?: string; peerItems?: ReadonlyArray<{ title: string; date?: string }> },
): boolean {
	const target = normalizeDeleteString(title);
	if (!target) return false;
	const peers = peerTitles.map((peer) => normalizeDeleteString(peer)).filter(Boolean);
	return text.split(/[,;\n.!?]/).some((clause) => {
		const normalized = normalizeDeleteString(clause);
		const match = /\b(?:xoa bo|go bo|xoa|go|loai bo|huy bo|delete|remove|erase|drop)\b|(?:^|\s)bo(?!\s+(?:qua|lo|bot|nghi))(?=\s|$)/.exec(normalized);
		if (!match || /\b(?:khong|dung|cho|never|dont|do not)\s*$/.test(normalized.slice(0, match.index))) return false;
		const after = normalized.slice(match.index + match[0].length).trim();
		const cleaned = stripDeleteFiller(after);
		const dateCheck = extractClauseDateMatches(clause, opts?.targetDate);
		if (!dateCheck.matchesTarget) return false;

		const exactMatch =
			(after === target || after.endsWith(` ${target}`) || cleaned === target || cleaned.endsWith(` ${target}`)) &&
			!peers.some((other) => other.length > target.length && (after === other || after.endsWith(` ${other}`) || cleaned === other || cleaned.endsWith(` ${other}`))) &&
			!/\b(?:giu|keep|except|tru)\b/.test(after.slice(0, Math.max(0, after.lastIndexOf(target))));
		if (exactMatch) return true;

		if (!partialDeletePhraseMatches(cleaned, target)) return false;
		if (/\b(?:giu|keep|except|tru)\b/.test(after)) {
			const idx = after.search(/\b(?:giu|keep|except|tru)\b/);
			if (idx >= 0 && idx < after.indexOf(cleaned)) return false;
		}
		if (opts?.peerItems?.length) {
			const ambiguousPeer = opts.peerItems.some((peer) => {
				const other = normalizeDeleteString(peer.title);
				if (!other) return false;
				const peerMatches =
					cleaned === other ||
					cleaned.endsWith(` ${other}`) ||
					partialDeletePhraseMatches(cleaned, other);
				if (!peerMatches) return false;
				if (!dateCheck.hasDate) return true;
				return extractClauseDateMatches(clause, peer.date).matchesTarget;
			});
			if (ambiguousPeer) return false;
		} else if (peers.some((other) => cleaned === other || cleaned.endsWith(` ${other}`) || partialDeletePhraseMatches(cleaned, other))) {
			return false;
		}
		return true;
	});
}

function canDeleteNamedDatedItem<T extends { id: string; title: string }>(
	userText: string,
	allowDelete: boolean,
	existing: T | undefined,
	items: readonly T[],
	getDate: (item: T) => string | undefined,
): existing is T {
	if (!allowDelete || !existing) return false;
	const targetDate = getDate(existing);
	const peers = items.filter((entry) => entry.id !== existing.id);
	const sameTitle = items.filter((entry) => normalizeSubjectKey(entry.title) === normalizeSubjectKey(existing.title));
	const dateDisambiguates = Boolean(
		targetDate &&
			sameTitle.length > 1 &&
			userText.split(/[,;\n.!?]/).some((clause) => {
				const check = extractClauseDateMatches(clause, targetDate);
				return check.hasDate && check.matchesTarget && sameTitle.filter((other) => other.id !== existing.id).every((other) => !extractClauseDateMatches(clause, getDate(other)).matchesTarget);
			}),
	);
	if (sameTitle.length !== 1 && !dateDisambiguates) return false;
	return isExplicitDeleteTarget(
		userText,
		existing.title,
		peers.map((entry) => entry.title),
		{ targetDate, peerItems: peers.map((entry) => ({ title: entry.title, date: getDate(entry) })) },
	);
}

function buildCustomBlocksFromCoach(
	raw: NonNullable<CoachTurnOut["todayOverridePatch"]>["blocks"],
	date: string,
): PlannedBlock[] {
	if (!raw || !Array.isArray(raw)) return [];
	const out: PlannedBlock[] = [];
	for (let i = 0; i < raw.length && out.length < 28; i++) {
		const b = raw[i];
		if (!b) continue;
		const s = parseClockMin(b.startTime);
		const eRaw = parseClockMin(b.endTime);
		if (s === null || eRaw === null) continue;
		const endMin = eRaw <= s ? eRaw + 1440 : eRaw;
		if (endMin - s < 5) continue;
		out.push({
			id: `coach_${date}_${i}`,
			date,
			startTime: formatClockMin(s),
			endTime: formatClockMin(endMin),
			startMin: s,
			endMin,
			durationMin: endMin - s,
			type: b.type,
			title: String(b.title || "Coach Block").trim().slice(0, 120),
			...(b.subject?.trim() ? { subject: b.subject.trim().slice(0, 80) } : {}),
			...(b.cognitiveLoad ? { cognitiveLoad: b.cognitiveLoad } : {}),
			...(b.reason?.trim() ? { reason: b.reason.trim().slice(0, 180) } : {}),
			...(b.actionTopic?.trim() ? { actionTopic: b.actionTopic.trim().slice(0, 120) } : {}),
			...(b.type === "study" ? { strictSwitch: true } : {}),
		});
	}
	return out.sort((a, b) => a.startMin - b.startMin);
}

export async function chatWithPlannerCoachServer(
	opts: PlannerReadOptions & {
		message: string;
		attachments?: CoachAttachment[];
		attachmentText?: string;
		images?: ImageContent[];
		focusArea?: "schedule" | "lifestyle" | "general";
		preferredRole?: ModelRole;
		chatsDir?: string;
		date?: string;
		engineOverride?: PiEngine;
		requireConfirmation?: boolean;
		signal?: AbortSignal;
	},
): Promise<{
	snapshot: PlannerSnapshotResponse;
	assistantMessage: CoachChatMessage;
	appliedChange?: CoachChatAppliedChange;
	proposal?: PlannerCoachProposalPreview;
}> {
	const userText = opts.message.trim().slice(0, 2000);
	if (!userText && !(opts.attachments?.length)) throw new Error("Message cannot be empty.");

	const now = opts.now ?? Date.now();
	const date = isValidDateString(opts.date) ? opts.date : localDateString(now);
	const filePath = opts.plannerFile ?? defaultPlannerPath();

	let current = readPlannerConfig(filePath);
	const initialSignals = buildPlannerPersonalSignals(current, { ...opts, date, now });
	const syncedInitial = syncExamPrepProfilesIntoConfig(current, initialSignals, date);
	if (syncedInitial.changed) {
		current = savePlannerConfig(syncedInitial.config, filePath);
	}
	const { report: capacity, signals } = readPlannerLearningCapacityServer({ ...opts, date, now });
	const todayPlan = current.plans[date] ?? computeLocalPlannerPlan(current, signals, now);

	const resolved = opts.engineOverride
		? { role: "prober" as ModelRole, modelLabel: "custom", engine: opts.engineOverride }
		: resolvePlannerEngine("coach", opts.preferredRole);
	if (!resolved) {
		throw new PlannerAiUnavailable("No model is configured for Coach Chat (open Settings -> Models).");
	}

	let requestImages = opts.images;
	let attachmentText = opts.attachmentText ?? "";
	if (!opts.attachments?.length && !opts.images?.length && !opts.attachmentText?.trim()) {
		const latestAttachments = [...(current.coachChat ?? []).slice(-4)].reverse().find((message) => message.attachments?.length)?.attachments;
		if (latestAttachments?.length) {
			const loaded = await loadCoachAttachments(latestAttachments, path.dirname(filePath));
			requestImages = resolved.engine.model.input.includes("image") ? loaded.images : undefined;
			attachmentText = loaded.attachmentText;
		}
	}
	const preparedImages = await prepareSubmissionImages(requestImages, resolved.engine);
	const band = INTENSITY_STUDY_BOUNDS[current.intensity];
	const existingOverride = current.dayOverrides?.[date];
	const existingLog = current.logs[date];
	const history = (current.coachChat ?? []).slice(-10).map((m) => ({
		role: m.role,
		text: m.text.slice(0, 600),
		applied: m.appliedChange?.summary,
	}));

	const digest = buildCompactPlannerDigest(current, signals, todayPlan);
	const recentSessionContext = signals.recentSessions.map((session) => {
		const chat = opts.plannerFile && !opts.chatsDir ? null : readChatSafe(session.id, opts.chatsDir);
		const excerpts = (chat?.messages ?? []).filter((message) => message.role === "user" || message.role === "assistant").slice(-2).map((message) => {
			const content = message.content;
			const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => part.type === "text").map((part) => part.text).join(" ") : "";
			return { role: message.role, text: text.slice(0, 400) };
		}).filter((item) => item.text);
		return { id: session.id, title: session.title, kind: session.kind, updatedAt: session.updatedAt, ...(chat?.notes ? { notesExcerpt: chat.notes.slice(0, 800) } : {}), ...(chat?.tree?.nodes ? { topics: chat.tree.nodes.slice(0, 20).map((node) => node.title) } : {}), excerpts };
	});
	const graphContext = (() => {
		if (opts.plannerFile && !opts.chatsDir) return { available: false, concepts: [], chains: [], totalConcepts: 0, totalChains: 0 };
		try {
			const graph = getGraph(stores.graphStore);
			return { available: true, concepts: graph.nodes.slice(0, 500).map((node) => ({ id: node.id, name: node.name, statementExcerpt: node.statement.slice(0, 1200), statementTruncated: node.statement.length > 1200, aliases: node.aliases.slice(0, 8), provenanceCount: node.provenance.length })), chains: graph.chains.slice(0, 500).map((chain) => ({ id: chain.id, premises: chain.premises, conclusion: chain.conclusion })), totalConcepts: graph.nodes.length, totalChains: graph.chains.length };
		} catch { return { available: false, concepts: [], chains: [], totalConcepts: 0, totalChains: 0 }; }
	})();
	const preferences = opts.plannerFile && !opts.chatsDir ? null : readSettings();
	const recallContext = (() => {
		try {
			const file = path.join(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ filePath), "recall-scan.json");
			if (!fs.existsSync(/* turbopackIgnore: true */ file)) return null;
			const scan = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf8")) as RecallScanState;
			if (scan.version !== 1 || !Array.isArray(scan.results)) return null;
			const counts: Record<string, number> = Object.create(null) as Record<string, number>;
			for (const result of scan.results) if (["correct", "partial", "wrong", "dont_know", "uncertain"].includes(result.verdict)) counts[result.verdict] = (counts[result.verdict] ?? 0) + 1;
			const terms = normalizeSubjectKey(userText).split(" ").filter((term) => term.length >= 5);
			const examples = scan.results.filter((result) => terms.some((term) => normalizeSubjectKey(`${result.sessionTitle} ${result.topic} ${result.draft?.question ?? ""}`).includes(term))).slice(0, 8).map((result) => ({ session: result.sessionTitle, verdict: result.verdict, topic: result.topic, question: result.draft?.question?.slice(0, 400), missing: result.missing?.slice(0, 250), correction: result.correction?.slice(0, 250) }));
			return { status: scan.status, total: scan.total, assessed: scan.results.length, counts, examples, interpretation: "AI assessments may be unreviewed and are not confirmed mistakes. Examples are selected by matching the user's message and may be incomplete." };
		} catch { return null; }
	})();
	const coachContext = {
		focusArea: opts.focusArea ?? "general",
		todayDate: date,
		weeklyTimetable: current.fixedEvents,
		examTimetable: current.examTimetable,
		milestones: current.milestones,
		journalHistory: coachJournalContext(current, userText, date),
		replanContext: buildReplanContext(current, todayPlan, date, now),
		activePlanSummary: {
			intensity: todayPlan.intensity,
			intensityBounds: {
				minStudyHours: Number((band.minFloorMin / 60).toFixed(1)),
				softCapHours: Number((band.softCapMin / 60).toFixed(1)),
				hardCeilingHours: Number((band.hardCeilingMin / 60).toFixed(1)),
			},
			todayWakeTime: todayPlan.todayWakeTime,
			recommendedBedtime: todayPlan.recommendedBedtime,
			plannedStudyHours: todayPlan.plannedStudyHours,
			blocks: todayPlan.blocks.map((b) => ({
				startTime: b.startTime,
				endTime: b.endTime,
				type: b.type,
				subject: b.subject,
				title: b.title,
				done: existingLog?.completedBlockIds.includes(b.id) ?? false,
			})),
		},
		todayOverride: existingOverride ?? null,
		todayLog: existingLog ?? null,
		lifestyle: current.lifestyle,
		editableAppSettings: preferences ? Object.fromEntries(Object.keys(SETTINGS_SECTIONS).map((section) => [section, preferences[section as keyof UserSettings] ?? {}])) : null,
		learningCapacity: {
			compositeScore: capacity.compositeScore,
			tierLabel: capacity.tierLabel,
			confidenceLevel: capacity.confidenceLevel,
			recommendedPaceFactor: capacity.recommendedPaceFactor,
			recommendedRealismFactor: capacity.recommendedRealismFactor,
			sustainableDailyHours: capacity.recommendedDailyHours,
			metacognition: capacity.metacognition,
			errorProfile: capacity.errorProfile,
			dimensions: capacity.dimensions.map((d) => ({
				title: d.title,
				score: d.score,
				metric: `${d.primaryMetric.value} ${d.primaryMetric.unit}`,
				insight: d.insight,
			})),
			subjectBreakdown: capacitySubjectsForAi(capacity).slice(0, 8),
		},
		knowledgeAndSessionsDigest: {
			graph: graphContext,
			recallAssessments: recallContext,
			milestones: digest.milestones,
			knowledgeSignals: digest.knowledgeSignals,
			recentSessions: recentSessionContext,
			mistakeRules: signals.mistakeHints?.recentRules.slice(0, 4) ?? [],
		},
		recentSleepLogs: Object.values(current.logs)
			.sort((a, b) => b.date.localeCompare(a.date))
			.slice(0, 5)
			.map((l) => ({
				date: l.date,
				slept: l.actualBedtime,
				woke: l.actualWakeTime,
				earlyWake: l.wokeEarlyUnintended,
				energy: l.energyScore,
				foodComa: l.foodComaHitToday,
				urgesSurfed: l.urgesSurfed,
				urgeTriggerWindows: l.urgeTriggerWindows,
				adherencePct: l.compliance && l.compliance.scorable !== false && l.compliance.plannedStudyMin > 0 ? l.compliance.adherencePct : undefined,
			})),
		recentCoachConversation: history,
	};

	const systemPrompt = `You are a deeply informed, supportive personal Study, Sleep & Behavioral Habit Coach inside ChronoHarness.
You receive the student's planner, lifestyle, learning-capacity metrics, up to 500 graph concepts and chains, selected knowledge signals, selected mistake rules, and recent session metadata plus limited excerpts and lesson topics. Excerpts are not full transcripts; never claim to have read details not included in the context. Journal history lists available dates but only includes selected records.
Respond naturally, calmly, non-judgmentally, and collaboratively in the student's language (Vietnamese if they write Vietnamese), and call \`submit_coach_response\` ONCE.

OPERATING RULES:
0a. Exam timetable is a separate list; use examTimetableOperations for exam dates, times, locations and details. Leave unknown values empty; never invent dates or durations. Do not create Exam Prep profiles, milestones, or study quotas from exam entries.
0b. Planner permissions and scope: weeklyTimetable and milestones contain stable IDs. You may add or update them with weeklyEventOperations or milestoneOperations. For a recurring class correction, update the matching existing IDs and preserve all other events. journalHistory.availableDates is only an index; only includedDates contain full records. journalOperations can edit an included or explicitly specified dated journal/audit. For deletion specify deleteTarget (journal, audit, or an entry with entryId). Ask if the target is ambiguous. Delete only when the student explicitly asks to delete the specific item. Do not change or invent completed work. For linked exam milestones the server syncs Exam Prep. The server reports exactly which changes were applied; never claim unapplied edits.
0c. For an explicitly reported habit frequency use habitCountOperations with the correct date and exact count. Never infer a count or duration from a broad private time window. Update an existing count by its ID; delete only at the student's explicit request. Proposals are reviewed by the student before application.
0d. For a specifically identified learning session, sessionOperations may propose changing its title, lesson notes, pin, or archive status. Use an exact session ID from the context. Do not claim access to full transcripts, and do not delete or rewrite session messages. The student reviews these changes before they are applied.
0e. graphNodeOperations can propose a name or statement correction for an existing concept using its exact graph ID. Preserve the concept's identity. You cannot add, delete or merge graph nodes through these operations; say so if asked. These proposals are reviewed before application.
0f. settingsOperations can propose changes to the settings sections shown in editableAppSettings using a JSON object patch. Never fabricate settings, model choices or credentials; provider credentials and unsupported settings cannot be changed by this operation. All proposals require the student's review.
0. Current-day scheduling: replanContext.currentLocalTime is the computer's real local clock. When regenerating today, use only time remaining until bedtime, after fixed commitments, meals and rest. Consider saved journal, today's energy (1–5, always say /5, never /10), sleep, completed work, and learning capacity. Never schedule elapsed time as upcoming or make up times for untimed journal lines. Reduce or omit study if time or energy is insufficient. If the student's stated time differs, state the computer time. Do not claim a schedule change unless submitting it.
1. Direct Action When Requested: If the student describes their state today ("mệt", "dậy 4h sáng", "food coma", "buồn ngủ sau ăn tối", "lên cơn sau ngủ trưa", "bỏ bớt môn X hôm nay", "chỉnh giờ ăn", "đặt giờ ngủ 22:30", "thêm gym", "giảm game") OR asks you to tailor their routine/schedule/sleep/habits, set \`shouldApplyChanges: true\` and emit exact patches in \`todayOverridePatch\`, \`todayLogPatch\`, and/or \`lifestylePatch\`.
   - For today's wake/sleep/meals/focus/blocks: put them in \`todayOverridePatch\` and set \`regenerateTodaySchedule: true\`.
   - Always preserve ALL active requested tasks/subjects for today in \`todayOverridePatch.focusSubjects\` in the student's requested priority order (including non-course or ad-hoc tasks such as lab research, reading papers, or project work; never drop subjects or tasks requested earlier in this conversation unless the student asked to drop them).
   - Whenever the student specifies non-course tasks (such as lab research or paper reading), specific durations/time windows, or an explicit chronological sequence of tasks (e.g., lab -> linear algebra -> calculus), ALWAYS emit explicit non-overlapping \`todayOverridePatch.blocks\` matching the exact order and tasks requested; otherwise you may omit \`blocks\` so the constraint optimizer lays out a non-overlapping schedule around TKB & meals.
   - If the student reports today's actual energy, bedtime, wake time, unintended 4-5 AM awakening, food coma hit, or surfed urge windows: also update \`todayLogPatch\`.
   - If they want persistent habit changes (target bedtime, early waking care, midday nap preference, post-dinner food coma buffer \`sleep.postDinnerComaProtection\` + \`sleep.eveningDrowsyStart\`, default meal times, hobbies, game budget/cutoff, discreet guardrails, muted/pinned subjects, intensity): update \`lifestylePatch\`.
2. Special Guidance for Food Coma & Wake/Post-Nap Urges / Unwanted Cravings:
   - **Post-dinner food coma (~20:00-21:00):** Explain briefly the postprandial glycemic/parasympathetic dip and tailor \`lifestylePatch.sleep.postDinnerComaProtection: true\`, optionally suggest shifting dinner ~30m earlier or lighter evening carbs, automatically scheduling a 15m post-meal walk & placing active/offline hobby or \`light\` tasks (flashcards/review) instead of heavy work around 20:00-21:15.
   - **Sudden post-nap / early-morning libido surges & harmful fetish cravings (urgency to act immediately):** Respond with zero shame or moralizing; distinguish sleep-inertia prefrontal lag (first 10-15m after waking when subcortical reward/arousal outpaces executive braking — different from normal physiological morning tumescence) and tolerance/novelty conditioning behind escalating fetishes. Propose and patch concrete stimulus-control + "urge surfing" defenses: enable \`wellnessGuardrail\` with \`"post_nap_wake"\`, \`"early_morning_wake"\` (and \`"post_dinner_slump"\` if coupled with evening fatigue), cap nap <= 20-25m (or seated/cross-room alarm), fill \`wakeUpAnchorProtocol\` (feet on floor <60s, cold water on face, leave bed before touching phone/laptop), \`replacementProtocol\`, \`deviceFrictionRules\`, and a supportive private \`cravingReframeNote\`. If the pattern causes severe distress, gently encourage speaking with a licensed behavioral therapist without lecturing.
3. Strictly Grounded & Discreet: Cite the student's real subjects, attached files, open chapters, FSRS/Graph metrics, or mistake rules. Never invent nonexistent metrics. If adjusting \`wellnessGuardrail\`, keep visible block titles 100% neutral and discreet.
4. Pure Questions: If they only ask a question or ask for feedback without wanting edits, set \`shouldApplyChanges: false\`.`;

	const payload = await runPlannerSubmit<CoachTurnOut>({
		role: resolved.role,
		engine: resolved.engine,
		systemPrompt,
		promptText: `Student context:\n${JSON.stringify(coachContext)}\n\nStudent's new message:\n${userText}\n\nAttached documents:\n${attachmentText}`,
		images: preparedImages,
		toolName: "submit_coach_response",
		toolDescription: "Submit the conversational coaching reply and any structured schedule/routine/lifestyle edits.",
		parameters: coachTurnSchema,
		signal: opts.signal,
		fill: (raw) => raw as CoachTurnOut,
		validate: (val) => (val.reply?.trim() ? null : "Provide a non-empty reply."),
	});
	if (payload.shouldApplyChanges && JSON.stringify(coachUndoPlannerState(readPlannerConfig(filePath))) !== JSON.stringify(coachUndoPlannerState(current))) {
		throw new Error("Planner đã thay đổi trong lúc Coach xử lý. Hãy gửi lại yêu cầu để tránh ghi đè thay đổi mới.");
	}

	const userMsgId = `cm_u_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const aiMsgId = `cm_a_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const nowIso = new Date(now).toISOString();

	const patchLabels: string[] = [];
	let appliedChange: CoachChatAppliedChange | undefined;
	let coachReply = payload.reply.trim();
	let nextConfig = current;
	let pendingExam: ExamPrepConfig | undefined;
	let previousExam: ExamPrepConfig | undefined;
	let expandedScheduleChange = false;
	const sessionChanges: NonNullable<CoachUndoSnapshot["sessionChanges"]> = [];
	const graphChanges: CoachGraphChange[] = [];
	let beforeSettings: UserSettings | undefined;
	let afterSettings: UserSettings | undefined;
	const changedSettingsSections = new Set<string>();
	const settingsRequests: Array<{ section: SettingsSectionName; patch: Record<string, unknown> }> = [];
	const rejectedOperations: string[] = [];

	if (payload.shouldApplyChanges) {
		const undoSnapshot: CoachUndoSnapshot = {
			messageId: aiMsgId,
			date,
			...(existingOverride ? { prevDayOverride: structuredClone(existingOverride) } : {}),
			hadDayOverride: Boolean(existingOverride),
			prevLifestyle: structuredClone(current.lifestyle),
			prevIntensity: current.intensity,
			...(existingLog ? { prevLog: structuredClone(existingLog) } : {}),
			hadLog: Boolean(existingLog),
			...(current.mutedSubjects ? { prevMutedSubjects: [...current.mutedSubjects] } : {}),
			...(current.pinnedSubjects ? { prevPinnedSubjects: [...current.pinnedSubjects] } : {}),
		};

		const normalizedUserText = normalizeDeleteString(userText);
		const allowDelete = hasExplicitDeleteRequest(userText) && !/\b(?:khong|dung|cho|do not|don't|dont|never)\s+(?:xoa|go|loai bo|huy bo|bo|delete|remove|erase|drop)\b/.test(normalizedUserText);
		for (const op of payload.sessionOperations ?? []) {
			if (!opts.requireConfirmation || !op.id || sessionChanges.some((item) => item.id === op.id)) { rejectedOperations.push("không thể xác định phiên học hoặc chưa có bước xác nhận"); continue; }
			const before = sessionMetadata(op.id);
			if (!before || (op.title !== undefined && (!op.title.trim() || op.title.length > 300)) || (op.notes !== undefined && (op.notes.length > 40000 || (!op.notes && before.notes && !allowDelete)))) { rejectedOperations.push("phiên học hoặc nội dung chỉnh sửa không hợp lệ"); continue; }
			const after: CoachSessionMetadata = { title: op.title?.trim() ?? before.title, notes: op.notes ?? before.notes, pinned: typeof op.pinned === "boolean" ? op.pinned : before.pinned, archived: typeof op.archived === "boolean" ? op.archived : before.archived };
			if (JSON.stringify(before) === JSON.stringify(after)) continue;
			sessionChanges.push({ id: op.id, before, after });
			patchLabels.push(`Session · ${before.title}`);
		}
		for (const op of payload.graphNodeOperations ?? []) {
			if (!opts.requireConfirmation || !op.id || graphChanges.some((item) => item.id === op.id)) { rejectedOperations.push("không thể xác định khái niệm hoặc chưa có bước xác nhận"); continue; }
			let rows: ReturnType<typeof stores.graphStore.readNodes>;
			try { rows = readableGraphNodes().filter((node) => node.id === op.id); } catch { rejectedOperations.push("dữ liệu đồ thị chưa thể chỉnh sửa an toàn"); continue; }
			const first = rows[0];
			if (!first || (op.name !== undefined && (!op.name.trim() || op.name.length > 300)) || (op.statement !== undefined && (!op.statement.trim() || op.statement.length > 10000))) { rejectedOperations.push("khái niệm hoặc nội dung chỉnh sửa không hợp lệ"); continue; }
			const before = { name: first.name, statement: first.statement }, after = { name: op.name?.trim() ?? first.name, statement: op.statement?.trim() ?? first.statement };
			if (JSON.stringify(before) === JSON.stringify(after)) continue;
			graphChanges.push({ id: op.id, before, after, beforeHash: graphRowsHash(rows), afterHash: graphRowsHash([{ ...first, ...after }, ...rows.slice(1)]) });
			patchLabels.push(`Graph concept · ${first.name}`);
		}
		for (const op of payload.settingsOperations ?? []) {
			if (!opts.requireConfirmation || !Object.hasOwn(SETTINGS_SECTIONS, op.section) || changedSettingsSections.has(op.section)) { rejectedOperations.push("cài đặt hoặc bước xác nhận không hợp lệ"); continue; }
			let patch: unknown;
			try { patch = JSON.parse(op.patchJson); } catch { rejectedOperations.push("nội dung cài đặt không hợp lệ"); continue; }
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) { rejectedOperations.push("nội dung cài đặt không hợp lệ"); continue; }
			beforeSettings ??= readSettings() ?? { version: 1 };
			afterSettings ??= structuredClone(beforeSettings);
			const section = op.section;
			let next: UserSettings;
			try { next = prepareCoachSettings(section, patch as Record<string, unknown>, afterSettings); } catch { rejectedOperations.push("cài đặt không được hỗ trợ hoặc giá trị không hợp lệ"); continue; }
			if (JSON.stringify(afterSettings[section] ?? {}) === JSON.stringify(next[section] ?? {})) continue;
			afterSettings = next;
			changedSettingsSections.add(section);
			settingsRequests.push({ section, patch: patch as Record<string, unknown> });
			patchLabels.push(`Settings · ${section}`);
		}
		for (const [index, op] of (payload.examTimetableOperations ?? []).entries()) {
			const existing = nextConfig.examTimetable.find((entry) => entry.id === op.id);
			if (op.action === "delete") {
				if (!canDeleteNamedDatedItem(userText, allowDelete, existing, nextConfig.examTimetable, (entry) => entry.date)) { rejectedOperations.push("xóa lịch thi chưa được chỉ rõ"); continue; }
				const previousExams = nextConfig.examTimetable;
				nextConfig = { ...nextConfig, examTimetable: previousExams.filter((entry) => entry.id !== existing.id) };
				const examChanges = reconcileExamPlans(nextConfig, previousExams, now);
				nextConfig = { ...nextConfig, plans: examChanges.plans };
				patchLabels.push(`Đã xóa lịch thi ${existing.title}`); if (examChanges.notice) patchLabels.push(examChanges.notice); continue;
			}
			if (op.action === "update" && !existing) { rejectedOperations.push("lịch thi không tồn tại"); continue; }
			if (op.action === "add" && nextConfig.examTimetable.length >= 500) { rejectedOperations.push("lịch thi đã đạt giới hạn"); continue; }
			if (op.date && !isValidDateString(op.date) || op.startTime && parseClockMin(op.startTime) === null || op.endTime && parseClockMin(op.endTime) === null) { rejectedOperations.push("ngày hoặc giờ thi không hợp lệ"); continue; }
			const candidate = { ...(existing ?? {}), ...Object.fromEntries(Object.entries(op).filter(([key, value]) => key !== "action" && key !== "id" && value !== undefined)), id: existing?.id ?? `exam_coach_${now.toString(36)}_${index}` };
			if (candidate.endTime && (!candidate.startTime || parseClockMin(candidate.endTime)! <= parseClockMin(candidate.startTime)!)) { rejectedOperations.push("giờ kết thúc phải sau giờ bắt đầu"); continue; }
			const valid = sanitizePlannerConfig({ examTimetable: [candidate] }).examTimetable[0];
			if (!valid) { rejectedOperations.push("tên kỳ thi chưa hợp lệ"); continue; }
			if (!existing && nextConfig.examTimetable.some((entry) => entry.title.toLocaleLowerCase() === valid.title.toLocaleLowerCase() && entry.date === valid.date && entry.startTime === valid.startTime)) { rejectedOperations.push(`lịch thi ${valid.title} đã tồn tại`); continue; }
			const previousExams = nextConfig.examTimetable;
			nextConfig = { ...nextConfig, examTimetable: existing ? previousExams.map((entry) => entry.id === valid.id ? valid : entry) : [...previousExams, valid] };
			const examChanges = reconcileExamPlans(nextConfig, previousExams, now);
			nextConfig = { ...nextConfig, plans: examChanges.plans };
			patchLabels.push(`Lịch thi ${valid.title} · ${valid.date ?? "Chưa có lịch"}`); if (examChanges.notice) patchLabels.push(examChanges.notice);
		}

		for (const [index, op] of (payload.weeklyEventOperations ?? []).entries()) {
			const existing = nextConfig.fixedEvents.find((e) => e.id === op.id);
			if (op.action === "add" && nextConfig.fixedEvents.length >= 120) { rejectedOperations.push("lịch tuần đã đạt giới hạn"); continue; }
			if (op.action === "delete") {
				if (!allowDelete || !existing || (!isExplicitDeleteTarget(userText, existing.title, nextConfig.fixedEvents.filter((entry) => entry.id !== existing.id).map((entry) => entry.title)) || nextConfig.fixedEvents.filter((e) => normalizeSubjectKey(e.title) === normalizeSubjectKey(existing.title)).length !== 1)) { rejectedOperations.push("xóa lịch tuần"); continue; }
				nextConfig = { ...nextConfig, fixedEvents: nextConfig.fixedEvents.filter((e) => e.id !== existing.id) };
				patchLabels.push(`Đã xóa ${existing.title} (${existing.dayOfWeek})`);
				expandedScheduleChange = true;
				continue;
			}
			if (op.action === "update" && !existing) { rejectedOperations.push("mục lịch tuần không tồn tại"); continue; }
			const candidate = { ...(existing ?? {}), ...(op.dayOfWeek !== undefined ? { dayOfWeek: op.dayOfWeek } : {}), ...(op.startTime !== undefined ? { startTime: op.startTime } : {}), ...(op.endTime !== undefined ? { endTime: op.endTime } : {}), ...(op.title !== undefined ? { title: op.title } : {}), ...(op.category !== undefined ? { category: op.category } : {}), id: existing?.id ?? `fix_coach_${now.toString(36)}_${index}` };
			const valid = sanitizePlannerConfig({ fixedEvents: [candidate] }).fixedEvents[0];
			if (!valid || (op.action === "add" && (!op.dayOfWeek || !op.startTime || !op.endTime || !op.title || !op.category))) { rejectedOperations.push("thông tin lịch tuần chưa hợp lệ"); continue; }
			const overlap = nextConfig.fixedEvents.some((e) => e.id !== valid.id && e.dayOfWeek === valid.dayOfWeek && parseClockMin(e.startTime)! < parseClockMin(valid.endTime)! && parseClockMin(e.endTime)! > parseClockMin(valid.startTime)!);
			if (overlap) { rejectedOperations.push(`lịch ${valid.title} bị trùng`); continue; }
			nextConfig = { ...nextConfig, fixedEvents: existing ? nextConfig.fixedEvents.map((e) => e.id === valid.id ? valid : e) : [...nextConfig.fixedEvents, valid] };
			patchLabels.push(`${valid.dayOfWeek} ${valid.startTime}–${valid.endTime} ${valid.title}`);
			expandedScheduleChange = true;
		}

		for (const [index, op] of (payload.milestoneOperations ?? []).entries()) {
			const existing = nextConfig.milestones.find((m) => m.id === op.id);
			if (op.action === "add" && nextConfig.milestones.length >= 40) { rejectedOperations.push("mốc học tập đã đạt giới hạn"); continue; }
			if ((op.action !== "add" && !existing) || (op.action === "delete" && !canDeleteNamedDatedItem(userText, allowDelete, existing, nextConfig.milestones, (entry) => entry.dueDate))) { rejectedOperations.push("mốc học tập không hợp lệ hoặc chưa yêu cầu xóa"); continue; }
			if (existing?.examProfileId && !previousExam) { previousExam = readExamPrepConfig(opts.examPrepFile); pendingExam = structuredClone(previousExam); }
			const linked = existing?.examProfileId ? pendingExam?.exams.find((exam) => exam.id === existing.examProfileId) : undefined;
			if (op.action === "delete" && existing) {
				nextConfig = { ...nextConfig, milestones: nextConfig.milestones.filter((m) => m.id !== existing.id), dismissedExamProfileIds: existing.examProfileId && linked ? [...new Set([...(nextConfig.dismissedExamProfileIds ?? []), existing.examProfileId])] : nextConfig.dismissedExamProfileIds };
				patchLabels.push(`Đã xóa mốc ${existing.title}`); expandedScheduleChange = true; continue;
			}
			if (op.action === "add" && (!op.title || !op.subject || !op.dueDate || !op.kind || !op.priority || !op.cognitiveLoad || op.estimatedHours === undefined)) { rejectedOperations.push("mốc mới còn thiếu thông tin"); continue; }
			if ((op.dueDate !== undefined && !isValidDateString(op.dueDate)) || (op.priority !== undefined && ![1, 2, 3].includes(op.priority))) { rejectedOperations.push("ngày hoặc mức ưu tiên của mốc không hợp lệ"); continue; }
			const baseMilestone = existing && existing.examProfileId && !linked ? { ...existing, examProfileId: undefined } : existing;
			const candidate = { ...(baseMilestone ?? { completedHours: 0, clusterIds: [], syllabusTopics: [], notes: "" }), ...Object.fromEntries(Object.entries(op).filter(([key, value]) => key !== "action" && key !== "id" && value !== undefined)), id: existing?.id ?? `ms_coach_${now.toString(36)}_${index}` };
			const valid = sanitizePlannerConfig({ milestones: [candidate] }).milestones[0];
			if (!valid) { rejectedOperations.push("mốc học tập chưa hợp lệ"); continue; }
			nextConfig = { ...nextConfig, milestones: existing ? nextConfig.milestones.map((m) => m.id === valid.id ? valid : m) : [...nextConfig.milestones, valid] };
			if (linked && pendingExam) { const updated = { ...linked, title: valid.title, date: valid.dueDate, clusterIds: valid.clusterIds }; pendingExam = sanitizeExamPrepConfig({ ...pendingExam, exams: pendingExam.exams.map((e) => e.id === linked.id ? updated : e), ...(pendingExam.activeExamId === linked.id ? { examTitle: updated.title, examDate: updated.date, clusterIds: updated.clusterIds } : {}) }); }
			patchLabels.push(`Mốc ${valid.title} · ${valid.dueDate}`); expandedScheduleChange = true;
		}

		for (const op of payload.journalOperations ?? []) {
			const old = nextConfig.logs[op.date];
			if (!isValidDateString(op.date) || !old || (op.action === "delete" && !allowDelete)) { rejectedOperations.push("nhật ký không tồn tại hoặc chưa yêu cầu xóa"); continue; }
			if (op.action === "delete" && (!op.deleteTarget || (op.deleteTarget === "entry" && !old.actualEntries?.some((entry) => entry.id === op.entryId)))) { rejectedOperations.push("chưa chỉ rõ nội dung nhật ký cần xóa"); continue; }
			if (op.action === "delete") {
				const entryTitle = op.deleteTarget === "entry" ? old.actualEntries?.find((entry) => entry.id === op.entryId)?.title : undefined;
				const namedTarget = op.deleteTarget === "journal" ? /nhật ký|nhat ky|journal/i.test(userText) : op.deleteTarget === "audit" ? /audit|đánh giá|danh gia/i.test(userText) : Boolean(entryTitle && isExplicitDeleteTarget(userText, entryTitle));
				if (!userText.includes(op.date) || !namedTarget) { rejectedOperations.push("ngày hoặc nội dung cần xóa chưa được chỉ rõ"); continue; }
			}
			if (op.entries && !allowDelete && (old.actualEntries ?? []).some((entry) => !op.entries!.some((next) => next.id === entry.id))) { rejectedOperations.push("danh sách entry mới làm mất mục cũ"); continue; }
			const auditChanged = op.auditSummary !== undefined || op.auditAdvice !== undefined || op.auditAdherencePct !== undefined || op.auditStrengths !== undefined || op.auditFriction !== undefined;
			if (auditChanged && !old.compliance) { rejectedOperations.push(`ngày ${op.date} chưa có audit`); continue; }
			const newLog = op.action === "delete" ? {
				...old,
				...(op.deleteTarget === "journal" ? { journalText: undefined } : {}),
				...(op.deleteTarget === "audit" ? { compliance: undefined } : {}),
				...(op.deleteTarget === "entry" ? { actualEntries: old.actualEntries?.filter((entry) => entry.id !== op.entryId) } : {}),
			} : {
				...old, ...(op.journalText !== undefined ? { journalText: op.journalText } : {}), ...(op.note !== undefined ? { note: op.note } : {}), ...(op.entries !== undefined ? { actualEntries: op.entries } : {}),
				...(op.energyScore !== undefined && op.energyScore >= 1 && op.energyScore <= 5 ? { energyScore: Math.round(op.energyScore) as 1 | 2 | 3 | 4 | 5 } : {}),
				...(op.sleepQuality !== undefined && op.sleepQuality >= 1 && op.sleepQuality <= 5 ? { sleepQuality: Math.round(op.sleepQuality) as 1 | 2 | 3 | 4 | 5 } : {}),
				...(old.compliance && auditChanged ? { compliance: { ...old.compliance, ...(op.auditSummary !== undefined ? { summary: op.auditSummary } : {}), ...(op.auditAdvice !== undefined ? { nextDayAdvice: op.auditAdvice } : {}), ...(op.auditAdherencePct !== undefined ? { adherencePct: Math.max(0, Math.min(100, Math.round(op.auditAdherencePct))) } : {}), ...(op.auditStrengths !== undefined ? { strengths: op.auditStrengths } : {}), ...(op.auditFriction !== undefined ? { frictionPoints: op.auditFriction } : {}) } } : {}),
			};
			nextConfig = { ...nextConfig, logs: { ...nextConfig.logs, [op.date]: newLog } };
			patchLabels.push(`${op.action === "delete" ? "Xóa" : "Sửa"} nhật ký ${op.date}`);
		}

		for (const [index, op] of (payload.habitCountOperations ?? []).entries()) {
			if (!isValidDateString(op.date)) { rejectedOperations.push("ngày ghi thói quen không hợp lệ"); continue; }
			const counts = nextConfig.logs[op.date]?.habitCounts ?? [];
			const existing = op.id ? counts.find((item) => item.id === op.id) : undefined;
			if (op.action === "delete") {
				if (!existing || !allowDelete || !isExplicitDeleteTarget(userText, existing.name, counts.filter((item) => item.id !== existing.id).map((item) => item.name))) { rejectedOperations.push("chưa chỉ rõ mục cần xóa"); continue; }
				nextConfig = applyHabitCheckIn(nextConfig, { date: op.date, habitCounts: counts.filter((item) => item.id !== existing.id) }, now);
			} else {
				const name = (op.name ?? existing?.name ?? "").trim();
				if ((op.action === "update" && !existing) || !name || typeof op.count !== "number" || !Number.isInteger(op.count) || op.count < 0 || op.count > 1000 || (op.action === "add" && counts.some((item) => item.name.toLocaleLowerCase() === name.toLocaleLowerCase()))) { rejectedOperations.push("số lần hoặc mục thói quen không rõ ràng"); continue; }
				const item = { id: existing?.id ?? `count_coach_${now.toString(36)}_${index}`, name, count: op.count };
				nextConfig = applyHabitCheckIn(nextConfig, { date: op.date, habitCounts: existing ? counts.map((value) => value.id === existing.id ? item : value) : [...counts, item] }, now);
			}
			patchLabels.push(`Habit count · ${op.date}`);
		}

		// 1. Today Log Check-In Patch
		if (payload.todayLogPatch) {
			const lp = payload.todayLogPatch;
			const energy = lp.energyScore && lp.energyScore >= 1 && lp.energyScore <= 5
				? (Math.round(lp.energyScore) as 1 | 2 | 3 | 4 | 5)
				: undefined;
			const checkPatch: HabitCheckInPatch = {
				date,
				...(energy ? { energyScore: energy } : {}),
				...(lp.sleepQuality && lp.sleepQuality >= 1 && lp.sleepQuality <= 5 ? { sleepQuality: Math.round(lp.sleepQuality) as 1 | 2 | 3 | 4 | 5 } : {}),
				...(typeof lp.hobbyDone === "boolean" ? { hobbyDone: lp.hobbyDone } : {}),
				...(typeof lp.mealsOk === "boolean" ? { mealsOk: lp.mealsOk } : {}),
				...(typeof lp.sleepOnTarget === "boolean" ? { sleepOnTarget: lp.sleepOnTarget } : {}),
				...(typeof lp.note === "string" ? { note: lp.note } : {}),
				...(lp.actualBedtime && parseClockMin(lp.actualBedtime) !== null ? { actualBedtime: lp.actualBedtime } : {}),
				...(lp.actualWakeTime && parseClockMin(lp.actualWakeTime) !== null ? { actualWakeTime: lp.actualWakeTime } : {}),
				...(typeof lp.wokeEarlyUnintended === "boolean" ? { wokeEarlyUnintended: lp.wokeEarlyUnintended } : {}),
				...(typeof lp.foodComaHitToday === "boolean" ? { foodComaHitToday: lp.foodComaHitToday } : {}),
				...(typeof lp.urgesSurfed === "number" && Number.isFinite(lp.urgesSurfed) ? { urgesSurfed: lp.urgesSurfed } : {}),
				...(Array.isArray(lp.urgeTriggerWindows) ? { urgeTriggerWindows: lp.urgeTriggerWindows } : {}),
			};
			if (Object.keys(checkPatch).length > 1) {
				nextConfig = applyHabitCheckIn(nextConfig, checkPatch, now);
				patchLabels.push("Today check-in log");
			}
		}

		// 2. Persistent Lifestyle & Subject Focus Patch
		if (payload.lifestylePatch) {
			const lp = payload.lifestylePatch;
			const nextLifestyle: LifestyleConfig = {
				...nextConfig.lifestyle,
				sleep: {
					...nextConfig.lifestyle.sleep,
					...(lp.sleep ?? {}),
				},
				...(lp.meals && lp.meals.length > 0 ? { meals: buildMealsFromCoachPatch(lp.meals) } : {}),
				...(lp.hobbies ? { hobbies: lp.hobbies.slice(0, 10).map((h) => String(h).trim()).filter(Boolean) } : {}),
				...(lp.dailyHobbyMin !== undefined ? { dailyHobbyMin: lp.dailyHobbyMin } : {}),
				...(lp.blockDurationMin !== undefined ? { blockDurationMin: lp.blockDurationMin } : {}),
				...(lp.breakDurationMin !== undefined ? { breakDurationMin: lp.breakDurationMin } : {}),
				...(lp.strictSwitchWarning !== undefined ? { strictSwitchWarning: lp.strictSwitchWarning } : {}),
				...(lp.gameBudgetMin !== undefined ? { gameBudgetMin: lp.gameBudgetMin } : {}),
				...(lp.gameCutoffBeforeBedMin !== undefined ? { gameCutoffBeforeBedMin: lp.gameCutoffBeforeBedMin } : {}),
				...(lp.wellnessGuardrail
					? {
						wellnessGuardrail: {
							enabled: lp.wellnessGuardrail.enabled ?? nextConfig.lifestyle.wellnessGuardrail?.enabled ?? false,
							riskWindows: lp.wellnessGuardrail.riskWindows ?? nextConfig.lifestyle.wellnessGuardrail?.riskWindows,
							replacementProtocol: lp.wellnessGuardrail.replacementProtocol ?? nextConfig.lifestyle.wellnessGuardrail?.replacementProtocol,
							wakeUpAnchorProtocol: lp.wellnessGuardrail.wakeUpAnchorProtocol ?? nextConfig.lifestyle.wellnessGuardrail?.wakeUpAnchorProtocol,
							cravingReframeNote: lp.wellnessGuardrail.cravingReframeNote ?? nextConfig.lifestyle.wellnessGuardrail?.cravingReframeNote,
							deviceFrictionRules: lp.wellnessGuardrail.deviceFrictionRules ?? nextConfig.lifestyle.wellnessGuardrail?.deviceFrictionRules,
							targetWeeklyFreq: lp.wellnessGuardrail.targetWeeklyFreq ?? nextConfig.lifestyle.wellnessGuardrail?.targetWeeklyFreq,
						},
					}
					: {}),
			};
			nextConfig = {
				...nextConfig,
				...(lp.intensity ? { intensity: lp.intensity } : {}),
				...(lp.mutedSubjects !== undefined ? { mutedSubjects: lp.mutedSubjects } : {}),
				...(lp.pinnedSubjects !== undefined ? { pinnedSubjects: lp.pinnedSubjects } : {}),
				...(lp.dailyMaxSubjects !== undefined ? { dailyMaxSubjects: lp.dailyMaxSubjects } : {}),
				lifestyle: nextLifestyle,
			};
			if (lp.intensity) patchLabels.push(`Intensity: ${lp.intensity}`);
			if (lp.sleep) patchLabels.push("Sleep habit profile");
			if (lp.meals && lp.meals.length > 0) patchLabels.push("Default meal windows");
			if (lp.hobbies || lp.dailyHobbyMin !== undefined || lp.gameBudgetMin !== undefined) patchLabels.push("Hobbies/Gaming balance");
			if (lp.blockDurationMin !== undefined || lp.breakDurationMin !== undefined || lp.strictSwitchWarning !== undefined || lp.dailyMaxSubjects !== undefined) patchLabels.push("Study routine settings");
			if (lp.wellnessGuardrail) patchLabels.push("Habit guardrails");
			if (lp.mutedSubjects !== undefined || lp.pinnedSubjects !== undefined) patchLabels.push("Subject filters");
		}

		// 3. Today DayOverride Patch
		if (payload.todayOverridePatch) {
			const op = payload.todayOverridePatch;
			const curOv: DayOverride = nextConfig.dayOverrides?.[date] ?? { date };
			const parsedBlocks = op.blocks
				? clipPlannerBlocksFromNow(buildCustomBlocksFromCoach(op.blocks, date), date, now)
				: [];
			const clearsAutoCustom =
				parsedBlocks.length === 0 &&
				(op.wakeTime !== undefined ||
					op.sleepTime !== undefined ||
					op.meals !== undefined ||
					op.focusSubjects !== undefined ||
					op.studyTargetHoursOverride !== undefined ||
					payload.regenerateTodaySchedule);

			const updatedOv: DayOverride = {
				...curOv,
				date,
				...(op.wakeTime && parseClockMin(op.wakeTime) !== null ? { wakeTime: formatClockMin(parseClockMin(op.wakeTime)!) } : {}),
				...(op.sleepTime && parseClockMin(op.sleepTime) !== null ? { bedTime: formatClockMin(parseClockMin(op.sleepTime)!) } : {}),
				...(op.meals && op.meals.length > 0 ? { meals: buildMealsFromCoachPatch(op.meals) } : {}),
				...(op.focusSubjects !== undefined ? { focusSubjects: op.focusSubjects } : {}),
				...(op.studyTargetHoursOverride !== undefined ? { studyTargetHoursOverride: op.studyTargetHoursOverride } : {}),
				...(op.note !== undefined ? { note: op.note } : {}),
				...(op.blocks !== undefined
					? { customBlocks: parsedBlocks }
					: clearsAutoCustom
						? { customBlocks: undefined }
						: {}),
			};
			nextConfig = {
				...nextConfig,
				dayOverrides: {
					...(nextConfig.dayOverrides ?? {}),
					[date]: updatedOv,
				},
			};
			if (op.wakeTime) patchLabels.push(`Wake ${op.wakeTime}`);
			if (op.sleepTime) patchLabels.push(`Sleep ${op.sleepTime}`);
			if (op.meals && op.meals.length > 0) patchLabels.push("Today meals");
			if (op.focusSubjects !== undefined) patchLabels.push(op.focusSubjects.length > 0 ? `Focus: ${op.focusSubjects.join(", ")}` : "Cleared focus filter");
			if (op.studyTargetHoursOverride !== undefined) patchLabels.push(`Target ${op.studyTargetHoursOverride}h`);
		}

		// Adding an exam is not itself a request to discard and regenerate the
		// day's tailored plan. Models sometimes set this flag along with an exam
		// operation; only honor it here when the user also requested replanning.
		const examOnly = Boolean(payload.examTimetableOperations?.length) && !payload.todayOverridePatch && !payload.lifestylePatch && !payload.weeklyEventOperations?.length && !payload.milestoneOperations?.length;
		const sessionOnly = (sessionChanges.length > 0 || graphChanges.length > 0 || changedSettingsSections.size > 0) && !payload.todayOverridePatch && !payload.todayLogPatch && !payload.lifestylePatch && !payload.weeklyEventOperations?.length && !payload.milestoneOperations?.length && !payload.examTimetableOperations?.length && !payload.journalOperations?.length && !payload.habitCountOperations?.length;
		const explicitlyRequestedReplan = /\b(?:replan|reschedule|regenerate)\b|(?:xếp|lập|tính|sắp)\s+(?:lại\s+)?lịch|(?:điều chỉnh|sửa)\s+(?:lại\s+)?lịch\s+(?:học|hôm nay)/i.test(userText);
		const regenerateToday = Boolean(payload.regenerateTodaySchedule && (!(examOnly || sessionOnly) || explicitlyRequestedReplan));
		if (patchLabels.length > 0 || regenerateToday || payload.todayOverridePatch?.blocks !== undefined) {
			// A new automatic schedule must not silently reuse a previous tailored timeline.
			if (regenerateToday && !payload.todayOverridePatch && nextConfig.dayOverrides?.[date]?.customBlocks) {
				nextConfig = {
					...nextConfig,
					dayOverrides: {
						...nextConfig.dayOverrides,
						[date]: { ...nextConfig.dayOverrides[date]!, customBlocks: undefined },
					},
				};
			}
			nextConfig = sanitizePlannerConfig({
				...nextConfig,
				lastCoachUndo: undoSnapshot,
			});
			const freshSignals = buildPlannerPersonalSignals(nextConfig, { ...opts, date, now });
			const isReplan = Boolean(regenerateToday || payload.todayOverridePatch || payload.lifestylePatch || expandedScheduleChange);
			const proposedBlocks = payload.todayOverridePatch?.blocks;
			const proposedCustom = proposedBlocks ? buildCustomBlocksFromCoach(proposedBlocks, date) : [];
			let adjustedCustom = false;
			if (proposedBlocks !== undefined) {
				// Build fixed commitments from the same updated settings, without the AI's custom
				// blocks. These remain authoritative even when the model omits or overlaps them.
				const override = nextConfig.dayOverrides?.[date] ?? { date };
				const referenceConfig: PlannerConfig = {
					...nextConfig,
					dayOverrides: { ...nextConfig.dayOverrides, [date]: { ...override, customBlocks: undefined } },
				};
				const reference = computeLocalPlannerPlan(referenceConfig, freshSignals, now, { fromNow: true });
				const fixed = reference.blocks.filter((b) => b.type === "fixed" || b.type === "meal" || b.type === "sleep");
				const sleep = computeSleepAnchorForDate(nextConfig.lifestyle.sleep, nextConfig.logs, date, nextConfig.intensity, override);
				const clock = new Date(now);
				const currentMin = clock.getHours() * 60 + clock.getMinutes();
				// A block just after midnight can belong to tonight's sleep cycle. Only
				// interpret it as tomorrow after today's wake time and if bedtime wraps.
				const cycleBlocks = proposedCustom.map((block) => {
					if (date !== localDateString(now) || sleep.tonightBedMin <= 1440 || currentMin < sleep.todayWakeMin || block.startMin >= sleep.todayWakeMin - 60) return block;
					const startMin = block.startMin + 1440;
					const endMin = block.endMin <= 1440 ? block.endMin + 1440 : block.endMin;
					return { ...block, startMin, endMin, durationMin: endMin - startMin };
				});
				const candidates = clipPlannerBlocksFromNow(cycleBlocks, date, now);
				const accepted: PlannedBlock[] = [...fixed];
				adjustedCustom = candidates.length !== proposedBlocks.length;
				for (const block of candidates) {
					const original = cycleBlocks.find((item) => item.id === block.id);
					if (original?.startMin !== block.startMin) adjustedCustom = true;
					const equivalentFixed = fixed.some((item) => item.type === block.type && item.startMin === block.startMin && item.endMin === block.endMin);
					if (equivalentFixed) continue;
					if ((date === localDateString(now) && block.endMin > sleep.tonightBedMin) ||
						accepted.some((item) => block.startMin < item.endMin && block.endMin > item.startMin)) {
						adjustedCustom = true;
						continue;
					}
					accepted.push(block);
				}
				nextConfig = {
					...nextConfig,
					dayOverrides: { ...nextConfig.dayOverrides, [date]: { ...override, customBlocks: accepted.sort((a, b) => a.startMin - b.startMin) } },
				};
				const acceptedTailoredCount = accepted.filter((b) => b.id.startsWith(`coach_${date}_`)).length;
				if (acceptedTailoredCount) patchLabels.push(`${acceptedTailoredCount} tailored blocks`);
			}
			if (isReplan) nextConfig = archivePlannerPlan(nextConfig, date, now);
			const rebuiltPlan = isReplan
				? computeLocalPlannerPlan(nextConfig, freshSignals, now, { fromNow: true })
				: structuredClone(nextConfig.plans[date] ?? computeLocalPlannerPlan(nextConfig, freshSignals, now));
			const clippedOrRejected = adjustedCustom || Boolean(proposedBlocks && proposedCustom.length !== proposedBlocks.length);
			if (isReplan) {
				const factualSchedule = actualScheduleText(rebuiltPlan.blocks);
				const advice = groundedScheduleAdvice(coachReply, rebuiltPlan.blocks);
				coachReply = clippedOrRejected
					? `Mình đã loại hoặc cắt các khung không còn khả thi theo thời gian và các lịch cố định. ${factualSchedule}`
					: `${advice}${advice ? "\n\n" : ""}${factualSchedule}`;
			}
			if (isReplan) {
				rebuiltPlan.coachSummary = clipPreservingLatex(coachReply, 340);
				rebuiltPlan.modelUsed = resolved.modelLabel;
			}
			// Persist an initially missing plan before recording the undo snapshot;
			// otherwise the read after saving creates one and invalidates Undo.
			if (isReplan || !nextConfig.plans[date]) nextConfig = { ...nextConfig, plans: { ...nextConfig.plans, [date]: rebuiltPlan } };
			const summaryText = clippedOrRejected
				? "Lịch đã được điều chỉnh theo thời gian còn lại; xem các khung đã áp dụng."
				: expandedScheduleChange || (payload.journalOperations?.length ?? 0) > 0
					? patchLabels.join(" · ")
				: payload.changesSummary?.trim() ||
					(patchLabels.length > 0 ? patchLabels.join(" · ") : "Updated today's schedule");
			appliedChange = {
				id: `chg_${now.toString(36)}`,
				summary: summaryText.slice(0, 320),
				patchLabels: patchLabels.slice(0, 8),
			};
			if ((payload.examTimetableOperations?.length ?? 0) || (payload.weeklyEventOperations?.length ?? 0) || (payload.milestoneOperations?.length ?? 0) || (payload.journalOperations?.length ?? 0)) {
				coachReply += `\n\nCác thay đổi đã lưu: ${patchLabels.join("; ")}.`;
			}
			undoSnapshot.beforePlanner = coachUndoPlannerState(current);
			undoSnapshot.afterPlanner = coachUndoPlannerState(nextConfig);
			if (sessionChanges.length) undoSnapshot.sessionChanges = sessionChanges;
			if (graphChanges.length) undoSnapshot.graphChanges = graphChanges;
			if (changedSettingsSections.size && beforeSettings && afterSettings) { undoSnapshot.beforeSettings = beforeSettings; undoSnapshot.afterSettings = afterSettings; }
			if (previousExam && pendingExam && JSON.stringify(coachExamState(previousExam)) !== JSON.stringify(coachExamState(pendingExam))) {
				undoSnapshot.beforeExam = coachExamState(previousExam);
				undoSnapshot.afterExam = coachExamState(pendingExam);
			}
			nextConfig = { ...nextConfig, lastCoachUndo: undoSnapshot };
		}
	}
	if (rejectedOperations.length && appliedChange) {
		appliedChange.summary = patchLabels.join(" · ").slice(0, 320);
		coachReply = `Đã áp dụng: ${patchLabels.join("; ")}.\n\nChưa áp dụng: ${rejectedOperations.join("; ")}. Bạn hãy cung cấp rõ mục hoặc thông tin còn thiếu.`;
	} else if (rejectedOperations.length) coachReply += `\n\nChưa áp dụng: ${rejectedOperations.join("; ")}. Bạn hãy cung cấp rõ mục hoặc thông tin còn thiếu.`;
	const falseClaimPattern = /(?:mình|tôi)\s+đã\s+(?:sửa|chỉnh|x[oó]a|lưu|cập nhật|áp dụng|bỏ)|\bi(?:'ve| have)\s+(?:updated|saved|deleted|removed|changed|applied)\b/i;
	if (payload.shouldApplyChanges && !appliedChange) {
		const preserveReply = coachReply && !falseClaimPattern.test(coachReply);
		coachReply = `Mình chưa áp dụng thay đổi nào.${rejectedOperations.length ? ` ${rejectedOperations.join("; ")}.` : " Bạn hãy cho biết rõ mục cần sửa."}${preserveReply ? `\n\n${coachReply}` : ""}`;
	}
	if (!appliedChange && !payload.shouldApplyChanges && falseClaimPattern.test(coachReply)) {
		coachReply = "Mình chưa áp dụng thay đổi nào. Bạn hãy cho biết rõ mục cần sửa nếu muốn mình cập nhật.";
	}

	const userMsg: CoachChatMessage = {
		id: userMsgId,
		role: "user",
		text: userText || "[Attachment]",
		...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
		timestamp: nowIso,
		...(opts.focusArea ? { focusArea: opts.focusArea } : {}),
	};
	const assistantMsg: CoachChatMessage = {
		id: aiMsgId,
		role: "assistant",
		text: coachReply.slice(0, 3800),
		timestamp: nowIso,
		...(opts.focusArea ? { focusArea: opts.focusArea } : {}),
		modelLabel: resolved.modelLabel,
		...(appliedChange ? { appliedChange } : {}),
	};
	if (opts.requireConfirmation && payload.shouldApplyChanges && appliedChange) {
		const id = randomUUID();
		// Keep useful advice during review, but do not show claims that changes
		// have already been applied or times that are absent from the proposal.
		const changes = proposalChanges(current, nextConfig);
		const advice = (changes.plans ? groundedScheduleAdvice(payload.reply, nextConfig.plans[date]?.blocks ?? []) : payload.reply)
			.split(/(?<=[.!?])\s+|\n+/)
			.filter((sentence) => !/(?:đã\s+(?:được\s+)?(?:sửa|chỉnh|x[oó]a|lưu|cập nhật|áp dụng|thêm)|\bi(?:'ve| have)\s+(?:updated|saved|deleted|changed|applied|added)\b)/i.test(sentence))
			.join(" ").trim().slice(0, 3800);
		const preview: PlannerCoachProposalPreview = { id, summary: appliedChange.summary, ...(advice ? { advice } : {}), changes };
		if (sessionChanges.length) preview.changes.sessions = { before: sessionChanges.map(({ id: sessionId, before }) => ({ id: sessionId, ...before })), after: sessionChanges.map(({ id: sessionId, after }) => ({ id: sessionId, ...after })) };
		if (graphChanges.length) preview.changes.graph = { before: graphChanges.map(({ id: nodeId, before }) => ({ id: nodeId, ...before })), after: graphChanges.map(({ id: nodeId, after }) => ({ id: nodeId, ...after })) };
		if (changedSettingsSections.size && beforeSettings && afterSettings) preview.changes.settings = { before: Object.fromEntries([...changedSettingsSections].map((section) => [section, beforeSettings![section as keyof UserSettings] ?? null])), after: Object.fromEntries([...changedSettingsSections].map((section) => [section, afterSettings![section as keyof UserSettings] ?? null])) };
		if (previousExam && pendingExam && JSON.stringify(coachExamState(previousExam)) !== JSON.stringify(coachExamState(pendingExam))) preview.changes.examPrep = { before: coachExamState(previousExam), after: coachExamState(pendingExam) };
		const proposals = coachProposals();
		let prunedExpired = false;
		for (const [key, item] of proposals) {
			if (Date.now() - item.createdAt > 15 * 60_000) { proposals.delete(key); prunedExpired = true; }
		}
		proposals.set(id, { preview, createdAt: Date.now(), referenceAt: now, date, plannerFile: filePath, examPrepFile: opts.examPrepFile, before: coachUndoPlannerState(current), after: nextConfig, beforeExam: previousExam, afterExam: pendingExam, sessionChanges, graphChanges, beforeSettings: changedSettingsSections.size ? beforeSettings : undefined, afterSettings: changedSettingsSections.size ? afterSettings : undefined, settingsRequests, userMessage: userMsg, assistantMessage: assistantMsg });
		if (prunedExpired) pruneCoachProposalAttachments(path.dirname(filePath), proposals);
		return { snapshot: { config: current, plan: todayPlan, activeStatus: resolveActiveBlockStatus(todayPlan, current.logs[date], now), signals, aiAvailability: getPlannerAiAvailability() }, assistantMessage: { ...assistantMsg, text: "Mình đã chuẩn bị đề xuất; chưa áp dụng thay đổi nào. Hãy xem chi tiết trước khi xác nhận.", appliedChange: undefined }, proposal: preview };
	}

	// A read-only Coach reply can take long enough for the learner to update
	// check-ins, plans, or even the conversation in the meantime. Append the
	// reply to the latest state instead of writing the stale request snapshot.
	const latest = readPlannerConfig(filePath);
	if (!payload.shouldApplyChanges) nextConfig = latest;
	else nextConfig = { ...nextConfig, coachChat: latest.coachChat };
	let saved: PlannerConfig;
	try {
		if (previousExam && pendingExam && JSON.stringify(coachExamState(previousExam)) !== JSON.stringify(coachExamState(pendingExam))) {
			const writtenExam = writeExamPrepConfig({ ...pendingExam, selectExamId: pendingExam.activeExamId }, opts.examPrepFile);
			if (nextConfig.lastCoachUndo?.afterExam) nextConfig.lastCoachUndo.afterExam = coachExamState(writtenExam);
		}
		saved = savePlannerConfig({ ...nextConfig, coachChat: [...(nextConfig.coachChat ?? []), userMsg, assistantMsg], updatedAt: nowIso }, filePath);
	} catch (error) {
		if (previousExam) writeExamPrepConfig({ ...previousExam, selectExamId: previousExam.activeExamId }, opts.examPrepFile);
		throw error;
	}

	return {
		snapshot: readPlannerSnapshot({ ...opts, date, now }),
		assistantMessage: saved.coachChat?.at(-1) ?? assistantMsg,
		...(appliedChange ? { appliedChange } : {}),
	};
}

/** Apply only the exact in-memory proposal that the user reviewed. */
export function confirmPlannerCoachProposal(id: string): { snapshot: PlannerSnapshotResponse; assistantMessage: CoachChatMessage; appliedChange?: CoachChatAppliedChange } {
	const proposals = coachProposals();
	const proposal = proposals.get(id);
	if (!proposal || Date.now() - proposal.createdAt > 15 * 60_000) { proposals.delete(id); throw new Error("Proposal expired; ask Coach to prepare it again."); }
	const current = readPlannerConfig(proposal.plannerFile);
	if (JSON.stringify(coachUndoPlannerState(current)) !== JSON.stringify(proposal.before)) throw new Error("Planner changed since this proposal. Ask Coach to prepare it again.");
	if (proposal.beforeExam && JSON.stringify(coachExamState(readExamPrepConfig(proposal.examPrepFile))) !== JSON.stringify(coachExamState(proposal.beforeExam))) throw new Error("Exam profiles changed since this proposal. Ask Coach to prepare it again.");
	if (proposal.sessionChanges?.some((item) => JSON.stringify(sessionMetadata(item.id)) !== JSON.stringify(item.before))) throw new Error("A session changed since this proposal. Ask Coach to prepare it again.");
	if (proposal.beforeSettings && JSON.stringify(readSettings() ?? { version: 1 }) !== JSON.stringify(proposal.beforeSettings)) throw new Error("Settings changed since this proposal. Ask Coach to prepare it again.");
	if (proposal.beforeSettings && proposal.afterSettings) {
		let verified = proposal.beforeSettings;
		for (const request of proposal.settingsRequests ?? []) verified = prepareCoachSettings(request.section, request.patch, verified);
		if (JSON.stringify(verified) !== JSON.stringify(proposal.afterSettings)) throw new Error("Available settings changed. Ask Coach to prepare the proposal again.");
	}
	// Do not apply a reviewed schedule after its new blocks have begun.
	if (proposal.preview.changes.plans && proposal.date === localDateString(Date.now())) {
		const clock = new Date(); const minute = clock.getHours() * 60 + clock.getMinutes();
		const reference = new Date(proposal.referenceAt); const referenceMinute = reference.getHours() * 60 + reference.getMinutes();
		const previousBlocks = proposal.before.plans[proposal.date]?.blocks ?? [];
		const blocks = proposal.after.plans[proposal.date]?.blocks ?? [];
		if (previousBlocks.some((block) => block.type === "study" && block.endMin > referenceMinute && block.endMin <= minute) || blocks.some((block) => block.type === "study" && block.startMin >= referenceMinute && block.startMin < minute)) throw new Error("The schedule changed with time while awaiting confirmation. Ask Coach to update the proposal.");
	}
	let saved: PlannerConfig;
	const after = structuredClone(proposal.after);
	const writtenSessions: NonNullable<CoachUndoSnapshot["sessionChanges"]> = [];
	let graphWritten = false;
	let settingsWritten = false;
	try {
		if (proposal.graphChanges?.length) { writeGraphChanges(proposal.graphChanges, "apply"); graphWritten = true; }
		for (const change of proposal.sessionChanges ?? []) { writeSessionMetadata(change.id, change.after); writtenSessions.push(change); }
		if (proposal.afterSettings) {
			settingsWritten = true;
			const written = writeSettings(proposal.afterSettings);
			refreshWorkerRequestAdmission();
			if (JSON.stringify(written) !== JSON.stringify(proposal.afterSettings)) throw new Error("Stored settings did not match the reviewed proposal.");
			if (after.lastCoachUndo?.afterSettings) after.lastCoachUndo.afterSettings = written;
		}
		if (proposal.beforeExam && proposal.afterExam && JSON.stringify(coachExamState(proposal.beforeExam)) !== JSON.stringify(coachExamState(proposal.afterExam))) {
			const written = writeExamPrepConfig({ ...proposal.afterExam, selectExamId: proposal.afterExam.activeExamId }, proposal.examPrepFile);
			if (after.lastCoachUndo?.afterExam) after.lastCoachUndo.afterExam = coachExamState(written);
		}
		saved = savePlannerConfig({ ...after, coachChat: [...(current.coachChat ?? []), proposal.userMessage, proposal.assistantMessage], updatedAt: new Date().toISOString() }, proposal.plannerFile);
	} catch (error) {
		if (settingsWritten && proposal.beforeSettings) { try { writeSettings(proposal.beforeSettings); refreshWorkerRequestAdmission(); } catch { /* preserve the original failure */ } }
		for (const change of writtenSessions.reverse()) { try { writeSessionMetadata(change.id, change.before); } catch { /* preserve the original failure */ } }
		if (graphWritten && proposal.graphChanges) { try { writeGraphChanges(proposal.graphChanges, "undo"); } catch { /* preserve the original failure */ } }
		if (proposal.beforeExam) writeExamPrepConfig({ ...proposal.beforeExam, selectExamId: proposal.beforeExam.activeExamId }, proposal.examPrepFile);
		throw error;
	}
	proposals.delete(id);
	return { snapshot: readPlannerSnapshot({ plannerFile: proposal.plannerFile, examPrepFile: proposal.examPrepFile, date: proposal.date }), assistantMessage: saved.coachChat?.at(-1) ?? proposal.assistantMessage, ...(proposal.assistantMessage.appliedChange ? { appliedChange: proposal.assistantMessage.appliedChange } : {}) };
}

function pruneCoachProposalAttachments(dataDir: string, proposals = coachProposals()): void {
	const keepIds = new Set<string>();
	for (const item of proposals.values()) {
		if (path.dirname(item.plannerFile) !== dataDir) continue;
		for (const attachment of item.userMessage.attachments ?? []) keepIds.add(attachment.id);
	}
	pruneUnreferencedCoachAttachments(dataDir, keepIds);
}

export function discardPlannerCoachProposal(id: string): void {
	const proposals = coachProposals();
	const removed = proposals.get(id);
	proposals.delete(id);
	if (removed) pruneCoachProposalAttachments(path.dirname(removed.plannerFile), proposals);
}

export function undoPlannerCoachChangeServer(
	opts?: PlannerReadOptions & { messageId?: string; chatsDir?: string; date?: string },
): { snapshot: PlannerSnapshotResponse; undone: boolean; reason?: string } {
	const now = opts?.now ?? Date.now();
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	const current = readPlannerConfig(filePath);
	const undo = current.lastCoachUndo;
	if (!undo || (opts?.messageId && undo.messageId !== opts.messageId)) {
		return { snapshot: readPlannerSnapshot({ ...opts, now }), undone: false };
	}
	if (undo.beforePlanner && undo.afterPlanner) {
		const currentExam = undo.afterExam ? readExamPrepConfig(opts?.examPrepFile) : undefined;
		const currentSettings = undo.afterSettings ? readSettings() ?? { version: 1 } : undefined;
		let graphMatches = true;
		if (undo.graphChanges?.length) {
			try { const nodes = readableGraphNodes(); graphMatches = extractionStatuses().length === 0 && undo.graphChanges.every((change) => graphRowsHash(nodes.filter((node) => node.id === change.id)) === change.afterHash); }
			catch { graphMatches = false; }
		}
		if (JSON.stringify(coachUndoPlannerState(current)) !== JSON.stringify(undo.afterPlanner) ||
			(currentExam && JSON.stringify(coachExamState(currentExam)) !== JSON.stringify(undo.afterExam)) ||
			undo.sessionChanges?.some((change) => JSON.stringify(sessionMetadata(change.id)) !== JSON.stringify(change.after)) || !graphMatches ||
			(currentSettings && JSON.stringify(currentSettings) !== JSON.stringify(undo.afterSettings))) {
			return { snapshot: readPlannerSnapshot({ ...opts, now }), undone: false, reason: "Dữ liệu đã được thay đổi sau lượt Coach; không thể hoàn tác an toàn." };
		}
		const nextChat = (current.coachChat ?? []).map((m) => m.id === undo.messageId && m.appliedChange ? { ...m, appliedChange: { ...m.appliedChange, reverted: true } } : m);
		const revertedSessions: NonNullable<CoachUndoSnapshot["sessionChanges"]> = [];
		let graphReverted = false;
		let settingsReverted = false;
		try {
			if (undo.graphChanges?.length) { writeGraphChanges(undo.graphChanges, "undo"); graphReverted = true; }
			for (const change of undo.sessionChanges ?? []) { writeSessionMetadata(change.id, change.before); revertedSessions.push(change); }
			if (undo.beforeSettings) { settingsReverted = true; writeSettings(undo.beforeSettings); refreshWorkerRequestAdmission(); }
			if (undo.beforeExam) writeExamPrepConfig({ ...undo.beforeExam, selectExamId: undo.beforeExam.activeExamId }, opts?.examPrepFile);
			savePlannerConfig({ ...undo.beforePlanner, coachChat: nextChat, lastCoachUndo: undefined, updatedAt: new Date(now).toISOString() }, filePath);
		} catch (error) {
			if (settingsReverted && currentSettings) { try { writeSettings(currentSettings); refreshWorkerRequestAdmission(); } catch { /* preserve the original failure */ } }
			for (const change of revertedSessions.reverse()) { try { writeSessionMetadata(change.id, change.after); } catch { /* preserve the original failure */ } }
			if (graphReverted && undo.graphChanges) { try { writeGraphChanges(undo.graphChanges, "apply"); } catch { /* preserve the original failure */ } }
			if (currentExam) writeExamPrepConfig({ ...currentExam, selectExamId: currentExam.activeExamId }, opts?.examPrepFile);
			throw error;
		}
		return { snapshot: readPlannerSnapshot({ ...opts, date: undo.date, now }), undone: true };
	}

	const date = undo.date;
	const nextOverrides = { ...(current.dayOverrides ?? {}) };
	if (undo.hadDayOverride && undo.prevDayOverride) {
		nextOverrides[date] = undo.prevDayOverride;
	} else {
		delete nextOverrides[date];
	}

	const nextLogs = { ...current.logs };
	if (undo.hadLog && undo.prevLog) {
		nextLogs[date] = undo.prevLog;
	} else {
		delete nextLogs[date];
	}

	const nextChat = (current.coachChat ?? []).map((m) =>
		m.id === undo.messageId && m.appliedChange
			? { ...m, appliedChange: { ...m.appliedChange, reverted: true } }
			: m,
	);

	const restored: PlannerConfig = sanitizePlannerConfig({
		...current,
		intensity: undo.prevIntensity,
		lifestyle: undo.prevLifestyle,
		dayOverrides: nextOverrides,
		logs: nextLogs,
		...(undo.prevMutedSubjects !== undefined ? { mutedSubjects: undo.prevMutedSubjects } : {}),
		...(undo.prevPinnedSubjects !== undefined ? { pinnedSubjects: undo.prevPinnedSubjects } : {}),
		coachChat: nextChat,
		lastCoachUndo: undefined,
		updatedAt: new Date(now).toISOString(),
	});

	const signals = buildPlannerPersonalSignals(restored, { ...opts, date, now });
	const rebuilt = computeLocalPlannerPlan(restored, signals, now);
	savePlannerConfig(
		{
			...restored,
			plans: { ...restored.plans, [date]: rebuilt },
		},
		filePath,
	);

	return {
		snapshot: readPlannerSnapshot({ ...opts, date, now }),
		undone: true,
	};
}

export function clearPlannerCoachChatServer(
	opts?: PlannerReadOptions & { chatsDir?: string; date?: string },
): PlannerSnapshotResponse {
	const now = opts?.now ?? Date.now();
	const filePath = opts?.plannerFile ?? defaultPlannerPath();
	const current = readPlannerConfig(filePath);
	savePlannerConfig(
		{
			...current,
			coachChat: [],
			lastCoachUndo: undefined,
			updatedAt: new Date(now).toISOString(),
		},
		filePath,
	);
	pruneCoachProposalAttachments(path.dirname(filePath));
	return readPlannerSnapshot({ ...opts, now });
}
