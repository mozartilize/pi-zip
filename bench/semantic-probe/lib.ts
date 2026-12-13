// Offline probe harness shared code: historically faithful replay snapshots, the corpus recipe, and the scratch-dir conventions.
//
// Reuse vs adaptation (plan §1):
//  - REUSED unchanged: src/ledger/source.ts (textBlocks, sha256), src/ledger/fts.ts (insertDoc, matchExpr, ftsSearchIn),
//    src/retrieval/search.ts (queryOf, scopeOf, conclusionsOf, userText, Scope), src/handle.ts (handleFor, handleTokens),
//    src/ledger/db.ts (openDb — the production schema), and Pi's own buildSessionProjection for visibility replay.
//  - COPIED (small, to keep the probe orthogonal to production): branchOf (a 6-line ancestry walk), the chunker (production's is a
//    3,000-character window; the probe needs ~350-token chunks that fit the embedding model, and every arm must share one corpus).
// Nothing here writes to the session files, an existing .memory.sqlite, or ~/.pi.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import { handleFor } from "../../src/handle.ts";
import { type Db, openDb } from "../../src/ledger/db.ts";
import { type DocRow, insertDoc } from "../../src/ledger/fts.ts";
import { textBlocks } from "../../src/ledger/source.ts";
import { conclusionsOf, type Scope, scopeOf } from "../../src/retrieval/search.ts";

export type Any = any;

/** Bumped when the corpus recipe changes, so stale vectors and doc ids never mix with new ones. */
export const RECIPE_VERSION = "probe-2";

/**
 * Measured on real sessions with the e5 tokenizer: 0.344 tokens per character (code, paths and Vietnamese split faster than prose),
 * so 1,000 characters is ~345 tokens at the median and ~430 at p95 — inside the model's 512-token limit. embed.py enforces the real
 * limit with the real tokenizer and records how many texts it had to clip; a change here must bump RECIPE_VERSION.
 */
export const CHUNK_CHARS = 1000;
export const CHUNK_OVERLAP_CHARS = 120;

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const shortHash = (s: string) => sha(s).slice(0, 12);

// ---------------------------------------------------------------- session files

export interface LoadFailure {
	line: number;
	error: string;
}

export interface LoadedSession {
	file: string;
	/** sha256 of the whole file: the probe refuses to mix two states of one session. */
	hash: string;
	bytes: number;
	mtimeMs: number;
	sessionId: string;
	header: Any;
	/** Parsed entries with a string id, in file (append) order. Malformed lines are counted, never guessed at. */
	entries: Any[];
	failures: LoadFailure[];
}

/**
 * Read one Pi session JSONL read-only. A line that is not a JSON object or has no string `id` is a reported failure, not an entry:
 * a truncated trailing line must not silently become evidence.
 */
export function loadSessionFile(file: string): LoadedSession {
	const before = statSync(file);
	const buf = readFileSync(file);
	const after = statSync(file);
	if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || after.size !== buf.length) throw new Error("source changed while reading");
	const text = buf.toString("utf8");
	const lines = text.split("\n");
	const failures: LoadFailure[] = [];
	const entries: Any[] = [];
	let header: Any = null;
	let sessionId = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		let obj: Any;
		try {
			obj = JSON.parse(line);
		} catch (err) {
			failures.push({ line: i + 1, error: `invalid JSON: ${(err as Error).message}` });
			continue;
		}
		if (!obj || typeof obj !== "object") {
			failures.push({ line: i + 1, error: "not an object" });
			continue;
		}
		if (obj.type === "session") {
			if (header) failures.push({ line: i + 1, error: "duplicate session header" });
			header = obj;
			sessionId = typeof obj.id === "string" ? obj.id : "";
			continue;
		}
		if (typeof obj.id !== "string" || !obj.id) {
			failures.push({ line: i + 1, error: `entry without a string id (type=${String(obj.type)})` });
			continue;
		}
		entries.push(obj);
	}
	if (!header) failures.push({ line: 0, error: "no session header" });
	return {
		file,
		hash: sha(text),
		bytes: buf.length,
		mtimeMs: after.mtimeMs,
		sessionId: sessionId || "(no-id)",
		header,
		entries,
		failures,
	};
}

/** The ancestry of `leaf`, root first, from a file-order entry list. Null leaf, or an id not in the list, gives an empty branch. */
export function branchOf(byId: Map<string, Any>, leaf: string | null): Any[] {
	const out: Any[] = [];
	const seen = new Set<string>();
	for (let cur = leaf ? byId.get(leaf) : undefined; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
		if (seen.has(cur.id)) break; // a corrupted parent cycle must not loop forever
		seen.add(cur.id);
		out.unshift(cur);
	}
	return out;
}

