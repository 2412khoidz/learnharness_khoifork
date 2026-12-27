import type { EffectiveModelSpec } from "./settings-resolution.ts";

export type SpeakingLanguage = "en" | "vi";
export type SpeakingEngineMode = "gemini-live" | "quota-saver";
export type SpeakingSpeed = "slow" | "normal";
export type SpeakingCoachScope = "part2-guided" | "all" | "part1" | "part2-full" | "part3";

export interface SpeakingCoachVocabItem {
	phrase: string;
	ipa?: string;
	meaningVi: string;
	example: string;
}

export interface SpeakingCoachBulletPlan {
	point: string;
	frame: string;
	sample: string;
	tipVi: string;
}

export interface SpeakingCoachPart3Tip {
	question: string;
	starter: string;
	ideaVi: string;
}

export interface SpeakingCoachGuide {
	testId: string;
	language: SpeakingLanguage;
	overviewVi: string;
	openingFrame: string;
	closingFrame: string;
	vocabulary: SpeakingCoachVocabItem[];
	part2Plans: SpeakingCoachBulletPlan[];
	pronunciationWatchouts: string[];
	part3Tips: SpeakingCoachPart3Tip[];
	generatedAt: string;
}

export interface SpeakingCoachFeedback {
	verdict: "great" | "almost" | "retry";
	scoreLabel: string;
	heardTranscript: string;
	praiseVi: string;
	pronunciationNotes: string[];
	grammarFixes: SpeakingCorrection[];
	modelSentence: string;
	nextStepHintVi: string;
	usedAudio: boolean;
}

export interface SpeakingCoachDrillItem {
	id: string;
	part: 1 | 2 | 3;
	kind: "part1" | "part2-bullet" | "part2-full" | "part3";
	label: string;
	prompt: string;
	bullet?: string;
	bulletIndex?: number;
	frameHint?: string;
	sampleHint?: string;
	tipVi?: string;
	targetSeconds?: { min: number; max: number };
}

export interface SpeakingRubric {
	part1Max: number;
	part2Max: number;
	part3Max: number;
	totalMax: number;
	convertTo?: number;
	level?: string;
}

export interface SpeakingTestCard {
	id: string;
	code: string;
	title: string;
	unit?: string;
	candidateNote?: string;
	part1Intro?: string;
	part1Questions: string[];
	part2Prompt: string;
	part2Bullets: string[];
	part2PrepSeconds: number;
	part2MinSpeakSeconds: number;
	part2MaxSpeakSeconds: number;
	part3Questions: string[];
}

export interface SpeakingTestProgress {
	attempts: number;
	bestTotal10: number;
	lastTotal10: number;
	lastConverted2?: number;
	lastChatId?: string;
	lastAttemptAt: string;
}

export interface SpeakingDeck {
	id: string;
	title: string;
	description?: string;
	language: SpeakingLanguage;
	rubric: SpeakingRubric;
	tests: SpeakingTestCard[];
	progress: Record<string, SpeakingTestProgress>;
	createdAt: string;
	updatedAt: string;
}

export interface SpeakingTurnRecord {
	part: 1 | 2 | 3;
	questionIndex: number;
	question: string;
	answer: string;
	durationSec?: number;
	notes?: string;
}

export interface SpeakingChecklistItem {
	point: string;
	covered: "full" | "partial" | "missing";
	note: string;
}

export interface SpeakingCorrection {
	said: string;
	better: string;
	reason: string;
}

export interface SpeakingGradeReport {
	part1Score: number;
	part2Score: number;
	part3Score: number;
	total10: number;
	converted2?: number;
	part2Checklist: SpeakingChecklistItem[];
	corrections: SpeakingCorrection[];
	pronunciationAndFluency: string;
	sampleAnswer: string;
	summaryVi: string;
	usedAudio?: boolean;
}

export interface SpeakingExamConfig {
	deckId?: string;
	deckTitle: string;
	test: SpeakingTestCard;
	rubric: SpeakingRubric;
	language: SpeakingLanguage;
	engine: SpeakingEngineMode;
	speed: SpeakingSpeed;
	showSubtitles: boolean;
	examinerModel?: EffectiveModelSpec;
	extraInstructions?: string;
}

export const ENGLISH_2_DECK_ID = "english-2-final-speaking";

const ENGLISH_2_CANDIDATE_NOTE =
	"You will speak with the examiner. You may make short notes during preparation. Do not write a full script. You may use real or imaginary details.";

const ENGLISH_2_PART1_QUESTIONS = [
	"Where are you from?",
	"What do you study?",
	"What do you like doing in your free time?",
];

export const DEFAULT_SPEAKING_RUBRIC: SpeakingRubric = {
	part1Max: 2,
	part2Max: 5,
	part3Max: 3,
	totalMax: 10,
	convertTo: 2,
	level: "A2",
};

