import { notFound } from "next/navigation";
import { ChatFromSeed } from "@/components/chat";
import { OralExamHistory } from "@/components/oral-exam";
import { serializeSessionSeed } from "@/components/session-seed";
import { slotsConfigured, stripToolResultImages } from "@/src/core";
import { compactionInFlight, firstComposerModel, getChat, isTurnRunning, projectNativePoseMessages, readDispatchJobStatuses, readSettingsRecord, seedSessionNoteFromLegacyChat, turnFailure } from "@/src/server";

export const dynamic = "force-dynamic";

export default async function ChatPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<{ prompt?: string }>;
}) {
	const [{ id }, { prompt }] = await Promise.all([params, searchParams]);
	const chat = getChat(id);
	if (!chat) notFound();
	if (chat.oralExam) return <OralExamHistory record={chat.oralExam} title={chat.title} />;
	seedSessionNoteFromLegacyChat(chat);
	// The persistent setup CTA's seed (BYOK, owner 2026-09-22): slotsConfigured
	// over the settings record, server-read — the same gate home/new read. The
	// server's 503 stays the truth; this only decides whether the pill rides.
	const record = readSettingsRecord();
	const inFlight = isTurnRunning(chat.id);
	const seedJson = serializeSessionSeed({
		// Same projection and JSON representation as GET /api/chats/[id],
		// with tool-result images stripped for fast UI transport.
		messages: stripToolResultImages(projectNativePoseMessages(chat, inFlight)),
		jobs: readDispatchJobStatuses(chat.id),
		modelDisplay: firstComposerModel(record?.models, chat.settings),
	});
	return (
		<ChatFromSeed
			key={chat.id}
			chatId={chat.id}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			seedJson={seedJson}
			initialError={turnFailure(chat.id)}
			initialConfigured={slotsConfigured(record?.models)}
			initialPrompt={prompt}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={inFlight}
			initiallyCompacting={compactionInFlight(chat.id)}
		/>
	);
}
