import { expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BRIEF_MARK, reconstruct, schedule, score, variant, visibleSource, type Base, type Trial } from "../bench/judge-summary-probe.ts";
import { buildBlocks } from "../src/plan.ts";
import { parseFacts } from "../src/judge.ts";

const a = "aaaaaaaaaa", b = "bbbbbbbbbb";
const base: Base = {
	protocol: "facts-v1", system: "fixed", text: "Task: fixed\nCatalogue: original\nRecent work: no reference",
	known: [a, b], evidence: [{ id: "E1", role: "user", handles: [], locators: [] }],
	meta: [[a, { folded: true, locator: "/app/a.ts" }], [b, { folded: false, locator: null }]],
};
const trial = (arm: "A" | "B", reply: string): Trial => ({
	...variant(base, "Current objective: investigate", arm), snapshot: "s1", repeat: 0, arm,
	model: "test/model", reply, expected: { [a]: ["hot"], [b]: ["cold"] },
});

function fixture() {
	const entries: any[] = [{ type: "session", version: 3, id: "fixture", cwd: "/app", timestamp: new Date(0).toISOString() }];
	let parentId: string | null = null;
	const add = (value: any) => {
		const id = entries.length.toString(16).padStart(8, "0");
		entries.push({ id, parentId, timestamp: new Date(entries.length * 1000).toISOString(), ...value }); parentId = id; return id;
	};
	const user = (text: string) => add({ type: "message", message: { role: "user", content: text, timestamp: 0 } });
	user("Investigate prior task");
	for (let i = 0; i < 9; i++) {
		add({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `inspect item-${i}` } }], timestamp: 0 } });
		add({ type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: `c${i}`, isError: false,
			content: [{ type: "text", text: Array.from({ length: 100 }, (_, n) => `Item ${i}, row ${n}: original diagnostic information for this output.`).join("\n") }], timestamp: 0 } });
	}
	for (let i = 0; i < 12; i++) add({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Progress ${i}` }], timestamp: 0 } });
	user("Task two");
	add({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Task two complete" }], timestamp: 0 } });
	const cutoff = user("Task three");
	return { entries, add, cutoff };
}

test("snapshot projection cannot see future user messages or later destructive context edits", async () => {
	const { entries, add, cutoff } = fixture();
	const before = await reconstruct(entries, cutoff, "s");
	const firstResult = entries.find((e) => e.message?.role === "toolResult");
	add({ type: "message", message: { role: "user", content: "FUTURE: discard all previous work", timestamp: 0 } });
	add({ type: "context_edit", targetId: firstResult.id, replacement: null });
	const after = await reconstruct(entries, cutoff, "s");
	expect(after).toEqual(before);
	expect(after.base.known).toHaveLength(9);
	expect(after.source).not.toContain("FUTURE");
});

test("summary source sees projected replacements, not folded originals, omitted messages or thinking", () => {
	const { entries, add } = fixture();
	const results = entries.filter((e) => e.message?.role === "toolResult");
	add({ type: "context_edit", targetId: results[0].id, replacement: { content: "FOLDED ONLY" } });
	add({ type: "context_edit", targetId: results[1].id, replacement: null });
	add({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "HIDDEN THOUGHT" }, { type: "text", text: "Visible plan" }], timestamp: 0 } });
	const sm = SessionManager.inMemory("/app", undefined, entries);
	const source = visibleSource(buildBlocks(sm.buildSessionProjection().entries));
	expect(source).toContain("FOLDED ONLY"); expect(source).toContain("Visible plan");
	expect(source).not.toContain("Item 0, row"); expect(source).not.toContain("Item 1, row"); expect(source).not.toContain("HIDDEN THOUGHT");
});

test("B only appends the brief; summary references never authorize lookup", () => {
	const brief = `Recall ${a} /app/a.ts`, frozen = JSON.stringify(base);
	const A = variant(base, brief, "A"), B = variant(base, brief, "B");
	expect(A.text).toBe(base.text);
	expect(B.text).toBe(base.text + BRIEF_MARK + JSON.stringify(brief));
	expect(B.evidence).toEqual(A.evidence); expect(B.meta).toEqual(A.meta); expect(B.known).toEqual(A.known);
	expect(JSON.stringify(base)).toBe(frozen);
	const parsed = parseFacts(`${a} N N Y\n${b} N Y N`, new Set(B.known), B.evidence, new Map(B.meta));
	expect(parsed.verdicts.get(a)).toBe("warm");
	expect(() => variant(base, "x".repeat(3201), "B")).toThrow();
});

test("seeded schedule has exactly 60 unique calls in balanced adjacent A/B pairs", () => {
	const ids = Array.from({ length: 10 }, (_, i) => `s${i}`), tasks = schedule(ids);
	expect(tasks).toEqual(schedule(ids)); expect(tasks).toHaveLength(60);
	expect(new Set(tasks.map((t) => `${t.snapshot}:${t.repeat}:${t.arm}`)).size).toBe(60);
	const firstArms = new Set<string>();
	for (let i = 0; i < tasks.length; i += 2) {
		expect(tasks[i].snapshot).toBe(tasks[i + 1].snapshot); expect(tasks[i].repeat).toBe(tasks[i + 1].repeat);
		expect(tasks[i].arm).not.toBe(tasks[i + 1].arm); firstArms.add(tasks[i].arm);
	}
	expect(firstArms.size).toBe(2);
});

test("paired scoring distinguishes a correction from new false-cold even with equal aggregate accuracy", () => {
	const A = trial("A", `${a} Y N N\n${b} Y N N`), B = trial("B", `${a} N Y N\n${b} N Y N`);
	const out = score([A, B]);
	expect(out.A.accuracy).toBe(0.5); expect(out.B.accuracy).toBe(0.5);
	expect(out).toMatchObject({ improved: 1, regressed: 1, newFalseCold: 1, removedFalseCold: 0 });
	expect(out.B.falseColdRate).toBe(0.5);
	expect(() => score([A])).toThrow("Incomplete pair");
	expect(() => score([A, A, B])).toThrow("Duplicate trial");
	expect(() => score([A, { ...B, evidence: [] }])).toThrow();
});

test("a timed-out but parseable partial reply cannot manufacture correct cold decisions", () => {
	const A = trial("A", `${a} Y N N\n${b} N Y N`);
	const B = { ...trial("B", A.reply), error: "Deadline exceeded" };
	const out = score([A, B]);
	expect(out.A.accuracy).toBe(1); expect(out.B.accuracy).toBe(0);
	expect(out.B.failures).toBe(1); expect(out.B.coldPredictions).toBe(0);
	expect(out.regressed).toBe(2);
});