export interface Snapshot {
	/** The branch the model saw just before the query, root first. */
	branch: Any[];
	/** Visibility/branch/hidden state at that moment, from production `scopeOf` over Pi's own projection of the prefix. */
	scope: Scope;
	projection: Any;
}

/**
 * Visibility exactly as it was before the user message at `asofIndex`: the file prefix strictly before it, projected at the message's
 * parent. Sibling branches and later entries cannot be in the branch, so they cannot become candidates or conclusions.
 */
export function snapshotBefore(entries: Any[], asofIndex: number, leaf: string | null): Snapshot {
	const prefix = entries.slice(0, asofIndex);
	const byId = new Map(prefix.map((e) => [e.id, e]));
	if (leaf !== null && !byId.has(leaf)) throw new Error(`missing historical parent: ${leaf}`);
	const branch = branchOf(byId, leaf);
	if (branch.length && branch[0].parentId) throw new Error("broken historical ancestry");
	const projection = leaf === null ? { entries: [], messages: [] } : buildSessionProjection(prefix as Any, leaf as Any);
	const sm = mkSessionManager({ ...emptySession(), entries: prefix, header: null }, byId, leaf, branch);
	sm.buildSessionProjection = () => projection;
	return { branch, scope: scopeOf({ sessionManager: sm }), projection };
}

function emptySession(): LoadedSession {
	return { file: "", hash: "", bytes: 0, mtimeMs: 0, sessionId: "", header: null, entries: [], failures: [] };
}

/** The ReadonlySessionManager subset the ledger and retrieval read, over an explicit prefix and leaf. */
export function mkSessionManager(s: LoadedSession, byId: Map<string, Any>, leaf: string | null, branch: Any[]): Any {
	return {
		getSessionFile: () => s.file,
		getSessionId: () => s.sessionId,
		getHeader: () => s.header,
		getEntries: () => s.entries,
		getLeafId: () => leaf,
		getEntry: (id: string) => byId.get(id),
		getBranch: () => branch,
		buildSessionProjection: () =>
			leaf === null ? { entries: [], messages: [] } : buildSessionProjection(s.entries as Any, leaf as Any),
	};
}

// ---------------------------------------------------------------- corpus

export type DocType = "C" | "E";

export interface Doc {
	/** Stable identity: session hash + entry + type + block/chunk + recipe. Deterministic across runs of the same source. */
	doc_id: string;
	session_hash: string;
	entry_id: string;
	doc_type: DocType;
	block_index: number;
	chunk_index: number;
	char_start: number;
	seq: number;
	created_at: number;
	tool: string | null;
	is_error: boolean;
	title: string;
	request_text: string;
	body: string;
	/** Lexical view indexed by FTS5: exact identifiers and error codes kept verbatim. */
	fts_text: string;
	/** Natural-language view given to the embedding model (e5 wants `passage: ...`). */
	embed_text: string;
	raw_chars: number;
	indexed_chars: number;
	truncated: boolean;
}

