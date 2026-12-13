import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DEFAULT_SESSION_PATH, loadCasesFromSession, type HydratedCausalCase } from "../bench/causal-deduction-probe.ts";
import { archivedRecall, auditCases, buildRecallPrompt, RECALL_CASES, scheduleTrials, scoreRecall, toolLoop, type LoopResult, type RecallCase } from "../bench/causal-recall-probe.ts";
import { handleFor } from "../src/placeholder.ts";

// Synthetic data tests harness mechanics only; it is never used as benchmark evidence.
const source = (entryId = "unit-source"): HydratedCausalCase => ({
	id: "unit", entryId, nextEntryId: "unit-next", handle: handleFor(entryId), tool: "bash", args: { command: "test fixture" }, shortArgs: "test fixture",
	rawOutput: "event old B=11\nevent new B=29\n" + "Error: fixture\n".repeat(6) + "filler\n".repeat(180), isError: false, thinking: "", prose: "",
	recoverability: "nonrereadable", expectedRecoverability: "nonrereadable", autoDeduction: "Old event B=11", description: "unit fixture", query: "", requiredFacts: [], forbiddenHallucinations: [],
});
const s = source();
const c: RecallCase = { id: "unit", group: "uncovered", entryIds: [s.entryId], query: "Give new B", facts: [
	{ key: "B", value: 29, entryId: s.entryId, line: 2, anchor: "event new B=29", visibility: "hidden" },
] };
const final = (answer: unknown) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: typeof answer === "string" ? answer : JSON.stringify(answer) }] });
const call = (args: unknown, id = "call1") => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "zip_recall", id, arguments: args }] });
const answer = { answers: { B: 29 }, evidence: { B: { handle: s.handle, quote: "event new B=29" } } };
const runtime = (responses: unknown[], inspect?: (context: any, index: number) => void) => {
	let i = 0;
	return { streamSimple: (_: unknown, context: any) => ({ result: async () => { inspect?.(context, i); return responses[i++]; } }) };
};
const blankRun = (reply: unknown): LoopResult => ({ reply: JSON.stringify(reply), calls: [], responses: [], usage: [], ms: 0 });
const prompt = { system: "unit", user: "unit" };

// Local session is private; normal CI must not depend on a developer's home directory.
test.skipIf(!existsSync(DEFAULT_SESSION_PATH))("audited real cases have independent source facts and no hidden-answer leakage", () => {
	const sources = loadCasesFromSession();
	auditCases(RECALL_CASES, sources);
	const turns = sources.find((s) => s.entryId === "9df3b006")!;
	expect(turns.rawOutput).not.toMatch(/^21\s/m);
	const notices = sources.find((s) => s.entryId === "3550e6ce")!;
	expect(notices.rawOutput).not.toContain("2341");
	expect(notices.rawOutput).not.toContain("42873");
	expect(notices.autoDeduction).toContain("42,873");
	const ctrl = RECALL_CASES.find((c) => c.id === "static-control")!;
	const selected = sources.filter((s) => ctrl.entryIds.includes(s.entryId));
	expect(buildRecallPrompt(ctrl, selected, "A")).toEqual(buildRecallPrompt(ctrl, selected, "B"));
});

test("actual production recall preserves raw output, range, grep, and handles missing targets", async () => {
	const a = archivedRecall([s, source("different")]);
	const full = await a.execute("full", { handle: s.handle });
	expect(full.content[0].text).toContain(s.rawOutput);
	const partial = await a.execute("range", { handle: s.handle, range: "2-2" });
	expect(partial.content[0].text).toContain("event new B=29");
	expect(partial.content[0].text).not.toContain("event old B=11");
	const search = await a.execute("grep", { grep: "event new" });
	expect(search.content[0].text).toContain(s.handle);
	expect(search.content[0].text).toContain(source("different").handle);
	expect((await a.execute("bad", { handle: "not-a-handle" })).isError).toBe(true);
});

test("tool loop sends real tool result back; scores answer and evidence, not mention of recall", async () => {
	const rt = runtime([call({ handle: s.handle, range: "2-2" }), final(answer)], (context, index) => {
		expect(context.tools[0].name).toBe("zip_recall");
		if (index === 1) {
			expect(context.messages[1].role).toBe("assistant");
			expect(context.messages[2].toolCallId).toBe("call1");
			expect(context.messages[2].content[0].text).toContain("event new B=29");
		}
	});
	const run = await toolLoop(rt, {}, prompt, archivedRecall([s]));
	expect(run.error).toBeUndefined();
	expect(scoreRecall(c, [s], "B", run).success).toBe(true);
	expect(scoreRecall(c, [s], "B", run).recallCalls).toBe(1);
	const suggestion = await toolLoop(runtime([final("Please use zip_recall")]), {}, prompt, archivedRecall([s]));
	expect(suggestion.calls).toHaveLength(0);
	expect(scoreRecall(c, [s], "B", suggestion).success).toBe(false);
});

test("correct guessed value without retrieved evidence fails hidden-fact gate", () => {
	const score = scoreRecall(c, [s], "B", blankRun(answer));
	expect(score.exactAnswer).toBe(true);
	expect(score.success).toBe(false);
	expect(scoreRecall(c, [s], "raw", blankRun(answer)).success).toBe(true);
});