/** Exact 12-test deck from the uploaded ENGLISH 2 FINAL SPEAKING TEST PDF (pages 1–18). */
export function buildEnglish2SpeakingDeck(): Omit<SpeakingDeck, "progress" | "createdAt" | "updatedAt"> {
	const makeTest = (
		num: number,
		title: string,
		unit: string,
		part2Prompt: string,
		part2Bullets: [string, string, string, string],
		part3Questions: [string, string, string],
	): SpeakingTestCard => {
		const padded = String(num).padStart(2, "0");
		return {
			id: `test-${padded}`,
			code: `TEST ${padded}`,
			title,
			unit,
			candidateNote: ENGLISH_2_CANDIDATE_NOTE,
			part1Intro: "Good morning. Could you tell me your full name, please?",
			part1Questions: [...ENGLISH_2_PART1_QUESTIONS],
			part2Prompt,
			part2Bullets: [...part2Bullets],
			part2PrepSeconds: 60,
			part2MinSpeakSeconds: 60,
			part2MaxSpeakSeconds: 120,
			part3Questions: [...part3Questions],
		};
	};

	return {
		id: ENGLISH_2_DECK_ID,
		title: "English 2 Final Speaking Test (12 Đề)",
		description: "12 đề thi nói chuẩn English 2 (Empower A2): Part 1 (2đ) · Part 2 chuẩn bị 1p, nói 1–2p (5đ) · Part 3 3 câu hỏi phụ của giảng viên (3đ), quy về điểm 2.",
		language: "en",
		rubric: { ...DEFAULT_SPEAKING_RUBRIC },
		tests: [
			makeTest(
				1,
				"A PERSON YOU ADMIRE",
				"Unit 1 People",
				"Talk about a person you admire. This can be a famous person or someone you know.",
				[
					"who the person is",
					"what the person looks like",
					"what the person does or likes doing",
					"why you admire this person",
				],
				[
					"How often do you see this person?",
					"Would you like to spend a day with this person? Why?",
					"Do your friends like this person too?",
				],
			),
			makeTest(
				2,
				"YOUR STUDIES AND A FUTURE JOB",
				"Unit 2 Work and study",
				"Talk about your studies and a job you would like to do.",
				[
					"what you study",
					"what you learn in your classes",
					"what job you would like to do",
					"why you would like this job",
				],
				[
					"What is your favourite subject?",
					"Do you like studying alone or with friends? Why?",
					"Would you like to work near your home? Why?",
				],
			),
			makeTest(
				3,
				"YOUR DAILY ROUTINE",
				"Unit 3 Daily life",
				"Talk about your daily routine on a normal study day.",
				[
					"what time you get up",
					"what you do during the day",
					"what you do in the evening",
					"which part of the day you like best and why",
				],
				[
					"What do you usually have for breakfast?",
					"What time do you usually go to bed?",
					"What do you usually do at weekends?",
				],
			),
			makeTest(
				4,
				"YOUR FAVOURITE FOOD",
				"Unit 4 Food",
				"Talk about your favourite food.",
				[
					"what the food is",
					"what ingredients it has",
					"when and where you usually eat it",
					"why you like it",
				],
				[
					"Can you cook this food?",
					"Who usually cooks it for you?",
					"Do you like eating it at home or at a restaurant? Why?",
				],
			),
			makeTest(
				5,
				"A PLACE YOU KNOW WELL",
				"Unit 5 Places",
				"Talk about a city, town or village you know well.",
				[
					"where it is",
					"what it looks like",
					"what people can do there",
					"why you like this place",
				],
				[
					"What food can visitors try there?",
					"When is a good time to visit this place?",
					"Would you like to live there in the future? Why?",
				],
			),
			makeTest(
				6,
				"A PERSON IN YOUR FAMILY",
				"Unit 6 Family",
				"Talk about a person in your family.",
				[
					"who the person is",
					"what the person is like",
					"what you usually do together",
					"why this person is important to you",
				],
				[
					"How often do you talk to this person?",
					"What food does this person like?",
					"What gift would you like to give this person? Why?",
				],
			),
			makeTest(
				7,
				"A RECENT TRIP",
				"Unit 7 Trips",
				"Talk about a recent trip. You may describe an imaginary trip if you wish.",
				[
					"where and when you went",
					"who you went with and how you travelled",
					"what you did there",
					"how you felt about the trip and why",
				],
				[
					"What was the weather like?",
					"What food did you eat there?",
					"Would you like to go there again? Why?",
				],
			),
			makeTest(
				8,
				"YOUR HEALTHY HABITS",
				"Unit 8 Fit and healthy",
				"Talk about what you do to stay healthy.",
				[
					"what exercise you do",
					"what you usually eat and drink",
					"when and where you exercise",
					"why these habits are useful for you",
				],
				[
					"How many hours do you usually sleep each night?",
					"Do you like exercising alone or with friends? Why?",
					"What fruit do you often eat?",
				],
			),
			makeTest(
				9,
				"CLOTHES YOU LIKE WEARING",
				"Unit 9 Clothes and shopping",
				"Talk about the clothes you like wearing.",
				[
					"what clothes you usually wear",
					"when you wear them",
					"where you buy your clothes",
					"why you like these clothes",
				],
				[
					"What is your favourite colour for clothes?",
					"Who do you usually go shopping with?",
					"Do you like buying clothes online? Why?",
				],
			),
			makeTest(
				10,
				"HOW YOU KEEP IN TOUCH",
				"Unit 10 Communication",
				"Talk about how you keep in touch with your friends or family.",
				[
					"who you often contact",
					"what device or app you use",
					"when and what you usually talk about",
					"why you like this way of communicating",
				],
				[
					"How often do you call your family?",
					"Do you like sending messages or making phone calls? Why?",
					"What do you do when you cannot hear someone clearly?",
				],
			),
			makeTest(
				11,
				"AN ACTIVITY YOU ENJOY",
				"Unit 11 Entertainment",
				"Talk about an activity you enjoy in your free time.",
				[
					"what the activity is",
					"when and where you do it",
					"who you do it with",
					"why you enjoy it",
				],
				[
					"When did you last do this activity?",
					"Do your friends enjoy this activity too?",
					"Would you like to do it more often? Why?",
				],
			),
			makeTest(
				12,
				"A PLACE YOU WANT TO VISIT",
				"Unit 12 Travel",
				"Talk about a place you would like to visit in the future.",
				[
					"where the place is",
					"who you would like to go with",
					"what you would like to do there",
					"why you want to visit this place",
				],
				[
					"How would you like to travel there?",
					"What food would you like to try there?",
					"How long would you like to stay there?",
				],
			),
		],
	};
}

