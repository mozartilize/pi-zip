import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { handleFor } from "../src/handle.ts";
import { JUDGE_SYSTEM } from "../src/judge.ts";
import { dbPathFor, Ledger } from "../src/ledger/projector.ts";
import { readSource } from "../src/ledger/source.ts";
import { Memory } from "../src/memory.ts";
import { buildBlocks, toolCallIndex } from "../src/plan.ts";
import { resolveHandlesInBranch } from "../src/recall-extended.ts";
import { ZipFork } from "../src/run-fork.ts";
import { fakePi, longTurn, type Any } from "./helpers.ts";
import { fixtureEntries } from "./memory-fixture.ts";

const ENV = ["PI_ZIP_MEMORY_DIR", "PI_ZIP_LEDGER", "PI_ZIP_CACHE_STATS", "PI_ZIP_JUDGE", "PI_ZIP_JUDGE_MODEL", "PI_ZIP_RETRIEVAL", "PI_ZIP_RETRIEVAL_MIN_HITS", "XDG_CACHE_HOME"];
let root: string, env: Map<string, string | undefined>;
beforeEach(() => {
	env = new Map(ENV.map((k) => [k, process.env[k]]));
	for (const k of ENV) delete process.env[k];
	root = mkdtempSync(join(tmpdir(), "pi-zip-ephemeral-"));
	process.env.PI_ZIP_CACHE_STATS = join(root, "stats.json");
	process.env.XDG_CACHE_HOME = join(root, "cache");
	process.env.PI_ZIP_RETRIEVAL_MIN_HITS = "0"; // tiny fixture, not a relevance threshold test
});
afterEach(() => {
	for (const [k, v] of env) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
	rmSync(root, { recursive: true, force: true });
});
const userMessage = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const chunks = (led: Ledger) => led.db.prepare("SELECT body FROM search_docs WHERE object_type='chunk' AND kind='user' ORDER BY seq").all().map((r) => r.body);
const reply = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: {} });
const model = { provider: "p", id: "cheap", contextWindow: 100_000, cost: { input: 0.1 }, maxTokens: 8000 };
const PLAN = '{"continue":false,"queries":[{"keywords":["sockets","fixed"]}]}';
const ANSWER = '{"needed":[{"evidence":"E1","reason":"asked how sockets were fixed"}],"findings":[{"summary":"Earlier the sockets were fixed by closing them in the pool.","evidence":["E1"],"status":"historical"}],"folded":[]}';
const isPlan = (c: Any) => c.messages[0].content[0].text.startsWith("You prepare keyword searches");
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

function context(sm: SessionManager, complete: Any = async (_m: Any, c: Any) => reply(isPlan(c) ? PLAN : ANSWER)): Any {
	return { cwd: root, sessionManager: sm, model, modelRegistry: { getAvailable: async () => [model], complete } };
}

test("fileless sessions ingest into isolated RAM databases even with PI_ZIP_MEMORY_DIR set", async () => {
	process.env.PI_ZIP_MEMORY_DIR = join(root, "must-not-exist");
	const a = SessionManager.inMemory(root, { id: "ephemeral-A" }), ctx = context(a), mem = new Memory(() => {});
	try {
		mem.sessionStart(ctx); await mem.ready;
		expect(readSource(ctx)).toMatchObject({ file: null, entries: [] });
		expect((mem as Any).ledger).toBeNull();
		a.appendMessage(userMessage("saffron_marker_317"));
		const first = mem.ensure(ctx, "test")!;
		expect(first.path).toBe(":memory:");
		expect(first.db.prepare("PRAGMA temp_store").get()?.temp_store).toBe(2); // SQLite's MEMORY mode, not the default disk-backed temp store
		expect(first.db.prepare("PRAGMA database_list").all().map((r) => r.file)).toEqual([""]);
		expect(chunks(first)).toEqual(["saffron_marker_317"]);
		a.appendMessage(userMessage("ochre_marker_912"));
		mem.catchUp(ctx, "agent_end");
		expect(chunks(first)).toEqual(["saffron_marker_317", "ochre_marker_912"]);
		expect(mem.statusLine(ctx)).toContain("storage=memory");
		const b = SessionManager.inMemory(root, { id: "ephemeral-B" });
		b.appendMessage(userMessage("violet_marker_628"));
		mem.sessionStart(context(b)); await mem.ready;
		expect(() => chunks(first)).toThrow(); // the previous connection was closed, not retained as a cache
		const second = (mem as Any).ledger as Ledger;
		expect(chunks(second)).toEqual(["violet_marker_628"]);
		// A fresh manager with an old id cannot recover the old session's data.
		mem.sessionStart(context(SessionManager.inMemory(root, { id: "ephemeral-A" }))); await mem.ready;
		expect((mem as Any).ledger).toBeNull();
		expect(() => chunks(second)).toThrow();
		expect(readdirSync(root)).toEqual([]); // no DB, WAL, SHM, temporary recall file or override directory
	} finally { mem.shutdown(); }
});

