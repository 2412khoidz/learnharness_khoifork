import fsSync from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
	closePhoneCapture,
	getPhoneCapture,
	getPhoneCaptureItemFile,
	removePhoneCaptureItem,
	subscribePhoneCapture,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
	request: Request,
	context: { params: Promise<{ captureId: string }> },
): Promise<Response> {
	const { captureId } = await context.params;
	if (!captureId) {
		return NextResponse.json({ error: "captureId is required" }, { status: 400 });
	}
	const url = new URL(request.url);
	const itemId = url.searchParams.get("itemId")?.trim();
	if (itemId && url.searchParams.get("download") === "1") {
		const item = getPhoneCaptureItemFile(captureId, itemId);
		if (!item) {
			return NextResponse.json({ error: "Capture item not found" }, { status: 404 });
		}
		if (!fsSync.existsSync(item.path)) {
			return NextResponse.json({ error: "File not found on disk" }, { status: 404 });
		}
		const stream = Readable.toWeb(fsSync.createReadStream(item.path)) as unknown as ReadableStream<Uint8Array>;
		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": item.mimeType || "application/octet-stream",
				"Cache-Control": "private, max-age=3600",
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	if (url.searchParams.get("stream") === "1") {
		const encoder = new TextEncoder();
		let closed = false;
		let unsubscribe: (() => void) | null = null;
		let keepalive: ReturnType<typeof setInterval> | null = null;
		const cleanup = () => {
			if (closed) return;
			closed = true;
			unsubscribe?.();
			unsubscribe = null;
			if (keepalive) {
				clearInterval(keepalive);
				keepalive = null;
			}
		};
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				const push = () => {
					if (closed) return;
					const capture = getPhoneCapture(captureId);
					try {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify({ capture })}\n\n`));
					} catch {
						cleanup();
					}
					if (!capture || capture.state !== "open") {
						cleanup();
						try {
							controller.close();
						} catch {
							// already closed
						}
					}
				};
				push();
				if (closed) return;
				unsubscribe = subscribePhoneCapture(captureId, push);
				keepalive = setInterval(() => {
					if (closed) return;
					try {
						controller.enqueue(encoder.encode(": keepalive\n\n"));
					} catch {
						cleanup();
					}
				}, 15_000);
				request.signal.addEventListener("abort", () => {
					cleanup();
					try {
						controller.close();
					} catch {
						// already closed
					}
				}, { once: true });
			},
			cancel() {
				cleanup();
			},
		});
		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-store, no-transform",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no",
			},
		});
	}

	const capture = getPhoneCapture(captureId);
	if (!capture) {
		return NextResponse.json({ error: "Capture not found" }, { status: 404 });
	}
	return NextResponse.json({ capture }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(
	request: Request,
	context: { params: Promise<{ captureId: string }> },
): Promise<Response> {
	const { captureId } = await context.params;
	if (!captureId) {
		return NextResponse.json({ error: "captureId is required" }, { status: 400 });
	}
	const url = new URL(request.url);
	const itemId = url.searchParams.get("itemId")?.trim();
	if (itemId) {
		const res = removePhoneCaptureItem(captureId, itemId);
		if (!res.ok) {
			return NextResponse.json({ error: res.error }, { status: res.status });
		}
		return NextResponse.json({ capture: res.capture }, { headers: { "Cache-Control": "no-store" } });
	}
	const reason = url.searchParams.get("reason") === "submitted" ? "submitted" : "cancelled";
	const capture = closePhoneCapture(captureId, reason);
	return NextResponse.json({ capture }, { headers: { "Cache-Control": "no-store" } });
}
