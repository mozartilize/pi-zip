// Probe invariants (plan §12): faithful as-of replay, no future/sibling leakage, compaction and fold visibility, interrupted turns,
// malformed logs, deterministic identities, read-only sources, and explicit-handle priority surviving the merge.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { handleFor } from "../../src/handle.ts";
import { readJsonl } from "./lib.ts";

const ROOT = join(import.meta.dir, "../..");
type Any = any;

let clock = Date.UTC(2026, 0, 1);
const E = (id: string, parentId: string | null, rest: Any) => ({ id, parentId, timestamp: new Date((clock += 1000)).toISOString(), ...rest });
const M = (id: string, parentId: string | null, message: Any) => E(id, parentId, { type: "message", message: { timestamp: clock + 1000, ...message } });
const user = (id: string, parentId: string | null, text: string) => M(id, parentId, { role: "user", content: text });
const asst = (id: string, parentId: string | null, content: Any[], stopReason = content.some((c) => c.type === "toolCall") ? "toolUse" : "stop") =>
	M(id, parentId, { role: "assistant", content, stopReason });
const result = (id: string, parentId: string | null, callId: string, toolName: string, text: string, isError = false) =>
	M(id, parentId, { role: "toolResult", toolCallId: callId, toolName, isError, content: [{ type: "text", text }] });
const call = (id: string, name: string, args: Any) => ({ type: "toolCall", id, name, arguments: args });
const fold = (id: string, parentId: string | null, targetId: string) =>
	E(id, parentId, { type: "context_edit", targetId, replacement: { content: [{ type: "text", text: "[folded by pi-zip · bash]" }] } });

/** Write one session file (header + entries) and return its path. */
function writeSession(entries: Any[], id = `s${Math.random().toString(36).slice(2, 8)}`): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-zip-probe-"));
	const file = join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	const header = { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: "/w" };
	writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
	return file;
}

function runCollect(files: string[], extra: string[] = []): { out: string; code: number; stdout: string } {
	const out = mkdtempSync(join(tmpdir(), "pi-zip-probe-run-"));
	const args = ["bun", join(ROOT, "bench/semantic-probe/collect.ts"), ...[...files].flatMap((f) => [`--session=${f}`]), `--out=${out}`, ...extra];
	const r = Bun.spawnSync(args, { cwd: ROOT });
	return { out, code: r.exitCode ?? -1, stdout: `${r.stdout.toString()}${r.stderr.toString()}` };
}

const queryOfEntry = (run: string, entryId: string) => readJsonl<Any>(join(run, "queries.jsonl")).find((q) => q.entry_id === entryId);
const docsOfEntry = (run: string, entryId: string) => readJsonl<Any>(join(run, "documents.jsonl")).filter((d) => d.entry_id === entryId);

// A concluded turn folded and then compacted away with `firstKeptEntryId: null` (Pi keeps nothing before the compaction).
function compactedSession(): Any[] {
	return [
		user("u1", null, "why did the retry hang?"),
		asst("a1", "u1", [call("c1", "bash", { command: "npm test" })]),
		result("r1", "a1", "c1", "bash", "Error: timeout after 30000ms", true),
		asst("a2", "r1", [{ type: "text", text: "It hung because the retry loop waited 30s." }]),
		fold("ce1", "a2", "r1"),
		E("cm", "ce1", { type: "compaction", summary: "sum", firstKeptEntryId: null, tokensBefore: 100 }),
		user("u2", "cm", "and now?"),
		asst("a3", "u2", [{ type: "text", text: "done" }]),
		user("u3", "a3", "third question"),
	];
}

