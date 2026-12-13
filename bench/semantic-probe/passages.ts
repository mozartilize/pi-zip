// Arm B3: passage-level retrieval. One scoring function (BM25 over chunks) decides both WHICH entry and WHICH part of it.
//  - Ingest dedup: chunks with identical word content are indexed once, so a repeated output neither takes two slots nor inflates
//    BM25 document frequency. The stored copy points at the most recent eligible entry containing it.
//  - Selection: chunks in BM25 order fill a character budget equal to B's (8 chunks x 1,000 chars). One entry may contribute several
//    chunks; overlapping or adjacent chunks of one block merge into one passage and pay only for their new characters.
// No other parameters: no separate window scorer, no visibility threshold. Deciding what is needed stays with the Retrieval Assistant.
import { excerptKey, flatText, reconstructBlock } from "./evidence.ts";
import { type Any, CHUNK_CHARS } from "./lib.ts";

export const B3_BUDGET_CHARS = 8 * CHUNK_CHARS;
export const PASSAGE_SEPARATOR = " … ";

/** One indexed row per distinct chunk content; the representative is the latest eligible member (else the latest member). */
export function dedupCorpus(docs: Any[], eligible: Set<string>): Any[] {
	const groups = new Map<string, Any[]>();
	for (const d of docs) {
		const key = excerptKey(d.body) || `doc:${d.doc_id}`; // wordless chunks are never merged
		groups.set(key, [...(groups.get(key) ?? []), d]);
	}
	const rank = (d: Any) => [eligible.has(d.entry_id) ? 1 : 0, d.seq, d.doc_id] as const;
	const better = (a: Any, b: Any) => {
		const [x, y] = [rank(a), rank(b)];
		return x[0] !== y[0] ? x[0] > y[0] : x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2];
	};
	return [...groups.values()].map((g) => g.reduce((best, d) => (better(d, best) ? d : best)));
}

export interface PassageCandidate {
	doc: Any;
	exact: boolean;
	fts_rank: number | null;
	score: number | null;
}

type Span = [number, number];
const covered = (spans: Span[], [s, e]: Span) => {
	let n = 0;
	for (const [a, b] of spans) n += Math.max(0, Math.min(b, e) - Math.max(a, s));
	return n;
};
const merge = (spans: Span[]): Span[] => {
	const out: Span[] = [];
	for (const [s, e] of [...spans].sort((x, y) => x[0] - y[0])) {
		const last = out[out.length - 1];
		if (last && s <= last[1]) last[1] = Math.max(last[1], e); // overlapping or touching: one passage
		else out.push([s, e]);
	}
	return out;
};

/**
 * Exact handles first (always kept), then BM25 order. A chunk that does not fit the remaining budget is skipped and a later,
 * smaller one may still fit. `blockOf(doc)` returns the raw text of the doc's source block (chunk offsets index into it).
 */
export function selectPassages(cands: PassageCandidate[], blockOf: (doc: Any) => string, budget = B3_BUDGET_CHARS): Any[] {
	const spans = new Map<string, Span[]>();
	const items = new Map<string, Any>();
	let used = 0;
	for (const c of cands) {
		const d = c.doc;
		const key = `${d.entry_id}\t${d.block_index}`;
		const span: Span = [d.char_start, d.char_start + d.body.length];
		const have = spans.get(key) ?? [];
		const added = span[1] - span[0] - covered(merge(have), span);
		if (added <= 0) continue;
		if (!c.exact && used + added > budget) continue;
		used += added;
		spans.set(key, [...have, span]);
		if (!items.has(d.entry_id))
			items.set(d.entry_id, { doc_id: d.doc_id, entry_id: d.entry_id, session_hash: d.session_hash, exact: c.exact, fts_rank: c.fts_rank, score: c.score, blocks: new Set<number>() });
		items.get(d.entry_id).blocks.add(d.block_index);
	}
	return [...items.values()].map(({ blocks, ...item }) => {
		const passages = [...blocks].sort((a, b) => a - b).flatMap((block_index) => {
			const raw = blockOf({ ...item, block_index });
			return merge(spans.get(`${item.entry_id}\t${block_index}`)!).map(([start, end]) => ({ block_index, start, end, text: flatText(raw.slice(start, end)) }));
		});
		return { ...item, passages, excerpt: passages.map((p) => p.text).join(PASSAGE_SEPARATOR), chars: passages.reduce((n, p) => n + p.end - p.start, 0) };
	});
}

/** Raw block text rebuilt from all of the entry's chunks (including copies that ingest dedup did not index). */
export function blockReader(docs: Any[]): (doc: Any) => string {
	const chunks = new Map<string, Any[]>();
	for (const d of docs) {
		const key = `${d.session_hash}\t${d.entry_id}\t${d.block_index}`;
		chunks.set(key, [...(chunks.get(key) ?? []), d]);
	}
	const cache = new Map<string, string>();
	return (doc) => {
		const key = `${doc.session_hash}\t${doc.entry_id}\t${doc.block_index}`;
		if (!cache.has(key)) cache.set(key, reconstructBlock(chunks.get(key) ?? []));
		return cache.get(key)!;
	};
}
