import http from "node:http";
import zlib from "node:zlib";

export const MIN_COMPRESS_BYTES = 512;
export const COMPRESSIBLE_CONTENT_TYPE_RE =
	/(?:^text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|wasm|manifest\+json)|font\/(?:ttf|otf)|image\/svg\+xml|\+json\b|\+xml\b)/i;

export function selectCompressionCodec(acceptEncoding: string): "br" | "gzip" | null {
	if (!acceptEncoding) return null;
	if (/\bbr\b(?!\s*;\s*q=0(?:\.0+)?\b)/i.test(acceptEncoding)) return "br";
	if (/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\b)/i.test(acceptEncoding)) return "gzip";
	return null;
}

export function appendVaryHeader(existing: string | string[] | number | undefined, token: string): string {
	const parts = (Array.isArray(existing) ? existing.join(",") : String(existing ?? ""))
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	if (!parts.some((part) => part.toLowerCase() === token.toLowerCase())) {
		parts.push(token);
	}
	return parts.join(", ");
}

export function createCompressionTransform(codec: "br" | "gzip") {
	return codec === "br"
		? zlib.createBrotliCompress({
				params: {
					[zlib.constants.BROTLI_PARAM_QUALITY]: 4,
					[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
				},
			})
		: zlib.createGzip({ level: 6 });
}

/** Compress a buffered HTTP response with Brotli or Gzip when the client supports it and the payload warrants it. */
export function sendCompressedPayload(
	req: http.IncomingMessage | undefined,
	res: http.ServerResponse,
	status: number,
	headers: http.OutgoingHttpHeaders,
	body: Buffer | string,
): void {
	const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
	const outHeaders: http.OutgoingHttpHeaders = { ...headers };
	const contentType = String(outHeaders["Content-Type"] ?? outHeaders["content-type"] ?? "");
	const acceptEncoding = String(req?.headers["accept-encoding"] ?? "");
	const codec = req?.method !== "HEAD" ? selectCompressionCodec(acceptEncoding) : null;

	if (
		codec &&
		status >= 200 &&
		status !== 204 &&
		status !== 304 &&
		buf.length >= MIN_COMPRESS_BYTES &&
		COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)
	) {
		const compressed =
			codec === "br"
				? zlib.brotliCompressSync(buf, {
						params: {
							[zlib.constants.BROTLI_PARAM_QUALITY]: 4,
							[zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
						},
					})
				: zlib.gzipSync(buf, { level: 6 });
		if (compressed.length < buf.length) {
			delete outHeaders["Content-Length"];
			delete outHeaders["content-length"];
			outHeaders["Content-Encoding"] = codec;
			outHeaders["Content-Length"] = compressed.length;
			outHeaders.Vary = appendVaryHeader(outHeaders.Vary ?? outHeaders.vary, "Accept-Encoding");
			res.writeHead(status, outHeaders);
			res.end(compressed);
			return;
		}
	}

	if (outHeaders["Content-Length"] === undefined && outHeaders["content-length"] === undefined) {
		outHeaders["Content-Length"] = buf.length;
	}
	res.writeHead(status, outHeaders);
	res.end(req?.method === "HEAD" ? undefined : buf);
}
