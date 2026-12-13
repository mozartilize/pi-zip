// PR-P0 — dataset extractor and correctness harness.
//
// Reads explicitly named Pi session JSONL files (or an explicitly named directory), rebuilds the *historical* model view before each
// user prompt with Pi's own buildSessionProjection, and writes a scratch run directory:
//   manifest.json    frozen source hashes, recipe/version/hardware, no private text
//   inventory.json   per-session totals and parse failures, no private text
//   documents.jsonl  the corpus (C: conclusions, E: tool evidence) — LOCAL ONLY
//   queries.jsonl    one row per replayed user prompt with its as-of eligibility — LOCAL ONLY (prompt text)
//   gold.template.jsonl  the labelling template to fill by hand — LOCAL ONLY
//   corpus.sqlite    the probe's own FTS index over exactly those documents
//   errors.jsonl     explicit failures (parse, replay, schema)
//
// Nothing here writes to the session files, an existing .memory.sqlite, pi-zip logs or ~/.pi.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { handleFor } from "../../src/handle.ts";
import { textBlocks } from "../../src/ledger/source.ts";
import { queryOf, userText } from "../../src/retrieval/search.ts";
import {
	type Any,
	CHUNK_CHARS,
	CHUNK_OVERLAP_CHARS,
	docsForSession,
	ensureDir,
	langOf,
	loadSessionFile,
	type LoadedSession,
	parseArgs,
	peakRss,
	RECIPE_VERSION,
	shortHash,
	sha,
	snapshotBefore,
	writeJson,
	writeJsonl,
} from "./lib.ts";

const a = parseArgs(process.argv.slice(2));
const out = resolve(a.require("--out"));
const seed = a.int("--seed", 42);
const maxSessions = a.int("--max-sessions", 0);

const files = [...a.all("--session")].map((p) => resolve(p));
const dirArg = a.get("--session-dir");
if (dirArg) {
	const dir = resolve(dirArg);
	if (!existsSync(dir)) throw new Error(`--session-dir does not exist: ${dir}`);
	for (const f of readdirSync(dir, { recursive: true }) as string[]) if (f.endsWith(".jsonl")) files.push(join(dir, f));
}
if (!files.length) throw new Error("pass at least one explicit --session, or an explicit --session-dir");

// Scratch-only, and never inside a session directory (a run must not sit next to, or overwrite, source data).
for (const f of files) {
	if (!isAbsolute(f)) throw new Error(`--session must be absolute: ${f}`);
	if (resolve(f).startsWith(out + "/")) throw new Error(`--out must not contain a source session: ${f}`);
}
if (existsSync(out) && readdirSync(out).length) throw new Error("--out must be a new or empty directory; artifacts must not mix");
ensureDir(join(out, "sources"));
console.log("Warning: scratch files contain private session content; review before sharing.");
const errors: Any[] = [];

/** Deterministic sample of `n` items: seeded Fisher-Yates over the sorted file list. */
function sample<T>(items: T[], n: number, seedValue: number): T[] {
	if (!n || n >= items.length) return items;
	const sorted = [...items].sort();
	let s = seedValue >>> 0;
	const rnd = () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	for (let i = sorted.length - 1; i > 0; i--) {
		const j = Math.floor(rnd() * (i + 1));
		[sorted[i], sorted[j]] = [sorted[j], sorted[i]];
	}
	return sorted.slice(0, n).sort();
}

const chosen = sample([...new Set(files)].sort(), maxSessions, seed);
const docs: Any[] = [];
const queries: Any[] = [];
const inventory: Any[] = [];