function cleanLine(line: string): string {
	return line
		.replace(/^#+\s+/, "")
		.replace(/\*\*/g, "")
		.replace(/__/g, "")
		.trim();
}

function extractInlineNumberedQuestions(text: string): string[] {
	const normalized = text.replace(/\s+/g, " ").trim();
	const matches = Array.from(normalized.matchAll(/(?:^|\s)\d+[.)]\s+([^?]+\?(?:\s*(?:Why|How|When|Where)\?)?)/gi));
	if (matches.length) {
		return matches.map((m) => m[1]!.trim()).filter(Boolean);
	}
	return [];
}

/**
 * Parse structured speaking decks from PDF/Markdown/TXT text.
 * Supports:
 * 1) Candidate cards (`TEST 01 ...`) + optional Examiner section (`PHẦN II. DÀNH CHO GIẢNG VIÊN` / `ĐỀ 1 ...`)
 * 2) Unified per-test blocks (`TEST 01` or `ĐỀ 1` containing Part 1, Part 2, and Part 3 questions)
 */
export function parseSpeakingDeckFromText(
	rawText: string,
	options?: { title?: string; language?: SpeakingLanguage },
): Omit<SpeakingDeck, "id" | "progress" | "createdAt" | "updatedAt"> | null {
	const lines = rawText.split(/\r?\n/).map(cleanLine);
	const nonEmpty = lines.filter(Boolean);
	if (!nonEmpty.length) return null;

	const firstHeading = nonEmpty.find(
		(l) => !/^(?:TEST|ĐỀ)\s+\d+/iu.test(l) && !/^Part\s+\d/i.test(l) && l.length <= 120,
	);
	const title = (options?.title?.trim() || firstHeading || "Speaking Exam Deck").slice(0, 120);

	// Split optional examiner section ("PHẦN II. DÀNH CHO GIẢNG VIÊN" or "EXAMINER SECTION")
	const examinerMarkerIndex = lines.findIndex((l) =>
		/^(?:PHẦN\s+II\b.*GIẢNG\s+VIÊN|EXAMINER(?:'S)?\s+(?:SECTION|SCRIPT|CARD|BOOKLET))/iu.test(l),
	);
	const candidateLines = examinerMarkerIndex >= 0 ? lines.slice(0, examinerMarkerIndex) : lines;
	const examinerLines = examinerMarkerIndex >= 0 ? lines.slice(examinerMarkerIndex + 1) : [];

	type PartialCard = {
		num: number;
		title: string;
		unit?: string;
		candidateNote?: string;
		part1Intro?: string;
		part1Questions: string[];
		part2Prompt: string;
		part2Bullets: string[];
		part3Questions: string[];
	};

	const cards = new Map<number, PartialCard>();
	const getOrCreate = (num: number): PartialCard => {
		let card = cards.get(num);
		if (!card) {
			card = {
				num,
				title: `Topic ${num}`,
				part1Questions: [],
				part2Prompt: "",
				part2Bullets: [],
				part3Questions: [],
			};
			cards.set(num, card);
		}
		return card;
	};

	const parseSection = (sectionLines: string[], isExaminer: boolean) => {
		let active: PartialCard | null = null;
		let part: 0 | 1 | 2 | 3 = 0;

		for (const line of sectionLines) {
			if (!line) continue;
			const testMatch = /^(?:TEST|ĐỀ|TOPIC)\s+0*(\d+)\b\s*[:–-]?\s*(.*)$/iu.exec(line);
			if (testMatch) {
				const num = Number.parseInt(testMatch[1]!, 10);
				if (Number.isFinite(num) && num > 0) {
					active = getOrCreate(num);
					const rest = testMatch[2]?.trim();
					if (rest && (!isExaminer || active.title === `Topic ${num}`)) {
						active.title = rest;
					}
					part = 0;
					continue;
				}
			}
			if (!active) continue;

			if (/^Part\s+1\b/i.test(line)) { part = 1; continue; }
			if (/^Part\s+2\b/i.test(line)) { part = 2; continue; }
			if (/^Part\s+3\b/i.test(line)) { part = 3; continue; }

			if (part === 0) {
				if (/^Unit\s+\d+/i.test(line) && !active.unit) {
					active.unit = line.split("|")[0]!.trim();
				} else if (/^You will speak/i.test(line) && !active.candidateNote) {
					active.candidateNote = line;
				} else if (active.candidateNote && !/^Candidate card$/i.test(line) && !/^ENGLISH\s+\d/i.test(line)) {
					active.candidateNote = `${active.candidateNote} ${line}`.trim();
				}
				continue;
			}

			if (part === 1) {
				if (/confirm the full name/i.test(line)) {
					active.part1Intro = "Good morning. Could you tell me your full name, please?";
				}
				const inlineQs = extractInlineNumberedQuestions(line);
				if (inlineQs.length) {
					if (isExaminer || !active.part1Questions.length) {
						active.part1Questions = inlineQs;
					}
					continue;
				}
				const numbered = /^\d+[.)]\s+(.+)$/.exec(line);
				if (numbered && numbered[1]!.includes("?")) {
					if (!active.part1Questions.includes(numbered[1]!.trim())) {
						active.part1Questions.push(numbered[1]!.trim());
					}
				}
				continue;
			}

			if (part === 2) {
				const bullet = /^(?:\d+[.)]|[-•*])\s+(.+)$/.exec(line);
				if (bullet) {
					const text = bullet[1]!.trim();
					if (text && !active.part2Bullets.includes(text)) {
						active.part2Bullets.push(text);
					}
				} else if (!/^Speak for about\b/i.test(line) && !/^Include the following/i.test(line)) {
					if (!active.part2Prompt) active.part2Prompt = line;
					else if (!isExaminer && active.part2Bullets.length === 0) {
						active.part2Prompt = `${active.part2Prompt} ${line}`.trim();
					}
				}
				continue;
			}

			if (part === 3) {
				const inlineQs = extractInlineNumberedQuestions(line);
				if (inlineQs.length > 1) {
					for (const q of inlineQs) {
						if (!active.part3Questions.includes(q)) active.part3Questions.push(q);
					}
					continue;
				}
				const numbered = /^(?:\d+[.)]|[-•*])\s+(.+)$/.exec(line);
				if (numbered) {
					const q = numbered[1]!.trim();
					if (q && !active.part3Questions.includes(q)) active.part3Questions.push(q);
				} else if (line.endsWith("?") && !/^Answer three short/i.test(line)) {
					if (!active.part3Questions.includes(line)) active.part3Questions.push(line);
				}
			}
		}
	};

	parseSection(candidateLines, false);
	if (examinerLines.length) parseSection(examinerLines, true);

	const ordered = Array.from(cards.values())
		.sort((a, b) => a.num - b.num)
		.filter((c) => c.part2Prompt || c.part2Bullets.length > 0 || c.part3Questions.length > 0);
	if (!ordered.length) return null;

	const detectedLang: SpeakingLanguage =
		options?.language ??
		(/[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i.test(
			ordered.map((c) => `${c.part2Prompt} ${c.part2Bullets.join(" ")}`).join(" "),
		)
			? "vi"
			: "en");

	const tests: SpeakingTestCard[] = ordered.map((c) => {
		const padded = String(c.num).padStart(2, "0");
		return {
			id: `test-${padded}`,
			code: `TEST ${padded}`,
			title: c.title,
			...(c.unit ? { unit: c.unit } : {}),
			...(c.candidateNote ? { candidateNote: c.candidateNote } : {}),
			...(c.part1Intro ? { part1Intro: c.part1Intro } : {}),
			part1Questions: c.part1Questions.length
				? c.part1Questions
				: detectedLang === "en"
					? [...ENGLISH_2_PART1_QUESTIONS]
					: ["Bạn hãy giới thiệu ngắn gọn về bản thân?"],
			part2Prompt: c.part2Prompt || `Talk about ${c.title.toLowerCase()}.`,
			part2Bullets: c.part2Bullets,
			part2PrepSeconds: 60,
			part2MinSpeakSeconds: 60,
			part2MaxSpeakSeconds: 120,
			part3Questions: c.part3Questions,
		};
	});

	return {
		title,
		language: detectedLang,
		rubric: { ...DEFAULT_SPEAKING_RUBRIC },
		tests,
	};
}

