import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildPrompt, extractNote, factTokens, mineAll, mineSession, MIN_CASES, NOTE_BUDGET, NOTE_LABEL, runBenchmark, scheduleTrials, scoreTrial, sessionFiles, SESSION_ROOT,
	type Case,
} from "../bench/continuation-probe.ts";
import { archivedRecall, type LoopResult } from "../bench/causal-recall-probe.ts";
import { handleFor } from "../src/placeholder.ts";

// Synthetic sessions here exercise the miner and scorer only; they are never benchmark evidence.

test("fact tokens normalize separators and decimal commas, and drop years and plain words", () => {
	expect([...factTokens("moved 186,540 then 186.540 then 186540")]).toEqual(["186540"]);
	expect(factTokens("accuracy 53,7% vs 53.7 %").has("53.7%")).toBe(true);
	expect(factTokens("in 2026 at line 42").size).toBe(0);
	expect(factTokens("commit 92f508b and word deadbeef").has("92f508b")).toBe(true);
	expect(factTokens("word deadbeef").size).toBe(0);
	expect(factTokens("p50 7,752/9,688 ms")).toEqual(new Set(["7752", "9688"]));
});

test("note extraction keeps whole sentences within budget and in original order", () => {
	const text = "Tao đã đọc file và thấy nó dài.\nMeasured 194,904 tokens before the fold and 186,540 after it, so 8,364 were saved.\nThe second run saved 16,344 tokens out of 164,738 in total context.";
	const note = extractNote(text)!;
	expect(note.length).toBeLessThanOrEqual(NOTE_BUDGET);
	expect(note.indexOf("194,904")).toBeLessThan(note.indexOf("16,344"));
	expect(extractNote("short.")).toBeNull();
});

// ---- a synthetic recorded session ----
let n = 0;
const id = () => `e${++n}`;
function session(opts: { tokenInKeptUser?: boolean; deductionKept?: boolean; recallArgs?: (h: string) => object } = {}) {
	n = 0;
	const rows: object[] = [];
	let parent: string | null = null;
	const push = (row: object) => { const rid = id(); rows.push({ ...row, id: rid, parentId: parent }); parent = rid; return rid; };
	const msg = (message: object) => push({ type: "message", message });
	msg({ role: "user", content: "measure the fold" });
	msg({ role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "bun bench/x.ts" } }] });
	const raw = "header\nrun total 186,540 tokens\nother 4,000 rows\n" + "filler line\n".repeat(120);
	const out = msg({ role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: raw }] });
	const deductionText = "The fold left 186,540 tokens of context, which is why compaction barely helped this time around.";
	const keptStart = opts.deductionKept ? msg({ role: "assistant", content: [{ type: "thinking", thinking: deductionText }, { type: "text", text: "ok" }] }) : null;
	if (!opts.deductionKept) msg({ role: "assistant", content: [{ type: "thinking", thinking: deductionText }, { type: "text", text: "ok" }] });
	const user2 = msg({ role: "user", content: opts.tokenInKeptUser ? "continue, it was 186,540 right?" : "continue" });
	push({ type: "compaction", summary: "[summary] measured a fold earlier", firstKeptEntryId: keptStart ?? user2 });
	push({ type: "context_edit", targetId: out, replacement: { content: [{ type: "text", text: `[folded by pi-zip · bash · handle ${handleFor(out)}]\n1: header` }] } });
	const h = handleFor(out);
	msg({ role: "assistant", content: [{ type: "text", text: "Recalling the run." }, { type: "toolCall", id: "tc2", name: "zip_recall", arguments: opts.recallArgs?.(h) ?? { handle: h } }] });
	msg({ role: "toolResult", toolCallId: "tc2", toolName: "zip_recall", content: [{ type: "text", text: raw }], details: { sections: [{ handle: h }] } });
	msg({ role: "assistant", content: [{ type: "text", text: "The run left 186540 tokens; that is about 4.3% less." }] });
	const dir = mkdtempSync(join(tmpdir(), "pi-zip-cont-"));
	const file = join(dir, "2026-01-01T00-00-00-000Z_00000000-0000-0000-0000-000000000001.jsonl");
	writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
	return { file, handle: h, out, raw };
}

test("a recall whose follow-up uses a hidden source fact becomes one case with that fact as gold", () => {
	const s = session();
	const cases = mineSession(s.file);
	expect(cases.length).toBe(1);
	const c = cases[0];
	expect(c.gold).toEqual(["186540"]); // 4.3% is not in the source, so it is not gold
	expect(c.recalled).toEqual([s.handle]);
	expect(c.turn).toBe(2);
	expect(c.request).toBe("continue");
	expect(c.lead).toContain("Recalling the run.");
	const o = c.archive.find((x) => x.handle === s.handle)!;
	expect(o).toMatchObject({ entryId: s.out, tool: "bash", args: { command: "bun bench/x.ts" } });
	expect(c.notes[0]).toMatchObject({ handle: s.handle, compacted: true });
});

