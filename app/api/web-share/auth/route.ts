import { NextResponse } from "next/server";
import {
	getWebShareAuthSummary,
	getWebShareConfigSummary,
	revokeAllWebShareAuthSessions,
	revokeWebShareAuthSession,
	setWebShareAuthEnabled,
	updateWebShareAuthAccount,
} from "@/src/server";

export const runtime = "nodejs";

function isRemoteClient(request: Request): boolean {
	return request.headers.get("x-lh-web-share-remote") === "1";
}

export async function GET(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ remoteClient: true, error: "Remote login management is only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	const auth = getWebShareAuthSummary();
	const share = getWebShareConfigSummary();
	return NextResponse.json(
		{
			...auth,
			publicUrl: share.namedTunnel.publicUrl,
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

export async function POST(request: Request) {
	if (isRemoteClient(request)) {
		return NextResponse.json(
			{ error: "Remote login management is only available on the host computer." },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: { "Cache-Control": "no-store" } });
	}

	const action = typeof body.action === "string" ? body.action : "";
	try {
		let summary;
		if (action === "set-enabled") {
			summary = setWebShareAuthEnabled(body.enabled === true);
		} else if (action === "update-account") {
			summary = updateWebShareAuthAccount({
				accountId: typeof body.accountId === "string" ? body.accountId : "",
				name: typeof body.name === "string" ? body.name : undefined,
				emoji: typeof body.emoji === "string" ? body.emoji : undefined,
				password: typeof body.password === "string" ? body.password : undefined,
				clearPassword: body.clearPassword === true,
				revokeSessions: body.revokeSessions === true,
			});
		} else if (action === "revoke-session") {
			const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
			if (!sessionId) throw new Error("sessionId is required");
			summary = revokeWebShareAuthSession(sessionId);
		} else if (action === "revoke-all-sessions") {
			summary = revokeAllWebShareAuthSessions();
		} else {
			return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400, headers: { "Cache-Control": "no-store" } });
		}
		const share = getWebShareConfigSummary();
		return NextResponse.json(
			{
				...summary,
				publicUrl: share.namedTunnel.publicUrl,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (err) {
		return NextResponse.json(
			{ error: err instanceof Error ? err.message : "Failed to update remote login settings" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}
