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

test("a failed override is never replaced by the session model; its charge and writer are kept", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	const calls: string[] = [];
	const result = await complete({ model: session, modelRegistry: {
		getAvailable: () => [session, summary],
		streamSimple: (m: Any) => { calls.push(m.id); return { result: async () => ({ stopReason: "error", errorMessage: "content policy refusal", usage: { input: 11, cost: { total: 0.02 } } }) }; },
		complete: async (m: Any) => { calls.push(m.id); return reply("fallback output"); },
	} }, "prompt");
	expect(calls).toEqual(["gpt-6-luna"]);
	expect(result).toMatchObject({ ok: false, text: null, error: "content policy refusal", writer: "github-copilot/gpt-6-luna", costUsd: 0.02, usage: { input: 11 } });
});

test("an unavailable or undersized override makes no call at all; cancellation never falls back", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	for (const [available, why] of [[[], /not available/], [[{ ...summary, contextWindow: 1 }], /does not fit/]] as const) {
		const calls: string[] = [];
		const r = await complete({ model: session, modelRegistry: {
			getAvailable: () => available,
			streamSimple: (m: Any) => { calls.push(m.id); return { result: async () => reply("override output") }; },
			complete: async (m: Any) => { calls.push(m.id); return reply("session output"); },
		} }, "prompt");
		expect(calls).toEqual([]);
		expect(r).toMatchObject({ ok: false, writer: "github-copilot/gpt-6-luna" });
		expect(r.error).toMatch(why);
	}
	const calls: string[] = [];
	const result = await complete({ model: session, modelRegistry: {
		getAvailable: () => [summary],
		streamSimple: (m: Any) => { calls.push(m.id); return { result: async () => ({ stopReason: "aborted" }) }; },
		complete: async (m: Any) => { calls.push(m.id); return reply("wrong fallback"); },
	} }, "prompt");
	expect(calls).toEqual(["gpt-6-luna"]);
	expect(result).toMatchObject({ ok: false, error: "narrative aborted" });
	expect(result.partial).toBeUndefined();
	expect(result.stopped).toBeUndefined();
});

test("a reply cut at the output cap keeps its visible text and the token counts, without a retry", async () => {
	process.env.PI_ZIP_SUMMARY_MODEL = "github-copilot/gpt-6-luna:medium";
	let n = 0;
	const r = await complete({ model: session, modelRegistry: {
		getAvailable: () => [summary],
		streamSimple: () => {
			n++;
			return { result: async () => ({ stopReason: "length", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "---OPEN---\nADD i1: half" }], usage: { output: 16000, reasoning: 9900, cost: { total: 0.1 } } }) };
		},
	} }, "prompt");
	expect(n).toBe(1);
	expect(r).toMatchObject({ ok: false, error: "narrative hit the token cap", partial: "---OPEN---\nADD i1: half", writer: "github-copilot/gpt-6-luna",
		stopped: { reason: "cap", model: "github-copilot/gpt-6-luna", level: "medium", cap: 16000, outputTokens: 16000, reasoningTokens: 9900 } });
});

