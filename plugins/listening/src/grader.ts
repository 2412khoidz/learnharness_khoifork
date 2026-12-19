export type DiffTokenKind = "match" | "substituted" | "missed" | "inserted";

export interface DiffToken {
  kind: DiffTokenKind;
  expected?: string;
  actual?: string;
}

export interface SubstitutedPair {
  expected: string;
  actual: string;
}

export interface BlankGradeResult {
  index: number;
  expected: string;
  actual: string;
  correct: boolean;
}

export type ListeningGradeStatus = "passed" | "partial" | "failed" | "submitted";

export interface ListeningGradeResult {
  mode: "dictation" | "gap-fill" | "comprehension";
  status: ListeningGradeStatus;
  accuracy: number | null;
  replayCount: number;
  playbackRate: number;
  usedHint: boolean;
  tokens?: DiffToken[];
  missedWords?: string[];
  substitutedPairs?: SubstitutedPair[];
  insertedWords?: string[];
  blankResults?: BlankGradeResult[];
  selectedChoiceIndex?: number;
  correctChoiceIndex?: number;
  expectedAnswer?: string;
  submittedText?: string;
  summary: string;
}

const CONTRACTIONS: Readonly<Record<string, readonly string[]>> = {
  "i'm": ["i", "am"],
  "i've": ["i", "have"],
  "i'll": ["i", "will"],
  "i'd": ["i", "would"],
  "you're": ["you", "are"],
  "you've": ["you", "have"],
  "you'll": ["you", "will"],
  "you'd": ["you", "would"],
  "he's": ["he", "is"],
  "he'll": ["he", "will"],
  "he'd": ["he", "would"],
  "she's": ["she", "is"],
  "she'll": ["she", "will"],
  "she'd": ["she", "would"],
  "it's": ["it", "is"],
  "it'll": ["it", "will"],
  "we're": ["we", "are"],
  "we've": ["we", "have"],
  "we'll": ["we", "will"],
  "we'd": ["we", "would"],
  "they're": ["they", "are"],
  "they've": ["they", "have"],
  "they'll": ["they", "will"],
  "they'd": ["they", "would"],
  "that's": ["that", "is"],
  "there's": ["there", "is"],
  "here's": ["here", "is"],
  "what's": ["what", "is"],
  "who's": ["who", "is"],
  "where's": ["where", "is"],
  "when's": ["when", "is"],
  "how's": ["how", "is"],
  "let's": ["let", "us"],
  "don't": ["do", "not"],
  "doesn't": ["does", "not"],
  "didn't": ["did", "not"],
  "can't": ["cannot"],
  "cannot": ["can", "not"],
  "won't": ["will", "not"],
  "wouldn't": ["would", "not"],
  "couldn't": ["could", "not"],
  "shouldn't": ["should", "not"],
  "isn't": ["is", "not"],
  "aren't": ["are", "not"],
  "wasn't": ["was", "not"],
  "weren't": ["were", "not"],
  "haven't": ["have", "not"],
  "hasn't": ["has", "not"],
  "hadn't": ["had", "not"],
  "mustn't": ["must", "not"],
};

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five",
  "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten",
  "11": "eleven", "12": "twelve", "13": "thirteen", "14": "fourteen", "15": "fifteen",
  "16": "sixteen", "17": "seventeen", "18": "eighteen", "19": "nineteen", "20": "twenty",
  "30": "thirty", "40": "forty", "50": "fifty", "60": "sixty", "70": "seventy",
  "80": "eighty", "90": "ninety", "100": "hundred",
};

