// Strict matched-query evaluation. Entry hit rates are not evidence-span accuracy or downstream answer quality.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { handleFor } from "../../src/handle.ts";
import { type Any, parseArgs, quantiles, readJsonl, verifyRun, writeJson, writeJsonl } from "./lib.ts";
import { flatText, reconstructBlock } from "./evidence.ts";
import { B3_BUDGET_CHARS, PASSAGE_SEPARATOR } from "./passages.ts";

export function rankPool(arm: string, byArm: Map<string, Any[]>, topk = Infinity, rrfK = 60): Any[] {
	if (arm !== "D") {
		if (!byArm.has(arm)) throw new Error(`missing arm ${arm}`);
		const pool = byArm.get(arm)!;
		const exact = pool.filter((p) => p.exact), rest = pool.filter((p) => !p.exact);
		// B3 is already cut by its character budget at retrieval; an entry count does not apply to it.
		return arm === "B3" ? [...exact, ...rest] : [...exact, ...rest].slice(0, Math.max(topk, exact.length));
	}
	if (!byArm.has("B") || !byArm.has("C")) throw new Error("hybrid requires BOTH B and C; no fallback");
	const b = byArm.get("B")!, c = byArm.get("C")!;
	const exact = new Map<string, Any>();
	for (const p of [...b, ...c]) if (p.exact) exact.set(p.entry_id, exact.get(p.entry_id) ?? p);
	const scores = new Map<string, Any>();
	for (const [side, pool] of [["fts", b], ["vector", c]] as const) {
		let rank = 0;
		for (const p of pool) {
			if (p.exact) continue;
			rank++;
			if (exact.has(p.entry_id)) continue;
			const item = scores.get(p.entry_id) ?? { ...p, rrf_score: 0, contributions: {}, winning_rank: Infinity };
			item.rrf_score += 1 / (rrfK + rank);
			item.contributions[side] = { rank, doc_id: p.doc_id, score: p.score };
			// One shared excerpt budget. Use the better-ranked winning chunk; FTS wins a tie, not the whole source entry.
			if (rank < item.winning_rank) {
				for (const key of ["doc_id", "excerpt", "block_index", "char_start"]) item[key] = p[key];
				item.winning_rank = rank;
			}
			scores.set(p.entry_id, item);
		}
	}
	const ranked = [...scores.values()].sort((x, y) => y.rrf_score - x.rrf_score || x.entry_id.localeCompare(y.entry_id));
	return [...exact.values(), ...ranked].slice(0, Math.max(topk, exact.size));
}

export function validateLabels(labels: Any[], queries: Any[]): void {
	const qs = new Map(queries.map((q) => [q.query_id, q]));
	const seen = new Set<string>(), splits = new Map<string, Set<string>>();
	for (const g of labels) {
		const q = qs.get(g.query_id);
		if (!q || q.session_hash !== g.session_hash || seen.has(g.query_id)) throw new Error("unknown, duplicate or mismatched label");
		seen.add(g.query_id);
		if (["dev", "test"].includes(g.split)) {
			const set = splits.get(g.session_hash) ?? new Set<string>(); set.add(g.split); splits.set(g.session_hash, set);
		}
		if (g.history_needed === "yes" && !(g.gold_entry_ids?.length)) throw new Error("positive label without source");
		const eligible = new Set([...q.eligible.conclusions, ...q.eligible.evidence, ...q.exact_entry_ids]);
		if ((g.gold_entry_ids ?? []).some((id: string) => !eligible.has(id))) throw new Error("gold source outside as-of hidden scope");
	}
	if ([...splits.values()].some((s) => s.size > 1)) throw new Error("dev/test sessions overlap");
}