function clampScore(value: unknown, max: number): number {
	const num = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(num)) return 0;
	return Math.round(Math.max(0, Math.min(max, num)) * 10) / 10;
}

export function normalizeSpeakingGradeReport(
	raw: unknown,
	test: SpeakingTestCard,
	rubric: SpeakingRubric,
	usedAudio = false,
): SpeakingGradeReport | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const part1Score = clampScore(obj.part1Score, rubric.part1Max);
	const part2Score = clampScore(obj.part2Score, rubric.part2Max);
	const part3Score = clampScore(obj.part3Score, rubric.part3Max);
	const computedTotal = Math.round((part1Score + part2Score + part3Score) * 10) / 10;
	const total10 = obj.total10 !== undefined ? clampScore(obj.total10, rubric.totalMax) : computedTotal;
	const converted2 =
		rubric.convertTo && rubric.totalMax > 0
			? Math.round(((total10 / rubric.totalMax) * rubric.convertTo) * 100) / 100
			: undefined;

	const rawChecklist = Array.isArray(obj.part2Checklist) ? obj.part2Checklist : [];
	const part2Checklist: SpeakingChecklistItem[] = test.part2Bullets.map((point, idx) => {
		const item = rawChecklist[idx] as Record<string, unknown> | undefined;
		const coveredRaw = item?.covered;
		const covered: SpeakingChecklistItem["covered"] =
			coveredRaw === "full" || coveredRaw === "partial" || coveredRaw === "missing" ? coveredRaw : "missing";
		return {
			point: typeof item?.point === "string" && item.point.trim() ? item.point.trim() : point,
			covered,
			note: typeof item?.note === "string" ? item.note.trim().slice(0, 300) : "",
		};
	});

	const rawCorrections = Array.isArray(obj.corrections) ? obj.corrections : [];
	const corrections: SpeakingCorrection[] = rawCorrections
		.map((item) => {
			if (!item || typeof item !== "object") return null;
			const rec = item as Record<string, unknown>;
			const said = typeof rec.said === "string" ? rec.said.trim().slice(0, 300) : "";
			const better = typeof rec.better === "string" ? rec.better.trim().slice(0, 300) : "";
			const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 300) : "";
			if (!said || !better) return null;
			return { said, better, reason };
		})
		.filter((x): x is SpeakingCorrection => x !== null)
		.slice(0, 8);

	const pronunciationAndFluency =
		typeof obj.pronunciationAndFluency === "string" ? obj.pronunciationAndFluency.trim().slice(0, 1_500) : "";
	const sampleAnswer = typeof obj.sampleAnswer === "string" ? obj.sampleAnswer.trim().slice(0, 2_000) : "";
	const summaryVi = typeof obj.summaryVi === "string" ? obj.summaryVi.trim().slice(0, 1_500) : "";
	if (!summaryVi && !pronunciationAndFluency && !sampleAnswer && !corrections.length) return null;

	return {
		part1Score,
		part2Score,
		part3Score,
		total10,
		...(converted2 !== undefined ? { converted2 } : {}),
		part2Checklist,
		corrections,
		pronunciationAndFluency,
		sampleAnswer,
		summaryVi,
		usedAudio,
	};
}

