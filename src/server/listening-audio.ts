import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { PATHS } from "../../config.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { apiRequestRefusal } from "./desktop-access.ts";

export const LISTENING_AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".flac": "audio/flac",
	".webm": "audio/webm",
};

const MAX_AUDIO_BYTES = 512 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_CLIP_DURATION_SEC = 300;
const FFMPEG_TIMEOUT_MS = 15_000;
const inFlightClips = new Map<string, Promise<string | null>>();

function resolveFfmpegCandidates(): string[] {
	const list: string[] = [];
	const override = process.env.FFMPEG_PATH?.trim();
	if (override) list.push(override);
	list.push("ffmpeg");
	if (process.platform === "win32" && process.env.LOCALAPPDATA?.trim()) {
		list.push(path.join(/* turbopackIgnore: true */ process.env.LOCALAPPDATA.trim(), "Microsoft", "WinGet", "Links", "ffmpeg.exe"));
	}
	return list;
}

function parseClipParams(url: URL): { start: number; end: number; strict: boolean } | null {
	const startRaw = url.searchParams.get("start");
	const endRaw = url.searchParams.get("end");
	if (startRaw === null || endRaw === null) return null;
	const start = Number(startRaw);
	const end = Number(endRaw);
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
	const duration = end - start;
	if (duration > MAX_CLIP_DURATION_SEC) return null;
	return { start, end: start + Math.max(0.5, duration), strict: url.searchParams.get("strict") === "1" };
}

function runFfmpegClip(binary: string, inputPath: string, outputPath: string, startSec: number, durationSec: number): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(ok);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(
				/* turbopackIgnore: true */ binary,
				[
					"-hide_banner",
					"-loglevel", "error",
					"-y",
					"-ss", startSec.toFixed(3),
					"-t", durationSec.toFixed(3),
					"-i", inputPath,
					"-vn",
					"-ac", "1",
					"-ar", "24000",
					"-codec:a", "libmp3lame",
					"-b:a", "48k",
					"-write_xing", "1",
					outputPath,
				],
				{ stdio: ["ignore", "ignore", "ignore"], windowsHide: true },
			);
		} catch {
			finish(false);
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* ignore */ }
			finish(false);
		}, FFMPEG_TIMEOUT_MS);
		timer.unref?.();
		child.once("error", () => finish(false));
		child.once("close", (code) => finish(code === 0));
	});
}

async function ensureClippedAudio(
	absolute: string,
	stat: fsSync.Stats,
	startSec: number,
	endSec: number,
): Promise<string | null> {
	const durationSec = Math.max(0.5, endSec - startSec);
	const keyHash = crypto
		.createHash("sha256")
		.update(`${absolute}|${stat.size}|${Math.trunc(stat.mtimeMs)}|${startSec.toFixed(2)}|${endSec.toFixed(2)}|mono24k48mp3-v1`)
		.digest("hex");
	const cacheDir = path.join(/* turbopackIgnore: true */ PATHS.data, "cache", "listening-clips");
	const targetPath = path.join(/* turbopackIgnore: true */ cacheDir, `${keyHash}.mp3`);

	try {
		const cached = await fs.stat(targetPath);
		if (cached.isFile() && cached.size > 0) return targetPath;
	} catch {
		// cache miss
	}

	const pending = inFlightClips.get(keyHash);
	if (pending) return pending;

	const task = (async (): Promise<string | null> => {
		try {
			await fs.mkdir(cacheDir, { recursive: true });
		} catch {
			return null;
		}
		const tmpPath = path.join(/* turbopackIgnore: true */ cacheDir, `${keyHash}.tmp-${process.pid}-${Date.now()}.mp3`);
		try {
			for (const bin of resolveFfmpegCandidates()) {
				const ok = await runFfmpegClip(bin, absolute, tmpPath, startSec, durationSec);
				if (!ok) continue;
				const produced = await fs.stat(tmpPath).catch(() => null);
				if (!produced || !produced.isFile() || produced.size <= 0) continue;
				try {
					await fs.rename(tmpPath, targetPath);
					return targetPath;
				} catch {
					// Another concurrent process may have won the race.
					const existing = await fs.stat(targetPath).catch(() => null);
					if (existing && existing.isFile() && existing.size > 0) return targetPath;
				}
			}
			return null;
		} finally {
			await fs.unlink(tmpPath).catch(() => {});
		}
	})().finally(() => {
		inFlightClips.delete(keyHash);
	});
	inFlightClips.set(keyHash, task);
	return task;
}