export function adoptionDecision(labels: Any[], delta: Any, minPositives = 50): Any {
	const positives = labels.filter((g) => g.reviewed === true && g.annotator && g.annotator !== "mechanical" &&
		g.origin === "natural" && !g.diagnostic_only && g.split === "test" && g.history_needed === "yes");
	if (positives.length < minPositives || new Set(positives.map((g) => g.session_hash)).size < 2 || !delta?.source_hit_at_8_ci95) {
		return { verdict: "INCONCLUSIVE", reason: `${positives.length} human-reviewed natural held-out positives; need >=${minPositives} across >=2 sessions. Proxy overlap cannot authorize adoption.` };
	}
	if (delta.source_hit_at_8_ci95[0] > 0 && delta.source_hit_at_8_delta >= .05) return { verdict: "GO", reason: "held-out source-hit gain; grounded downstream evaluation still required before integration" };
	if (delta.source_hit_at_8_ci95[1] < 0) return { verdict: "NO-GO", reason: "held-out source-hit regression" };
	return { verdict: "INCONCLUSIVE", reason: "no statistically supported material gain; do not integrate" };
}

export function evaluateRun(run: string, arms: string[], topk = 8, rrfK = 60, bootstrapN = 1000, seed = 42, labelsPath?: string): Any {
	const manifest = verifyRun(run);
	if (arms.some((arm) => !["A", "B", "B2", "B3", "C", "D"].includes(arm))) throw new Error("unknown arm");
	if (!Number.isInteger(topk) || topk < 1 || rrfK <= 0) throw new Error("invalid evidence cap or RRF constant");
	const queries = readJsonl<Any>(join(run, "queries.jsonl")), docs = readJsonl<Any>(join(run, "documents.jsonl"));
	const docOf = new Map(docs.map((d) => [d.doc_id, d]));
	const blockChunks = new Map<string, Any[]>();
	for (const d of docs) {
		const key = `${d.session_hash}\t${d.entry_id}\t${d.block_index}`;
		blockChunks.set(key, [...(blockChunks.get(key) ?? []), d]);
	}
	const flatBlock = new Map<string, string>();
	const blockOf = (d: Any) => {
		const key = `${d.session_hash}\t${d.entry_id}\t${d.block_index}`;
		if (!flatBlock.has(key)) flatBlock.set(key, flatText(reconstructBlock(blockChunks.get(key) ?? [])));
		return flatBlock.get(key)!;
	};
	const queryOf = new Map(queries.map((q) => [q.query_id, q]));
	if (queryOf.size !== queries.length || docOf.size !== docs.length) throw new Error("duplicate query/document ID");
	const required = new Set(arms.flatMap((arm) => arm === "D" ? ["B", "C"] : [arm]));
	if (required.has("C")) {
		const meta = JSON.parse(readFileSync(join(run, "embed_meta.json"), "utf8"));
		if (JSON.stringify(meta.artifacts) !== JSON.stringify(manifest.artifacts) || meta.recipe_version !== manifest.recipe_version) throw new Error("stale embedding provenance");
	}
	const pools = new Map<string, Map<string, Any[]>>();
	const rows = [...readJsonl<Any>(join(run, "fts_hits.jsonl")), ...readJsonl<Any>(join(run, "vector_hits.jsonl"))];
	for (const row of rows) {
		if (!required.has(row.arm)) continue;
		const q = queryOf.get(row.query_id);
		if (!q || JSON.stringify(row.artifacts) !== JSON.stringify(manifest.artifacts) || row.recipe_version !== manifest.recipe_version) throw new Error("stale or unknown retrieval row");
		const byArm = pools.get(q.query_id) ?? new Map<string, Any[]>();
		if (byArm.has(row.arm)) throw new Error("duplicate retrieval row");
		const seen = new Set<string>(), eligible = new Set([...q.eligible.conclusions, ...q.eligible.evidence, ...q.exact_entry_ids]);
		for (const p of row.pool) {
			if (seen.has(p.entry_id) || p.session_hash !== q.session_hash || !eligible.has(p.entry_id)) throw new Error("retrieval source leaked, duplicated or outside as-of scope");
			seen.add(p.entry_id);
			if (p.exact !== q.exact_entry_ids.includes(p.entry_id)) throw new Error("inconsistent exact handle flag");
			if (row.arm === "A") {
				if ((!p.exact && !q.eligible.conclusions.includes(p.entry_id)) || p.head_evidence?.entryId !== p.entry_id || p.head_evidence?.excerpt !== p.excerpt) throw new Error("invalid production evidence");
			} else {
				const d = docOf.get(p.doc_id);
				if (!d || d.session_hash !== q.session_hash || d.entry_id !== p.entry_id || d.seq >= q.asof_seq) throw new Error("invalid document mapping");
				// B2 quotes a window of the whole source block; B3 quotes passages of the entry's blocks; other arms quote the winning chunk.
				if (row.arm === "B3") {
					if (!p.passages?.length || p.excerpt !== p.passages.map((x: Any) => x.text).join(PASSAGE_SEPARATOR)) throw new Error("B3 excerpt does not match its passages");
					for (const x of p.passages) if (!x.text || !blockOf({ ...d, block_index: x.block_index }).includes(x.text)) throw new Error("excerpt is not source text");
				} else if (row.arm === "B2" ? !blockOf(d).includes(p.excerpt) : p.excerpt !== d.body) throw new Error("excerpt is not source text");
			}
			// Production window() adds up to two ellipsis markers outside its 1,200-character content budget.
			if (typeof p.excerpt !== "string" || (row.arm !== "B3" && p.excerpt.length > (row.arm === "A" ? 1202 : 1200))) throw new Error("evidence excerpt exceeds budget");
		}
		if (q.exact_entry_ids.some((id: string) => !seen.has(id))) throw new Error("explicit handle lost");
		if (row.arm === "B3") {
			const chars = (ps: Any[]) => ps.reduce((n, p) => n + p.passages.reduce((m: number, x: Any) => m + x.text.length, 0), 0);
			if (chars(row.pool) > Math.max(B3_BUDGET_CHARS, chars(row.pool.filter((p: Any) => p.exact)))) throw new Error("evidence excerpt exceeds budget");
		}
		byArm.set(row.arm, row.pool); pools.set(q.query_id, byArm);
	}
	for (const q of queries) for (const arm of required) if (!pools.get(q.query_id)?.has(arm)) throw new Error(`missing ${arm} result for ${q.query_id}; matched-query scoring required`);
	const file = labelsPath ?? (existsSync(join(run, "gold.jsonl")) ? join(run, "gold.jsonl") : join(run, "gold.proxy.jsonl"));
	if (labelsPath && !existsSync(file)) throw new Error("explicit labels file does not exist");
	const labels = readJsonl<Any>(file);
	validateLabels(labels, queries);
	const isHuman = (g: Any) => g.reviewed === true && g.annotator && g.annotator !== "mechanical" && !g.diagnostic_only && !String(g.origin).startsWith("proxy");
	const heldout = labels.filter((g) => isHuman(g) && g.split === "test" && g.origin === "natural");
	const positives = heldout.filter((g) => g.history_needed === "yes"), negatives = heldout.filter((g) => g.history_needed === "no");
	const diagnostic = labels.filter((g) => g.diagnostic_only === true && g.proxy_match === true);
	const ranked = new Map<string, Map<string, Any[]>>();
	const results: Any[] = [];
	for (const q of queries) {
		const byArm = new Map<string, Any[]>();
		for (const arm of arms) {
			const pool = rankPool(arm, pools.get(q.query_id)!, Infinity, rrfK), evidence = rankPool(arm, pools.get(q.query_id)!, topk, rrfK);
			byArm.set(arm, evidence);
			results.push({ query_id: q.query_id, session_hash: q.session_hash, arm, entries: evidence.map((p) => p.entry_id),
				handles: evidence.map((p) => handleFor(p.entry_id)), evidence, pool_size: pool.length,
				artifacts: manifest.artifacts, recipe_version: manifest.recipe_version });
		}
		ranked.set(q.query_id, byArm);
	}
	const evidence = (qid: string, arm: string) => ranked.get(qid)!.get(arm)!;
	const hit = (g: Any, arm: string, k: number) => evidence(g.query_id, arm).slice(0, k).some((p) => g.gold_entry_ids.includes(p.entry_id));
	const rr = (g: Any, arm: string) => { const n = evidence(g.query_id, arm).slice(0, 8).findIndex((p) => g.gold_entry_ids.includes(p.entry_id)); return n < 0 ? 0 : 1/(n+1); };
	const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a+b, 0)/xs.length : null;
	function metrics(gs: Any[], arm: string): Any {
		const spanLabels = gs.filter((g) => g.support_spans?.length);
		return { n: gs.length,
			source_hit_at_1: mean(gs.map((g) => +hit(g, arm, 1))), source_hit_at_3: mean(gs.map((g) => +hit(g, arm, 3))),
			source_hit_at_8: mean(gs.map((g) => +hit(g, arm, 8))), mrr_at_8: mean(gs.map((g) => rr(g, arm))),
			empty_result_rate: mean(gs.map((g) => +(evidence(g.query_id, arm).length === 0))),
			no_gold_hit_at_8: mean(gs.map((g) => +!hit(g, arm, 8))),
			excerpt_support_n: spanLabels.length,
			excerpt_support_at_8: mean(spanLabels.map((g) => +g.support_spans.some((span: Any) => evidence(g.query_id, arm).slice(0, 8)
				.some((p) => p.entry_id === span.entry_id && p.excerpt.toLowerCase().includes(span.text.toLowerCase()))))),
			gold_in_pool: mean(gs.map((g) => +rankPool(arm, pools.get(g.query_id)!, Infinity, rrfK).some((p) => g.gold_entry_ids.includes(p.entry_id)))),
		};
	}
	function delta(gs: Any[]): Any {
		if (!gs.length || !arms.includes("B") || !arms.includes("D")) return null;
		const groups = new Map<string, Any[]>();
		for (const g of gs) groups.set(g.session_hash, [...(groups.get(g.session_hash) ?? []), g]);
		const sessions = [...groups.keys()].sort(); let state = seed >>> 0;
		const random = () => { state = (Math.imul(state,1664525)+1013904223)>>>0; return state/4294967296; };
		const score = (rows: Any[]) => mean(rows.map((g) => +hit(g,"D",8)-+hit(g,"B",8)))!;
		if (sessions.length < 2) return { n: gs.length, sessions: sessions.length, source_hit_at_8_delta: score(gs), source_hit_at_8_ci95: null, reason: "too few session clusters for CI" };
		const samples: number[] = [];
		for (let n = 0; n < bootstrapN; n++) {
			const rows = Array.from({length:sessions.length}, () => groups.get(sessions[Math.floor(random()*sessions.length)])!).flat();
			samples.push(score(rows));
		}
		samples.sort((a,b)=>a-b);
		return { n: gs.length, sessions: sessions.length, source_hit_at_8_delta: score(gs),
			source_hit_at_8_ci95: samples.length ? [samples[Math.floor(samples.length*.025)], samples[Math.min(samples.length-1,Math.floor(samples.length*.975))]] : null };
	}
	const primary = Object.fromEntries(arms.map((arm) => [arm, metrics(positives,arm)]));
	const diagnostics = Object.fromEntries(arms.map((arm) => [arm, metrics(diagnostic,arm)]));
	const primaryDelta = delta(positives), diagnosticDelta = delta(diagnostic);
	const exactQueries = queries.filter((q) => q.exact_entry_ids.length);
	const availability = Object.fromEntries(arms.map((arm) => [arm, { queries: queries.length,
		with_candidates: queries.filter((q) => evidence(q.query_id,arm).length).length,
		exact_queries: exactQueries.length, exact_handle_recall: mean(exactQueries.map((q) => +q.exact_entry_ids.every((id: string) => evidence(q.query_id,arm).some((p) => p.entry_id===id)))) }]));
	const read = (name: string) => existsSync(join(run,name)) ? JSON.parse(readFileSync(join(run,name),"utf8")) : null;
	const embedding = read("embed_meta.json");
	const output = { recipe_version: manifest.recipe_version, source_commit: manifest.source_commit, evidence_cap: topk, rrf_k: rrfK,
		queries: queries.length, same_query_count_all_arms: true, labels_source: file,
		human_heldout: { positives: positives.length, negatives: negatives.length, metrics: primary, delta: primaryDelta },
		diagnostics: { identifier_overlap: { n: diagnostic.length, uncertain: labels.filter((g) => g.diagnostic_only && !g.proxy_match).length,
			metrics: diagnostics, delta: diagnosticDelta, warning: "Identifier overlap, NOT historical-need ground truth. No proxy negatives. No adoption verdict." } },
		strata: Object.fromEntries(arms.map((arm)=>[arm,Object.fromEntries(["vi","other"].map((lang)=>[lang,metrics(positives.filter((g)=>queryOf.get(g.query_id).query_lang===lang),arm)]))])),
		negatives: Object.fromEntries(arms.map((arm)=>[arm,{ n:negatives.length, mean_candidates:mean(negatives.map((g)=>evidence(g.query_id,arm).length)), note:"Candidate exposure, not unsupported-fact precision; no downstream note evaluated." }])),
		availability, resources: { embedding, fts: read("timing.fts.json"), semantic: read("timing.semantic.json") },
		decision: { embeddings: adoptionDecision(labels,primaryDelta), router:{verdict:"NOT-EVALUATED"}, vector_backend:{verdict:"NOT-EVALUATED"} },
		notes: ["A is actual Ledger/retrieve on historical prefix. B uses a different chunk/field recipe plus tool evidence: A→B is not a corpus-only ablation.",
			"Only B→D isolates semantic retrieval. Source-hit is any acceptable source for one labelled fact, not multi-fact recall. Excerpt support is reported separately when spans exist.",
			"Resource measurements are this run only: FTS includes prefix indexing; semantic excludes query inference and model load. Do not compare them as equivalent warm-query latencies.",
			"A retains production excerpts (1,200 content characters plus at most two ellipses). B/C/D share 1,000-character source chunks. Context expansion and grounded downstream answers are not scored."] };
	writeJsonl(join(run,"results.jsonl"),results);
	writeJson(join(run,"metrics.json"),output);
	const fmt = (x: number|null) => x === null ? "—" : `${(100*x).toFixed(1)}%`;
	const table = (scores: Any) => ["| Arm | n | Source hit@8 | MRR@8 | Excerpt support@8 |", "|---|---:|---:|---:|---:|",
		...arms.map((arm)=>{const m=scores[arm];return `| ${arm} | ${m.n} | ${fmt(m.source_hit_at_8)} | ${m.mrr_at_8===null?"—":m.mrr_at_8.toFixed(3)} | ${fmt(m.excerpt_support_at_8)} |`;})];
	const lines = ["# Corrected retrieval probe", "", `Sessions: ${manifest.counts.sessions}; queries: ${queries.length}; recipe: ${manifest.recipe_version}.`,
		"", "## Human-reviewed natural held-out evaluation", "", ...table(primary), "", `Decision: **${output.decision.embeddings.verdict}** — ${output.decision.embeddings.reason}`,
		"", "## Identifier-overlap diagnostics (NOT quality labels)", "", output.diagnostics.identifier_overlap.warning, "", ...table(diagnostics),
		"", `D−B diagnostic delta: ${JSON.stringify(diagnosticDelta)}. This is not a production-quality effect estimate.`,
		"", "## Limits", "", ...output.notes.map((n)=>`- ${n}`), "", "## Availability", "", "```json",JSON.stringify(availability,null,2),"```",
		"", "## Resources", "", "```json", JSON.stringify({embedding:embedding ? Object.fromEntries(Object.entries(embedding).filter(([k])=>!["doc_ids","query_ids"].includes(k))) : null,fts:output.resources.fts,semantic:output.resources.semantic},null,2),"```", ""];
	writeJsonText(join(run,"comparison.md"),lines.join("\n"));
	return output;
}

import { writeFileSync as writeJsonText } from "node:fs";
if (import.meta.main) {
	const a = parseArgs(process.argv.slice(2));
	const result = evaluateRun(resolve(a.require("--run")),(a.get("--arms")??"A,B,C,D").split(","),a.int("--retrieval-topk",8),a.int("--rrf-k",60),a.int("--bootstrap",1000),a.int("--seed",42),a.get("--labels"));
	console.log(JSON.stringify({ human: result.human_heldout, identifier_overlap: result.diagnostics.identifier_overlap, decision: result.decision },null,2));
}