/** Fixed windows that never split a surrogate pair. Deterministic in the text alone. */
export function chunkChars(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP_CHARS): { index: number; start: number; text: string }[] {
	const out: { index: number; start: number; text: string }[] = [];
	const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
	const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
	for (let start = 0, i = 0; start < text.length; i++) {
		let end = Math.min(text.length, start + size);
		if (end < text.length && isHigh(text.charCodeAt(end - 1))) end--;
		out.push({ index: i, start, text: text.slice(start, end) });
		if (end >= text.length) break;
		let next = end - overlap;
		if (isLow(text.charCodeAt(next))) next--;
		start = Math.max(next, start + 1);
	}
	return out;
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Rough language of a reporting stratum, from characters only (no intent words, no stop lists): Vietnamese text uses letters that
 * English does not. Used to split metrics, never to skip a query.
 */
export function langOf(text: string): "vi" | "other" {
	return /[ăâđêôơưĂÂĐÊÔƠƯ]/.test(text) ? "vi" : "other";
}

/**
 * The corpus of one session: `C:` completed final answers of a user turn, `E:` tool results. Built over *all* persisted entries so the
 * index is built once; eligibility is decided per query by the as-of scope, never by the index.
 *
 * A conclusion is only what production accepts as one (`conclusionsOf`: `stopReason === "stop"`, assistant text, no tool call, nothing
 * after it in its turn). Progress text, an interrupted turn and a tool preamble are therefore never `C` documents.
 */
export function docsForSession(s: LoadedSession): { docs: Doc[]; conclusions: Map<string, string> } {
	const docs: Doc[] = [];
	const conclusions = new Map<string, string>();
	const byId = new Map(s.entries.map((e) => [e.id, e]));
	// One branch walk per distinct turn parent (a leaf), not per entry: conclusionsOf is branch-local.
	const parents = new Set<string | null>();
	for (const e of s.entries) if (e?.type === "message" && e.message?.role === "user") parents.add(e.parentId ?? null);
	// A branch also ends the last turn of a session: its final answer is a conclusion of that turn, with no later prompt to see it.
	const hasChild = new Set(s.entries.map((e) => e.parentId).filter((id): id is string => typeof id === "string"));
	for (const e of s.entries) if (!hasChild.has(e.id)) parents.add(e.id);
	for (const p of parents) for (const [id, req] of conclusionsOf(branchOf(byId, p))) conclusions.set(id, req);
	const seqOf = new Map(s.entries.map((e, i) => [e.id, i]));
	for (const [entryId, request] of conclusions) {
		const e = byId.get(entryId);
		if (!e) continue;
		for (const block of textBlocks(e).filter((b) => b.kind === "assistant")) {
		const text = block.text;
		const parts = chunkChars(text);
		parts.forEach((c) => {
			const body = c.text;
			const title = `answer to: "${flat(request).slice(0, 160)}"`;
			docs.push({
				doc_id: docId(s.hash, entryId, "C", block.blockIndex, c.index),
				session_hash: s.hash,
				entry_id: entryId,
				doc_type: "C",
				block_index: block.blockIndex,
				chunk_index: c.index,
				char_start: c.start,
				seq: seqOf.get(entryId) ?? -1,
				created_at: Date.parse(String(e.timestamp ?? "")) || 0,
				tool: null,
				is_error: false,
				title,
				request_text: flat(request),
				body,
				fts_text: `${title}\n${flat(request)}\n${body}`,
				embed_text: `Earlier conclusion of this session.\nQuestion: ${flat(request).slice(0, 400)}\nAnswer: ${body}`,
				raw_chars: text.length,
				indexed_chars: text.length,
				truncated: false,
			});
		});
		}
	}
	for (const e of s.entries) {
		const m = e?.type === "message" ? e.message : null;
		if (m?.role !== "toolResult") continue;
		for (const b of textBlocks(e)) {
			if (b.kind !== "tool_result" || !b.text) continue;
			const parts = chunkChars(b.text);
			const outcome = b.isError ? "an error" : "a result";
			for (const c of parts) {
				const tool = String(m.toolName ?? b.tool ?? "");
				docs.push({
					doc_id: docId(s.hash, e.id, "E", b.blockIndex, c.index),
					session_hash: s.hash,
					entry_id: e.id,
					doc_type: "E",
					block_index: b.blockIndex,
					chunk_index: c.index,
					char_start: c.start,
					seq: seqOf.get(e.id) ?? -1,
					created_at: Date.parse(String(e.timestamp ?? "")) || 0,
					tool: tool || null,
					is_error: !!b.isError,
					title: `tool result ${tool}${b.isError ? " error" : ""}`.trim(),
					request_text: "",
					body: c.text,
					fts_text: `${tool}${b.isError ? " error" : ""}\n${c.text}`,
					embed_text: `Tool output from ${tool || "a tool"}, ${outcome}.\nOutput: ${c.text}`,
					raw_chars: b.text.length,
					indexed_chars: b.text.length,
					truncated: false,
				});
			}
		}
	}
	return { docs, conclusions };
}

export function docId(sessionHash: string, entryId: string, type: DocType, blockIndex: number, chunkIndex: number): string {
	return `${shortHash(sessionHash)}:${entryId}:${type}:${blockIndex}:${chunkIndex}:${RECIPE_VERSION}`;
}

/** Build the probe's own FTS database over exactly `docs`, reusing the production schema and document insertion. */
export function buildCorpusDb(docs: Doc[], path: string): Db {
	if (new Set(docs.map((d) => d.session_hash)).size > 1) throw new Error("FTS corpus must contain only one session");
	if (path !== ":memory:" && existsSync(path)) throw new Error(`refusing to overwrite corpus: ${path}`);
	const db = openDb(path);
	const entries = new Map<string, { min: number; first: Any }>();
	for (const d of docs) {
		const cur = entries.get(d.entry_id);
		if (!cur || d.seq < cur.min) entries.set(d.entry_id, { min: d.seq, first: d });
	}
	db.exec("BEGIN");
	try {
		for (const d of docs) {
			insertDoc(db, {
				objectType: "chunk",
				objectId: d.doc_id,
				entryId: d.entry_id,
				blockIndex: d.block_index,
				chunkIndex: d.chunk_index,
				charStart: d.char_start,
				segmentId: null,
				kind: d.doc_type === "C" ? "assistant" : "tool_result",
				tool: d.tool,
				isError: d.is_error,
				title: d.title,
				requestText: d.request_text,
				body: d.body,
				identifiers: "",
				userTurn: null,
				seq: d.seq,
				createdAt: d.created_at,
				rawChars: d.raw_chars,
				indexedChars: d.indexed_chars,
				truncated: d.truncated,
			} satisfies DocRow);
		}
		const ev = db.prepare("INSERT OR IGNORE INTO events_seen(event_id, seq, entry_id, parent_id, user_turn, kind, timestamp, source_handle, segment_id, content_hash) VALUES(?,?,?,?,?,?,?,?,?,?)");
		for (const [entryId, { min }] of entries) ev.run(entryId, min, entryId, null, null, "probe", null, handleFor(entryId), null, sha(entryId));
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		db.close();
		throw err;
	}
	return db;
}

// ---------------------------------------------------------------- files and CLI

/** Every stage verifies the same frozen inputs; equal row counts are not evidence of artifact identity. */
export function verifyRun(run: string): Any {
	const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
	if (manifest.recipe_version !== RECIPE_VERSION) throw new Error("stale corpus recipe; collect a fresh run");
	if (!manifest.implementation_hashes) throw new Error("missing implementation provenance; collect a fresh run");
	for (const [name, hash] of Object.entries(manifest.implementation_hashes)) {
		if (sha(readFileSync(join(import.meta.dir, name), "utf8")) !== hash) throw new Error(`implementation changed during run: ${name}; collect a fresh run`);
	}
	for (const name of ["documents", "queries"]) {
		if (sha(readFileSync(join(run, `${name}.jsonl`), "utf8")) !== manifest.artifacts[name]) throw new Error(`stale ${name} artifact`);
	}
	return manifest;
}

export function frozenSource(q: Any): LoadedSession {
	const s = loadSessionFile(q.session_file);
	if (s.hash !== q.session_hash) throw new Error(`snapshot hash mismatch: ${q.query_id}`);
	if (s.entries[q.asof_seq]?.id !== q.entry_id) throw new Error(`snapshot sequence mismatch: ${q.query_id}`);
	return s;
}

export function quantiles(xs: number[]) {
	const sorted = [...xs].sort((a, b) => a - b);
	const at = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
	return { count: xs.length, p50: at(0.5), p95: at(0.95), total: xs.reduce((a, b) => a + b, 0) };
}

export function readJsonl<T = Any>(file: string): T[] {
	if (!existsSync(file)) return [];
	const out: T[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const t = line.trim();
		if (!t) continue;
		out.push(JSON.parse(t));
	}
	return out;
}

export function writeJsonl(file: string, rows: Iterable<Any>) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, [...rows].map((r) => JSON.stringify(r)).join("\n") + "\n");
}

