import type { EffectiveModelSpec } from "./settings-resolution.ts";

export type SpeakingLanguage = "en" | "vi";
export type SpeakingEngineMode = "gemini-live" | "quota-saver";
export type SpeakingSpeed = "slow" | "normal";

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
