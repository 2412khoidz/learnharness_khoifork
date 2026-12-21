import type { PluginProblemTypeDefinition, PluginQuestionTypeDefinition } from "learnharness-plugin-api";

export const QUESTION_TYPE_ID = "listening";
export const PROBLEM_TYPE_ID = "listening";

export type ListeningMode = "dictation" | "gap-fill" | "comprehension";

export interface ListeningCueItem {
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
}

export interface ListeningPayload {
  mode: ListeningMode;
  audioPath: string;
  trackTitle: string;
  startSec: number;
  endSec: number;
  transcript: string;
  cues?: ListeningCueItem[];
  gapTemplate?: string;
  expectedBlanks?: string[];
  choices?: string[];
  correctChoiceIndex?: number;
  expectedAnswer?: string;
  evidenceStartSec?: number;
  evidenceEndSec?: number;
  focusPoints?: string[];
}

export interface ListeningAnswer {
  text?: string;
  blanks?: string[];
  choiceIndex?: number;
  replayCount?: number;
  playbackRate?: number;
  usedHint?: boolean;
}

const sharedSchemaProperties = {
  mode: {
    type: "string",
    enum: ["dictation", "gap-fill", "comprehension"],
    description: "Listening exercise type: 'gap-fill' (fill missing target words/phrases in gapTemplate — great for A2/Elementary), 'dictation' (type exact short 1-2 sentence clip), or 'comprehension' (multiple choice or short answer after listening to a longer dialogue).",
  },
  audioPath: {
    type: "string",
    pattern: "\\S",
    description: "Exact local path to the audio file returned by listening_load_track or listening_list_tracks.",
  },
  trackTitle: {
    type: "string",
    pattern: "\\S",
    description: "Short learner-friendly label such as 'Unit 11 · Track 11-01'.",
  },
  startSec: {
    type: "number",
    minimum: 0,
    description: "Clip start timestamp in seconds (from listening_load_track cues/segments — never guessed).",
  },
  endSec: {
    type: "number",
    exclusiveMinimum: 0,
    description: "Clip end timestamp in seconds (strictly greater than startSec, from listening_load_track).",
  },
  transcript: {
    type: "string",
    pattern: "\\S",
    description: "Exact verbatim transcript of [startSec, endSec]. Hidden from the learner until after submission, then revealed with word-level grading.",
  },
  cues: {
    type: "array",
    description: "Optional override cues within [startSec, endSec]. Normally OMIT this field to keep responses fast — the app automatically loads clickable timestamped lines from the track's paired .vtt/.srt file after submission.",
    items: {
      type: "object",
      properties: {
        startSec: { type: "number", minimum: 0 },
        endSec: { type: "number", exclusiveMinimum: 0 },
        text: { type: "string", pattern: "\\S" },
        speaker: { type: "string" },
      },
      required: ["startSec", "endSec", "text"],
      additionalProperties: false,
    },
  },
  gapTemplate: {
    type: "string",
    description: "Required when mode='gap-fill'. Text containing '___' markers for each blank (preserve proper nouns and speaker names). Example: 'Maggie: I remembered she ___ in The Legend of Tarzan, but I ___ seen the film.'",
  },
  expectedBlanks: {
    type: "array",
    items: { type: "string", pattern: "\\S" },
    description: "Required when mode='gap-fill'. Exact expected word/short phrase for each '___' in gapTemplate in order.",
  },
  choices: {
    type: "array",
    items: { type: "string", pattern: "\\S" },
    description: "Optional multiple-choice options when mode='comprehension'. Omit for open-ended listening comprehension.",
  },
  correctChoiceIndex: {
    type: "integer",
    minimum: 0,
    description: "0-based index of the correct choice when choices are supplied in mode='comprehension'.",
  },
  expectedAnswer: {
    type: "string",
    description: "Reference answer for open-ended comprehension questions (revealed after submission).",
  },
  evidenceStartSec: {
    type: "number",
    minimum: 0,
    description: "Optional timestamp inside [startSec, endSec] where the answer evidence starts (used to highlight/replay evidence after submission).",
  },
  evidenceEndSec: {
    type: "number",
    exclusiveMinimum: 0,
    description: "Optional timestamp inside [startSec, endSec] where the answer evidence ends.",
  },
  focusPoints: {
    type: "array",
    items: { type: "string" },
    description: "Optional short listening/pronunciation focus tags (e.g. 'weak form: haven't', 'linking: did you', 'past simple vs present perfect').",
  },
};