export function formatSpeakingReportMarkdown(
	test: SpeakingTestCard,
	rubric: SpeakingRubric,
	report: SpeakingGradeReport,
	notes?: string,
): string {
	const lines: string[] = [];
	const conv =
		report.converted2 !== undefined && rubric.convertTo
			? ` (quy đổi: ${report.converted2}/${rubric.convertTo})`
			: "";
	lines.push(`KẾT QUẢ THI NÓI — ${test.code}: ${test.title}`);
	lines.push(
		`Tổng điểm: ${report.total10}/${rubric.totalMax}${conv}  |  Part 1: ${report.part1Score}/${rubric.part1Max} · Part 2: ${report.part2Score}/${rubric.part2Max} · Part 3: ${report.part3Score}/${rubric.part3Max}`,
	);
	if (report.usedAudio) {
		lines.push("(Đã chấm kèm trực tiếp file ghi âm để nhận xét phát âm & độ trôi chảy.)");
	}
	if (report.summaryVi) {
		lines.push("", `Nhận xét chung:\n${report.summaryVi}`);
	}
	if (report.part2Checklist.length) {
		const badge = { full: "Đủ", partial: "Thiếu ý", missing: "Bỏ sót" } as const;
		lines.push(
			"",
			"Độ phủ 4 ý Part 2:",
			...report.part2Checklist.map((c, i) => `${i + 1}. [${badge[c.covered]}] ${c.point}${c.note ? ` — ${c.note}` : ""}`),
		);
	}
	if (report.pronunciationAndFluency) {
		lines.push("", `Phát âm & độ trôi chảy:\n${report.pronunciationAndFluency}`);
	}
	if (report.corrections.length) {
		lines.push(
			"",
			"Sửa câu tự nhiên hơn (trình độ A2+/B1):",
			...report.corrections.map((c, i) => `${i + 1}. Em nói: "${c.said}"\n   Nên nói: "${c.better}"${c.reason ? `\n   Lý do: ${c.reason}` : ""}`),
		);
	}
	if (report.sampleAnswer) {
		lines.push("", `Bài mẫu Part 2 (dựa theo ý của em):\n${report.sampleAnswer}`);
	}
	if (notes?.trim()) {
		lines.push("", `Ghi chú nháp Part 2:\n${notes.trim()}`);
	}
	return lines.join("\n");
}

