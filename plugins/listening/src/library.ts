import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { groupCuesIntoSegments, parseCaptions, type CaptionCue, type ListeningSegment } from "./vtt.ts";

const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".webm"]);
const CAPTION_EXTS = [".vtt", ".srt"] as const;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", "target", "venv", ".venv", "__pycache__", "vendor", "Library", "AppData", "$RECYCLE.BIN"]);

export interface ListeningTrackSummary {
  id: string;
  title: string;
  unit: string;
  fileName: string;
  audioPath: string;
  captionPath?: string;
  hasCaptions: boolean;
  sizeBytes: number;
}

export interface LoadedListeningTrack extends ListeningTrackSummary {
  durationEstimateSec: number;
  cueCount: number;
  segmentCount: number;
  segments: ListeningSegment[];
  cues: CaptionCue[];
}

const naturalCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function unitRank(unit: string): number {
  if (/welcome|intro/i.test(unit)) return -1;
  const match = /(\d+)/.exec(unit);
  return match ? Number.parseInt(match[1]!, 10) : 9999;
}

function compareTracks(a: ListeningTrackSummary, b: ListeningTrackSummary): number {
  const rankDiff = unitRank(a.unit) - unitRank(b.unit);
  if (rankDiff !== 0) return rankDiff;
  const unitDiff = naturalCollator.compare(a.unit, b.unit);
  if (unitDiff !== 0) return unitDiff;
  return naturalCollator.compare(a.fileName, b.fileName);
}

function deriveTrackTitle(unit: string, fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  const trackMatch = /(track\s*\d+(?:[._-]\d+)?)/i.exec(base);
  if (trackMatch) {
    const trackLabel = trackMatch[1]!.replace(/\s+/g, " ").trim();
    return unit && unit !== "Root" ? `${unit} · ${trackLabel}` : trackLabel;
  }
  return unit && unit !== "Root" ? `${unit} · ${base}` : base;
}

async function scanDirectoryForTracks(rootDir: string, maxDepth = 3): Promise<ListeningTrackSummary[]> {
  const resolvedRoot = path.resolve(rootDir);
  const tracks: ListeningTrackSummary[] = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const captionsByBase = new Map<string, string>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === ".vtt" || ext === ".srt") {
        const base = entry.name.slice(0, -ext.length).toLowerCase();
        // Prefer .vtt over .srt when both exist
        if (!captionsByBase.has(base) || ext === ".vtt") {
          captionsByBase.set(base, path.join(dir, entry.name));
        }
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
        await visit(path.join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const audioPath = path.join(dir, entry.name);
      const base = entry.name.slice(0, -ext.length).toLowerCase();
      const captionPath = captionsByBase.get(base);
      let sizeBytes = 0;
      try {
        sizeBytes = (await fs.stat(audioPath)).size;
      } catch {
        continue;
      }
      const relDir = path.relative(resolvedRoot, dir);
      const unit = relDir ? relDir.split(path.sep)[0]! : path.basename(resolvedRoot) || "Root";
      tracks.push({
        id: audioPath,
        title: deriveTrackTitle(unit, entry.name),
        unit,
        fileName: entry.name,
        audioPath,
        ...(captionPath ? { captionPath } : {}),
        hasCaptions: Boolean(captionPath),
        sizeBytes,
      });
    }
  }

  await visit(resolvedRoot, 0);
  return tracks.sort(compareTracks);
}

/**
 * Breadth-first bounded auto-discovery of local audio+caption libraries under
 * ~/Downloads and ~/Documents when no explicit library directories are saved yet.
 */
