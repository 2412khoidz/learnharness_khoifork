import { randomUUID } from "node:crypto";
import { normalizeContext } from "@earendil-works/pi-ai";
import { piEngineForSpec } from "../agent/models.ts";
import { ORAL_EXAM_DEFAULT_EXAMINER, type EffectiveModelSpec } from "../core/index.ts";
import { providerKeyPresent } from "./keys.ts";
import { isProviderPaused, modelCatalog } from "./model-catalog.ts";

export function oralExaminerModel(value: unknown): EffectiveModelSpec | undefined {
	if (value === undefined) return ORAL_EXAM_DEFAULT_EXAMINER;
	if (!value || typeof value !== "object") return;
	const { provider, id, thinkingLevel } = value as EffectiveModelSpec;
	if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) return;
	if (thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinkingLevel)) return;
	return { provider, id, thinkingLevel };
}

export function usesDefaultGemini(model: EffectiveModelSpec) {
	return model.provider === ORAL_EXAM_DEFAULT_EXAMINER.provider && model.id === ORAL_EXAM_DEFAULT_EXAMINER.id && !model.thinkingLevel;
}

export async function inferOralExaminer(model: EffectiveModelSpec, instructions: string, input: string, signal: AbortSignal) {
	if (isProviderPaused(model.provider) || !providerKeyPresent(model.provider)) return;
	if (!modelCatalog().models.some(entry => entry.provider === model.provider && entry.id === model.id && entry.input.includes("text"))) return;
	const engine = piEngineForSpec(model, false);
	const context = normalizeContext({
		systemPrompt: instructions,
		messages: [{ role: "user", content: input, timestamp: Date.now() }],
	});
	const result = await engine.streamFn(engine.model, context, {
		sessionId: randomUUID(),
		signal: AbortSignal.any([signal, AbortSignal.timeout(55_000)]),
	}).result();
	if (result.stopReason === "error" || result.stopReason === "aborted") return;
	return result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("").trim();
}
