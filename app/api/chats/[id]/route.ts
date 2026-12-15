import { compactionInFlight, deleteChatSession, getChat, isTurnRunning, sessionCoverage, sessionCost, stores, turnFailure, type ChatDeleteMode, pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility, type QuestionTypeResolver, getPluginQuestionTypeResolver, getPluginHost, pluginProblemAvailabilityOf, type ProblemTypeResolver, projectNativePoseMessages, seedSessionNoteFromLegacyChat, sideChats } from "@/src/server";
import { pendingPluginQuestionOf, activeProblemOf, stripToolResultImages } from "@/src/core";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	// Metadata-only reads for views that already hold the transcript.
	const url = new URL(req.url);
	const only = url.searchParams.get("only") ?? url.searchParams.get("view");
	if (only === "stats" || only === "coverage" || only === "settings") {
		// Stats/metadata refreshes don't adopt history or need plugin availability.
		const chat = getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
		if (only === "stats") return Response.json({ turns: chat.turns, pricing: sessionCost(chat) });
		if (only === "coverage") return Response.json({ coverage: sessionCoverage(id) });
		return Response.json({ settings: chat.settings });
	}
	await reconcilePluginQuestionCompatibility(stores.chatStore, id);
	let chat = getChat(id);
	if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	seedSessionNoteFromLegacyChat(chat);
	let questionResolver: QuestionTypeResolver | undefined;
	if (pendingPluginQuestionOf(projectNativePoseMessages(chat))) {
		try { questionResolver = await getPluginQuestionTypeResolver(); } catch { /* unavailable fallback */ }
		// No awaited plugin startup may separate this read from the response projection.
		chat = getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	}
	let problemResolver: ProblemTypeResolver | undefined;
	if (activeProblemOf(projectNativePoseMessages(chat))?.pluginProblem) {
		try { problemResolver = (await getPluginHost()).resolveProblemType; } catch { /* unavailable fallback */ }
		chat = getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	}
	// turnInFlight lets a returning client re-attach to a running turn
	// (chat-handler write-ahead + registry — see src/server/turn-liveness.ts).
	// coverage (extraction-UX redesign, 2026-09-24): the chat view's ring
	// meter + sidebar block — THE coverage surface (the all-sessions GET
	// route died with the redesign; the Extract POST stays). getChat
	// already 404'd, so the block exists.
	// Wave D (owner-approved 2026-09-26): the record's messages are native
	// agent history, with a read-only terminal error projection for an
	// unsynchronized native continuation — the client derives its view
	// (core/view.ts projectView). turnInFlight lets a returning client
	// re-attach to a running turn; coverage is the chat view's ring meter.
	// Snapshot bytes have a session-scoped endpoint; do not resend the whole image pool on every poll.
	const { imageSnapshots: _imageSnapshots, antigravityResume: _nativeSession, ...record } = chat;
	const projectedMessages = stripToolResultImages(projectNativePoseMessages(chat));
	const projected = { ...record, messages: projectedMessages, ...(record.sideChats ? { sideChats: sideChats.projectThreads(chat) } : {}) };
	return Response.json({
		...projected,
		pluginQuestionAvailability: pluginQuestionAvailabilityOf(projected, questionResolver),
		pluginProblemAvailability: pluginProblemAvailabilityOf(projected, problemResolver),
		pricing: sessionCost(chat),
		turnInFlight: isTurnRunning(id),
		// Also reaches idle views that missed the failing turn's stream.
		turnError: turnFailure(id),
		compacting: compactionInFlight(id),
		coverage: sessionCoverage(id),
	});
}