export const payloadSchema = {
  type: "object",
  properties: sharedSchemaProperties,
  required: ["mode", "audioPath", "trackTitle", "startSec", "endSec", "transcript"],
  additionalProperties: false,
};

export const answerSchema = {
  type: "object",
  properties: {
    text: { type: "string" },
    blanks: { type: "array", items: { type: "string" } },
    choiceIndex: { type: "integer", minimum: 0 },
    replayCount: { type: "integer", minimum: 0 },
    playbackRate: { type: "number", minimum: 0.5, maximum: 2 },
    usedHint: { type: "boolean" },
  },
  additionalProperties: false,
};

const sharedGuidance =
  "LISTENING WORKFLOW & UI AWARENESS: When the learner is studying English/language listening or references audio tracks/units (for example Empower A2 Unit 1-12 or any MP3/WAV/VTT material), ALWAYS use listening_list_tracks and listening_load_track first to obtain real audioPath, exact [startSec, endSec] timestamps, and verbatim cues. " +
  "NEVER paste an audio transcript into a plain text recall/explain/quiz card and ask the learner to read it — that turns listening into reading. Always keep the spoken transcript hidden inside payload.transcript so the learner listens to the real audio clip first. " +
  "YOU KNOW THE EXACT LISTENING UI THE LEARNER SEES: " +
  "(1) On the top bar of the chat there is a headphones icon button ('Listening') that opens the Listening side panel with two tabs: 'Kho audio' (browse Units/tracks, set audio library folder, preview synced transcript) and 'Tiến độ & Lỗi nghe' (accuracy & recurring missed words). " +
  "(2) Inside every listening_probe / listening_question / listening_problem card in the chat, the learner sees an embedded audio player with buttons '▶ Nghe' (Play/Pause), '↺ -2s' (rewind 2 seconds), 'Lặp' (loop clip), speed pills '0.75× / 0.85× / 1× / 1.25×', a progress bar, a replay counter, and (in dictation/gap-fill) '💡 Gợi ý chữ đầu' (first-letter hint). The transcript stays completely hidden until they click 'Submit answer'. " +
  "(3) Immediately after 'Submit answer', the answered card reveals the color-coded word/blank diff, a '🐢 Nghe lại chậm 0.75×' button, a '🎯 Nghe đoạn đáp án' button (when evidenceStartSec/evidenceEndSec is provided), and the revealed transcript where clicking any cue line replays that exact timestamp. " +
  "Choose mode to fit the learner's level: for A2/Elementary learners, prefer 'gap-fill' (hide 2-4 target grammar/pronunciation words with '___' while keeping hard proper nouns visible), short 1-sentence 'dictation' (4-10 seconds), or 'comprehension' (multiple choice or short answer on a 15-60s dialogue). " +
  "Omit payload.cues in normal usage to save tokens and latency — the app automatically loads clickable timestamped lines for [startSec, endSec] from the paired .vtt/.srt file after submission. " +
  "Never guess timestamps — always copy startSec/endSec directly from listening_load_track. " +
  "After submission, inspect the automatic local grading result (accuracy, missedWords, substitutedPairs, blankResults, replayCount, playbackRate, usedHint): teach specifically why the ear missed those words (weak forms, contractions, linking/connected speech, final -s/-ed, stress, or tense contrast), invite the learner to click '🐢 Nghe lại chậm 0.75×' or click the misheard transcript line to compare at 0.75x then 1x, and adapt the next clip accordingly.";

export const proberInstructions =
  "In Probing sessions involving audio/listening materials, diagnose real listening ability using listening_probe (not plain text recall). Call listening_list_tracks / listening_load_track first, pick 1-2 short representative clips (gap-fill or comprehension, or a short dictation sentence), and evaluate listening comprehension, replay count, and specific audio-decoding errors before planning the lesson. " +
  sharedGuidance;

export const teacherInstructions =
  "In Teaching sessions involving audio/listening materials, use listening_question to embed real audio clips directly in the chat card. Use listening_get_progress to recall the learner's recurring misheard words and replay patterns. Teach pronunciation/listening features concretely from each graded diff. " +
  sharedGuidance;

export const practiceInstructions =
  "In Practice sessions involving audio/listening materials, use listening_problem to pose listening drills (gap-fill, dictation, or comprehension). Commit modelSolution as concise Markdown explaining the transcript and key listening/phonetic takeaways. Review each submission's local diff, replay count, and playback rate; let the learner revise if helpful, then call conclude with the final assessment. After conclude, the host shows the native 'NEXT PROBLEM →' button (or Enter) to advance to the next listening problem — if the learner asks for the next drill or triggers next problem, immediately pose the next listening_problem. " +
  sharedGuidance;