for (const file of chosen) {
	let s: LoadedSession;
	try {
		s = loadSessionFile(file);
	} catch (err) {
		errors.push({ where: "collect/load", file, error: String((err as Error).message ?? err) });
		continue;
	}
	for (const f of s.failures) errors.push({ where: "collect/parse", file, line: f.line, error: f.error });
	if (s.failures.some((f) => f.error === "no session header")) {
		errors.push({ where: "collect/schema", file, error: "session rejected: no header" });
		continue;
	}
	// Freeze the exact bytes used by every later phase. Reject a changed source, rather than comparing two versions.
	const frozen = readFileSync(file);
	if (sha(frozen.toString("utf8")) !== s.hash) {
		errors.push({ where: "collect/source-changed", file, error: "session rejected: source changed before snapshot" });
		continue;
	}
	const sourceFile = join(out, "sources", `${s.hash}.jsonl`);
	if (existsSync(sourceFile)) {
		errors.push({ where: "collect/duplicate-source", file, error: "identical source bytes already selected" });
		continue;
	}
	writeFileSync(sourceFile, frozen, { flag: "wx", mode: 0o600 });
	s.file = sourceFile;
	const built = docsForSession(s);
	docs.push(...built.docs);

	// The handles a prompt may name, resolved structurally (never by text matching).
	const handleMap = new Map(s.entries.map((e) => [handleFor(e.id), e.id]));
	let userTurns = 0;
	let eligibleQueries = 0;
	for (let i = 0; i < s.entries.length; i++) {
		const e = s.entries[i];
		const m = e?.type === "message" ? e.message : null;
		if (m?.role !== "user") continue;
		userTurns++;
		const text = textBlocks(e)
			.map((b) => b.text)
			.join("\n");
		if (!text.trim()) continue;
		const leaf = typeof e.parentId === "string" ? e.parentId : null;
		let snap: ReturnType<typeof snapshotBefore>;
		try {
			snap = snapshotBefore(s.entries, i, leaf);
		} catch (err) {
			errors.push({ where: "collect/replay", file, entry: e.id, error: String((err as Error).message ?? err) });
			continue;
		}
		const { scope } = snap;
		const usable = (id: string) => scope.branch.has(id) && scope.hidden.has(id) && !scope.visible.has(id);
		const conclusions = [...scope.conclusions.keys()].filter(usable);
		const evidence = [...scope.hidden.keys()].filter((id) => usable(id) && scope.entry(id)?.message?.role === "toolResult");
		const q = queryOf(text);
		// Production surfaces a named handle only when that entry is hidden on the branch; the probe keeps the same rule.
		const exact = [...new Set(q.handles.map((h) => handleMap.get(h)).filter((x): x is string => !!x && usable(x)))];
		eligibleQueries++;
		queries.push({
			query_id: `q:${shortHash(s.hash)}:${e.id}`,
			session_hash: s.hash,
			session_file: sourceFile,
			asof_seq: i,
			entry_id: e.id,
			branch_leaf_id: leaf,
			query_text: text,
			query_embed_text: userText(text),
			query_lang: langOf(text),
			handles: q.handles,
			exact_entry_ids: exact,
			eligible: { conclusions, evidence },
			stats: {
				branch: scope.branch.size,
				hidden: scope.hidden.size,
				conclusions: conclusions.length,
				evidence: evidence.length,
				compacted: scope.compacted,
				visible: scope.visible.size,
			},
		});
	}
	inventory.push({
		session_hash: s.hash,
		session_id_hash: shortHash(s.sessionId),
		file_hash: shortHash(file),
		bytes: s.bytes,
		mtime_ms: s.mtimeMs,
		tool_results: s.entries.filter((e) => e.message?.role === "toolResult").length,
		compactions: s.entries.filter((e) => e.type === "compaction").length,
		folds: s.entries.filter((e) => e.type === "context_edit").length,
		entries: s.entries.length,
		user_turns: userTurns,
		queries: eligibleQueries,
		documents: built.docs.length,
		conclusions: built.docs.filter((d: Any) => d.doc_type === "C").length,
		evidence: built.docs.filter((d: Any) => d.doc_type === "E").length,
		parse_failures: s.failures.length,
		raw_chars: s.bytes,
		indexed_chars: built.docs.reduce((n: number, d: Any) => n + d.body.length, 0),
		truncated_docs: built.docs.filter((d: Any) => d.truncated).length,
	});
}

