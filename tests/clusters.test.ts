/**
 * Cluster presentation-rule tests. Wave 7 killed the semantic detection
 * AND the LLM label matcher (birth-session clusters, session-name labels —
 * core/session-clusters.ts has its own suite); what remains pinned here
 * is the render threshold and the hull-color spread the UI leans on.
 */
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { MIN_CLUSTER_SIZE } from "../src/core/clusters.ts";
import { clusterHue } from "../components/cluster-geometry.ts";

describe("MIN_CLUSTER_SIZE", () => {
	test("is 3 (the render threshold — below this, no hull)", () => {
		assert.equal(MIN_CLUSTER_SIZE, 3);
	});
});

describe("clusterHue", () => {
	test("is stable per id and spreads", () => {
		// Same id → same hue, always; different ids → usually different hues.
		assert.equal(clusterHue("cluster-a"), clusterHue("cluster-a"));
		const hues = new Set<number>();
		for (let i = 0; i < 40; i++) hues.add(clusterHue(`cluster-${i}`));
		assert.ok(hues.size > 20, `expected spread, got ${hues.size} distinct hues for 40 ids`);
		for (const h of hues) assert.ok(h >= 0 && h < 360);
	});

	test("spreads realistic sequential chat ids across hues instead of clumping", () => {
		const ids = [
			"chat_mvsuap1d_422b0ee6",
			"chat_mvszbbot_1b7b20bc",
			"chat_mvswwc69_7599c415",
			"chat_mvvvv0q9_066c121e",
			"chat_mw3o9mx9_65586e6a",
			"chat_mw4vodh1_91ed9acd",
			"chat_mwvnwduw_d19a04f7",
			"chat_mwygvl2e_5a7b3669",
			"chat_mx3dnqgd_1925e57f",
		];
		const distinctBuckets = new Set(ids.map((id) => Math.floor(clusterHue(id) / 30)));
		assert.ok(distinctBuckets.size >= 5, `expected diverse 30deg hue buckets, got ${distinctBuckets.size}`);
	});
});