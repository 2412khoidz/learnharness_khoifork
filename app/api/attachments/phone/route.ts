import { NextResponse } from "next/server";
import {
	closePhoneUploadSession,
	createPhoneUploadSession,
	getWebShareConfigSummary,
	getWebShareStatus,
	pollPhoneUploadSession,
	startWebShareSession,
	warmPhoneUploadTunnel,
} from "@/src/server";

export const runtime = "nodejs";

function resolveTargetPort(request?: Request): number {
	const envPort = Number.parseInt(process.env.PORT ?? "", 10);
	if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65_535) return envPort;
	if (request) {
		try {
			const url = new URL(request.url);
			if (url.port) {
				const parsed = Number.parseInt(url.port, 10);
				if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) return parsed;
			}
			return url.protocol === "https:" ? 443 : 80;
		} catch {
			// fallback
		}
	}
	return 3000;
}

async function ensureNamedTunnelStartedIfConfigured(request?: Request): Promise<void> {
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

export async function POST(request?: Request): Promise<Response> {
	let warm = false;
	let refreshTunnel = false;
	let forceNew = false;
	let forceQuickTunnel = false;
	if (request) {
		try {
			const body = (await request.json()) as {
				warm?: unknown;
				refreshTunnel?: unknown;
				forceNew?: unknown;
				forceQuickTunnel?: unknown;
			} | null;
			warm = body?.warm === true;
			refreshTunnel = body?.refreshTunnel === true;
			forceNew = body?.forceNew === true;
			forceQuickTunnel = body?.forceQuickTunnel === true;
		} catch {
			// Empty or non-JSON POST body starts/reuses a standard phone companion session.
		}
	}
	try {
		if (warm) {
			if (process.env.NODE_ENV !== "test") {
				const summary = getWebShareConfigSummary();
				if (summary.tunnelMode === "named" && summary.namedTunnel.configured) {
					void ensureNamedTunnelStartedIfConfigured(request);
				} else {
					void warmPhoneUploadTunnel();
				}
			}
			return NextResponse.json({ ok: true });
		}
		if (!forceQuickTunnel) {
			await ensureNamedTunnelStartedIfConfigured(request);
		}
		const session = await createPhoneUploadSession({
			enableTunnel: process.env.NODE_ENV !== "test",
			refreshTunnel,
			forceQuickTunnel,
			reuseExisting: !forceNew && (!refreshTunnel || forceQuickTunnel),
		});
		return NextResponse.json(session);
	} catch {
		return NextResponse.json({ error: "Failed to start phone upload listener" }, { status: 500 });
	}
}

export async function GET(request: Request): Promise<Response> {
	const { searchParams } = new URL(request.url);
	const sessionId = searchParams.get("sessionId") ?? "";
	const sinceRaw = searchParams.get("since");
	const since = sinceRaw ? Number.parseInt(sinceRaw, 10) : 0;
	if (!sessionId) {
		return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
	}
	return NextResponse.json(pollPhoneUploadSession(sessionId, Number.isFinite(since) ? since : 0));
}

export async function DELETE(request: Request): Promise<Response> {
	const { searchParams } = new URL(request.url);
	const sessionId = searchParams.get("sessionId");
	const closed = await closePhoneUploadSession(sessionId);
	return NextResponse.json({ closed });
}