test("a reply stopped by the time limit keeps its visible text; a cancellation by the caller does not", async () => {
	delete process.env.PI_ZIP_SUMMARY_MODEL;
	process.env.PI_ZIP_NARRATIVE_TIMEOUT_MS = "20";
	try {
		const waiting = (signal: AbortSignal) => new Promise((done) => signal.addEventListener("abort", () => done({ stopReason: "aborted", content: [{ type: "text", text: "---OPEN---\n(none)\n" }] })));
		const r = await complete({ model: session, modelRegistry: { complete: (_m: Any, _c: Any, o: Any) => waiting(o.signal) } }, "prompt");
		expect(r).toMatchObject({ ok: false, error: "narrative timed out", partial: "---OPEN---\n(none)\n", stopped: { reason: "timeout", model: "paid/session" } });
		expect(r.writer).toBeUndefined();
		process.env.PI_ZIP_NARRATIVE_TIMEOUT_MS = "60000";
		const own = new AbortController();
		setTimeout(() => own.abort(), 10);
		const c = await complete({ model: session, modelRegistry: { complete: (_m: Any, _c: Any, o: Any) => waiting(o.signal) } }, "prompt", own.signal);
		expect(c).toMatchObject({ ok: false, error: "narrative aborted" });
		expect(c.partial).toBeUndefined();
	} finally {
		delete process.env.PI_ZIP_NARRATIVE_TIMEOUT_MS;
	}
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

test("withMemory injects notes even when another extension decorates the prompt in the context hook", () => {
	const errors: Any[] = [];
	const ctx = { model: { contextWindow: 1_000_000 } };
	const msg = (role: string, timestamp: number, content: Any) => ({ role, timestamp, content: typeof content === "string" ? [{ type: "text", text: content }] : content });
	// 1. Persisted branch resolves the newer repeated prompt by msgKey even when an extension prepends text to it.
	// An earlier turn with the exact same prompt already has a final note, so falling back to the earlier exact match would suppress the new note.
	const notes1 = new RequestNotes((e) => errors.push(e));
	let injected = 0;
	const branch = [
		{ type: "message", message: msg("user", 100, "Review more data first") },
		{ type: "message", message: msg("assistant", 101, "old answer") },
		{ type: "message", message: msg("user", 200, "Review more data first") },
		{ type: "message", message: msg("assistant", 201, "working") },
	];
	const host1 = { inRun: true, reserve: () => 0, scaleOf: () => UNIT, branch: () => branch } as Any;
	const mem0 = { current: () => ({ prompt: "Review more data first", text: "old finding", found: true }), injected: () => {}, reinjected: () => {}, cancelRetrieval: () => {} };
	expect(notes1.withMemory([msg("user", 100, "Review more data first"), msg("assistant", 101, "old answer")], ctx, mem0, { ...host1, branch: () => branch.slice(0, 2) })).not.toBeNull();
	const mem1 = { current: () => ({ prompt: "Review more data first", text: "finding 1", found: true }), injected: () => { injected++; }, reinjected: () => {}, cancelRetrieval: () => {} };
	const wire1 = [
		msg("user", 100, "Review more data first"),
		msg("assistant", 101, "old answer"),
		msg("user", 200, "Router: prepended\nReview more data first"), // prepended: neither === nor startsWith matches
		msg("assistant", 201, "working"),
	];
	const out1 = notes1.withMemory(wire1, ctx, mem1, host1)!;
	expect(out1.map((m) => m.content[0].text)).toEqual([
		"Review more data first", "old answer", "old finding", "Router: prepended\nReview more data first", "working", "finding 1",
	]);
	expect(out1.at(-1)?.timestamp).toBe(200);
	expect(injected).toBe(1);
	// A later call keeps both notes anchored once and does not duplicate the new one.
	expect(notes1.withMemory(wire1, ctx, mem1, host1)?.map((m) => m.content[0].text)).toEqual(out1.map((m) => m.content[0].text));
	expect(injected).toBe(1);

	// 2. Without a persisted branch, a prompt with an appended extension text block still matches via fallback.
	const notes2 = new RequestNotes((e) => errors.push(e));
	const host2 = { inRun: true, reserve: () => 0, scaleOf: () => UNIT } as Any;
	const mem2 = { current: () => ({ prompt: "Review more data first", text: "finding 2", found: true }), injected: () => {}, reinjected: () => {}, cancelRetrieval: () => {} };
	const wire2 = [
		msg("user", 300, [{ type: "text", text: "Review more data first" }, { type: "text", text: "Router: The router tools are off." }]),
		msg("assistant", 301, "working"),
	];
	const out2 = notes2.withMemory(wire2, ctx, mem2, host2)!;
	expect(out2.at(-1)?.content[0]?.text).toBe("finding 2");

	// 3. A later message that merely starts with a short prompt's words is not the prompt.
	const notes3 = new RequestNotes((e) => errors.push(e));
	const mem3 = { current: () => ({ prompt: "ok", text: "finding 3", found: true }), injected: () => {}, reinjected: () => {}, cancelRetrieval: () => {} };
	const wire3 = [
		msg("user", 400, [{ type: "text", text: "ok" }, { type: "text", text: "Router: The router tools are off." }]),
		msg("assistant", 401, "working"),
		msg("user", 402, "ok, also check the logs"),
	];
	const out3 = notes3.withMemory(wire3, ctx, mem3, host2)!;
	expect(out3.map((m) => m.content.at(-1).text)).toEqual(["Router: The router tools are off.", "working", "ok, also check the logs", "finding 3"]);
	expect(out3.at(-1)?.timestamp).toBe(400);
	expect(errors).toEqual([]);
});
