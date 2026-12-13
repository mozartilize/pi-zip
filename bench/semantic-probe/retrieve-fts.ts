// A calls production Ledger/retrieve on the exact historical prefix. B uses the shared B/C/D document recipe.
// A -> B changes both recipe and corpus; only B -> D isolates the semantic contribution.
// B2 = B's candidates with evidence.ts selection (match window, content dedup, novelty demotion): B -> B2 isolates that selection.
// B3 = passages.ts: ingest-deduplicated chunk index, BM25 passages under B's character budget (B -> B3: entry unit -> passage unit).
import { join, resolve } from "node:path";
import { Ledger } from "../../src/ledger/projector.ts";
import { ftsSearchIn, matchExpr } from "../../src/ledger/fts.ts";
import { textBlocks } from "../../src/ledger/source.ts";
import { queryOf, retrieve } from "../../src/retrieval/search.ts";
import { type Candidate, idfOf, projectionText, selectEvidence, visibleIndex, wordsOf } from "./evidence.ts";
import { blockReader, dedupCorpus, type PassageCandidate, selectPassages } from "./passages.ts";
import { type Any, buildCorpusDb, frozenSource, parseArgs, quantiles, readJsonl, snapshotBefore, verifyRun, writeJson, writeJsonl } from "./lib.ts";