export function writeJson(file: string, value: Any) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Minimal `--flag value` / `--flag` / repeated flag parser. Every path argument is required to be explicit: the probe never scans a
 * directory or a default location on its own.
 */
export function parseArgs(argv: string[], repeatable: string[] = ["--session"]) {
	const flags = new Map<string, string[]>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
		const eq = a.indexOf("=");
		const name = eq >= 0 ? a.slice(0, eq) : a;
		let value = eq >= 0 ? a.slice(eq + 1) : "";
		if (eq < 0 && i + 1 < argv.length && !argv[i + 1].startsWith("--")) value = argv[++i];
		if (!repeatable.includes(name)) {
			if (flags.has(name)) throw new Error(`duplicate flag: ${name}`);
		}
		flags.set(name, [...(flags.get(name) ?? []), value]);
	}
	const get = (name: string) => flags.get(name)?.at(-1);
	const all = (name: string) => flags.get(name) ?? [];
	return {
		get,
		all,
		require(name: string): string {
			const v = get(name);
			if (v === undefined || v === "") throw new Error(`missing required ${name}`);
			return v;
		},
		int(name: string, fallback: number): number {
			const v = get(name);
			if (v === undefined || v === "") return fallback;
			const n = Number(v);
			if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
			return n;
		},
	};
}

/** Peak RSS of this process so far, in bytes. */
export const peakRss = () => process.memoryUsage().rss;

export const ensureDir = (dir: string) => mkdirSync(dir, { recursive: true });

export { join, dirname };
