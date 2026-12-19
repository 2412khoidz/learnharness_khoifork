import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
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

	const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
	const baseHeaders: Record<string, string> = {
		"Content-Type": mimeType,
		"Accept-Ranges": "bytes",
		"ETag": etag,
		"Cache-Control": "private, max-age=86400, no-transform",
		"X-Content-Type-Options": "nosniff",
	};

	const rangeHeader = request.headers.get("range");
	if (!rangeHeader && etagMatches(request.headers.get("if-none-match"), etag)) {
		return new Response(null, { status: 304, headers: baseHeaders });
	}

	if (rangeHeader) {
		const parsed = parseSingleByteRange(rangeHeader, stat.size);
		if (parsed === "invalid") {
			return new Response(null, {
				status: 416,
				headers: {
					...baseHeaders,
					"Content-Range": `bytes */${stat.size}`,
				},
			});
		}
		const { start, end } = parsed;
		const length = end - start + 1;
		const headers = {
			...baseHeaders,
			"Content-Length": String(length),
			"Content-Range": `bytes ${start}-${end}/${stat.size}`,
		};
		if (method === "HEAD") return new Response(null, { status: 206, headers });
		return new Response(streamFileRange(absolute, start, end, request.signal), { status: 206, headers });
	}

	const headers = {
		...baseHeaders,
		"Content-Length": String(stat.size),
	};
	if (method === "HEAD") return new Response(null, { status: 200, headers });
	return new Response(streamFileRange(absolute, 0, stat.size - 1, request.signal), { status: 200, headers });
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
