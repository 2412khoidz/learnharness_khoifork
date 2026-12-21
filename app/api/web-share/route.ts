import { NextResponse } from "next/server";
import type { WebShareTunnelMode } from "@/src/core";
import {
	closeWebShareSession,
	getWebShareStatus,
	saveWebShareConfig,
	startWebShareSession,
} from "@/src/server";

function isRemoteClient(request: Request): boolean {
	return request.headers.get("x-lh-web-share-remote") === "1";
}

function isLowBandwidthRemoteClient(request: Request): boolean {
	return request.headers.get("x-lh-web-share-lite") === "1";
}

function resolveTargetPort(request: Request): number {
	const envPort = Number.parseInt(process.env.PORT ?? "", 10);
	if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65_535) {
		return envPort;
	}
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

interface WebSharePostBody {
	action?: unknown;
	tunnel?: unknown;
	tunnelMode?: unknown;
	lowBandwidth?: unknown;
	namedTunnelToken?: unknown;
	clearNamedToken?: unknown;
	namedTunnelPublicUrl?: unknown;
	namedTunnelPort?: unknown;
}

function readRemoteAccount(request: Request): { id: string; name: string; emoji: string } | null {
	const id = request.headers.get("x-lh-web-share-account-id");
	if (!id) return null;
	const rawName = request.headers.get("x-lh-web-share-account-name") ?? id;
	const rawEmoji = request.headers.get("x-lh-web-share-account-emoji") ?? "";
	let name = rawName;
	let emoji = rawEmoji;
	try { name = decodeURIComponent(rawName); } catch { /* keep raw */ }
	try { emoji = decodeURIComponent(rawEmoji); } catch { /* keep raw */ }
	return { id, name, emoji };
}

export async function GET(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{
				active: false,
				remoteClient: true,
				remoteAccount: readRemoteAccount(request),
				lowBandwidth: isLowBandwidthRemoteClient(request),
				tunnelStatus: "idle",
				tunnelUrl: null,
				tunnelError: null,
				shareUrl: null,
				lanShareUrl: null,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	}
	return NextResponse.json(getWebShareStatus(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ error: "Web Share controls are only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	let body: WebSharePostBody = {};
	try {
		const text = await request.text();
		if (text.trim()) body = JSON.parse(text) as WebSharePostBody;
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: { "Cache-Control": "no-store" } });
	}

	const action = typeof body.action === "string" ? body.action : "start";
	const tunnelMode: WebShareTunnelMode | undefined =
		body.tunnelMode === "named" ? "named" : body.tunnelMode === "quick" ? "quick" : undefined;
	const lowBandwidth = typeof body.lowBandwidth === "boolean" ? body.lowBandwidth : undefined;
	const hasConfigFields =
		tunnelMode !== undefined ||
		lowBandwidth !== undefined ||
		body.namedTunnelToken !== undefined ||
		body.clearNamedToken === true ||
		body.namedTunnelPublicUrl !== undefined ||
		body.namedTunnelPort !== undefined;

	try {
		if (hasConfigFields || action === "save-config") {
			saveWebShareConfig({
				tunnelMode,
				lowBandwidth,
				namedTunnelToken:
					body.namedTunnelToken === null
						? null
						: typeof body.namedTunnelToken === "string"
							? body.namedTunnelToken
							: undefined,
				clearNamedToken: body.clearNamedToken === true,
				namedTunnelPublicUrl:
					body.namedTunnelPublicUrl === null
						? null
						: typeof body.namedTunnelPublicUrl === "string"
							? body.namedTunnelPublicUrl
							: undefined,
				namedTunnelPort:
					typeof body.namedTunnelPort === "number"
						? body.namedTunnelPort
						: typeof body.namedTunnelPort === "string" && body.namedTunnelPort.trim()
							? Number.parseInt(body.namedTunnelPort, 10)
							: undefined,
			});
		}

		if (action === "save-config") {
			const current = getWebShareStatus();
			const onlyLowBandwidthToggled =
				current.active &&
				tunnelMode === undefined &&
				body.namedTunnelToken === undefined &&
				body.clearNamedToken !== true &&
				body.namedTunnelPublicUrl === undefined &&
				body.namedTunnelPort === undefined;
			if (onlyLowBandwidthToggled && lowBandwidth !== undefined) {
				const updated = await startWebShareSession({
					targetPort: resolveTargetPort(request),
					tunnel: true,
					lowBandwidth,
				});
				return NextResponse.json(updated, { headers: { "Cache-Control": "no-store" } });
			}
			return NextResponse.json(current, { headers: { "Cache-Control": "no-store" } });
		}

		const info = await startWebShareSession({
			targetPort: resolveTargetPort(request),
			refresh: action === "refresh",
			tunnel: body.tunnel !== false,
			tunnelMode,
			lowBandwidth,
		});
		return NextResponse.json(info, { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : "Failed to configure or start Web Share" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}

export async function DELETE(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ error: "Web Share controls are only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	await closeWebShareSession();
	return NextResponse.json({ ok: true, ...getWebShareStatus() }, { headers: { "Cache-Control": "no-store" } });
}
