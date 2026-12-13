import { expect, test } from "bun:test";
import { buildBoundedEvidencePrompt, clipHeadTail, formatAssistantEvidence, formatToolEvidence, reconstructEvidenceSnapshot, scoreEvidenceProbe } from "../bench/judge-evidence-probe.ts";
import { JUDGE_PROTOCOL, JUDGE_SYSTEM, judgeInput, parseFacts } from "../src/judge.ts";
import { buildBlocks, toolCallIndex, type Block } from "../src/plan.ts";
import { handleFor } from "../src/placeholder.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Base, Trial } from "../bench/judge-summary-probe.ts";

function makeFixture() {
	const entries: any[] = [{ type: "session", version: 3, id: "ev-fixture", cwd: "/app", timestamp: new Date(0).toISOString() }];
	let parentId: string | null = null;
	const add = (value: any) => {
		const id = entries.length.toString(16).padStart(8, "0");
		entries.push({ id, parentId, timestamp: new Date(entries.length * 1000).toISOString(), ...value });
		parentId = id;
		return id;
	};
	const user = (text: string) => add({ type: "message", message: { role: "user", content: text, timestamp: 0 } });
	user("Task 1: initial investigation");
	for (let i = 0; i < 9; i++) {
		add({
			type: "message",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: `Verbose thinking ${i}: ` + "t".repeat(2400) },
					{ type: "text", text: `Visible step ${i}` },
					{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `run-step-${i}` } },
				],
				timestamp: 0,
			},
		});
		const body = Array.from({ length: 80 }, (_, n) => `Item ${i}, row ${n}: distinct diagnostic payload for step ${i}`).join("\n");
		add({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "bash",
				toolCallId: `c${i}`,
				isError: false,
				content: [{ type: "text", text: body }],
				timestamp: 0,
			},
		});
	}
	add({
		type: "message",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "MILESTONE_ONE: Task 1 is finished and verified." }],
			timestamp: 0,
		},
	});
	user("USER_TURN_TWO: switch to provider routing bug");
	add({
		type: "message",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "MILESTONE_TWO: Routing analysis done." }],
			timestamp: 0,
		},
	});
	user("USER_TURN_THREE: run live verification loop");
	for (let i = 9; i < 30; i++) {
		add({
			type: "message",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: `Long thinking ${i}: ` + "x".repeat(2500) },
					{ type: "toolCall", id: `c${i}`, name: "bash", arguments: { command: `probe-route-${i}` } },
				],
				timestamp: 0,
			},
		});
		const repeatedLog = Array.from({ length: 45 }, (_, n) => `Log row ${n}: identical harness header`).join("\n") + "\nError: 403 FreeTierError on aux stream\nCommand exited with code 1";
		add({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "bash",
				toolCallId: `c${i}`,
				isError: true,
				content: [{ type: "text", text: repeatedLog }],
				timestamp: 0,
			},
		});
	}
	const cutoff = add({
		type: "message",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "c_last", name: "bash", arguments: { command: "final-check" } }],
			timestamp: 0,
		},
	});
	return { entries, add, cutoff };
}

test("formatAssistantEvidence preserves visible text and toolCall lines when thinking exceeds 2000 chars", () => {
	const msg = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "T".repeat(3000) },
			{ type: "text", text: "Decided to patch opencode-session.ts" },
			{ type: "toolCall", id: "1", name: "edit", arguments: { path: "/app/opencode-session.ts" } },
		],
	};
	const out = formatAssistantEvidence(msg);
	expect(out.isMilestone).toBe(false);
	expect(out.shown).toContain("Decided to patch opencode-session.ts");
	expect(out.shown).toContain("call edit /app/opencode-session.ts");
	expect(out.shown.length).toBeLessThanOrEqual(1000);
});

test("formatToolEvidence keeps both opening context and tail error/exit outcome beyond byte 1200", () => {
	const longOut = "HEADER_LINE: starting suite\n" + "middle noise line\n".repeat(120) + "AssertionError: expected 200 to equal 403\nCommand exited with code 1";
	const block: Block = {
		kind: "toolResult",
		entryId: "e1",
		msg: { role: "toolResult", toolCallId: "tc1", toolName: "bash", isError: true, content: [{ type: "text", text: longOut }] },
		age: 5,
		userTurn: 1,
		edited: false,
		ours: false,
	};
	const calls = new Map([["tc1", { name: "bash", args: { command: "bun test" } }]]) as any;
	const d = formatToolEvidence(block, calls);
	expect(d.shown).toContain("[exit 1]");
	expect(d.shown).toContain("HEADER_LINE");
	expect(d.shown).toContain("AssertionError: expected 200 to equal 403");
	expect(d.shown.length).toBeLessThanOrEqual(560);
});