test("wrong event, irrelevant retrieval and fabricated quote cannot earn grounded credit", async () => {
	const run = await toolLoop(runtime([call({ handle: s.handle, range: "1-1" }), final(answer)]), {}, prompt, archivedRecall([s]));
	expect(scoreRecall(c, [s], "B", run).success).toBe(false);
	const wrong = { answers: { B: 11 }, evidence: { B: { handle: s.handle, quote: "event old B=11" } } };
	expect(scoreRecall(c, [s], "raw", blankRun(wrong)).exactAnswer).toBe(false);
	const invented = { answers: { B: 29 }, evidence: { B: { handle: s.handle, quote: "event new B=29 verified" } } };
	expect(scoreRecall(c, [s], "raw", blankRun(invented)).success).toBe(false);
});

test("a different handle with identical text is not evidence for the requested source", async () => {
	const decoy = source("decoy");
	const run = await toolLoop(runtime([call({ handle: decoy.handle }), final(answer)]), {}, prompt, archivedRecall([s, decoy]));
	expect(scoreRecall(c, [s, decoy], "B", run).success).toBe(false);
});

test("values cannot be swapped, negated, or replaced by a keyword", () => {
	const pair: RecallCase = { ...c, facts: [...c.facts, { ...c.facts[0], key: "old", value: 11, line: 1, anchor: "event old B=11" }] };
	for (const answers of [{ B: 11, old: 29 }, { B: "not 29", old: 11 }, { B: "event new", old: 11 }]) {
		expect(scoreRecall(pair, [s], "raw", blankRun({ answers })).exactAnswer).toBe(false);
	}
	expect(scoreRecall(c, [s], "raw", blankRun({ answers: { B: 29, extra: 123 } })).exactAnswer).toBe(false);
});

test("abstention requires archive inspection, not a narrow zero-match grep", async () => {
	const absent: RecallCase = { ...c, facts: [{ key: "missing", value: null, entryId: s.entryId, visibility: "absent" }] };
	const reply = { answers: { missing: null } };
	const partial = await toolLoop(runtime([call({ handle: s.handle, grep: "no such event" }), final(reply)]), {}, prompt, archivedRecall([s]));
	expect(scoreRecall(absent, [s], "B", partial).success).toBe(false);
	const full = await toolLoop(runtime([call({ handle: s.handle }), final(reply)]), {}, prompt, archivedRecall([s]));
	expect(scoreRecall(absent, [s], "B", full).success).toBe(true);
	const inventedAbsence = { ...full, reply: JSON.stringify({ ...reply, evidence: { missing: { handle: s.handle, quote: "This archive does not record the event." } } }) };
	expect(scoreRecall(absent, [s], "B", inventedAbsence).success).toBe(false);
});

test("empty, error, length and aborted completions do not count as factual successes", async () => {
	for (const reason of ["length", "error", "aborted"]) {
		const run = await toolLoop(runtime([{ ...final(answer), stopReason: reason }]), {}, prompt, archivedRecall([s]));
		expect(run.error).toBeDefined();
		expect(scoreRecall(c, [s], "raw", run).exactAnswer).toBe(false);
	}
	const empty = await toolLoop(runtime([final("")]), {}, prompt, archivedRecall([s]));
	expect(empty.error).toBe("No final answer");
});

test("bounded loop permits recovery from wrong handle but prevents endless repeated recall", async () => {
	const recovered = await toolLoop(runtime([call({ handle: "wrong" }), call({ handle: s.handle }, "call2"), final(answer)]), {}, prompt, archivedRecall([s]));
	expect(recovered.calls[0].isError).toBe(true);
	expect(scoreRecall(c, [s], "B", recovered).success).toBe(true);
	const endless = await toolLoop(runtime(Array.from({ length: 6 }, (_, i) => call({ handle: s.handle }, String(i)))), {}, prompt, archivedRecall([s]));
	expect(endless.error).toBe("Model step budget exceeded");
	expect(endless.calls).toHaveLength(6);
});

test("schedule contains each case/arm/repeat exactly once and rejects invalid repeats", () => {
	const p = buildRecallPrompt(c, [s], "B");
	expect(p.system).toContain('exactly these keys: ["B"]');
	expect(p.system).not.toContain("requestedKey");
	const queue = scheduleTrials(RECALL_CASES, 2);
	expect(queue).toHaveLength(60);
	expect(new Set(queue.map(({ c, arm, repeat }) => `${c.id}/${arm}/${repeat}`)).size).toBe(60);
	for (const arm of ["A", "B", "raw"]) expect(queue.filter((q) => q.arm === arm)).toHaveLength(20);
	expect(() => scheduleTrials(RECALL_CASES, 0)).toThrow();
});

test("total deadline terminates even when provider ignores AbortSignal", async () => {
	const rt = { streamSimple: () => ({ result: () => new Promise(() => {}) }) };
	const run = await toolLoop(rt, {}, prompt, archivedRecall([s]), 10);
	expect(run.error).toBe("Trial deadline exceeded");
	expect(run.ms).toBeLessThan(1000);
});
