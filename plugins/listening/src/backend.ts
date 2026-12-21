import type { PluginBackendContext, PluginTools } from "learnharness-plugin-api";
import {
  practiceInstructions,
  proberInstructions,
  problemDefinition,
  questionDefinition,
  teacherInstructions,
  type ListeningAnswer,
  type ListeningCueItem,
  type ListeningPayload,
} from "./contract.ts";
import { gradeListeningAnswer, type ListeningGradeResult } from "./grader.ts";
import { listListeningTracks, loadListeningTrack } from "./library.ts";
import {
  readListeningProgress,
  readListeningSettings,
  recordListeningAttempt,
  rememberLibraryDir,
  saveListeningSettings,
} from "./storage.ts";
import { formatTimestampMs } from "./vtt.ts";

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function textResult(text: string, details?: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

type ListeningAgentTool = ReturnType<PluginTools["create"]>[number];

function createListeningAgentTools(dataDirectory: string): ListeningAgentTool[] {
  const listTracksTool: ListeningAgentTool = {
    name: "listening_list_tracks",
    label: "listening_list_tracks",
    description: "List available local audio tracks and paired WebVTT/SRT captions (grouped by Unit). Automatically finds configured or local audio libraries (such as Empower A2) if no directory is passed.",
    parameters: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Optional explicit folder path containing audio files." },
        unit: { type: "string", description: "Optional unit filter, e.g. 'Unit 11' or 'Welcome'." },
        query: { type: "string", description: "Optional keyword/track filter, e.g. '11-01' or '01-04'." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max tracks to return (default 40)." },
      },
      additionalProperties: false,
    } as never,
    async execute(_callId: string, rawParams: unknown) {
      const params = asRecord(rawParams);
      const settings = await readListeningSettings(dataDirectory);
      const directory = asOptionalString(params.directory);
      const result = await listListeningTracks({
        libraryDirs: settings.libraryDirs,
        directory,
        unit: asOptionalString(params.unit),
        query: asOptionalString(params.query),
        limit: asOptionalNumber(params.limit),
      });
      if (directory && result.tracks.length > 0) {
        await rememberLibraryDir(dataDirectory, directory).catch(() => {});
      } else if (settings.libraryDirs.length === 0 && result.dirsUsed.length > 0 && result.tracks.length > 0) {
        await rememberLibraryDir(dataDirectory, result.dirsUsed[0]!).catch(() => {});
      }
      if (!result.tracks.length) {
        return textResult(
          `No audio tracks found${directory ? ` in ${directory}` : ""}. Ask the learner for their audio library folder path or let them set it in the Listening side panel.`,
          result,
        );
      }
      const lines = [
        `Found ${result.totalMatched} track(s) across ${result.units.length} unit(s) (showing ${result.tracks.length}).`,
        `Units: ${result.units.join(", ")}`,
        `Library root(s): ${result.dirsUsed.join("; ")}`,
        "",
        ...result.tracks.map(t => `- [${t.title}] ${t.hasCaptions ? "(captions ready)" : "(audio only)"} — ${t.audioPath}`),
      ];
      return textResult(lines.join("\n"), result);
    },
  };

  const loadTrackTool: ListeningAgentTool = {
    name: "listening_load_track",
    label: "listening_load_track",
    description: "Load an audio track's exact audioPath and grouped complete sentences/turns with [startSec, endSec] timestamps from its paired .vtt/.srt file. Call this BEFORE posing listening_probe, listening_question, or listening_problem. Granular cues are omitted by default because the app auto-loads clickable timestamped lines after submission.",
    parameters: {
      type: "object",
      properties: {
        track: { type: "string", minLength: 1, description: "Track file path (.mp3/.vtt/.srt) OR search query like '11-01' or 'Track 11-01'." },
        includeCues: { type: "boolean", description: "Include granular sub-sentence cues (default false — rarely needed since the UI auto-loads clickable cues from the caption file)." },
      },
      required: ["track"],
      additionalProperties: false,
    } as never,
    async execute(_callId: string, rawParams: unknown) {
      const params = asRecord(rawParams);
      const trackQuery = asOptionalString(params.track);
      if (!trackQuery) throw new Error("Provide a non-empty track path or query.");
      const includeCues = params.includeCues === true;
      const settings = await readListeningSettings(dataDirectory);
      const { track, discoveredRoot } = await loadListeningTrack({
        pathOrQuery: trackQuery,
        libraryDirs: settings.libraryDirs,
      });
      if (discoveredRoot && settings.libraryDirs.length === 0) {
        await rememberLibraryDir(dataDirectory, discoveredRoot).catch(() => {});
      }
      const lines = [
        `Track: ${track.title}`,
        `audioPath: ${track.audioPath}`,
        `captionPath: ${track.captionPath ?? "(none — no .vtt/.srt found alongside this audio)"}`,
        `Duration (from captions): ${formatTimestampMs(track.durationEstimateSec)} (${track.segmentCount} sentences, ${track.cueCount} cues)`,
        "",
        "Grouped sentences / turns (use these exact startSec/endSec values in listening_probe / listening_question / listening_problem):",
        ...track.segments.map(seg => {
          const speakerPrefix = seg.speaker ? `${seg.speaker}: ` : "";
          return `[S${seg.index + 1}] ${seg.startSec}s -> ${seg.endSec}s (${formatTimestampMs(seg.startSec)}-${formatTimestampMs(seg.endSec)}): ${speakerPrefix}${seg.text}`;
        }),
      ];
      if (includeCues && track.cues.length > 0 && track.cues.length <= 160) {
        lines.push("", "Granular cues (copy matching subset into payload.cues for clickable post-answer replay):");
        for (const cue of track.cues) {
          if (cue.isTrackHeader) continue;
          const sp = cue.speaker ? `${cue.speaker}: ` : "";
          lines.push(`- { startSec: ${cue.startSec}, endSec: ${cue.endSec}${cue.speaker ? `, speaker: ${JSON.stringify(cue.speaker)}` : ""}, text: ${JSON.stringify(cue.text)} } // ${sp}${cue.text}`);
        }
      }
      return textResult(lines.join("\n"), {
        audioPath: track.audioPath,
        trackTitle: track.title,
        unit: track.unit,
        hasCaptions: track.hasCaptions,
        durationEstimateSec: track.durationEstimateSec,
        segments: track.segments,
      });
    },
  };

  const progressTool: ListeningAgentTool = {
    name: "listening_get_progress",
    label: "listening_get_progress",
    description: "Read the learner's recorded listening accuracy, replay stats, recent listening exercises, and recurring missed/misheard words to adapt instruction.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Max recent attempts / weak words to summarize (default 15)." },
      },
      additionalProperties: false,
    } as never,
    async execute(_callId: string, rawParams: unknown) {
      const params = asRecord(rawParams);
      const limit = Math.max(1, Math.min(30, Math.floor(asOptionalNumber(params.limit) ?? 15)));
      const progress = await readListeningProgress(dataDirectory);
      if (progress.totalAttempts === 0) {
        return textResult("No listening attempts recorded yet.", progress);
      }
      const lines = [
        `Listening attempts: ${progress.totalAttempts} total, ${progress.passedAttempts} passed, average accuracy: ${progress.averageAccuracy !== null ? `${progress.averageAccuracy}%` : "N/A"}.`,
      ];
      if (progress.weakWords.length > 0) {
        lines.push("", "Most frequently missed / misheard words:");
        for (const w of progress.weakWords.slice(0, limit)) {
          lines.push(`- "${w.word}" (${w.misses}x${w.lastHeardAs ? `, last heard as "${w.lastHeardAs}"` : ""}, ${w.lastTrackTitle})`);
        }
      }
      if (progress.recentAttempts.length > 0) {
        lines.push("", "Recent listening attempts:");
        for (const a of progress.recentAttempts.slice(0, limit)) {
          lines.push(`- ${a.trackTitle} [${a.mode}] ${a.startSec}s-${a.endSec}s: ${a.status}${a.accuracy !== null ? ` (${a.accuracy}%)` : ""}, replays=${a.replayCount}, speed=${a.playbackRate}x${a.usedHint ? ", hint" : ""}`);
        }
      }
      return textResult(lines.join("\n"), progress);
    },
  };

  return [listTracksTool, loadTrackTool, progressTool];
}

