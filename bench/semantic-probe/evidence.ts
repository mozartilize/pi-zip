// Evidence selection for arm B2: the same FTS candidates as B, with a better excerpt per entry and less wasted budget.
//
//  - Match window: production window() starts at the FIRST query-term hit. B2 re-centres on the window with the largest IDF mass of
//    distinct query terms, read from the entry's whole source block (so a match straddling a chunk boundary is not cut), but anchored
//    inside the chunk BM25 ranked best. BM25 chooses WHERE (length-normalized, saturated); the window only refines the cut. Letting raw
//    IDF density roam the whole block let Vietnamese function words — "rare" in a mostly-English corpus — outvote the actual topic.
//  - Content dedup: entries whose excerpts are equal after word normalization share one slot; the next candidate fills the slot.
//  - Novelty: an excerpt whose word 8-grams are mostly already in the as-of visible projection (messages, compaction summary,
//    fold key lines) is demoted behind novel excerpts. Demoted, never dropped: the Retrieval Assistant may still need it.
// VISIBLE_COVERAGE was revised from 0.5 to 0.85 after a probe run: coverage of demoted excerpts split into 0.55-0.65 and >=0.89,
// and every excerpt in the lower group carried relevant novel text (script code, stack events, SQL results). Only near-fully visible
// excerpts are demoted now. This was chosen on observed data (not held-out): treat it as a dev setting.
import { fold } from "../../src/retrieval/search.ts";
import type { Any } from "./lib.ts";

export const B2_EXCERPT_CHARS = 1000; // B's chunk size: both arms spend the same excerpt budget
export const VISIBLE_COVERAGE = 0.85;
export const SHINGLE = 8;

export const flatText = (s: string) => s.replace(/\s+/g, " ").trim();
const WORD = /[\p{L}\p{N}_]+/gu;
export const wordsOf = (s: string): string[] => (s.match(WORD) ?? []).map((w) => fold(w.toLowerCase()));
export const excerptKey = (s: string) => wordsOf(s).join(" ");

/** Inverse document frequency of each term over `texts` (smoothed; a term in every text still weighs > 0). */
export function idfOf(terms: string[], texts: Iterable<Set<string>>): Map<string, number> {
	const all = [...texts];
	const out = new Map<string, number>();
	for (const t of new Set(terms.map((x) => fold(x.toLowerCase())))) {
		const df = all.filter((ws) => ws.has(t)).length;
		out.set(t, Math.log(1 + all.length / (1 + df)));
	}
	return out;
}

/** About `n` characters of the flattened text covering the largest IDF mass of distinct query terms (two-pointer, O(hits)). */
export function bestWindow(text: string, terms: string[], idf: Map<string, number>, n: number, anchor?: { from: number; to: number }): { excerpt: string; start: number } {
	const flat = flatText(text);
	if (flat.length <= n) return { excerpt: flat, start: 0 };
	const want = new Set(terms.map((t) => fold(t.toLowerCase())));
	const hits: { at: number; term: string }[] = [];
	for (const m of flat.matchAll(WORD)) {
		const w = fold(m[0].toLowerCase());
		if (want.has(w)) hits.push({ at: m.index ?? 0, term: w });
	}
	const lead = Math.min(80, Math.floor(n / 3));
	const clampStart = (at: number) => Math.max(0, Math.min(flat.length - n, at - lead));
	const anchors = anchor ? hits.filter((h) => h.at >= anchor.from && h.at < anchor.to) : hits;
	if (!anchors.length) {
		const start = clampStart((anchor?.from ?? 0) + lead);
		return { excerpt: flat.slice(start, start + n), start };
	}
	const weight = (t: string) => idf.get(t) ?? 1;
	const counts = new Map<string, number>();
	let lo = 0, hi = 0, score = 0;
	let best = { score: -1, start: 0 };
	for (const a of anchors) {
		const start = clampStart(a.at);
		while (hi < hits.length && hits[hi].at + hits[hi].term.length <= start + n) {
			const c = counts.get(hits[hi].term) ?? 0;
			if (c === 0) score += weight(hits[hi].term);
			counts.set(hits[hi].term, c + 1);
			hi++;
		}
		while (lo < hi && hits[lo].at < start) {
			const c = counts.get(hits[lo].term)! - 1;
			if (c === 0) score -= weight(hits[lo].term);
			counts.set(hits[lo].term, c);
			lo++;
		}
		if (score > best.score + 1e-9) best = { score, start };
	}
	return { excerpt: flat.slice(best.start, best.start + n), start: best.start };
}

