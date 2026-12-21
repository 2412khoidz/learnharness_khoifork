import { headers } from "next/headers";
import { Home } from "@/components/home";
import { ComposerModelDisplay } from "@/components/model-picker";
import { firstComposerModel, readSettingsRecord } from "@/src/server";
import { resolveSettings, slotsConfigured } from "@/src/core";

// Dynamic: the configured state is server-rendered into the page (the
// setup CTA's truth on the first frame), and every navigation re-reads
// the record (dynamic routes aren't cached client-side).
export const dynamic = "force-dynamic";

export default async function HomePage() {
	let lowBandwidth = false;
	try {
		lowBandwidth = (await headers()).get("x-lh-web-share-lite") === "1";
	} catch {
		lowBandwidth = false;
	}
	// First-run gate (model-slots wave): chats cannot start until the user
	// has picked all three slots — the dock shows the CTA while the raw
	// record's models section lacks any slot pin.
	const record = readSettingsRecord();
	// GRAPH RENDERING (owner, 2026-10-06): off = the home's main view is
	// the chains view. Also disabled in 5G Low-Bandwidth Web Share mode.
	const rendering = !lowBandwidth && resolveSettings(record ?? null).graph.rendering;
	return (
		<ComposerModelDisplay seed={firstComposerModel(record?.models)}>
			<Home initialConfigured={slotsConfigured(record?.models)} rendering={rendering} />
		</ComposerModelDisplay>
	);
}
