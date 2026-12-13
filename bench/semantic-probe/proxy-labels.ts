// Identifier-overlap diagnostics only. Co-occurrence does NOT establish historical need or source attribution.
// Missing overlap stays uncertain; no proxy negative, no production verdict.
import { join, resolve } from "node:path";
import { textBlocks } from "../../src/ledger/source.ts";
import { type Any, frozenSource, parseArgs, readJsonl, snapshotBefore, verifyRun, writeJsonl } from "./lib.ts";

export function identifiers(text: string): string[] {
	return [...new Set((text.match(/[A-Za-z0-9][A-Za-z0-9_.:/-]{7,}/g) ?? [])
		.map((s) => s.replace(/[.,:]+$/, ""))
		// Hyphenated prose is not a technical identifier. Keep paths, dotted/underscored names, actions and error codes.
		.filter((s) => /[_/:]|\.[A-Za-z0-9]|^[A-Z_]+\d+/.test(s)).map((s) => s.toLowerCase()))];
}

export function turnAnswer(entries: Any[], queryId: string): Any | null {
	const children = new Map<string, Any[]>();
	for (const e of entries) children.set(e.parentId, [...(children.get(e.parentId) ?? []), e]);
	const queue = [...(children.get(queryId) ?? [])], seen = new Set<string>(), completed: Any[] = [];
	while (queue.length) {
		const e = queue.shift()!;
		if (seen.has(e.id)) throw new Error("cycle in answer ancestry");
		seen.add(e.id);
		if (e.message?.role === "user") continue; // Never use a subsequent user turn's answer.
		const blocks = textBlocks(e);
		if (e.message?.role === "assistant" && e.message.stopReason === "stop" &&
			!blocks.some((b) => b.kind === "tool_call") && blocks.some((b) => b.kind === "assistant" && b.text.trim())) completed.push(e);
		queue.push(...(children.get(e.id) ?? []));
	}
	// Several completions/branches have no unique observed answer for this diagnostic.
	return completed.length === 1 ? completed[0] : null;
}

export function proxyFor(q: Any, entries: Any[], documents: Any[]): Any {
	const base = { query_id: q.query_id, session_hash: q.session_hash, asof_seq: q.asof_seq, branch_leaf_id: q.branch_leaf_id,
		origin: "proxy-identifier-overlap", split: "diagnostic", annotator: "mechanical", reviewed: false, diagnostic_only: true,
		history_needed: "uncertain", gold_entry_ids: [] as string[], support_spans: [] as Any[], proxy_match: false };
	const answer = turnAnswer(entries, q.entry_id);
	if (!answer) return { ...base, reason: "no unique completion within this user turn" };
	const { projection } = snapshotBefore(entries, q.asof_seq, q.branch_leaf_id);
	const visible = JSON.stringify(projection.messages).toLowerCase();
	const byId = new Map(entries.map((e) => [e.id, e]));
	const fresh: string[] = [];
	for (let e = byId.get(answer.parentId); e && e.id !== q.entry_id; e = byId.get(e.parentId)) {
		if (e.message?.role === "toolResult") fresh.push(JSON.stringify(e.message));
	}
	const freshText = fresh.join("\n").toLowerCase();
	const eligible = new Set([...q.eligible.conclusions, ...q.eligible.evidence]);
	const local = documents.filter((d) => d.session_hash === q.session_hash && d.seq < q.asof_seq && eligible.has(d.entry_id));
	const entryText = new Map<string, string>();
	for (const d of local) entryText.set(d.entry_id, `${entryText.get(d.entry_id) ?? ""}\n${d.body.toLowerCase()}`);
	const spans: Any[] = [];
	for (const token of identifiers(textBlocks(answer).filter((b) => b.kind === "assistant").map((b) => b.text).join("\n"))) {
		if (q.query_text.toLowerCase().includes(token) || visible.includes(token) || freshText.includes(token)) continue;
		const owners = [...entryText].filter(([, text]) => text.includes(token));
		if (owners.length === 1) spans.push({ entry_id: owners[0][0], text: token });
	}
	return { ...base, proxy_match: spans.length > 0, gold_entry_ids: [...new Set(spans.map((s) => s.entry_id))], support_spans: spans,
		answer_entry_id: answer.id, reason: spans.length ? "unique hidden identifier overlap; historical need NOT established" : "no uncontaminated unique identifier overlap" };
}

if (import.meta.main) {
	const a = parseArgs(process.argv.slice(2)), run = resolve(a.require("--run"));
	verifyRun(run);
	const queries = readJsonl<Any>(join(run, "queries.jsonl")), docs = readJsonl<Any>(join(run, "documents.jsonl"));
	const sessions = new Map<string, ReturnType<typeof frozenSource>>();
	const labels = queries.map((q) => {
		if (!sessions.has(q.session_hash)) sessions.set(q.session_hash, frozenSource(q));
		return proxyFor(q, sessions.get(q.session_hash)!.entries, docs);
	});
	writeJsonl(join(run, "gold.proxy.jsonl"), labels);
	console.log(`identifier diagnostics: ${labels.filter((g) => g.proxy_match).length} matches / ${labels.length}; no need labels or negatives inferred`);
}