describe("P0 collection — as-of visibility", () => {
	test("a null compaction boundary hides the earlier conclusion and its tool result", () => {
		const file = writeSession(compactedSession());
		const { out, code, stdout } = runCollect([file]);
		expect(code).toBe(0);
		const q = queryOfEntry(out, "u2");
		expect(q).toBeDefined();
		// `firstKeptEntryId: null` keeps nothing before the compaction: the conclusion a2 and the error result r1 are hidden.
		expect(q.eligible.conclusions).toEqual(["a2"]);
		expect(q.eligible.evidence).toEqual(["r1"]);
		// The request's own turn (a3, after it) can never be eligible: it is future content at this point.
		expect(q.eligible.conclusions).not.toContain("a3");
		expect(stdout).toContain("parse_failures=0");
	});

	test("earlier prompts cannot see a conclusion that arrives later", () => {
		const file = writeSession(compactedSession());
		const { out } = runCollect([file]);
		const first = queryOfEntry(out, "u1");
		expect(first.eligible.conclusions).toEqual([]);
		expect(first.eligible.evidence).toEqual([]);
		expect(first.stats.hidden).toBe(0);
	});

	test("a sibling branch never becomes a candidate, even though it is in the corpus", () => {
		const entries = [
			user("u1", null, "task"),
			asst("a1", "u1", [call("c1", "bash", { command: "ls" }), call("c2", "read", { path: "f" })]),
			result("r1", "a1", "c1", "bash", "MUTEX deadlock in queue.ts"),
			result("r2", "r1", "c2", "read", "read ok"),
			asst("a2", "r2", [{ type: "text", text: "answer one" }]),
			user("u2", "a2", "branch one question"),
			asst("a3", "u2", [{ type: "text", text: "branch one answer" }]),
			user("u3", "a2", "branch two question"), // sibling of u2
			asst("a4", "u3", [{ type: "text", text: "branch two answer" }]),
			// a fold on branch one only
			fold("ce1", "a3", "r1"),
			user("u4", "ce1", "follow up on branch one"),
		];
		const file = writeSession(entries);
		const { out } = runCollect([file]);
		// The sibling turn's answer is a corpus document (the index is session-wide) ...
		expect(docsOfEntry(out, "a4").length).toBeGreaterThan(0);
		// ... but it is never eligible on branch one.
		const q = queryOfEntry(out, "u4");
		expect(q.stats.branch).toBe(8); // ancestry before u4: u1 a1 r1 r2 a2 u2 a3 ce1 (u4 itself is the query)
		for (const id of ["u3", "a4"]) {
			expect(q.eligible.conclusions).not.toContain(id);
			expect(q.eligible.evidence).not.toContain(id);
		}
		// The folded result on this branch is eligible, and its conclusion a3 is visible, so it is not repeated.
		expect(q.eligible.evidence).toEqual(["r1"]);
		expect(q.eligible.conclusions).toEqual([]);
	});

	test("an interrupted turn and a tool preamble are never conclusions", () => {
		const entries = [
			user("u1", null, "task"),
			asst("a1", "u1", [{ type: "text", text: "Let me check that first" }, call("c1", "bash", { command: "ls" })]),
			result("r1", "a1", "c1", "bash", "file list"),
			asst("a2", "r1", [{ type: "text", text: "partial answer that never completed" }], "aborted"),
			asst("a3", "a2", [{ type: "text", text: "another partial, truncated" }], "length"),
			user("u2", "a3", "follow up"),
		];
		const file = writeSession(entries);
		const { out } = runCollect([file]);
		expect(docsOfEntry(out, "a1").length).toBe(0);
		expect(docsOfEntry(out, "a2").length).toBe(0);
		expect(docsOfEntry(out, "a3").length).toBe(0);
		expect(docsOfEntry(out, "r1").length).toBeGreaterThan(0);
	});

	test("malformed lines are reported and never become entries", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-zip-probe-bad-"));
		const file = join(dir, "2026-01-01T00-00-00-000Z_bad.jsonl");
		const header = { type: "session", version: 3, id: "bad", timestamp: "2026-01-01T00:00:00Z", cwd: "/w" };
		writeFileSync(
			file,
			[
				JSON.stringify(header),
				JSON.stringify(user("u1", null, "task")),
				JSON.stringify(asst("a1", "u1", [{ type: "text", text: "answer" }])),
				JSON.stringify(user("u2", "a1", "follow up")),
				'{"id":"truncated","parentId":"a1","type":"message","mess',
				JSON.stringify({ type: "message", message: { role: "user", content: "no id at all" } }),
			].join("\n") + "\n",
		);
		const { out, code } = runCollect([file]);
		expect(code).toBe(0);
		const errors = readJsonl<Any>(join(out, "errors.jsonl"));
		expect(errors.filter((e) => e.where === "collect/parse").length).toBe(2);
		expect(errors.some((e) => e.error.includes("invalid JSON"))).toBe(true);
		expect(errors.some((e) => e.error.includes("without a string id"))).toBe(true);
		// The two valid queries are still replayed.
		expect(readJsonl<Any>(join(out, "queries.jsonl")).map((q: Any) => q.entry_id)).toEqual(["u1", "u2"]);
	});

	test("the source JSONL stays byte-identical", () => {
		const file = writeSession(compactedSession());
		const before = statSync(file);
		const text = readFileSync(file);
		const { code } = runCollect([file]);
		expect(code).toBe(0);
		expect(statSync(file).size).toBe(before.size);
		expect(readFileSync(file).equals(text)).toBe(true);
	});

	test("document identities and the corpus are deterministic across runs", () => {
		const file = writeSession(compactedSession());
		const one = runCollect([file]).out;
		const two = runCollect([file]).out;
		expect(readFileSync(join(one, "documents.jsonl"), "utf8")).toBe(readFileSync(join(two, "documents.jsonl"), "utf8"));
		const stableQueries = (run: string) => readJsonl<Any>(join(run, "queries.jsonl")).map(({ session_file, ...q }) => q);
		expect(stableQueries(one)).toEqual(stableQueries(two));
		// Chunks of one long result have distinct stable ids.
		const long = writeSession([
			user("u1", null, "task"),
			asst("a1", "u1", [call("c1", "bash", { command: "ls" })]),
			result("r1", "a1", "c1", "bash", "x".repeat(4000)),
			user("u2", "a1", "follow up"),
		]);
		const run = runCollect([long]).out;
		const ids = docsOfEntry(run, "r1").map((d: Any) => d.doc_id);
		expect(ids.length).toBeGreaterThan(1);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.every((id: string) => id.includes(":r1:E:0:"))).toBe(true);
	});
});