export function normalizeUnicodePunctuation(text: string): string {
  return text
    .replace(/[\u2018\u2019\u2032\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u00A0/g, " ");
}

function stripSpeakerLabels(text: string): string {
  return text
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*[A-Za-z][A-Za-z0-9 .'-]{0,20}:\s+/, ""))
    .join(" ");
}

interface WordItem {
  display: string;
  key: string;
}

function tokenizeDisplayWords(raw: string): WordItem[] {
  const clean = normalizeUnicodePunctuation(raw)
    .replace(/([a-zA-Z0-9])-([a-zA-Z0-9])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9'\u00C0-\u024F\u1E00-\u1EFF\s]/g, " ");
  const pieces = clean.split(/\s+/).map(p => p.replace(/^'+|'+$/g, "")).filter(Boolean);
  const out: WordItem[] = [];
  for (const piece of pieces) {
    const lower = piece.toLowerCase();
    const mapped = NUMBER_WORDS[lower] ?? lower;
    out.push({ display: piece, key: mapped });
  }
  return out;
}

function expandForComparison(items: readonly WordItem[]): WordItem[] {
  const expanded: WordItem[] = [];
  for (const item of items) {
    const exp = CONTRACTIONS[item.key];
    if (exp) {
      if (exp.length === 1) {
        expanded.push({ display: item.display, key: exp[0]! });
      } else {
        expanded.push({ display: item.display, key: exp[0]! });
        for (let i = 1; i < exp.length; i++) {
          expanded.push({ display: "", key: exp[i]! });
        }
      }
    } else {
      expanded.push(item);
    }
  }
  return expanded;
}

function normalizeEquivalentPhrase(raw: string): string {
  const items = expandForComparison(tokenizeDisplayWords(raw));
  return items.map(i => i.key).join(" ").trim();
}

/** Generate a first-letter hint string (e.g., "How many..." -> "H__ m___...") preserving punctuation. */
export function makeFirstLetterHint(text: string): string {
  const clean = normalizeUnicodePunctuation(stripSpeakerLabels(text)).trim();
  return clean.replace(/[A-Za-z0-9\u00C0-\u024F\u1E00-\u1EFF][A-Za-z0-9'\u00C0-\u024F\u1E00-\u1EFF]*/g, word => {
    if (word.length <= 1) return word;
    return `${word[0]}${"_".repeat(Math.min(word.length - 1, 6))}`;
  });
}

/** Optimal Levenshtein word alignment between expected transcript and learner answer. */
export function alignWords(expectedText: string, actualText: string): {
  tokens: DiffToken[];
  accuracy: number;
  missedWords: string[];
  substitutedPairs: SubstitutedPair[];
  insertedWords: string[];
} {
  const expectedRaw = tokenizeDisplayWords(stripSpeakerLabels(expectedText));
  const actualRaw = tokenizeDisplayWords(stripSpeakerLabels(actualText));

  // If contraction/number-normalized texts match completely, credit 100% cleanly.
  const normExpected = normalizeEquivalentPhrase(stripSpeakerLabels(expectedText));
  const normActual = normalizeEquivalentPhrase(stripSpeakerLabels(actualText));
  if (normExpected && normExpected === normActual) {
    return {
      tokens: expectedRaw.map(item => ({ kind: "match", expected: item.display, actual: item.display })),
      accuracy: 100,
      missedWords: [],
      substitutedPairs: [],
      insertedWords: [],
    };
  }

  // Collapse contraction pairs on actual/expected when matching against the other side.
  const exp = expectedRaw;
  const act = actualRaw;
  const m = exp.length;
  const n = act.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const same = exp[i - 1]!.key === act[j - 1]!.key;
      const subCost = dp[i - 1]![j - 1]! + (same ? 0 : 1);
      const delCost = dp[i - 1]![j]! + 1;
      const insCost = dp[i]![j - 1]! + 1;
      dp[i]![j] = Math.min(subCost, delCost, insCost);
    }
  }

  const reversed: DiffToken[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && exp[i - 1]!.key === act[j - 1]!.key && dp[i]![j] === dp[i - 1]![j - 1]) {
      reversed.push({ kind: "match", expected: exp[i - 1]!.display, actual: act[j - 1]!.display });
      i--; j--;
    } else if (i > 0 && j > 0 && dp[i]![j] === dp[i - 1]![j - 1]! + 1) {
      reversed.push({ kind: "substituted", expected: exp[i - 1]!.display, actual: act[j - 1]!.display });
      i--; j--;
    } else if (i > 0 && dp[i]![j] === dp[i - 1]![j]! + 1) {
      reversed.push({ kind: "missed", expected: exp[i - 1]!.display });
      i--;
    } else {
      reversed.push({ kind: "inserted", actual: act[j - 1]!.display });
      j--;
    }
  }
  const tokens = reversed.reverse();

  // Reconcile contraction pairs like expected "haven't" vs actual "have" + "not" (or vice versa)
  const reconciled: DiffToken[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const cur = tokens[k]!;
    const next = tokens[k + 1];
    if (
      next &&
      cur.kind === "substituted" &&
      next.kind === "inserted" &&
      cur.expected && cur.actual && next.actual &&
      normalizeEquivalentPhrase(cur.expected) === normalizeEquivalentPhrase(`${cur.actual} ${next.actual}`)
    ) {
      reconciled.push({ kind: "match", expected: cur.expected, actual: `${cur.actual} ${next.actual}` });
      k++;
      continue;
    }
    if (
      next &&
      cur.kind === "substituted" &&
      next.kind === "missed" &&
      cur.expected && cur.actual && next.expected &&
      normalizeEquivalentPhrase(`${cur.expected} ${next.expected}`) === normalizeEquivalentPhrase(cur.actual)
    ) {
      reconciled.push({ kind: "match", expected: `${cur.expected} ${next.expected}`, actual: cur.actual });
      k++;
      continue;
    }
    reconciled.push(cur);
  }

  let matched = 0;
  let errors = 0;
  const missedWords: string[] = [];
  const substitutedPairs: SubstitutedPair[] = [];
  const insertedWords: string[] = [];

  for (const token of reconciled) {
    if (token.kind === "match") {
      matched++;
    } else if (token.kind === "missed") {
      errors++;
      if (token.expected) missedWords.push(token.expected);
    } else if (token.kind === "substituted") {
      errors++;
      if (token.expected && token.actual) substitutedPairs.push({ expected: token.expected, actual: token.actual });
    } else if (token.kind === "inserted") {
      errors++;
      if (token.actual) insertedWords.push(token.actual);
    }
  }

  const denom = Math.max(1, m);
  const accuracy = Math.max(0, Math.min(100, Math.round(((denom - errors) / denom) * 100)));
  return {
    tokens: reconciled,
    accuracy: m === 0 ? (n === 0 ? 100 : 0) : Math.max(accuracy, matched === m && errors === 0 ? 100 : accuracy),
    missedWords,
    substitutedPairs,
    insertedWords,
  };
}

