/**
 * Cluster color identity — pure presentation math for the knowledge-graph
 * regions. (The hull geometry that used to live here — convexHull,
 * outwardNormal, offsetPolygon, traceRoundedPath — was RETIRED with the
 * convex-hull renderer: regions are now a low-res world-space splat
 * bitmap in graph-canvas.ts, which renders concave cluster shapes
 * correctly and costs one blit per frame instead of 32 clusters × 4
 * offset polygons. The file keeps the name for the barrel imports.)
 */

export type Pt = { x: number; y: number };

/** Stable hue per cluster id (content-hash): FNV-1a + golden-ratio spread so
 *  chronological ids like `chat_m...` scatter cleanly across the full wheel. */
export function clusterHue(id: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < id.length; i++) {
		h ^= id.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return Math.floor((((h * 0.6180339887498949) % 1) + 1) % 1 * 360);
}