test("a session before its first flush promotes its RAM ledger once its JSONL exists", async () => {
	const sm = SessionManager.create(root, join(root, "sessions"));
	sm.appendCustomEntry("setup", { marker: "before-flush" });
	const file = sm.getSessionFile()!, ctx = context(sm), records: Any[] = [], mem = new Memory((r) => records.push(r));
	try {
		expect(existsSync(file)).toBe(false);
		mem.sessionStart(ctx); await mem.ready;
		const ram = (mem as Any).ledger as Ledger;
		expect(ram.path).toBe(":memory:");
		expect(ram.projectedCount).toBe(1);
		sm.appendMessage(userMessage("first_saved_request_731"));
		expect(existsSync(file)).toBe(true);
		mem.catchUp(ctx, "agent_end");
		const disk = (mem as Any).ledger as Ledger;
		expect(disk).not.toBe(ram);
		expect(() => ram.db.prepare("SELECT 1").get()).toThrow();
		expect(disk.path).toBe(dbPathFor(file, sm.getSessionId()));
		expect(existsSync(disk.path)).toBe(true);
		expect(disk.projectedCount).toBe(2);
		expect(chunks(disk)).toEqual(["first_saved_request_731"]);
		expect(disk.db.prepare("SELECT value FROM projection_meta WHERE key='source_file'").get()?.value).toBe(file);
		mem.sessionStart(ctx); await mem.ready;
		expect(records.filter((r) => r.type === "memory_backfill").at(-1)).toMatchObject({ reconcile: "reuse", projected: 0 });
		expect(mem.statusLine(ctx)).toContain("storage=disk");
	} finally { mem.shutdown(); }
});

test("first flush between backfill ticks rebuilds on disk instead of continuing on the old RAM connection", async () => {
	const sm = SessionManager.create(root, join(root, "sessions"));
	for (let i = 0; i < 503; i++) sm.appendCustomEntry("setup", { i });
	const queue: Array<{ fn: () => void }> = [];
	const schedule = spyOn(globalThis, "setImmediate").mockImplementation(((fn: () => void) => { const task = { fn }; queue.push(task); return task; }) as Any);
	const cancel = spyOn(globalThis, "clearImmediate").mockImplementation((() => {}) as Any);
	const mem = new Memory(() => {}), ctx = context(sm);
	try {
		mem.sessionStart(ctx); await mem.ready;
		const ram = (mem as Any).ledger as Ledger;
		expect([ram.path, ram.projectedCount, mem.state]).toEqual([":memory:", 500, "indexing"]);
		sm.appendMessage(userMessage("saved_between_batches_216"));
		queue.shift()!.fn(); // detects the new file and starts a fresh, bounded disk backfill
		const disk = (mem as Any).ledger as Ledger;
		expect(disk.path).toBe(dbPathFor(sm.getSessionFile()!, sm.getSessionId()));
		expect(disk.projectedCount).toBe(500);
		expect(() => ram.db.prepare("SELECT 1").get()).toThrow();
		queue.shift()!.fn();
		expect(disk.projectedCount).toBe(504);
		expect(chunks(disk)).toEqual(["saved_between_batches_216"]);
		expect(mem.state).toBe("ready");
		expect(queue).toHaveLength(0);
	} finally { mem.shutdown(); schedule.mockRestore(); cancel.mockRestore(); }
});