test("buildBoundedEvidencePrompt obeys budget, keeps chronological order, preserves causal anchors, and collapses older identical tool outputs", async () => {
	const { entries, cutoff } = makeFixture();
	const snap = await reconstructEvidenceSnapshot(entries, cutoff, "s-ev", "/tmp/ev.jsonl");
	expect(snap.stats.usedCharsB).toBeLessThanOrEqual(snap.stats.budgetChars);
	expect(snap.stats.dedupedToolsB).toBeGreaterThan(10);
	// Production judgeInput now retains MILESTONE_ONE and USER_TURN_TWO just like Arm B, in chronological order.
	expect(snap.base.text.split("\nRecent work:\n")[1]).toContain("MILESTONE_ONE");
	const rwB = snap.variantB.text.split("\nRecent work:\n")[1];
	expect(rwB).toContain("MILESTONE_ONE");
	expect(rwB).toContain("USER_TURN_TWO");
	expect(rwB.indexOf("MILESTONE_ONE")).toBeLessThan(rwB.indexOf("USER_TURN_TWO"));
	expect(rwB.indexOf("USER_TURN_TWO")).toBeLessThan(rwB.indexOf("call bash final-check"));
	// Header before Recent work is byte-identical
	const mark = "\nRecent work:\n";
	expect(snap.variantB.text.slice(0, snap.variantB.text.indexOf(mark))).toBe(snap.base.text.slice(0, snap.base.text.indexOf(mark)));
});

test("lookup reference guard remains identical between Arm A and Arm B even if Arm B pulls an older mention into Recent work", () => {
	const hOld = handleFor("00000003");
	const blocks: Block[] = [
		{ kind: "user", entryId: "00000001", msg: { role: "user", content: `Old user turn mentioning ${hOld} and /app/old.ts` }, age: 30, userTurn: 1, edited: false, ours: false },
		{ kind: "toolResult", entryId: "00000003", msg: { role: "toolResult", toolCallId: "c0", toolName: "read", content: "x".repeat(2000) }, age: 25, userTurn: 1, edited: true, ours: false },
		...Array.from({ length: 25 }, (_, i): Block => ({
			kind: "toolResult",
			entryId: (i + 10).toString(16).padStart(8, "0"),
			msg: { role: "toolResult", toolCallId: `c${i + 1}`, toolName: "bash", content: `Unique output ${i}: ` + "y".repeat(1400) },
			age: 24 - i,
			userTurn: 2,
			edited: false,
			ours: false,
		})),
		{ kind: "user", entryId: "00000099", msg: { role: "user", content: "Current turn without citing old handle" }, age: 0, userTurn: 2, edited: false, ours: false },
	];
	const calls = new Map([["c0", { name: "read", args: { path: "/app/old.ts" } }]]) as any;
	const input = judgeInput(blocks, calls, "Task", 6000, new Map(), 30, "/app", new Set([hOld]));
	const base: Base = {
		protocol: JUDGE_PROTOCOL,
		system: JUDGE_SYSTEM,
		text: input.text,
		known: [hOld],
		evidence: input.evidence,
		meta: [[hOld, { folded: true, locator: "/app/old.ts" }]],
	};
	const { variantB } = buildBoundedEvidencePrompt(blocks, calls, base, 6000);
	expect(variantB.text).toContain(hOld);
	expect(variantB.evidence).toEqual(base.evidence);
	const parsed = parseFacts(`${hOld} N N Y`, new Set(variantB.known), variantB.evidence, new Map(variantB.meta));
	expect(parsed.verdicts.get(hOld)).toBe("warm");
});

test("scoreEvidenceProbe rejects header tampering and tracks false-cold deltas", () => {
	const a = "aaaaaaaaaa", b = "bbbbbbbbbb";
	const base: Base = {
		protocol: "facts-v1",
		system: JUDGE_SYSTEM,
		text: "Task: t\nCatalogue:\nCurrent state:\nLatest request:\n\"q\"\nRecent work:\nE1 user: hi",
		known: [a, b],
		evidence: [{ id: "E1", role: "user", handles: [], locators: [] }],
		meta: [[a, { folded: false, locator: null }], [b, { folded: false, locator: null }]],
	};
	const A: Trial = { ...base, snapshot: "s1", repeat: 0, arm: "A", model: "m", reply: `${a} N Y N\n${b} Y N N`, expected: { [a]: ["hot"], [b]: ["cold"] } };
	const B: Trial = { ...base, text: base.text.replace("E1 user: hi", "E1 user: hi\nE2 assistant: done"), snapshot: "s1", repeat: 0, arm: "B", model: "m", reply: `${a} Y N N\n${b} N Y N`, expected: { [a]: ["hot"], [b]: ["cold"] } };
	const res = scoreEvidenceProbe([A, B]);
	expect(res.A.accuracy).toBe(0);
	expect(res.B.accuracy).toBe(1);
	expect(res.improved).toBe(2);
	expect(res.removedFalseCold).toBe(1);
	expect(res.newFalseCold).toBe(0);
	const tamperedHeader = base.text.replace(/^Task: t/, "Task: x");
	expect(() => scoreEvidenceProbe([A, { ...B, text: tamperedHeader }])).toThrow("Arm B must only change Recent work");
});