export async function discoverAudioLibraryDirs(homeDir = os.homedir()): Promise<string[]> {
  const roots = [path.join(homeDir, "Downloads"), path.join(homeDir, "Documents")];
  const DISCOVERY_AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac"]);
  const statsByDir = new Map<string, { depth: number; parent: string | null; directAudio: number; directCaptioned: number }>();
  const queue: Array<{ dir: string; depth: number; parent: string | null }> = roots.map(dir => ({ dir, depth: 0, parent: null }));
  const MAX_VISITED = 4000;
  const MAX_DEPTH = 3;
  const MAX_CHILDREN_PER_DIR = 80;
  let visited = 0;

  while (queue.length > 0 && visited < MAX_VISITED) {
    const current = queue.shift()!;
    visited++;
    let entries;
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const subNames = new Set<string>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === ".vtt" || ext === ".srt") subNames.add(entry.name.slice(0, -ext.length).toLowerCase());
    }

    let directAudio = 0;
    let directCaptioned = 0;
    let enqueuedChildren = 0;
    for (const entry of entries) {
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (DISCOVERY_AUDIO_EXTS.has(ext)) {
          directAudio++;
          if (subNames.has(entry.name.slice(0, -ext.length).toLowerCase())) directCaptioned++;
        }
      } else if (
        entry.isDirectory() &&
        current.depth < MAX_DEPTH &&
        !entry.name.startsWith(".") &&
        !SKIP_DIRS.has(entry.name) &&
        (current.depth === 0 || enqueuedChildren < MAX_CHILDREN_PER_DIR)
      ) {
        enqueuedChildren++;
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1, parent: current.dir });
      }
    }

    statsByDir.set(current.dir, { depth: current.depth, parent: current.parent, directAudio, directCaptioned });
  }

  // Roll up counts from deepest directories to parents so multi-unit course folders
  // (e.g. Empower A2/Unit 1..12) surface cleanly as one library root.
  const agg = new Map<string, { audio: number; captioned: number; childAudioDirs: number }>();
  const ordered = [...statsByDir.entries()].sort((a, b) => b[1].depth - a[1].depth);
  for (const [dir, info] of ordered) {
    const existing = agg.get(dir) ?? { audio: 0, captioned: 0, childAudioDirs: 0 };
    const totalAudio = existing.audio + info.directAudio;
    const totalCaptioned = existing.captioned + info.directCaptioned;
    agg.set(dir, { audio: totalAudio, captioned: totalCaptioned, childAudioDirs: existing.childAudioDirs });
    if (info.parent && totalAudio > 0) {
      const parentAgg = agg.get(info.parent) ?? { audio: 0, captioned: 0, childAudioDirs: 0 };
      parentAgg.audio += totalAudio;
      parentAgg.captioned += totalCaptioned;
      parentAgg.childAudioDirs += 1;
      agg.set(info.parent, parentAgg);
    }
  }

  const candidates: Array<{ dir: string; score: number; captioned: number }> = [];
  for (const [dir, info] of statsByDir) {
    if (info.depth < 1) continue;
    const totals = agg.get(dir);
    if (!totals || totals.audio === 0) continue;
    if (totals.childAudioDirs >= 2 || info.directAudio >= 3) {
      // Strongly favor captioned audio courses (.mp3 + .vtt/.srt) and tighter course roots
      const score = totals.captioned * 50 + totals.audio + info.depth * 0.5;
      candidates.push({ dir, score, captioned: totals.captioned });
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.dir.length - a.dir.length);
  // If we found any captioned listening library (mp3+vtt/srt), prioritize captioned libraries first.
  const hasCaptioned = candidates.some(c => c.captioned > 0);
  const pool = hasCaptioned ? candidates.filter(c => c.captioned > 0) : candidates;
  const selected: string[] = [];
  for (const item of pool) {
    const lower = item.dir.toLowerCase();
    const overlaps = selected.some(existing => {
      const ex = existing.toLowerCase();
      return lower === ex || lower.startsWith(`${ex}${path.sep}`) || ex.startsWith(`${lower}${path.sep}`);
    });
    if (!overlaps) selected.push(item.dir);
    if (selected.length >= 5) break;
  }
  return selected;
}

export async function listListeningTracks(options: {
  libraryDirs: readonly string[];
  directory?: string;
  unit?: string;
  query?: string;
  limit?: number;
  autoDiscoverHome?: string;
}): Promise<{ dirsUsed: string[]; tracks: ListeningTrackSummary[]; units: string[]; totalMatched: number }> {
  let dirsUsed: string[] = [];
  if (options.directory && options.directory.trim()) {
    dirsUsed = [path.resolve(options.directory.trim())];
  } else if (options.libraryDirs.length > 0) {
    dirsUsed = [...options.libraryDirs];
  } else {
    dirsUsed = await discoverAudioLibraryDirs(options.autoDiscoverHome);
  }

  const allTracks: ListeningTrackSummary[] = [];
  const seen = new Set<string>();
  for (const dir of dirsUsed) {
    const list = await scanDirectoryForTracks(dir);
    for (const item of list) {
      const key = item.audioPath.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      allTracks.push(item);
    }
  }
  allTracks.sort(compareTracks);

  const units = [...new Set(allTracks.map(t => t.unit))];
  const unitFilter = options.unit?.trim().toLowerCase();
  const queryTerms = (options.query?.trim().toLowerCase() ?? "").split(/\s+/).filter(Boolean);

  const filtered = allTracks.filter(track => {
    if (unitFilter) {
      const u = track.unit.toLowerCase();
      if (u !== unitFilter && !u.includes(unitFilter)) return false;
    }
    if (queryTerms.length > 0) {
      const hay = `${track.unit} ${track.title} ${track.fileName}`.toLowerCase();
      if (!queryTerms.every(term => hay.includes(term))) return false;
    }
    return true;
  });

  const limit = Math.max(1, Math.min(options.limit ?? 40, 300));
  return {
    dirsUsed,
    tracks: filtered.slice(0, limit),
    units,
    totalMatched: filtered.length,
  };
}

