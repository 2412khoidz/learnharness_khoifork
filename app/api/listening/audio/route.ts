import { serveListeningAudio } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
	return serveListeningAudio(request);
}

export async function HEAD(request: Request): Promise<Response> {
	return serveListeningAudio(request);
}