export function listeningAudioMimeType(filePath: string): string | undefined {
	return LISTENING_AUDIO_MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

function parseSingleByteRange(header: string, totalBytes: number): { start: number; end: number } | "invalid" {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!match) return "invalid";
	const startRaw = match[1] ?? "";
	const endRaw = match[2] ?? "";
	if (!startRaw && !endRaw) return "invalid";
	if (!startRaw) {
		const suffix = Number.parseInt(endRaw, 10);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
		const start = Math.max(0, totalBytes - suffix);
		return { start, end: totalBytes - 1 };
	}
	const start = Number.parseInt(startRaw, 10);
	if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) return "invalid";
	if (!endRaw) return { start, end: totalBytes - 1 };
	const end = Math.min(totalBytes - 1, Number.parseInt(endRaw, 10));
	if (!Number.isSafeInteger(end) || end < start) return "invalid";
	return { start, end };
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
	if (!ifNoneMatch) return false;
	const clean = (value: string) => value.trim().replace(/^W\//i, "");
	const target = clean(etag);
	return ifNoneMatch.split(",").some((candidate) => {
		const token = clean(candidate);
		return token === "*" || token === target;
	});
}

function streamFileRange(filePath: string, start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> {
	const nodeStream = fsSync.createReadStream(filePath, { start, end });
	if (signal) {
		if (signal.aborted) {
			nodeStream.destroy();
		} else {
			const onAbort = () => nodeStream.destroy();
			signal.addEventListener("abort", onAbort, { once: true });
			nodeStream.once("close", () => signal.removeEventListener("abort", onAbort));
		}
	}
	return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

/**
 * Stream a learner's local audio file with HTTP Range (206 Partial Content),
 * ETag caching, and `resolveSourcePath` security checks.
 * Caller must already have authenticated the request (desktop capability or Mobile Companion session token).
 */
export async function serveAuthorizedListeningAudio(request: Request): Promise<Response> {
	const method = request.method.toUpperCase();
	if (method !== "GET" && method !== "HEAD") {
		return Response.json({ error: "Method not allowed." }, { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const url = new URL(request.url);
	const rawPath = url.searchParams.get("path")?.trim() ?? "";
	if (!rawPath || rawPath.length > MAX_PATH_LENGTH) {
		return Response.json({ error: "Missing audio file path." }, { status: 400, headers: { "Cache-Control": "no-store" } });
	}

	let absolute: string;
	try {
		absolute = resolveSourcePath(rawPath);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Audio file path is not allowed.";
		return Response.json({ error: message }, { status: 403, headers: { "Cache-Control": "no-store" } });
	}

	const mimeType = listeningAudioMimeType(absolute);
	if (!mimeType) {
		return Response.json({ error: "Unsupported audio format." }, { status: 415, headers: { "Cache-Control": "no-store" } });
	}

	let stat: fsSync.Stats;
	try {
		stat = await fs.stat(absolute);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return Response.json({ error: "Audio file not found." }, { status: 404, headers: { "Cache-Control": "no-store" } });
		}
		return Response.json({ error: "Could not access audio file." }, { status: 500, headers: { "Cache-Control": "no-store" } });
	}

	if (!stat.isFile() || stat.size <= 0) {
		return Response.json({ error: "Audio file is empty or invalid." }, { status: 404, headers: { "Cache-Control": "no-store" } });
	}
	if (stat.size > MAX_AUDIO_BYTES) {
		return Response.json({ error: "Audio file exceeds the 512 MiB limit." }, { status: 413, headers: { "Cache-Control": "no-store" } });
	}

	let servePath = absolute;
	let serveMime = mimeType;
	let serveStat = stat;
	const extraClipHeaders: Record<string, string> = {};
	const clip = parseClipParams(url);
	if (clip && stat.size > 64 * 1024) {
		const clippedPath = await ensureClippedAudio(absolute, stat, clip.start, clip.end);
		if (clippedPath) {
			const clippedStat = await fs.stat(clippedPath).catch(() => null);
			if (clippedStat && clippedStat.isFile() && clippedStat.size > 0) {
				servePath = clippedPath;
				serveMime = "audio/mpeg";
				serveStat = clippedStat;
				extraClipHeaders["X-LH-Clip-Applied"] = "1";
				extraClipHeaders["X-LH-Clip-Start"] = clip.start.toFixed(2);
			}
		} else if (clip.strict) {
			return Response.json({ error: "Clip extraction unavailable (ffmpeg missing or failed)." }, { status: 501, headers: { "Cache-Control": "no-store" } });
		}
	} else if (clip?.strict) {
		// Tiny source file (<= 64 KB) already costs less than clipping overhead;
		// tell strict clip clients to use full-file coordinates cleanly.
		return Response.json({ error: "Source audio is already compact; stream full file." }, { status: 501, headers: { "Cache-Control": "no-store" } });
	}

	const etag = `"${serveStat.size.toString(16)}-${Math.trunc(serveStat.mtimeMs).toString(16)}"`;
	const baseHeaders: Record<string, string> = {
		"Content-Type": serveMime,
		"Accept-Ranges": "bytes",
		"ETag": etag,
		"Cache-Control": extraClipHeaders["X-LH-Clip-Applied"]
			? "private, max-age=604800, no-transform"
			: "private, max-age=86400, no-transform",
		"X-Content-Type-Options": "nosniff",
		...extraClipHeaders,
	};

	const rangeHeader = request.headers.get("range");
	if (!rangeHeader && etagMatches(request.headers.get("if-none-match"), etag)) {
		return new Response(null, { status: 304, headers: baseHeaders });
	}

	if (rangeHeader) {
		const parsed = parseSingleByteRange(rangeHeader, serveStat.size);
		if (parsed === "invalid") {
			return new Response(null, {
				status: 416,
				headers: {
					...baseHeaders,
					"Content-Range": `bytes */${serveStat.size}`,
				},
			});
		}
		const { start, end } = parsed;
		const length = end - start + 1;
		const headers = {
			...baseHeaders,
			"Content-Length": String(length),
			"Content-Range": `bytes ${start}-${end}/${serveStat.size}`,
		};
		if (method === "HEAD") return new Response(null, { status: 206, headers });
		return new Response(streamFileRange(servePath, start, end, request.signal), { status: 206, headers });
	}

	const headers = {
		...baseHeaders,
		"Content-Length": String(serveStat.size),
	};
	if (method === "HEAD") return new Response(null, { status: 200, headers });
	return new Response(streamFileRange(servePath, 0, serveStat.size - 1, request.signal), { status: 200, headers });
}

/**
 * Best-effort background prewarm for a listening clip so the 48kbps mono MP3
 * is already cached on disk before the learner taps Play. Never throws.
 */
export async function prewarmListeningClip(rawPath: string, startSec: number, endSec: number): Promise<void> {
	try {
		if (!rawPath || rawPath.length > MAX_PATH_LENGTH) return;
		if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) return;
		if (endSec - startSec > MAX_CLIP_DURATION_SEC) return;
		const absolute = resolveSourcePath(rawPath);
		if (!listeningAudioMimeType(absolute)) return;
		const stat = await fs.stat(absolute);
		if (!stat.isFile() || stat.size <= 64 * 1024 || stat.size > MAX_AUDIO_BYTES) return;
		await ensureClippedAudio(absolute, stat, startSec, startSec + Math.max(0.5, endSec - startSec));
	} catch {
		// Prewarm is strictly best-effort.
	}
}

/**
 * Desktop/Web-Share entry point wrapping `serveAuthorizedListeningAudio` with
 * the standard `apiRequestRefusal` capability check.
 */
export async function serveListeningAudio(request: Request): Promise<Response> {
	const refusal = apiRequestRefusal(request);
	if (refusal) {
		return Response.json({ error: refusal }, { status: 403, headers: { "Cache-Control": "no-store" } });
	}
	return serveAuthorizedListeningAudio(request);
}