export function activate(ctx: PluginBackendContext): () => void {
  const gradeAndRecord = async (
    chatId: string,
    payload: ListeningPayload,
    answer: ListeningAnswer,
  ): Promise<ListeningGradeResult> => {
    const result = gradeListeningAnswer(payload, answer);
    await recordListeningAttempt(ctx.dataDirectory, {
      timestamp: new Date().toISOString(),
      chatId,
      trackTitle: payload.trackTitle,
      audioPath: payload.audioPath,
      mode: payload.mode,
      startSec: payload.startSec,
      endSec: payload.endSec,
      status: result.status,
      accuracy: result.accuracy,
      replayCount: result.replayCount,
      playbackRate: result.playbackRate,
      usedHint: result.usedHint,
      missedWords: result.missedWords ?? [],
      substitutedPairs: result.substitutedPairs ?? [],
    }).catch(() => {});
    return result;
  };

  const unregisterQuestion = ctx.registerQuestionType({
    ...questionDefinition,
    async gradeAnswer(context) {
      return (await gradeAndRecord(
        context.chatId,
        context.input.payload as unknown as ListeningPayload,
        context.answer as unknown as ListeningAnswer,
      )) as unknown as Record<string, never>;
    },
  });

  const unregisterProblem = ctx.registerProblemType({
    ...problemDefinition,
    async processSubmission(context) {
      return (await gradeAndRecord(
        context.chatId,
        context.input.payload as unknown as ListeningPayload,
        context.submission as unknown as ListeningAnswer,
      )) as unknown as Record<string, never>;
    },
  });

  const unregisterProber = ctx.registerInstructions({ agents: ["prober"], text: proberInstructions });
  const unregisterTeacher = ctx.registerInstructions({ agents: ["teacher"], text: teacherInstructions });
  const unregisterPractice = ctx.registerInstructions({ agents: ["practice"], text: practiceInstructions });

  const unregisterTools = ctx.registerTools({
    agents: ["prober", "teacher", "practice"],
    create() {
      return createListeningAgentTools(ctx.dataDirectory);
    },
  });

  const offGetLibrary = ctx.handle("get-library", async input => {
    const params = asRecord(input);
    const settings = await readListeningSettings(ctx.dataDirectory);
    const listed = await listListeningTracks({
      libraryDirs: settings.libraryDirs,
      directory: asOptionalString(params.directory),
      unit: asOptionalString(params.unit),
      query: asOptionalString(params.query),
      limit: asOptionalNumber(params.limit) ?? 300,
    });
    if (settings.libraryDirs.length === 0 && listed.dirsUsed.length > 0 && listed.tracks.length > 0) {
      await rememberLibraryDir(ctx.dataDirectory, listed.dirsUsed[0]!).catch(() => {});
    }
    return {
      configuredDirs: settings.libraryDirs,
      dirsUsed: listed.dirsUsed,
      units: listed.units,
      tracks: listed.tracks,
      totalMatched: listed.totalMatched,
    };
  });

  const offSetLibraryDirs = ctx.handle("set-library-dirs", async input => {
    const params = asRecord(input);
    const dirs = Array.isArray(params.libraryDirs)
      ? params.libraryDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : [];
    const saved = await saveListeningSettings(ctx.dataDirectory, { libraryDirs: dirs });
    const listed = await listListeningTracks({ libraryDirs: saved.libraryDirs, limit: 300 });
    return {
      configuredDirs: saved.libraryDirs,
      dirsUsed: listed.dirsUsed,
      units: listed.units,
      tracks: listed.tracks,
      totalMatched: listed.totalMatched,
    };
  });

  const offLoadTrack = ctx.handle("load-track", async input => {
    const params = asRecord(input);
    const pathOrQuery = asOptionalString(params.pathOrQuery);
    if (!pathOrQuery) throw new Error("Expected track path or query.");
    const settings = await readListeningSettings(ctx.dataDirectory);
    const { track } = await loadListeningTrack({ pathOrQuery, libraryDirs: settings.libraryDirs });
    return track;
  });

  const offGetProgress = ctx.handle("get-progress", async () => {
    return readListeningProgress(ctx.dataDirectory);
  });

  const offGetCues = ctx.handle("get-cues", async (input): Promise<ListeningCueItem[]> => {
    const params = asRecord(input);
    const audioPath = asOptionalString(params.audioPath);
    const startSec = asOptionalNumber(params.startSec);
    const endSec = asOptionalNumber(params.endSec);
    if (!audioPath || startSec === undefined || endSec === undefined || endSec <= startSec) {
      return [];
    }
    try {
      const settings = await readListeningSettings(ctx.dataDirectory);
      const { track } = await loadListeningTrack({ pathOrQuery: audioPath, libraryDirs: settings.libraryDirs });
      const inset = Math.min(0.15, Math.max(0.02, (endSec - startSec) * 0.25));
      return track.cues
        .filter(c => !c.isTrackHeader && c.endSec > startSec + inset && c.startSec < endSec - inset)
        .map(c => ({
          startSec: c.startSec,
          endSec: c.endSec,
          text: c.text,
          ...(c.speaker ? { speaker: c.speaker } : {}),
        }));
    } catch {
      return [];
    }
  });

  return () => {
    offGetCues();
    offGetProgress();
    offLoadTrack();
    offSetLibraryDirs();
    offGetLibrary();
    unregisterTools();
    unregisterPractice();
    unregisterTeacher();
    unregisterProber();
    unregisterProblem();
    unregisterQuestion();
  };
}
