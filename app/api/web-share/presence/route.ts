import { NextResponse } from "next/server";
import {
	clearRemotePresenceHistory,
	getRemotePresenceSnapshot,
	setRemotePresenceNotify,
} from "@/src/server";

export const runtime = "nodejs";

function isRemoteClient(request: Request): boolean {
	return request.headers.get("x-lh-web-share-remote") === "1";
}

export async function GET(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ remoteClient: true, error: "Presence dashboard is only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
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