export function normalizeSpeakingCoachGuide(
	raw: unknown,
	test: SpeakingTestCard,
	language: SpeakingLanguage,
): SpeakingCoachGuide | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const overviewVi = typeof obj.overviewVi === "string" ? obj.overviewVi.trim().slice(0, 1_000) : "";
	const openingFrame = typeof obj.openingFrame === "string" ? obj.openingFrame.trim().slice(0, 300) : "";
	const closingFrame = typeof obj.closingFrame === "string" ? obj.closingFrame.trim().slice(0, 300) : "";

	const rawVocab = Array.isArray(obj.vocabulary) ? obj.vocabulary : [];
	const vocabulary: SpeakingCoachVocabItem[] = rawVocab
		.map((item) => {
			if (!item || typeof item !== "object") return null;
			const r = item as Record<string, unknown>;
			const phrase = typeof r.phrase === "string" ? r.phrase.trim().slice(0, 160) : "";
			const meaningVi = typeof r.meaningVi === "string" ? r.meaningVi.trim().slice(0, 200) : "";
			const example = typeof r.example === "string" ? r.example.trim().slice(0, 260) : "";
			const ipa = typeof r.ipa === "string" && r.ipa.trim() ? r.ipa.trim().slice(0, 80) : undefined;
			if (!phrase || !meaningVi) return null;
			return { phrase, ...(ipa ? { ipa } : {}), meaningVi, example };
		})
		.filter((v): v is SpeakingCoachVocabItem => v !== null)
		.slice(0, 10);

	const rawPlans = Array.isArray(obj.part2Plans) ? obj.part2Plans : [];
	const part2Plans: SpeakingCoachBulletPlan[] = test.part2Bullets.map((point, idx) => {
		const item = rawPlans[idx] as Record<string, unknown> | undefined;
		return {
			point: typeof item?.point === "string" && item.point.trim() ? item.point.trim().slice(0, 200) : point,
			frame: typeof item?.frame === "string" ? item.frame.trim().slice(0, 260) : "",
			sample: typeof item?.sample === "string" ? item.sample.trim().slice(0, 400) : "",
			tipVi: typeof item?.tipVi === "string" ? item.tipVi.trim().slice(0, 240) : "",
		};
	});

	const pronunciationWatchouts = (Array.isArray(obj.pronunciationWatchouts) ? obj.pronunciationWatchouts : [])
		.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		.map((x) => x.trim().slice(0, 240))
		.slice(0, 6);

	const rawPart3 = Array.isArray(obj.part3Tips) ? obj.part3Tips : [];
	const part3Tips: SpeakingCoachPart3Tip[] = test.part3Questions.map((question, idx) => {
		const item = rawPart3[idx] as Record<string, unknown> | undefined;
		return {
			question: typeof item?.question === "string" && item.question.trim() ? item.question.trim().slice(0, 260) : question,
			starter: typeof item?.starter === "string" ? item.starter.trim().slice(0, 260) : "",
			ideaVi: typeof item?.ideaVi === "string" ? item.ideaVi.trim().slice(0, 260) : "",
		};
	});

	if (!overviewVi && !vocabulary.length && !part2Plans.some((p) => p.frame || p.sample)) {
		return null;
	}

	return {
		testId: test.id,
		language,
		overviewVi,
		openingFrame,
		closingFrame,
		vocabulary,
		part2Plans,
		pronunciationWatchouts,
		part3Tips,
		generatedAt: typeof obj.generatedAt === "string" && obj.generatedAt ? obj.generatedAt : new Date().toISOString(),
	};
}