// Deduplicate documents by stable id (a conclusion shared by two branches is one document).
const byId = new Map<string, Any>();
for (const d of docs) byId.set(d.doc_id, d);
const uniqueDocs = [...byId.values()].sort((x, y) => (x.doc_id < y.doc_id ? -1 : x.doc_id > y.doc_id ? 1 : 0));
const uniqueQueries = queries.sort((x, y) => (x.query_id < y.query_id ? -1 : x.query_id > y.query_id ? 1 : 0));

const manifest = {
	probe: "semantic-probe",
	recipe_version: RECIPE_VERSION,
	created_at: new Date().toISOString(),
	runtime: { bun: Bun.version, node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length },
	source_commit: gitHead(),
	seed,
	max_sessions: maxSessions,
	chunk: { chars: CHUNK_CHARS, overlap: CHUNK_OVERLAP_CHARS },
	sessions: inventory.map((i) => ({ hash: i.session_hash, bytes: i.bytes, mtime_ms: i.mtime_ms, entries: i.entries })),
	artifacts: { documents: sha(uniqueDocs.map((d) => JSON.stringify(d)).join("\n") + "\n"), queries: sha(uniqueQueries.map((q) => JSON.stringify(q)).join("\n") + "\n") },
	implementation_hashes: Object.fromEntries(["lib.ts", "evidence.ts", "passages.ts", "collect.ts", "retrieve-fts.ts", "retrieve-semantic.py", "embed.py", "evaluate.ts", "proxy-labels.ts"].map((name) => [name, sha(readFileSync(join(import.meta.dir, name), "utf8"))])),
	implementation_note: "Working-tree source hashes at collection; do not edit the implementation during a run.",
	counts: {
		sessions: inventory.length,
		queries: uniqueQueries.length,
		documents: uniqueDocs.length,
		conclusions: uniqueDocs.filter((d) => d.doc_type === "C").length,
		evidence: uniqueDocs.filter((d) => d.doc_type === "E").length,
		parse_failures: errors.filter((e) => e.where === "collect/parse").length,
		rejected_sessions: errors.filter((e) => e.where === "collect/schema").length,
	},
	peak_rss_bytes: peakRss(),
};

writeJson(join(out, "manifest.json"), manifest);
writeJson(join(out, "inventory.json"), { sessions: inventory, totals: manifest.counts });
writeJsonl(join(out, "documents.jsonl"), uniqueDocs);
writeJsonl(join(out, "queries.jsonl"), uniqueQueries);
writeJsonl(join(out, "errors.jsonl"), errors);
writeJsonl(
	join(out, "gold.template.jsonl"),
	uniqueQueries.map((q) => ({
		query_id: q.query_id,
		session_hash: q.session_hash,
		asof_seq: q.asof_seq,
		branch_leaf_id: q.branch_leaf_id,
		query_text: q.query_text,
		split: "",
		origin: "natural",
		history_needed: "",
		gold_entry_ids: [],
		gold_block_ids: [],
		answer_support: "",
		visibility: "",
		annotator: "",
		reviewed: false,
		support_spans: [],
	})),
);

console.log(`run: ${out}`);
console.log(`sessions=${manifest.counts.sessions} queries=${manifest.counts.queries} documents=${manifest.counts.documents} (C=${manifest.counts.conclusions} E=${manifest.counts.evidence})`);
console.log(`parse_failures=${manifest.counts.parse_failures} rejected_sessions=${manifest.counts.rejected_sessions} errors=${errors.length}`);
if (manifest.counts.queries === 0) console.log("no replayable user prompts: nothing to evaluate yet");

function gitHead(): string {
	try {
		const r = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe" });
		return r.stdout.toString().trim() || "unknown";
	} catch {
		return "unknown";
	}
}