const a = parseArgs(process.argv.slice(2));
const run = resolve(a.require("--run"));
const manifest = verifyRun(run);
const arms = (a.get("--arms") ?? "A,B").split(",");
if (arms.some((arm) => !["A", "B", "B2", "B3"].includes(arm))) throw new Error("FTS arms must be among A, B, B2, B3");
const poolK = a.int("--candidate-topk", 30);
if (!Number.isInteger(poolK) || poolK < 8) throw new Error("candidate-topk must be an integer >= 8");
const queries = readJsonl<Any>(join(run, "queries.jsonl"));
const documents = readJsonl<Any>(join(run, "documents.jsonl"));
const sessions = new Map<string, ReturnType<typeof frozenSource>>();
const out: Any[] = [];
const wordSets = new Map<string, Set<string>>();
const wordSet = (d: Any) => {
	let ws = wordSets.get(d.doc_id);
	if (!ws) wordSets.set(d.doc_id, (ws = new Set(wordsOf(d.body))));
	return ws;
};
const timing: Record<string, number[]> = {};
for (const q of queries) {
	if (!sessions.has(q.session_hash)) sessions.set(q.session_hash, frozenSource(q));
	const s = sessions.get(q.session_hash)!;
	const prefix = { ...s, entries: s.entries.slice(0, q.asof_seq) };
	const { scope, projection } = snapshotBefore(s.entries, q.asof_seq, q.branch_leaf_id);
	const prefixById = new Map(prefix.entries.map((e: Any) => [e.id, e]));
	const blockText = (d: Any) => textBlocks(prefixById.get(d.entry_id)).find((b) => b.blockIndex === d.block_index)?.text ?? d.body;
	const localDocs = documents.filter((d) => d.session_hash === q.session_hash && d.seq < q.asof_seq && scope.branch.has(d.entry_id));
	for (const arm of arms) {
		const started = performance.now();
		let pool: Any[];
		if (arm === "A") {
			const ledger = Ledger.open(prefix, ":memory:");
			try {
				ledger.reconcile(prefix);
				// The first 8 match production's default candidate cap, except handles have an independent exact-source budget.
				pool = retrieve(ledger.db, queryOf(q.query_text), scope, { candidates: poolK, expand: 6, excerptChars: 1200, ftsRows: 400 }).evidence.map((e, i) => ({
					doc_id: `head:${q.session_hash}:${e.entryId}`, entry_id: e.entryId, session_hash: q.session_hash,
					exact: e.exact, fts_rank: e.exact ? null : i + 1, score: null, excerpt: e.excerpt,
					head_evidence: e,
				}));
			} finally { ledger.close(); }
		} else if (arm === "B3") {
			const eligible = new Set<string>([...q.eligible.conclusions, ...q.eligible.evidence]);
			const unique = dedupCorpus(localDocs, eligible);
			const db = buildCorpusDb(unique, ":memory:");
			try {
				const match = matchExpr(queryOf(q.query_text).tokens);
				const hits = match ? ftsSearchIn(db, match, eligible, unique.length + 1, ["assistant", "tool_result"]) : [];
				const byDoc = new Map(unique.map((d) => [d.doc_id, d]));
				const cands: PassageCandidate[] = [];
				for (const id of q.exact_entry_ids) {
					const d = localDocs.find((d) => d.entry_id === id);
					if (d) cands.push({ doc: d, exact: true, fts_rank: null, score: null });
				}
				let rank = 0;
				for (const h of hits) cands.push({ doc: byDoc.get(String(h.object_id)), exact: false, fts_rank: ++rank, score: -Number(h.rank) });
				pool = selectPassages(cands, blockReader(localDocs));
			} finally { db.close(); }
		} else {
			// A fresh single-session/branch/prefix index prevents other sessions and future documents changing BM25 statistics.
			const db = buildCorpusDb(localDocs, ":memory:");
			try {
				const eligible = new Set<string>([...q.eligible.conclusions, ...q.eligible.evidence]);
				const match = matchExpr(queryOf(q.query_text).tokens);
				// Rank all eligible chunks before entry dedup: no arbitrary row cap may eat the distinct-entry pool.
				const hits = match ? ftsSearchIn(db, match, eligible, localDocs.length + 1, ["assistant", "tool_result"]) : [];
				const byDoc = new Map(localDocs.map((d) => [d.doc_id, d]));
				if (arm === "B2") {
					const terms = queryOf(q.query_text).tokens;
					const idf = idfOf(terms, localDocs.filter((d) => eligible.has(d.entry_id)).map(wordSet));
					const cands: Candidate[] = [];
					const seen = new Set<string>();
					for (const id of q.exact_entry_ids) {
						const d = localDocs.find((d) => d.entry_id === id);
						if (!d || seen.has(id)) continue;
						seen.add(id);
						cands.push({ entry_id: id, doc: d, text: blockText(d), exact: true, fts_rank: null, score: null });
					}
					let rank = 0;
					for (const h of hits) {
						const id = String(h.entry_id);
						if (seen.has(id)) continue;
						seen.add(id);
						const d = byDoc.get(String(h.object_id));
						cands.push({ entry_id: id, doc: d, text: blockText(d), exact: false, fts_rank: ++rank, score: -Number(h.rank) });
					}
					const sel = selectEvidence(cands, terms, idf, visibleIndex(projectionText(projection.messages)), poolK);
					const ms = performance.now() - started;
					(timing[arm] ??= []).push(ms);
					out.push({ query_id: q.query_id, arm, pool: sel.pool, duplicates: sel.duplicates, ms, artifacts: manifest.artifacts, recipe_version: manifest.recipe_version });
					continue;
				}
				const selected = new Map<string, { doc: Any; exact: boolean; score: number | null }>();
				for (const id of q.exact_entry_ids) {
					const d = localDocs.find((d) => d.entry_id === id);
					if (d) selected.set(id, { doc: d, exact: true, score: null });
				}
				let n = 0;
				for (const h of hits) {
					if (selected.has(h.entry_id!)) continue;
					if (n++ >= poolK) break;
					selected.set(h.entry_id!, { doc: byDoc.get(String(h.object_id)), exact: false, score: -Number(h.rank) });
				}
				let rank = 0;
				pool = [...selected.values()].map(({ doc: d, exact, score }) => ({
					doc_id: d.doc_id, entry_id: d.entry_id, session_hash: d.session_hash, score, exact,
					fts_rank: exact ? null : ++rank, excerpt: d.body, block_index: d.block_index, char_start: d.char_start,
				}));
			} finally { db.close(); }
		}
		const ms = performance.now() - started;
		(timing[arm] ??= []).push(ms);
		out.push({ query_id: q.query_id, arm, pool, ms, artifacts: manifest.artifacts, recipe_version: manifest.recipe_version });
	}
}
writeJsonl(join(run, "fts_hits.jsonl"), out);
writeJson(join(run, "timing.fts.json"), { arms, pool_k: poolK, queries: queries.length,
	prefix_index_and_search_ms: Object.fromEntries(Object.entries(timing).map(([k, xs]) => [k, quantiles(xs)])),
	note: "Includes historical prefix indexing; not warm production search latency." });
console.log(`FTS: ${queries.length} queries, arms ${arms.join(",")}; ${JSON.stringify(Object.fromEntries(Object.entries(timing).map(([k, xs]) => [k, quantiles(xs)])))}`);