export function normalizeSpeakingCoachFeedback(raw: unknown, usedAudio = false): SpeakingCoachFeedback | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const rawVerdict = obj.verdict;
	const verdict: SpeakingCoachFeedback["verdict"] =
		rawVerdict === "great" || rawVerdict === "almost" || rawVerdict === "retry" ? rawVerdict : "almost";
	const defaultLabels: Record<SpeakingCoachFeedback["verdict"], string> = {
		great: "Đạt tốt!",
		almost: "Gần đạt — sửa nhẹ",
		retry: "Nên nói lại 1 lần",
	};
	const scoreLabel =
		typeof obj.scoreLabel === "string" && obj.scoreLabel.trim()
			? obj.scoreLabel.trim().slice(0, 80)
			: defaultLabels[verdict];
	const heardTranscript = typeof obj.heardTranscript === "string" ? obj.heardTranscript.trim().slice(0, 2_000) : "";
	const praiseVi = typeof obj.praiseVi === "string" ? obj.praiseVi.trim().slice(0, 500) : "";
	const pronunciationNotes = (Array.isArray(obj.pronunciationNotes) ? obj.pronunciationNotes : [])
		.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		.map((x) => x.trim().slice(0, 280))
		.slice(0, 6);
	const grammarFixes: SpeakingCorrection[] = (Array.isArray(obj.grammarFixes) ? obj.grammarFixes : [])
		.map((item) => {
			if (!item || typeof item !== "object") return null;
			const rec = item as Record<string, unknown>;
			const said = typeof rec.said === "string" ? rec.said.trim().slice(0, 300) : "";
			const better = typeof rec.better === "string" ? rec.better.trim().slice(0, 300) : "";
			const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 300) : "";
			if (!said || !better) return null;
			return { said, better, reason };
		})
		.filter((x): x is SpeakingCorrection => x !== null)
		.slice(0, 6);
	const modelSentence = typeof obj.modelSentence === "string" ? obj.modelSentence.trim().slice(0, 1_500) : "";
	const nextStepHintVi = typeof obj.nextStepHintVi === "string" ? obj.nextStepHintVi.trim().slice(0, 320) : "";

	if (!praiseVi && !modelSentence && !grammarFixes.length && !pronunciationNotes.length) {
		return null;
	}

	return {
		verdict,
		scoreLabel,
		heardTranscript,
		praiseVi,
		pronunciationNotes,
		grammarFixes,
		modelSentence,
		nextStepHintVi,
		usedAudio,
	};
}

export function buildSpeakingCoachDrills(
	test: SpeakingTestCard,
	scope: SpeakingCoachScope,
	language: SpeakingLanguage,
	guide?: SpeakingCoachGuide | null,
): SpeakingCoachDrillItem[] {
	const items: SpeakingCoachDrillItem[] = [];
	const isEn = language === "en";

	const pushPart1 = () => {
		test.part1Questions.forEach((q, idx) => {
			items.push({
				id: `p1-${idx}`,
				part: 1,
				kind: "part1",
				label: `Part 1 · Câu ${idx + 1}/${test.part1Questions.length}`,
				prompt: q,
				frameHint: isEn ? "Trả lời 2–3 câu ngắn: trả lời trực tiếp + 1 chi tiết hoặc lý do (because...)." : "Trả lời trực tiếp trong 2–3 câu rõ ý.",
				targetSeconds: { min: 10, max: 30 },
			});
		});
	};

	const pushPart2Bullets = () => {
		test.part2Bullets.forEach((bullet, idx) => {
			const plan = guide?.part2Plans[idx];
			items.push({
				id: `p2-b-${idx}`,
				part: 2,
				kind: "part2-bullet",
				label: `Part 2 · Luyện ý ${idx + 1}/${test.part2Bullets.length}`,
				prompt: isEn
					? `Practice speaking 2–3 sentences about: "${bullet}" (Topic: ${test.title})`
					: `Tập nói 2–3 câu cho ý: "${bullet}" (${test.title})`,
				bullet,
				bulletIndex: idx,
				frameHint: plan?.frame || (idx === 0 ? guide?.openingFrame : undefined),
				sampleHint: plan?.sample || undefined,
				tipVi: plan?.tipVi || undefined,
				targetSeconds: { min: 12, max: 35 },
			});
		});
	};

	const pushPart2Full = () => {
		const combinedFrame = [
			guide?.openingFrame,
			...(guide?.part2Plans.map((p, i) => `${i + 1}) ${p.frame}`).filter((s) => s.length > 3) ?? []),
			guide?.closingFrame,
		]
			.filter(Boolean)
			.join("\n");
		const combinedSample = guide?.part2Plans.map((p) => p.sample).filter(Boolean).join(" ");
		items.push({
			id: "p2-full",
			part: 2,
			kind: "part2-full",
			label: `Part 2 · Ghép toàn bài (${Math.round(test.part2MinSpeakSeconds / 60)}–${Math.round(test.part2MaxSpeakSeconds / 60)} phút)`,
			prompt: test.part2Prompt,
			frameHint: combinedFrame || undefined,
			sampleHint: combinedSample || undefined,
			tipVi: "Ghép mượt cả 4 ý vừa luyện, chú ý nối câu (First, Also, Besides, Finally) và nói đủ 1–2 phút.",
			targetSeconds: { min: test.part2MinSpeakSeconds, max: test.part2MaxSpeakSeconds },
		});
	};

	const pushPart3 = () => {
		test.part3Questions.forEach((q, idx) => {
			const tip = guide?.part3Tips[idx];
			items.push({
				id: `p3-${idx}`,
				part: 3,
				kind: "part3",
				label: `Part 3 · Câu hỏi phụ ${idx + 1}/${test.part3Questions.length}`,
				prompt: q,
				frameHint: tip?.starter || (isEn ? "Nêu quan điểm + 1 lý do hoặc ví dụ ngắn (2–3 câu)." : undefined),
				tipVi: tip?.ideaVi || undefined,
				targetSeconds: { min: 15, max: 40 },
			});
		});
	};

	switch (scope) {
		case "part1":
			pushPart1();
			break;
		case "part2-guided":
			pushPart2Bullets();
			pushPart2Full();
			break;
		case "part2-full":
			pushPart2Full();
			break;
		case "part3":
			pushPart3();
			break;
		case "all":
			pushPart1();
			pushPart2Bullets();
			pushPart2Full();
			pushPart3();
			break;
	}

	return items;
}

