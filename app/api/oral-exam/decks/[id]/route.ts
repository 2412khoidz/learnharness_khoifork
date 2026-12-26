import { deleteSpeakingDeck, readSpeakingDeck } from "@/src/server";

const headers = { "Cache-Control": "no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const deck = readSpeakingDeck(id);
	if (!deck) return Response.json({ error: "Không tìm thấy bộ đề." }, { status: 404, headers });
	return Response.json({ deck }, { headers });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!deleteSpeakingDeck(id)) {
		return Response.json({ error: "Không tìm thấy bộ đề." }, { status: 404, headers });
	}
	return Response.json({ ok: true }, { headers });
}