describe("P0/P1 — explicit handles", () => {
	const h = (id: string) => handleFor(id);
	const handleSession = () =>
		[
			user("u1", null, "fix it"),
			asst("a1", "u1", [call("c1", "bash", { command: "grep -r x" }), call("c2", "read", { path: "f" })]),
			result("r1", "a1", "c1", "bash", "grep hit huge bench artifacts"),
			result("r2", "r1", "c2", "read", "small file"),
			asst("a2", "r2", [{ type: "text", text: "answer" }]),
			fold("ce1", "a2", "r1"),
			fold("ce2", "ce1", "r2"),
			user("u2", "ce2", `unrelated words ${h("r1")} ${h("r2")}`),
		];

	test("two handles from one execution step both survive, in prompt order", () => {
		const run = runCollect([writeSession(handleSession())]).out;
		const q = queryOfEntry(run, "u2");
		expect(q.exact_entry_ids).toEqual(["r1", "r2"]);
		const fts = Bun.spawnSync(["bun", join(ROOT, "bench/semantic-probe/retrieve-fts.ts"), `--run=${run}`, "--arms=B"], { cwd: ROOT });
		expect(fts.exitCode).toBe(0);
		const row = readJsonl<Any>(join(run, "fts_hits.jsonl")).find((r) => r.query_id === q.query_id && r.arm === "B");
		expect(row.pool.slice(0, 2).map((p: Any) => [p.entry_id, p.exact])).toEqual([
			["r1", true],
			["r2", true],
		]);
	});

	test("a handle naming a visible entry is not faked into the candidates", () => {
		const entries = [
			user("u1", null, "fix it"),
			asst("a1", "u1", [call("c1", "bash", { command: "ls" })]),
			result("r1", "a1", "c1", "bash", "visible output"),
			user("u2", "r1", `what was ${h("r1")}?`),
		];
		const run = runCollect([writeSession(entries)]).out;
		// Production only surfaces a named handle whose entry is hidden; a visible one is already in the request.
		expect(queryOfEntry(run, "u2").exact_entry_ids).toEqual([]);
	});
});
