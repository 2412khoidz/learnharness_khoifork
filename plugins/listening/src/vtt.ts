export interface CaptionCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
  isTrackHeader?: boolean;
}

export interface ListeningSegment {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  speaker?: string;
  cues: CaptionCue[];
}

export function formatTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const total = Math.floor(safe);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function formatTimestampMs(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${mins}:${whole < 10 ? "0" : ""}${whole}.${tenths}`;
}

function parseClock(raw: string): number | null {
  const clean = raw.trim().replace(",", ".");
  const parts = clean.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums = parts.map(part => Number(part));
  if (nums.some(n => !Number.isFinite(n) || n < 0)) return null;
  if (nums.length === 3) {
    return nums[0]! * 3600 + nums[1]! * 60 + nums[2]!;
  }
  return nums[0]! * 60 + nums[1]!;
}

function cleanCueLine(raw: string): string {
  return raw
    .replace(/<v\s+([^>]+)>/gi, "$1: ")
    .replace(/<\/?[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSpeaker(text: string): { speaker?: string; body: string } {
  const match = /^([A-Za-z][A-Za-z0-9 .'-]{0,28}):\s*(.+)$/.exec(text);
  if (!match) return { body: text };
  const speaker = match[1]!.trim();
  const body = match[2]!.trim();
  if (!body) return { body: text };
  return { speaker, body };
}

function isTrackHeaderText(speaker: string | undefined, body: string): boolean {
  if (/^track\s+\d+([._-]\d+)?$/i.test(body.trim())) return true;
  if (speaker && /^narrator$/i.test(speaker) && /^track\b/i.test(body.trim())) return true;
  return false;
}

/** Parse WebVTT (.vtt) or SubRip (.srt) captions into timestamped cues. */
export function parseCaptions(source: string): CaptionCue[] {
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: CaptionCue[] = [];
  let idx = 0;
  for (const block of blocks) {
    const lines = block.split("\n").map(line => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (/^WEBVTT\b/i.test(lines[0]!) || /^NOTE\b/i.test(lines[0]!) || /^STYLE\b/i.test(lines[0]!)) continue;
    let timeLineIndex = lines.findIndex(line => line.includes("-->"));
    if (timeLineIndex < 0) continue;
    const timeLine = lines[timeLineIndex]!;
    const arrowIndex = timeLine.indexOf("-->");
    const startRaw = timeLine.slice(0, arrowIndex).trim();
    const endRaw = timeLine.slice(arrowIndex + 3).trim().split(/\s+/)[0] ?? "";
    const startSec = parseClock(startRaw);
    const endSec = parseClock(endRaw);
    if (startSec === null || endSec === null || endSec <= startSec) continue;
    const textLines = lines.slice(timeLineIndex + 1).map(cleanCueLine).filter(Boolean);
    if (!textLines.length) continue;
    const joined = textLines.join(" ");
    const { speaker, body } = extractSpeaker(joined);
    const isTrackHeader = isTrackHeaderText(speaker, body);
    cues.push({
      index: idx++,
      startSec: Math.round(startSec * 1000) / 1000,
      endSec: Math.round(endSec * 1000) / 1000,
      text: body,
      ...(speaker ? { speaker } : {}),
      ...(isTrackHeader ? { isTrackHeader: true } : {}),
    });
  }
  return cues;
}

function endsSentence(text: string): boolean {
  return /[.?!]["'”’)\]]*$/.test(text.trim());
}

/**
 * Group short WebVTT phrase cues into natural complete sentences/turns
 * while skipping leading `Narrator: Track XX.XX` headers.
 */
export function groupCuesIntoSegments(cues: readonly CaptionCue[], options: { includeTrackHeaders?: boolean; maxPauseSec?: number; maxDurationSec?: number } = {}): ListeningSegment[] {
  const includeHeaders = options.includeTrackHeaders ?? false;
  const maxPauseSec = options.maxPauseSec ?? 1.4;
  const maxDurationSec = options.maxDurationSec ?? 16;
  const filtered = includeHeaders ? cues : cues.filter(cue => !cue.isTrackHeader);
  const segments: ListeningSegment[] = [];
  let current: CaptionCue[] = [];
  let currentSpeaker: string | undefined;

  const flush = () => {
    if (!current.length) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    segments.push({
      index: segments.length,
      startSec: first.startSec,
      endSec: last.endSec,
      text: current.map(c => c.text).join(" ").replace(/\s+/g, " ").trim(),
      ...(currentSpeaker ? { speaker: currentSpeaker } : {}),
      cues: [...current],
    });
    current = [];
    currentSpeaker = undefined;
  };

  for (const cue of filtered) {
    if (!current.length) {
      current = [cue];
      currentSpeaker = cue.speaker;
      if (endsSentence(cue.text) && (cue.speaker && /^narrator$/i.test(cue.speaker))) {
        flush();
      }
      continue;
    }
    const prev = current[current.length - 1]!;
    const gap = cue.startSec - prev.endSec;
    const nextDuration = cue.endSec - current[0]!.startSec;
    const speakerChanged = cue.speaker !== undefined && cue.speaker !== currentSpeaker;
    const prevEnded = endsSentence(prev.text);
    const narratorItem = currentSpeaker !== undefined && /^narrator$/i.test(currentSpeaker);

    if (speakerChanged || prevEnded || narratorItem || gap > maxPauseSec || nextDuration > maxDurationSec) {
      flush();
      current = [cue];
      currentSpeaker = cue.speaker;
    } else {
      current.push(cue);
    }
  }
  flush();
  return segments;
}