test("the archive answers zip_recall by the handle the prompt shows (regression: handle used as entry id)", async () => {
	const c = mineSession(session().file)[0];
	const archive = archivedRecall(c.archive.map((o) => ({ entryId: o.entryId, tool: o.tool, args: o.args, rawOutput: o.raw })) as never);
	const res = await archive.execute("t", { handle: c.recalled[0] });
	expect(res.isError).toBeFalsy();
	expect(res.content[0].text).toContain("186,540");
});

test("a fact already visible in the kept context is not gold", () => {
	expect(mineSession(session({ tokenInKeptUser: true }).file)).toEqual([]);
	// The deduction stayed in the kept window: the model could read it, so the fact was not hidden.
	expect(mineSession(session({ deductionKept: true }).file)).toEqual([]);
	// A fact the model typed into its own recall arguments was known before the recall.
	expect(mineSession(session({ recallArgs: (h) => ({ handle: h, grep: "186,540" }) }).file)).toEqual([]);
});

test("arm A never shows gold; B adds one bounded note per recalled output; C adds the whole deduction", () => {
	const c = mineSession(session().file)[0];
	const [a, b, cc] = (["A", "B", "C"] as const).map((arm) => buildPrompt(c, arm));
	for (const g of c.gold) expect(factTokens(a.user).has(g)).toBe(false);
	expect(a.notes).toEqual([]);
	expect(b.notes.length).toBe(c.recalled.length);
	expect(b.user.split(NOTE_LABEL).length - 1).toBe(c.recalled.length);
	expect(factTokens(b.user).has("186540")).toBe(true);
	expect(cc.notes[0].length).toBeGreaterThanOrEqual(b.notes[0].length);
	expect(a.user).toContain("User request: continue");
});

const run = (reply: string, opts: { error?: string; returned?: string } = {}): LoopResult => ({
	reply, ms: 5, responses: [], usage: [], error: opts.error,
	calls: opts.returned === undefined ? [] : [{ name: "zip_recall", args: {}, text: opts.returned, isError: false, sections: [] }],
});

test("scoring matches gold across formats, flags unsupported numbers, and fails on operational errors", () => {
	const c = { gold: ["186540", "53.7%"] } as Case;
	const prompt = { system: "", user: "context mentions 4,000 rows" };
	const good = scoreTrial(c, "A", prompt, run("It was 186.540 tokens at 53,7%; 4,000 rows.", { returned: "186,540 and 53.7%" }));
	expect(good).toMatchObject({ coverage: 1, unsupported: [], success: true, recallCalls: 1, goldReturnedByRecall: 2 });
	const guessed = scoreTrial(c, "A", prompt, run("It was 186,540 tokens and 99,999 rows."));
	expect(guessed.coverage).toBe(0.5);
	// A gold value typed with no recall and no prompt support is a guess: found, but also unsupported.
	expect(guessed.unsupported.sort()).toEqual(["186540", "99999"]);
	expect(guessed.success).toBe(false);
	const failed = scoreTrial(c, "B", prompt, run("186,540 at 53.7%", { error: "Trial deadline exceeded" }));
	expect(failed.success).toBe(false);
	expect(failed.error).toBe("Trial deadline exceeded");
});

test("schedule covers every case × arm × repeat once and is reproducible from its seed", () => {
	const q1 = scheduleTrials(["x", "y"], 3, 42).map((t) => `${t.c}/${t.arm}/${t.repeat}`);
	const q2 = scheduleTrials(["x", "y"], 3, 42).map((t) => `${t.c}/${t.arm}/${t.repeat}`);
	expect(q1).toEqual(q2);
	expect(new Set(q1).size).toBe(18);
	expect(q1).not.toEqual([...q1].sort());
	expect(() => scheduleTrials(["x"], 0, 1)).toThrow();
});

test("the runner refuses to report fewer than MIN_CASES cases unless marked as a pilot", async () => {
	const { file } = session();
	await expect(runBenchmark("none/none", { repeats: 1, split: "all", pilot: false, workers: 1, outDir: mkdtempSync(join(tmpdir(), "pi-zip-cont-out-")), files: [file] }))
		.rejects.toThrow(new RegExp(`< ${MIN_CASES}`));
});

const haveSessions = existsSync(SESSION_ROOT);
test.skipIf(!haveSessions)("mined real cases: gold is hidden from arm A, present in a recalled original, and recallable by handle", async () => {
	const cases = mineAll(sessionFiles());
	expect(cases.length).toBeGreaterThan(0);
	expect(new Set(cases.map((c) => c.requestId)).size).toBe(cases.length);
	for (const c of cases) {
		const a = buildPrompt(c, "A");
		for (const g of c.gold) expect(factTokens(a.user).has(g)).toBe(false);
		const raws = c.recalled.map((h) => c.archive.find((o) => o.handle === h)!.raw).join("\n");
		for (const g of c.gold) expect(factTokens(raws).has(g)).toBe(true);
		const archive = archivedRecall(c.archive.map((o) => ({ entryId: o.entryId, tool: o.tool, args: o.args, rawOutput: o.raw })) as never);
		const res = await archive.execute("t", { handle: c.recalled[0] });
		expect(res.isError).toBeFalsy();
	}
}, 60_000);
