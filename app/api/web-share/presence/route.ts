import { NextResponse } from "next/server";
import {
	clearRemotePresenceHistory,
	getRemotePresenceSnapshot,
	setRemotePresenceNotify,
	subscribeRemotePresence,
} from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRemoteClient(request: Request): boolean {
	return request.headers.get("x-lh-web-share-remote") === "1";
}

function buildSseStream(request: Request): Response {
	const encoder = new TextEncoder();
	let closed = false;
	let unsubscribe: (() => void) | null = null;
	let tickTimer: ReturnType<typeof setInterval> | null = null;
	let lastStatusSig = "";

	const statusSig = (snap: ReturnType<typeof getRemotePresenceSnapshot>) =>
		snap.accounts.map((a) => `${a.accountId}:${a.status}:${a.activity}:${a.chatId ?? ""}`).join("|");

	const cleanup = () => {
		if (closed) return;
		closed = true;
		if (unsubscribe) {
			unsubscribe();
			unsubscribe = null;
		}
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
	};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const sendSnapshot = (force = false) => {
				if (closed) return;
				const snap = getRemotePresenceSnapshot();
				const sig = statusSig(snap);
				if (!force && sig === lastStatusSig) return;
				lastStatusSig = sig;
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(snap)}\n\n`));
				} catch {
					cleanup();
				}
			};

			// Initial instant snapshot
			sendSnapshot(true);

			// Instant 0ms push whenever any remote client connects, switches tab, or disconnects
			unsubscribe = subscribeRemotePresence(() => {
				sendSnapshot(true);
			});

			// Lightweight periodic check for timeout transitions (active -> idle -> offline) + keepalive
			tickTimer = setInterval(() => {
				if (closed) return;
				const snap = getRemotePresenceSnapshot();
				const sig = statusSig(snap);
				if (sig !== lastStatusSig) {
					lastStatusSig = sig;
					try {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(snap)}\n\n`));
					} catch {
						cleanup();
					}
					return;
				}
				try {
					controller.enqueue(encoder.encode(": keepalive\n\n"));
				} catch {
					cleanup();
				}
			}, 5_000);

			request.signal.addEventListener("abort", () => {
				cleanup();
				try {
					controller.close();
				} catch {
					// Already closed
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

export async function GET(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ remoteClient: true, error: "Presence dashboard is only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	const url = new URL(request.url);
	if (url.searchParams.get("stream") === "1") {
		return buildSseStream(request);
	}
	return NextResponse.json(getRemotePresenceSnapshot(), {
		headers: { "Cache-Control": "no-store" },
	});
}

export async function POST(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ error: "Presence settings are only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	let body: Record<string, unknown> = {};
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const action = typeof body.action === "string" ? body.action : "";
	if (action === "set-notify") {
		return NextResponse.json(setRemotePresenceNotify(body.enabled === true), {
			headers: { "Cache-Control": "no-store" },
		});
	}
	if (action === "clear") {
		return NextResponse.json(clearRemotePresenceHistory(), {
			headers: { "Cache-Control": "no-store" },
		});
	}
	return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
}