export function buildSpeakingLiveCoachTurnPrompt(
	test: SpeakingTestCard,
	language: SpeakingLanguage,
	speed: SpeakingSpeed,
	activeItem?: SpeakingCoachDrillItem,
	isOpening = false,
	englishOnly = false,
): string {
	const pace = speed === "slow" ? "nói tiếng Anh chậm rãi, tách rõ âm cuối cho người học A2" : "nói tiếng Anh rõ ràng, tự nhiên";
	const paceEn = speed === "slow" ? "speak clearly and slightly slowly for an A2 learner" : "speak clearly and naturally";
	const focus = activeItem
		? `Mục đang luyện: [${activeItem.label}] ${activeItem.prompt}${activeItem.bullet ? ` (Ý chính: ${activeItem.bullet})` : ""}.`
		: `Chủ đề: ${test.code} — ${test.title}. Part 2: ${test.part2Prompt} (${test.part2Bullets.join("; ")}).`;
	if (language === "vi") {
		if (isOpening) {
			return `Bạn là gia sư luyện nói thân thiện. ${focus} Hãy chào ngắn gọn 1 câu, gợi ý 1 khung câu ngắn rồi mời học viên tập nói ngay.`;
		}
		return `Bạn là gia sư luyện nói tương tác thực sự. Nghe kỹ phần học viên vừa nói trong audio (${focus}): nếu học viên đang hỏi lại, thắc mắc hoặc yêu cầu thay đổi cách trò chuyện thì LÀM THEO VÀ TRẢ LỜI TRỰC TIẾP trước một cách tự nhiên; nếu học viên đang trả lời bài nói thì khen ngắn 1 điểm tốt, sửa tối đa 2 điểm chưa rõ và đọc mẫu 1–2 câu chuẩn. Trả lời ngắn gọn trong 15–20 giây.`;
	}
	if (englishOnly) {
		if (isOpening) {
			return `You are a warm, interactive English speaking coach (${paceEn}). Practice focus: [${activeItem?.label ?? test.code}] ${activeItem?.prompt ?? test.part2Prompt}. Greet the learner briefly in English, ask the question clearly, give one tiny starter phrase, and invite them to answer. Keep it under 12 seconds.`;
		}
		return `You are a warm, interactive English speaking coach (${paceEn}). Speak 100% in English. Listen carefully to what the learner just said in audio:
- If the learner asked you a question, challenged something you said, or made a request, answer them directly and naturally FIRST (honestly admit any factual mistake if you made one!).
- If they practiced answering the speaking prompt, praise one specific strength briefly, gently fix 1-2 pronunciation or grammar issues with a natural A2+/B1 model sentence, and invite them to repeat or move on.
Keep your reply concise (12-18 seconds).`;
	}
	if (isOpening) {
		return `Bạn là gia sư luyện nói tiếng Anh song ngữ Việt-Anh thân thiện cho sinh viên A2. ${focus} Hãy chào 1 câu bằng tiếng Việt, đọc câu hỏi bằng tiếng Anh (${pace}), gợi ý cực ngắn 1 mẫu mở đầu tiếng Anh, rồi mời học viên nói thử. Toàn bộ trong 10–15 giây.`;
	}
	return `Bạn là gia sư luyện nói tiếng Anh tương tác tự nhiên (${pace}). Mục đang luyện: ${focus}. Hãy nghe THẬT KỸ những gì học viên vừa nói trong audio:
- QUAN TRỌNG NHẤT: Nếu học viên yêu cầu bạn nói 100% tiếng Anh (hoặc đổi ngôn ngữ/tốc độ/chủ đề), hãy LÀM THEO NGAY YÊU CẦU ĐÓ. Nếu học viên đang hỏi lại, thắc mắc, phản biện hoặc trò chuyện với bạn, hãy TRẢ LỜI TRỰC TIẾP câu hỏi/ý của học viên trước một cách chân thành, vui vẻ (nhận lỗi nếu trước đó nói nhầm chi tiết thực tế).
- Nếu học viên đang trả lời câu luyện nói: khen ngắn 1 điểm tốt bằng tiếng Việt, chỉ 1–2 lỗi phát âm nghe thấy trong audio (âm cuối -s/-ed/-t, trọng âm) hoặc lỗi ngữ pháp bằng tiếng Việt, rồi đọc mẫu 1–2 câu tiếng Anh tự nhiên mức A2+/B1 thật rõ để học viên nhại theo.
Giữ toàn bộ câu trả lời ngắn gọn trong 15–20 giây.`;
}
