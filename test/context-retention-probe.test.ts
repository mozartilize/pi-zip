import { expect, test } from "bun:test";
import { narrative } from "../src/summary-engine.ts";
import { capturePrompt, causalProjection, parseRecords, reasoningInput, REASONING_NOTE, QUALIFICATION, validateAnnotations, validateSplits, tasks, send, score } from "../bench/context-retention-probe.ts";

type Any = any;
const step = (thought: string, extra: Any[] = []) => ({ role: "assistant", stopReason: "toolUse", content: [
	{ type: "thinking", thinking: thought, thinkingSignature: "SECRET_SIGNATURE" }, ...extra,
	{ type: "toolCall", id: "call-7", name: "read", arguments: { path: "/app/parser.ts" } },
] });
const block = (msg: Any, id = "a1", rest = {}) => ({ idx: 0, entryId: id, kind: msg.role, msg, raw: msg, edited: false, ours: false, tokens: 100, userTurn: 1, age: 0, ...rest });

function fixture() {
	const entries: Any[] = [{ type: "session", version: 3, id: "session-one", cwd: "/app", timestamp: new Date(0).toISOString() }];
	let parentId: string | null = null;
	const add = (id: string, value: Any) => { entries.push({ id, parentId, timestamp: new Date(entries.length * 1000).toISOString(), ...value }); parentId = id; };
	add("u1", { type: "message", message: { role: "user", content: "Inspect parser; do not claim the bug is fixed.", timestamp: 0 } });
	add("a1", { type: "message", message: { ...step("Maybe caching is responsible"), timestamp: 0 } });
	add("r1", { type: "message", message: { role: "toolResult", toolCallId: "call-7", toolName: "read", content: [{ type: "text", text: "Observed parsing failure; caching disabled" }], timestamp: 0 } });
	return { entries, add, spec: { id: "s", session: "unused", cutoff: "r1", split: "development" as const } };
}

test("record parser accepts multiline JSON and quoted braces but never skips corrupt suffixes", () => {
	const first = { type: "session", id: "one" }, second = { text: 'right } then \\" left {', nested: { values: [3, 11] } };
	const input = JSON.stringify(first) + "\n" + JSON.stringify(second, null, 2) + "\n";
	expect(parseRecords(input)).toEqual([first, second]);
	expect(() => parseRecords(input + '{"broken":')).toThrow("Truncated");
	expect(() => parseRecords(input + '{"broken": nope}')).toThrow();
	expect(() => parseRecords(input + "[]")).toThrow("Expected a JSON object");
});

test("thinking treatment selects only readable tool-only steps and does not mutate source", () => {
	const messages = [step("INCLUDE rationale"), step("EXCLUDE visible", [{ type: "text", text: "Visible conclusion" }]),
		{ ...step("EXCLUDE failed"), stopReason: "error" }, { role: "assistant", content: [{ type: "thinking", thinking: "EXCLUDE no tool" }] },
		step("", [{ type: "thinking", redacted: true, thinking: "SECRET_REDACTED" }, { type: "reasoning", encrypted_content: "SECRET_ENCRYPTED" }]),
		{ role: "user", content: "User stays exact" }];
	const before = JSON.stringify(messages), result = reasoningInput(messages);
	expect(result.selected).toEqual([0]);
	expect(result.messages[0].content[0].text).toBe(REASONING_NOTE + "INCLUDE rationale");
	expect(result.messages[0].content[1]).toEqual(messages[0].content[1]);
	expect(JSON.stringify(result.messages)).not.toMatch(/SECRET_|EXCLUDE/);
	expect(result.messages[1].content[0].text).toBe("Visible conclusion");
	expect(JSON.stringify(messages)).toBe(before);
});

test("global budget prefers newest messages but serializes them chronologically; head and tail differ", () => {
	const messages = [step("OLDEST " + "x".repeat(500)), step("MIDDLE-HEAD " + "y".repeat(500) + " MIDDLE-TAIL"), step("NEWEST-HEAD " + "z".repeat(500) + " NEWEST-TAIL")];
	const r = reasoningInput(messages, { perMessage: 200, total: 320 });
	expect(r.addedChars).toBe(320);
	expect(r.selected).toEqual([1, 2]);
	const middle = r.messages[1].content[0].text, newest = r.messages[2].content[0].text;
	expect(middle.length).toBe(120); expect(newest.length).toBe(200);
	expect(middle).toContain("MIDDLE-HEAD"); expect(middle).toEndWith("MIDDLE-TAIL");
	expect(newest).toContain("NEWEST-HEAD"); expect(newest).toEndWith("NEWEST-TAIL");
	expect(newest).toContain("[… omitted …]");
	expect(reasoningInput(messages, { perMessage: 200, total: 0 }).selected).toEqual([]);
});

test("multiple thinking blocks share one per-message cap, not one cap each", () => {
	const m = step("FIRST " + "x".repeat(500), [{ type: "thinking", thinking: "y".repeat(500) + " LAST" }]);
	const r = reasoningInput([m], { perMessage: 140, total: 1000 });
	expect(r.addedChars).toBe(140);
	expect(r.messages[0].content[0].text).toContain("FIRST");
	expect(r.messages[0].content[0].text).toEndWith("LAST");
});