/** The winning chunk's raw [start, end) offsets, mapped onto the whitespace-flattened block. */
export function chunkRange(text: string, doc: Any): { from: number; to: number } | undefined {
	if (typeof doc?.char_start !== "number" || typeof doc?.body !== "string") return undefined;
	const at = (i: number) => text.slice(0, i).replace(/\s+/g, " ").replace(/^ /, "").length;
	return { from: at(doc.char_start), to: at(doc.char_start + doc.body.length) };
}

/** Text the model could read at that moment: message text, thinking, tool-call arguments and summaries. */
export function projectionText(messages: Any[]): string {
	const out: string[] = [];
	for (const m of messages ?? []) {
		if (typeof m?.summary === "string") out.push(m.summary);
		const c = m?.content;
		if (typeof c === "string") out.push(c);
		else if (Array.isArray(c)) for (const b of c) out.push(b?.text ?? b?.thinking ?? (b?.arguments ? JSON.stringify(b.arguments) : ""));
	}
	return out.join("\n");
}

export interface VisibleIndex {
	shingles: Set<string>;
	joined: string;
}

export function visibleIndex(text: string): VisibleIndex {
	const ws = wordsOf(text);
	const shingles = new Set<string>();
	for (let i = 0; i + SHINGLE <= ws.length; i++) shingles.add(ws.slice(i, i + SHINGLE).join(" "));
	return { shingles, joined: ` ${ws.join(" ")} ` };
}

/** Share of an excerpt's word 8-grams already visible (a short excerpt counts as visible only when it appears whole). */
export function visibleCoverage(excerpt: string, v: VisibleIndex): number {
	const ws = wordsOf(excerpt);
	if (!ws.length) return 1;
	if (ws.length < SHINGLE) return v.joined.includes(` ${ws.join(" ")} `) ? 1 : 0;
	let seen = 0, total = 0;
	for (let i = 0; i + SHINGLE <= ws.length; i++) {
		total++;
		if (v.shingles.has(ws.slice(i, i + SHINGLE).join(" "))) seen++;
	}
	return seen / total;
}

/** A block's source text from its overlapping chunks (the chunker covers the block contiguously). */
export function reconstructBlock(chunks: Any[]): string {
	let text = "";
	for (const c of [...chunks].sort((x, y) => x.char_start - y.char_start)) text = text.slice(0, c.char_start) + c.body;
	return text;
}

export interface Candidate {
	entry_id: string;
	doc: Any;
	text: string;
	exact: boolean;
	fts_rank: number | null;
	score: number | null;
}

/**
 * Exact handles first (never dropped or demoted), then FTS order with content dedup; novel excerpts before mostly-visible ones.
 * Stops after `poolK` non-exact entries survive dedup.
 */
export function selectEvidence(cands: Candidate[], terms: string[], idf: Map<string, number>, visible: VisibleIndex, poolK: number) {
	const keys = new Set<string>();
	const exact: Any[] = [], novel: Any[] = [], seenBefore: Any[] = [];
	let duplicates = 0;
	for (const c of cands) {
		if (!c.exact && novel.length + seenBefore.length >= poolK) break;
		const w = bestWindow(c.text, terms, idf, B2_EXCERPT_CHARS, chunkRange(c.text, c.doc));
		const key = excerptKey(w.excerpt);
		if (!c.exact && keys.has(key)) {
			duplicates++;
			continue;
		}
		keys.add(key);
		const coverage = visibleCoverage(w.excerpt, visible);
		const item = {
			doc_id: c.doc.doc_id, entry_id: c.entry_id, session_hash: c.doc.session_hash, exact: c.exact, fts_rank: c.fts_rank, score: c.score,
			excerpt: w.excerpt, block_index: c.doc.block_index, flat_start: w.start, visible_coverage: coverage,
			demoted: !c.exact && coverage >= VISIBLE_COVERAGE,
		};
		(c.exact ? exact : item.demoted ? seenBefore : novel).push(item);
	}
	return { pool: [...exact, ...novel, ...seenBefore], duplicates };
}
