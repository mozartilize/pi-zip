import { afterEach, expect, test } from "bun:test";
import { RequestNotes } from "../src/request-notes.ts";
import { complete } from "../src/summary.ts";
import { UNIT } from "../src/plan.ts";
import type { Any } from "../src/util.ts";

const original = process.env.PI_ZIP_SUMMARY_MODEL;
afterEach(() => {
	if (original === undefined) delete process.env.PI_ZIP_SUMMARY_MODEL;
	else process.env.PI_ZIP_SUMMARY_MODEL = original;
});
const session = { provider: "paid", id: "session", contextWindow: 1_000_000 };
const summary = { provider: "github-copilot", id: "gpt-6-luna", reasoning: true, contextWindow: 128_000 };
const reply = (text: string, input = 7, cost = 0.03) => ({ stopReason: "stop", content: [{ type: "text", text }], usage: { input, cost: { total: cost } } });

test("summary override selects the configured model and medium reasoning, without billing the session model", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	const calls: Any[] = [];
	const result = await complete({ model: session, modelRegistry: {
		getAvailable: () => [session, summary],
		complete: () => { throw new Error("session must not be called"); },
		streamSimple: (m: Any, c: Any, o: Any) => { calls.push([m, c.messages[0].content[0].text, o.reasoning, o.maxTokens]); return { result: async () => reply("summary output") }; },
	} }, "independent prompt", undefined, 123);
	expect(calls).toEqual([[summary, "independent prompt", "medium", 123]]);
	expect(result).toMatchObject({ ok: true, text: "summary output", costUsd: 0.03 });
});

test("failed override falls back to the session and retains both calls' usage", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	const calls: string[] = [];
	const result = await complete({ model: session, modelRegistry: {
		getAvailable: () => [session, summary],
		streamSimple: (m: Any) => { calls.push(m.id); return { result: async () => ({ stopReason: "error", errorMessage: "content policy refusal", usage: { input: 11, cost: { total: 0.02 } } }) }; },
		complete: async (m: Any) => { calls.push(m.id); return reply("fallback output"); },
	} }, "prompt");
	expect(calls).toEqual(["gpt-6-luna", "session"]);
	expect(result).toMatchObject({ ok: true, text: "fallback output", costUsd: 0.05, usage: { input: 18, cost: { total: 0.05 } } });
});

test("unavailable or undersized override uses the session directly; cancellation never falls back", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	for (const available of [[], [{ ...summary, contextWindow: 1 }]]) {
		const calls: string[] = [];
		await complete({ model: session, modelRegistry: {
			getAvailable: () => available,
			complete: async (m: Any) => { calls.push(m.id); return reply("session output"); },
		} }, "prompt");
		expect(calls).toEqual(["session"]);
	}
	const calls: string[] = [];
	const result = await complete({ model: session, modelRegistry: {
		getAvailable: () => [summary],
		streamSimple: (m: Any) => { calls.push(m.id); return { result: async () => ({ stopReason: "aborted" }) }; },
		complete: async (m: Any) => { calls.push(m.id); return reply("wrong fallback"); },
	} }, "prompt");
	expect(calls).toEqual(["gpt-6-luna"]);
	expect(result).toMatchObject({ ok: false, error: "narrative aborted" });
});

test("pending and late findings stay byte-identical across runs and rebuilt messages, and leave with their distinct anchors", () => {
	const errors: Any[] = [];
	const notes = new RequestNotes((e) => errors.push(e));
	const host = { inRun: true, reserve: () => 0, scaleOf: () => UNIT } as Any;
	const ctx = { model: { contextWindow: 1_000_000 } };
	let note: Any = { prompt: "request A", pending: "pending A", text: null };
	const memory = { current: () => note, injected: () => {}, reinjected: () => {}, cancelRetrieval: () => {} };
	const message = (role: string, timestamp: number, text: string, extra = {}) => ({ role, timestamp, content: [{ type: "text", text }], ...extra });
	const prompt = message("user", 101, "request A");
	expect(notes.withMemory([prompt], ctx, memory, host)?.map((m) => m.content[0].text)).toEqual(["request A", "pending A"]);
	const result = message("toolResult", 103, "tool output", { toolCallId: "c7" });
	const later = [prompt, message("assistant", 102, "working"), result];
	note = { ...note, text: "finding A" };
	const sent = notes.withMemory(later, ctx, memory, host)!;
	expect(sent.map((m) => m.content[0].text)).toEqual(["request A", "pending A", "working", "tool output", "finding A"]);
	host.inRun = false;
	expect(notes.withMemory(later, ctx, memory, host)).toBeNull();
	host.inRun = true;
	note = null;
	const next = [...structuredClone(later), message("user", 104, "request B")];
	expect(notes.withMemory(next, ctx, memory, host)?.slice(0, sent.length)).toEqual(sent);
	const folded = [{ ...structuredClone(result), content: [{ type: "text", text: "folded output" }] }, next[3]];
	expect(notes.withMemory(folded, ctx, null, host)?.map((m) => m.content[0].text)).toEqual(["folded output", "finding A", "request B"]);
	expect(notes.withMemory([next[3]], ctx, null, host)).toBeNull();
	expect(new RequestNotes(() => {}).withMemory(next, ctx, null, host)).toBeNull();
	expect(errors).toEqual([]);
});