export function validateListeningPayload(payload: ListeningPayload): string[] | undefined {
  const errors: string[] = [];
  if (!Number.isFinite(payload.startSec) || !Number.isFinite(payload.endSec) || payload.endSec <= payload.startSec) {
    errors.push("endSec must be strictly greater than startSec.");
  }
  if (payload.mode === "gap-fill") {
    const blanksInTemplate = (payload.gapTemplate ?? "").match(/___/g)?.length ?? 0;
    const expectedCount = payload.expectedBlanks?.length ?? 0;
    if (!payload.gapTemplate || blanksInTemplate === 0) {
      errors.push("gap-fill mode requires gapTemplate containing at least one '___' blank.");
    } else if (blanksInTemplate !== expectedCount) {
      errors.push(`gapTemplate has ${blanksInTemplate} '___' blank(s), but expectedBlanks has ${expectedCount}.`);
    }
  }
  if (payload.mode === "comprehension" && payload.choices && payload.choices.length > 0) {
    if (
      typeof payload.correctChoiceIndex !== "number" ||
      payload.correctChoiceIndex < 0 ||
      payload.correctChoiceIndex >= payload.choices.length
    ) {
      errors.push("correctChoiceIndex must be a valid 0-based index into choices.");
    }
  }
  return errors.length ? errors : undefined;
}

export function isListeningAnswerReady(payload: ListeningPayload, answer: ListeningAnswer): boolean {
  if (payload.mode === "gap-fill") {
    const expectedCount = payload.expectedBlanks?.length ?? 0;
    if (!Array.isArray(answer.blanks) || answer.blanks.length < expectedCount) return false;
    return answer.blanks.slice(0, expectedCount).some(b => typeof b === "string" && b.trim().length > 0);
  }
  if (payload.mode === "comprehension" && Array.isArray(payload.choices) && payload.choices.length > 0) {
    return typeof answer.choiceIndex === "number" && answer.choiceIndex >= 0 && answer.choiceIndex < payload.choices.length;
  }
  return typeof answer.text === "string" && answer.text.trim().length > 0;
}

export const questionDefinition = {
  id: QUESTION_TYPE_ID,
  label: "Listening",
  contractVersion: 1,
  showThinking: false,
  questionSchema: payloadSchema,
  answerSchema,
  probe: {
    toolName: "listening_probe",
    description: "Pose an in-chat listening diagnostic question with an embedded audio player (gap-fill, dictation, or comprehension). Keeps payload.transcript hidden until the learner submits, then grades locally and returns accuracy, word diff, replayCount, and playbackRate.",
  },
  teach: {
    toolName: "listening_question",
    description: "Pose an in-chat listening question with an embedded audio player (gap-fill, dictation, or comprehension). Keeps payload.transcript hidden until submission, then grades locally and returns word-level errors and playback telemetry.",
  },
  validateQuestion(context) {
    return validateListeningPayload(context.input.payload as unknown as ListeningPayload);
  },
  validateAnswer(context) {
    const payload = context.input.payload as unknown as ListeningPayload;
    const answer = context.answer as unknown as ListeningAnswer;
    if (!isListeningAnswerReady(payload, answer)) {
      return ["Provide an answer before submitting."];
    }
    return undefined;
  },
} satisfies PluginQuestionTypeDefinition;

export const problemDefinition = {
  id: PROBLEM_TYPE_ID,
  label: "Listening practice",
  contractVersion: 1,
  tool: {
    toolName: "listening_problem",
    description: "Pose an in-chat listening practice problem (gap-fill, dictation, or comprehension) with embedded audio playback and automatic local word-level grading. Commit modelSolution in the host field and call conclude after review.",
  },
  problemSchema: payloadSchema,
  submissionSchema: answerSchema,
  validateProblem(context) {
    return validateListeningPayload(context.input.payload as unknown as ListeningPayload);
  },
  validateSubmission(context) {
    const payload = context.input.payload as unknown as ListeningPayload;
    const answer = context.submission as unknown as ListeningAnswer;
    if (!isListeningAnswerReady(payload, answer)) {
      return ["Provide an answer before submitting."];
    }
    return undefined;
  },
} satisfies PluginProblemTypeDefinition;