/**
 * Rename (2026-09-17): the header's click-to-edit title commits here.
 * Validation is a single rule — a non-empty string after trim (the store's
 * "Untitled session" floor is never reached from this route). updatedAt is
 * deliberately NOT bumped: a rename must not reorder the sidebar (same
 * rule as the settings PUT).
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });
	const body = (await req.json().catch(() => null)) as {
		title?: unknown;
		pinned?: unknown;
		archived?: unknown;
		notes?: unknown;
		action?: unknown;
	} | null;
	if (body?.action === "rewind") {
		if (isTurnRunning(id) || compactionInFlight(id)) {
			return Response.json({ error: "Cannot rewind while a turn or compaction is running" }, { status: 409 });
		}
		const rewound = stores.chatStore.rewindLastUserTurn?.(id);
		if (!rewound) {
			return Response.json({ error: "No user turn to rewind" }, { status: 400 });
		}
		return Response.json({
			ok: true,
			restoredText: rewound.restoredText,
			messageCount: rewound.record.messages.length,
		});
	}
	const hasMetaPatch =
		typeof body?.pinned === "boolean" ||
		typeof body?.archived === "boolean" ||
		typeof body?.notes === "string";
	if (hasMetaPatch) {
		const record = stores.chatStore.updateChatMeta?.(id, {
			...(typeof body?.pinned === "boolean" ? { pinned: body.pinned } : {}),
			...(typeof body?.archived === "boolean" ? { archived: body.archived } : {}),
			...(typeof body?.notes === "string" ? { notes: body.notes } : {}),
		});
		if (!record) return Response.json({ error: "Not found" }, { status: 404 });
		if (typeof body?.title === "string" && body.title.trim() !== "") {
			const renamed = stores.chatStore.renameChat(id, body.title.trim());
			return Response.json({
				title: renamed.title,
				pinned: Boolean(renamed.pinned),
				archived: Boolean(renamed.archived),
				notes: renamed.notes ?? "",
			});
		}
		return Response.json({
			title: record.title,
			pinned: Boolean(record.pinned),
			archived: Boolean(record.archived),
			notes: record.notes ?? "",
		});
	}
	if (typeof body?.title !== "string" || body.title.trim() === "") {
		return Response.json({ error: "title must be a non-empty string" }, { status: 400 });
	}
	const title = body.title.trim();
	const record = stores.chatStore.renameChat(id, title);
	return Response.json({ title: record.title });
}

/**
 * DELETE /api/chats/[id]?mode=preserve-graph|delete-nodes — session deletion
 * (wave 6, owner rulings 2026-09-22/23). The mode is REQUIRED and explicit:
 * no default, because the two differ in destructiveness —
 *
 *   preserve-graph  the session record, its jobs, and its extraction
 *                   bookkeeping (coverage/checkpoint rows) die; the graph
 *                   keeps every contribution the session merged.
 *   delete-nodes    "this session never happened": every ledger trace of
 *                   the session goes too — provenance, link lines,
 *                   events, mappings — and orphaned nodes die entirely
 *                   (shared nodes survive automatically, their other
 *                   sessions' content intact).
 *
 * Gates are the server orchestration's (server/chats.ts deleteChatSession):
 * 409 while a turn or background job is running, 503 while the session's
 * extraction is winding down after its abort — both retryable. The
 * response carries what was removed plus the new graphRevision (the
 * version stamp the UI polls to refetch clusters/layout).
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const mode = new URL(req.url).searchParams.get("mode");
	if (mode !== "preserve-graph" && mode !== "delete-nodes") {
		return Response.json(
			{
				error: 'mode is required and must be "preserve-graph" or "delete-nodes"',
				code: "bad_mode",
			},
			{ status: 400 },
		);
	}
	const outcome = await deleteChatSession(id, mode as ChatDeleteMode);
	if (!outcome.ok) {
		return Response.json(
			{
				error: outcome.error,
				code: outcome.code,
				...("jobIds" in outcome ? { jobIds: outcome.jobIds } : {}),
		},
			{ status: outcome.status },
		);
	}
	return Response.json({
		ok: true,
		mode: outcome.mode,
		stats: outcome.stats,
		jobsRemoved: outcome.jobsRemoved,
		graphRevision: outcome.graphRevision,
	});
}

