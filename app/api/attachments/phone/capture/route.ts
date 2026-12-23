import { NextResponse } from "next/server";
import {
	createPhoneCapture,
	createPhoneUploadSession,
	getWebShareConfigSummary,
	getWebShareStatus,
	listOpenPhoneCaptures,
	startWebShareSession,
	subscribePhoneCaptureList,
} from "@/src/server";
import type { PhoneCaptureDockKind } from "@/src/core";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function resolveTargetPort(request: Request): number {
	const envPort = Number.parseInt(process.env.PORT ?? "", 10);
	if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65_535) return envPort;
	try {
		const url = new URL(request.url);
		if (url.port) {
			const parsed = Number.parseInt(url.port, 10);
			if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) return parsed;
		}
		return url.protocol === "https:" ? 443 : 80;
	} catch {
		return 3000;
	}
}

async function ensureNamedTunnelStartedIfConfigured(request: Request): Promise<void> {
	if (process.env.NODE_ENV === "test") return;
	try {
		const summary = getWebShareConfigSummary();
		if (summary.tunnelMode !== "named" || !summary.namedTunnel.configured) return;
		const status = getWebShareStatus();
		if (status.active && status.tunnelMode === "named" && status.tunnelStatus !== "error") return;
		await startWebShareSession({
			targetPort: resolveTargetPort(request),
			tunnel: true,
			tunnelMode: "named",
		});
	} catch {
		// Non-fatal; Mobile Companion falls back cleanly to standby Quick Tunnel or Same Wi-Fi.
	}
}

function inferDeviceLabel(userAgent: string | null): string {
	const ua = userAgent ?? "";
	if (/Windows/i.test(ua)) return /Electron/i.test(ua) ? "Windows App" : "Windows Browser";
	if (/Macintosh|Mac OS X/i.test(ua)) return /Electron/i.test(ua) ? "Mac App" : "Mac Browser";
	if (/iPhone/i.test(ua)) return "iPhone";
	if (/iPad/i.test(ua)) return "iPad";
	if (/Android/i.test(ua)) return "Android";
	return "Máy tính";
}

export async function POST(request: Request): Promise<Response> {
	let body: {
		label?: unknown;
		deviceLabel?: unknown;
		chatId?: unknown;
		dockKind?: unknown;
		forceNew?: unknown;
		includeSession?: unknown;
		forceQuickTunnel?: unknown;
		refreshTunnel?: unknown;
	} = {};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		body = {};
	}

	const dockKind: PhoneCaptureDockKind =
		body.dockKind === "question" || body.dockKind === "practice" ? body.dockKind : "composer";
	const forceQuickTunnel = body.forceQuickTunnel === true;
	const refreshTunnel = body.refreshTunnel === true;
	const includeSession = body.includeSession !== false;

	try {
		const capture = createPhoneCapture({
			label: typeof body.label === "string" ? body.label : undefined,
			deviceLabel:
				typeof body.deviceLabel === "string" && body.deviceLabel.trim()
					? body.deviceLabel
					: inferDeviceLabel(request.headers.get("user-agent")),
			chatId: typeof body.chatId === "string" ? body.chatId : null,
			dockKind,
			forceNew: body.forceNew === true,
		});
		if (!includeSession) {
			return NextResponse.json({ capture }, { headers: { "Cache-Control": "no-store" } });
		}
		if (!forceQuickTunnel) {
			await ensureNamedTunnelStartedIfConfigured(request);
		}
		const session = await createPhoneUploadSession({
			enableTunnel: process.env.NODE_ENV !== "test",
			refreshTunnel,
			forceQuickTunnel,
			reuseExisting: !refreshTunnel || forceQuickTunnel,
		});
		return NextResponse.json({ capture, session }, { headers: { "Cache-Control": "no-store" } });
	} catch {
		return NextResponse.json({ error: "Failed to start phone capture" }, { status: 500 });
	}
}

export async function GET(request: Request): Promise<Response> {
	const url = new URL(request.url);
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
					try {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify({ captures: listOpenPhoneCaptures() })}\n\n`));
					} catch {
						cleanup();
					}
				};
				push();
				unsubscribe = subscribePhoneCaptureList(push);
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
	return NextResponse.json({ captures: listOpenPhoneCaptures() }, { headers: { "Cache-Control": "no-store" } });
}