export function gradeListeningAnswer(
  payload: {
    mode: "dictation" | "gap-fill" | "comprehension";
    transcript: string;
    expectedBlanks?: readonly string[];
    choices?: readonly string[];
    correctChoiceIndex?: number;
    expectedAnswer?: string;
  },
  answer: {
    text?: string;
    blanks?: readonly string[];
    choiceIndex?: number;
    replayCount?: number;
    playbackRate?: number;
    usedHint?: boolean;
  },
): ListeningGradeResult {
  const replayCount = Math.max(0, Math.floor(answer.replayCount ?? 0));
  const playbackRate = typeof answer.playbackRate === "number" && Number.isFinite(answer.playbackRate) ? answer.playbackRate : 1;
  const usedHint = Boolean(answer.usedHint);

  if (payload.mode === "dictation") {
    const submittedText = (answer.text ?? "").trim();
    const diff = alignWords(payload.transcript, submittedText);
    const errorCount = diff.missedWords.length + diff.substitutedPairs.length + diff.insertedWords.length;
    const status: ListeningGradeStatus = diff.accuracy >= 90 && errorCount <= 1 ? "passed" : diff.accuracy >= 60 ? "partial" : "failed";
    const parts = [`Accuracy: ${diff.accuracy}%`];
    if (diff.missedWords.length) parts.push(`missed: ${diff.missedWords.join(", ")}`);
    if (diff.substitutedPairs.length) parts.push(`misheard: ${diff.substitutedPairs.map(p => `${p.actual}→${p.expected}`).join(", ")}`);
    if (diff.insertedWords.length) parts.push(`extra: ${diff.insertedWords.join(", ")}`);
    parts.push(`replays: ${replayCount}`, `speed: ${playbackRate}x`);
    if (usedHint) parts.push("hint used");
    return {
      mode: "dictation",
      status,
      accuracy: diff.accuracy,
      replayCount,
      playbackRate,
      usedHint,
      tokens: diff.tokens,
      missedWords: diff.missedWords,
      substitutedPairs: diff.substitutedPairs,
      insertedWords: diff.insertedWords,
      submittedText,
      summary: parts.join(" · "),
    };
  }

  if (payload.mode === "gap-fill") {
    const expectedBlanks = payload.expectedBlanks ?? [];
    const actualBlanks = answer.blanks ?? [];
    const blankResults: BlankGradeResult[] = expectedBlanks.map((expected, index) => {
      const actual = (actualBlanks[index] ?? "").trim();
      const correct = normalizeEquivalentPhrase(expected) === normalizeEquivalentPhrase(actual) && actual.length > 0;
      return { index, expected, actual, correct };
    });
    const correctCount = blankResults.filter(b => b.correct).length;
    const total = Math.max(1, blankResults.length);
    const accuracy = Math.round((correctCount / total) * 100);
    const status: ListeningGradeStatus = correctCount === blankResults.length ? "passed" : accuracy >= 50 ? "partial" : "failed";
    const missedWords: string[] = [];
    const substitutedPairs: SubstitutedPair[] = [];
    for (const blank of blankResults) {
      if (blank.correct) continue;
      if (!blank.actual) missedWords.push(blank.expected);
      else substitutedPairs.push({ expected: blank.expected, actual: blank.actual });
    }
    const parts = [`${correctCount}/${blankResults.length} blanks correct (${accuracy}%)`, `replays: ${replayCount}`, `speed: ${playbackRate}x`];
    if (usedHint) parts.push("hint used");
    return {
      mode: "gap-fill",
      status,
      accuracy,
      replayCount,
      playbackRate,
      usedHint,
      blankResults,
      missedWords,
      substitutedPairs,
      summary: parts.join(" · "),
    };
  }

  // comprehension
  if (Array.isArray(payload.choices) && payload.choices.length > 0 && typeof payload.correctChoiceIndex === "number") {
    const selectedChoiceIndex = typeof answer.choiceIndex === "number" ? answer.choiceIndex : -1;
    const correct = selectedChoiceIndex === payload.correctChoiceIndex;
    const expectedChoice = payload.choices[payload.correctChoiceIndex] ?? "";
    const selectedChoice = payload.choices[selectedChoiceIndex] ?? "";
    return {
      mode: "comprehension",
      status: correct ? "passed" : "failed",
      accuracy: correct ? 100 : 0,
      replayCount,
      playbackRate,
      usedHint,
      selectedChoiceIndex,
      correctChoiceIndex: payload.correctChoiceIndex,
      expectedAnswer: expectedChoice,
      submittedText: selectedChoice,
      summary: `${correct ? "Correct" : "Incorrect"} (${selectedChoice || "no selection"}) · replays: ${replayCount} · speed: ${playbackRate}x`,
    };
  }

  const submittedText = (answer.text ?? "").trim();
  return {
    mode: "comprehension",
    status: "submitted",
    accuracy: null,
    replayCount,
    playbackRate,
    usedHint,
    expectedAnswer: payload.expectedAnswer,
    submittedText,
    summary: `Response submitted · replays: ${replayCount} · speed: ${playbackRate}x`,
  };
}