async function resolveAudioAndCaption(inputPath: string): Promise<{ audioPath: string; captionPath?: string } | null> {
  const resolved = path.resolve(inputPath);
  const ext = path.extname(resolved).toLowerCase();
  const dir = path.dirname(resolved);
  const base = path.basename(resolved, ext);

  if (AUDIO_EXTS.has(ext)) {
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    for (const subExt of CAPTION_EXTS) {
      const candidate = path.join(dir, `${base}${subExt}`);
      try {
        if ((await fs.stat(candidate)).isFile()) return { audioPath: resolved, captionPath: candidate };
      } catch {
        // try next extension
      }
    }
    return { audioPath: resolved };
  }

  if (ext === ".vtt" || ext === ".srt") {
    try {
      if (!(await fs.stat(resolved)).isFile()) return null;
    } catch {
      return null;
    }
    for (const audioExt of AUDIO_EXTS) {
      const candidate = path.join(dir, `${base}${audioExt}`);
      try {
        if ((await fs.stat(candidate)).isFile()) return { audioPath: candidate, captionPath: resolved };
      } catch {
        // try next audio extension
      }
    }
  }
  return null;
}

export async function loadListeningTrack(options: {
  pathOrQuery: string;
  libraryDirs: readonly string[];
  autoDiscoverHome?: string;
}): Promise<{ track: LoadedListeningTrack; discoveredRoot?: string }> {
  const raw = options.pathOrQuery.trim();
  if (!raw) throw new Error("Provide a track file path or search query (e.g. '11-01').");

  let audioPath: string | undefined;
  let captionPath: string | undefined;
  let unit = "Root";
  let discoveredRoot: string | undefined;

  const direct = await resolveAudioAndCaption(raw);
  if (direct) {
    audioPath = direct.audioPath;
    captionPath = direct.captionPath;
    const parent = path.dirname(audioPath);
    unit = path.basename(parent) || "Root";
    discoveredRoot = /^unit\b/i.test(unit) ? path.dirname(parent) : parent;
  } else {
    const listed = await listListeningTracks({
      libraryDirs: options.libraryDirs,
      query: raw,
      limit: 5,
      autoDiscoverHome: options.autoDiscoverHome,
    });
    if (!listed.tracks.length) {
      throw new Error(`No listening track matched "${raw}". Use listening_list_tracks to browse available tracks or configure a library folder.`);
    }
    const chosen = listed.tracks[0]!;
    audioPath = chosen.audioPath;
    captionPath = chosen.captionPath;
    unit = chosen.unit;
    discoveredRoot = listed.dirsUsed[0];
  }

  const stat = await fs.stat(audioPath);
  let cues: CaptionCue[] = [];
  if (captionPath) {
    const rawCaption = await fs.readFile(captionPath, "utf8");
    cues = parseCaptions(rawCaption);
  }
  const segments = groupCuesIntoSegments(cues);
  const lastEnd = cues.length > 0 ? cues[cues.length - 1]!.endSec : 0;
  const fileName = path.basename(audioPath);

  return {
    discoveredRoot,
    track: {
      id: audioPath,
      title: deriveTrackTitle(unit, fileName),
      unit,
      fileName,
      audioPath,
      ...(captionPath ? { captionPath } : {}),
      hasCaptions: Boolean(captionPath),
      sizeBytes: stat.size,
      durationEstimateSec: lastEnd,
      cueCount: cues.length,
      segmentCount: segments.length,
      segments,
      cues,
    },
  };
}