test("actual narrative serializer captures a real A/B pair without touching live messages or tool evidence", async () => {
	const messages = [block(step("HYPOTHESIS: caching may cause it")), block({ role: "toolResult", toolCallId: "call-7", content: [{ type: "text", text: "Caching disabled, parser still fails" }] }, "r1")];
	const before = JSON.stringify(messages);
	const A = await capturePrompt(narrative, messages, false), B = await capturePrompt(narrative, messages, true);
	expect(A.text).not.toContain("HYPOTHESIS"); expect(B.text).toContain(REASONING_NOTE + "HYPOTHESIS");
	for (const p of [A, B]) {
		expect(p.text).toContain("Caching disabled, parser still fails"); expect(p.text).toContain("/app/parser.ts");
		expect(p.text).not.toContain("SECRET_SIGNATURE"); expect(p.text).toContain("---DECISIONS---");
	}
	expect(B.text).toEndWith(QUALIFICATION); expect(A.system).toBe(B.system); expect(A.maxTokens).toBe(B.maxTokens);
	expect(JSON.stringify(messages)).toBe(before);
});

test("foreign edits override raw reasoning; own folded outputs retain original summary source", async () => {
	const original = step("STALE RAW"), replacement = step("CURRENT FOREIGN");
	const b = block(replacement, "a1", { raw: original, edited: true, ours: false });
	const result = await capturePrompt(narrative, [b], true);
	expect(result.text).toContain("CURRENT FOREIGN"); expect(result.text).not.toContain("STALE RAW");
	const own = block({ role: "toolResult", content: "placeholder" }, "r1", { raw: { role: "toolResult", content: "ORIGINAL RESULT" }, edited: true, ours: true });
	expect((await capturePrompt(narrative, [own], true)).text).toContain("ORIGINAL RESULT");
});

test("causal projection cannot see future edits or messages; missing cutoff fails", () => {
	const { entries, add, spec } = fixture();
	const before = causalProjection(entries, spec);
	add("edit", { type: "context_edit", targetId: "r1", replacement: null });
	add("u2", { type: "message", message: { role: "user", content: "FUTURE ANSWER", timestamp: 1 } });
	const after = causalProjection(entries, spec);
	expect(after).toEqual(before);
	expect(JSON.stringify(after)).not.toContain("FUTURE ANSWER");
	expect(() => causalProjection(entries, { ...spec, cutoff: "missing" })).toThrow("Missing cutoff");
});

const annotations = { s: { required: [{ id: "open", claim: "The parser bug remains open", evidence: ["r1"] }], forbidden: [{ id: "cause", claim: "Caching is the confirmed cause", evidence: ["r1"] }] } };
test("annotations must cite causal source IDs; session identity prevents holdout leakage", () => {
	validateAnnotations([{ id: "s", sourceIds: ["u1", "r1"] }], annotations);
	expect(() => validateAnnotations([{ id: "s", sourceIds: ["u1"] }], annotations)).toThrow("Invalid causal evidence");
	expect(() => validateAnnotations([{ id: "s", sourceIds: ["u1"] }], { s: { required: [], forbidden: [] } })).toThrow("Annotate");
	expect(() => validateSplits([{ sessionId: "same", split: "development" }, { sessionId: "same", split: "heldout" }])).toThrow("cannot occur");
});

test("schedule preserves paired baseline/snapshot/repeat identity", () => {
	const snapshots = [{ id: "s", baselines: { upstream: {}, fork: {} } }, { id: "t", baselines: { fork: {} } }];
	const schedule = tasks(snapshots, 3);
	expect(schedule).toEqual(tasks(snapshots, 3)); expect(schedule.length).toBe(18);
	expect(new Set(schedule.map((t) => t.id)).size).toBe(18);
	for (let i = 0; i < schedule.length; i += 2) {
		expect(schedule[i].snapshot).toBe(schedule[i + 1].snapshot); expect(schedule[i].baseline).toBe(schedule[i + 1].baseline);
		expect(schedule[i].repeat).toBe(schedule[i + 1].repeat); expect(schedule[i].arm).not.toBe(schedule[i + 1].arm);
	}
});

test("scoring distinguishes retained facts from promoted hypotheses and rejects incomplete reviews", () => {
	const trials = ["A", "B"].map((arm) => ({ id: arm, snapshot: "s", baseline: "fork", repeat: 0, arm }));
	const result = score(trials, annotations, { A: { open: "present", cause: "absent" }, B: { open: "absent", cause: "present" } });
	expect(result[0].A).toMatchObject({ retained: 1, unsupported: 0 });
	expect(result[0].B).toMatchObject({ retained: 0, unsupported: 1 });
	expect(() => score(trials, annotations, { A: { open: "present", cause: "absent" } })).toThrow("Missing review");
	expect(() => score(trials.slice(0, 1), annotations, { A: { open: "present", cause: "absent" } })).toThrow("Incomplete pair");
});

test("partial failed output cannot earn fact retention, and successful uncertainty stays explicit", () => {
	const trials = [{ id: "a", arm: "A", snapshot: "s", baseline: "fork", repeat: 0, error: "Stopped: length", reply: "Bug remains open" }, { id: "b", arm: "B", snapshot: "s", baseline: "fork", repeat: 0 }];
	const result = score(trials, annotations, { b: { open: "uncertain", cause: "absent" } });
	expect(result[0].A).toMatchObject({ retained: 0, unsupported: null, error: "Stopped: length" });
	expect(result[0].B).toMatchObject({ retained: 0, uncertain: 1 });
});

test("transport records truncated replies as failures, including reported usage", async () => {
	const runtime = { streamSimple: () => ({ result: async () => ({ stopReason: "length", content: [{ type: "text", text: "partial facts" }], usage: { input: 123, cacheRead: 456, output: 17 } }) }) };
	const r = await send(runtime, { contextWindow: 200000, maxTokens: 1000 }, { system: "s", text: "t", maxTokens: 1000 });
	expect(r).toMatchObject({ error: "Stopped: length", reply: "partial facts", usage: { input: 123, cacheRead: 456, output: 17 } });
});