test("ephemeral retrieval and exact recall work without default or explicitly named diagnostic files", async () => {
	for (const named of [false, true]) {
		if (named) process.env.PI_ZIP_LEDGER = join(root, "explicit.log");
		const sm = SessionManager.inMemory(root, undefined, fixtureEntries() as Any), ctx = context(sm);
		const zip = new ZipFork(fakePi().pi), mem = new Memory((r) => zip.ledger(r));
		try {
			zip.sessionStart(ctx); mem.sessionStart(ctx); await mem.ready;
			await mem.beforeAgentStart(ctx, { messageType: "user", prompt: "how were the sockets fixed?" });
			await mem.settled();
			expect(mem.current(ctx)).toMatchObject({ found: true, cited: [handleFor("a3")] });
			expect(mem.current(ctx)?.text).toContain("closing them in the pool");
			const recalled = resolveHandlesInBranch(sm.getBranch(), [handleFor("r2")]);
			expect(recalled.items[0].text).toBe("FAIL test/retry.test.ts\nError: timeout after 30000ms");
			expect((zip as Any).materializeRequests(ctx)).toBeNull();
			const invalid = spyOn(sm, "getSessionFile").mockImplementation(() => { throw new Error("context disposed"); });
			try { expect(() => zip.ledger({ type: "probe", text: "must not leak" })).not.toThrow(); }
			finally { invalid.mockRestore(); }
			expect(readdirSync(root)).toEqual([]);
		} finally { mem.shutdown(); zip.shutdown(); }
	}
});

test("late ephemeral judge and retrieval replies never enter a newly opened saved session's log", async () => {
	process.env.PI_ZIP_JUDGE = "1";
	process.env.PI_ZIP_LEDGER = join(root, "explicit.log");
	const sm = SessionManager.inMemory(root, undefined, fixtureEntries() as Any);
	let finishMemory!: (r: Any) => void, finishJudge!: (r: Any) => void;
	const ctx = context(sm, (_m: Any, c: Any) => {
		if (isPlan(c)) return Promise.resolve(reply(PLAN));
		return new Promise((resolve) => { if (c.systemPrompt === JUDGE_SYSTEM) finishJudge = resolve; else finishMemory = resolve; }); // ignore abort deliberately
	});
	const zip = new ZipFork(fakePi().pi), mem = new Memory((r) => zip.ledger(r));
	try {
		zip.sessionStart(ctx); mem.sessionStart(ctx); await mem.ready;
		await mem.beforeAgentStart(ctx, { messageType: "user", prompt: "how were the sockets fixed?" });
		const pendingMemory = mem.settled();
		const judge = (zip as Any).judge;
		judge.startRun();
		const blocks = buildBlocks(longTurn(24));
		judge.maybeRun(ctx, blocks, toolCallIndex(blocks), "task", 24, 40_000, 40_000, { cwd: root, inturnAge: 1 });
		await flush();
		expect(typeof finishMemory).toBe("function"); expect(typeof finishJudge).toBe("function");
		expect(existsSync(process.env.PI_ZIP_LEDGER!)).toBe(false);
		const saved = SessionManager.create(root, join(root, "saved"));
		saved.appendMessage(userMessage("saved-session-marker"));
		const next = context(saved);
		zip.sessionStart(next); mem.sessionStart(next); await mem.ready;
		zip.ledger({ type: "probe", text: "SAVED_LOGGING_WORKS" });
		finishMemory(reply(ANSWER.replace("Earlier the sockets", "EPHEMERAL_MEMORY_SECRET: the sockets")));
		finishJudge(reply("EPHEMERAL_JUDGE_SECRET"));
		await pendingMemory; await judge.running;
		const text = readFileSync(process.env.PI_ZIP_LEDGER!, "utf8");
		expect(text).toContain("SAVED_LOGGING_WORKS");
		expect(text).not.toContain("EPHEMERAL_");
		expect(text).not.toContain('"type":"judge"');
		expect(text).not.toContain('"type":"memory_retrieval"');
	} finally { mem.shutdown(); zip.shutdown(); }
});
