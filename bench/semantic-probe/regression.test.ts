import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptionDecision, evaluateRun, rankPool, validateLabels } from "./evaluate.ts";
import { identifiers, proxyFor, turnAnswer } from "./proxy-labels.ts";
import { buildCorpusDb, docsForSession, loadSessionFile, RECIPE_VERSION, sha, readJsonl, snapshotBefore, writeJson, writeJsonl } from "./lib.ts";
import { Ledger } from "../../src/ledger/projector.ts";
import { retrieve, queryOf } from "../../src/retrieval/search.ts";

const tmp = () => mkdtempSync(join(tmpdir(),"semantic-regression-"));
const m = (id: string, parentId: string|null, role: string, text: string) => ({id,parentId,type:"message",timestamp:"2026-01-01T00:00:00Z",message:{role,content:[{type:"text",text}],...(role==="assistant"?{stopReason:"stop"}:{})}});
function source(entries: any[], sessionId="fixture") {
	const file=join(tmp(),"session.jsonl");
	writeFileSync(file,[{type:"session",version:3,id:sessionId,timestamp:"2026-01-01T00:00:00Z",cwd:"/tmp"},...entries].map(JSON.stringify).join("\n")+"\n");
	return file;
}
const entries = () => [m("u",null,"user","old request"),m("a","u","assistant","hidden_widget.path"),
	{id:"cm",parentId:"a",type:"compaction",summary:"compressed",firstKeptEntryId:null,tokensBefore:100},
	m("q","cm","user","why is it broken?"),m("answer","q","assistant","hidden_widget.path")];
function proxyFixture(es = entries()) {
	const s=loadSessionFile(source(es)), q={query_id:"query",session_hash:s.hash,entry_id:"q",asof_seq:3,branch_leaf_id:"cm",query_text:"why is it broken?",eligible:{conclusions:["a"],evidence:[]},exact_entry_ids:[]};
	return {s,q,docs:docsForSession(s).docs};
}

test("proxy never crosses user-turn boundary or treats hyphenated prose as identifiers",()=>{
	const es=[m("u",null,"user","one"),m("v","u","user","two"),m("a","v","assistant","later.path")];
	expect(turnAnswer(es,"u")).toBeNull();
	expect(identifiers("first-class brand-new fallback-chain hidden_widget.path TS123456")).toEqual(["hidden_widget.path","ts123456"]);
});

test("proxy excludes projected summary, fresh tool results, and absence stays uncertain",()=>{
	for(const reason of ["summary","fresh","none"]){
		const es=entries();
		if(reason==="summary") es[2].summary="compressed includes hidden_widget.path";
		if(reason==="fresh") { es.splice(4,0,m("new","q","toolResult","hidden_widget.path")); es[5].parentId="new"; }
		if(reason==="none") es[4].message.content[0].text="no matching identifier";
		const {s,q,docs}=proxyFixture(es);const g=proxyFor(q,s.entries,docs);
		expect(g.proxy_match).toBe(false);expect(g.history_needed).toBe("uncertain");
	}
	const {s,q,docs}=proxyFixture();const g=proxyFor(q,s.entries,docs);
	expect(g.proxy_match).toBe(true);expect(g.history_needed).toBe("uncertain");expect(g.support_spans).toEqual([{entry_id:"a",text:"hidden_widget.path"}]);
});

test("conclusion chunk offsets point to the original text block, not a thinking block",()=>{
	const es=entries(); es[1].message.content=[{type:"thinking",thinking:"not prose"},{type:"text",text:"x".repeat(1400)},{type:"text",text:"second block"}];
	const s=loadSessionFile(source(es)); const docs=docsForSession(s).docs.filter(d=>d.entry_id==="a");
	expect(docs.length).toBe(3);
	for (const d of docs) expect(d.body).toBe(s.entries[1].message.content[d.block_index].text.slice(d.char_start,d.char_start+1000));
});

test("multi-session FTS input is rejected before IDs or BM25 can mix",()=>{
	const a=proxyFixture(), b=proxyFixture();
	const other=b.docs.map(d=>({...d,session_hash:"other"}));
	expect(()=>buildCorpusDb([...a.docs,...other],":memory:")).toThrow("only one session");
});

function collect(files: string[]) {
	const out=tmp();const r=Bun.spawnSync(["bun",join(import.meta.dir,"collect.ts"),"--out",out,...files.flatMap(f=>["--session",f])]);
	expect(r.exitCode).toBe(0);return out;
}
function fts(run: string){
	const r=Bun.spawnSync(["bun",join(import.meta.dir,"retrieve-fts.ts"),"--run",run]);
	expect(r.exitCode).toBe(0);return readJsonl<any>(join(run,"fts_hits.jsonl"));
}

test("A is the real historical Ledger/retrieve; B unaffected by unrelated sessions with colliding IDs",()=>{
	const es=entries(); es[3].message.content[0].text="hidden widget path";
	const file=source(es,"one"), other=source(entries().map(e=>({...e,message:e.message?{...e.message,content:[{type:"text",text:"unrelated banana"}]}:undefined})),"two");
	const alone=collect([file]), together=collect([file,other]);
	const q=readJsonl<any>(join(alone,"queries.jsonl")).find(q=>q.entry_id==="q");
	const single=fts(alone), pair=fts(together);
	expect(pair.filter(r=>r.query_id===q.query_id).map(r=>r.pool)).toEqual(single.filter(r=>r.query_id===q.query_id).map(r=>r.pool));
	const s=loadSessionFile(file), src={...s,entries:s.entries.slice(0,q.asof_seq)}, ledger=Ledger.open(src,":memory:");
	ledger.reconcile(src);
	const real=retrieve(ledger.db,queryOf(q.query_text),snapshotBefore(s.entries,q.asof_seq,q.branch_leaf_id).scope).evidence;
	expect(single.find(r=>r.query_id===q.query_id&&r.arm==="A").pool.slice(0,8).map(p=>p.head_evidence)).toEqual(real);
	ledger.close();
});

test("frozen snapshots survive original changes, and nonempty output cannot mix artifacts",()=>{
	const file=source(entries()), run=collect([file]);
	const q=readJsonl<any>(join(run,"queries.jsonl"))[0];
	writeFileSync(file,"changed original\n");
	expect(loadSessionFile(q.session_file).hash).toBe(q.session_hash);
	const r=Bun.spawnSync(["bun",join(import.meta.dir,"collect.ts"),"--out",run,"--session",file]);expect(r.exitCode).not.toBe(0);
});

function evaluationFixture() {
	const run=tmp();
	const q={query_id:"q",session_hash:"s",asof_seq:10,query_lang:"vi",eligible:{conclusions:[],evidence:["first","second"]},exact_entry_ids:[]};
	const docs=[{doc_id:"d1",entry_id:"first",session_hash:"s",seq:1,block_index:0,char_start:0,body:"unrelated excerpt"},{doc_id:"d2",entry_id:"second",session_hash:"s",seq:2,block_index:0,char_start:0,body:"needle_identifier.path"}];
	writeJsonl(join(run,"queries.jsonl"),[q]);writeJsonl(join(run,"documents.jsonl"),docs);
	const artifacts={documents:sha(readFileSync(join(run,"documents.jsonl"),"utf8")),queries:sha(readFileSync(join(run,"queries.jsonl"),"utf8"))};
	writeJson(join(run,"manifest.json"),{recipe_version:RECIPE_VERSION,implementation_hashes:{},artifacts,counts:{sessions:1}});
	writeJson(join(run,"embed_meta.json"),{recipe_version:RECIPE_VERSION,artifacts});
	const item=(d:any)=>({doc_id:d.doc_id,entry_id:d.entry_id,session_hash:"s",excerpt:d.body,exact:false});
	writeJsonl(join(run,"fts_hits.jsonl"),[{query_id:"q",arm:"B",pool:[item(docs[0]),item(docs[1])],recipe_version:RECIPE_VERSION,artifacts}]);
	writeJsonl(join(run,"vector_hits.jsonl"),[{query_id:"q",arm:"C",pool:[item(docs[1])],recipe_version:RECIPE_VERSION,artifacts}]);
	const label={query_id:"q",session_hash:"s",origin:"proxy-identifier-overlap",diagnostic_only:true,split:"diagnostic",history_needed:"uncertain",proxy_match:true,gold_entry_ids:["first"],support_spans:[{entry_id:"first",text:"not_in_excerpt"}]};
	writeJsonl(join(run,"gold.proxy.jsonl"),[label]);
	return {run,q,label};
}

test("entry hits and excerpt support are separate; diagnostics cannot become primary labels",()=>{
	const {run}=evaluationFixture();const result=evaluateRun(run,["B","C","D"]);
	expect(result.human_heldout.positives).toBe(0);expect(result.decision.embeddings.verdict).toBe("INCONCLUSIVE");
	expect(result.diagnostics.identifier_overlap.metrics.B.source_hit_at_8).toBe(1);
	expect(result.diagnostics.identifier_overlap.metrics.B.excerpt_support_at_8).toBe(0);
	expect(readJsonl<any>(join(run,"results.jsonl")).find(r=>r.arm==="D").pool_size).toBe(2);
});

test("missing arm row, stale artifact, invalid mapping fail rather than dropping query or falling back",()=>{
	for(const fault of ["missing","stale","mapping"]){
		const {run}=evaluationFixture();const file=join(run,"vector_hits.jsonl");const rows=readJsonl<any>(file);
		if(fault==="missing") writeJsonl(file,[]);
		if(fault==="stale"){ rows[0].artifacts.queries="stale";writeJsonl(file,rows); }
		if(fault==="mapping"){ rows[0].pool[0].session_hash="foreign";writeJsonl(file,rows); }
		expect(()=>evaluateRun(run,["B","C","D"])).toThrow();
	}
});

test("50 proxy positives never authorize GO; session-disjoint split is enforced",()=>{
	const labels=Array.from({length:50},(_,i)=>({query_id:`q${i}`,session_hash:`s${i%5}`,reviewed:false,annotator:"mechanical",origin:"proxy-identifier-reuse",split:"test",history_needed:"yes",gold_entry_ids:["a"]}));
	expect(adoptionDecision(labels,{source_hit_at_8_delta:1,source_hit_at_8_ci95:[1,1]}).verdict).toBe("INCONCLUSIVE");
	const {q,label}=evaluationFixture();
	expect(()=>validateLabels([{...label,split:"dev"},{...label,query_id:"q2",split:"test"}],[q,{...q,query_id:"q2"}])).toThrow("overlap");
});

test("RRF requires both inputs, preserves exact handles beyond cap, records winning chunk",()=>{
	const exact=Array.from({length:10},(_,i)=>({entry_id:`e${i}`,exact:true,doc_id:`d${i}`,excerpt:"exact"}));
	const b=[...exact,{entry_id:"x",doc_id:"wrong_chunk",exact:false,excerpt:"B chunk",score:1}];
	expect(()=>rankPool("D",new Map([["B",b]]),8)).toThrow("BOTH");
	const ranked=rankPool("D",new Map([["B",b],["C",[{entry_id:"x",doc_id:"vector_chunk",excerpt:"C chunk",score:1,exact:false}]]]),8);
	expect(ranked.map(p=>p.entry_id)).toEqual(exact.map(p=>p.entry_id));
	const full=rankPool("D",new Map([["B",b],["C",[{entry_id:"x",doc_id:"vector_chunk",excerpt:"C chunk",score:1,exact:false}]]]));
	expect(full.at(-1).contributions).toEqual({fts:{rank:1,doc_id:"wrong_chunk",score:1},vector:{rank:1,doc_id:"vector_chunk",score:1}});
});

// ---------------------------------------------------------------- B2 evidence selection
import { bestWindow, chunkRange, reconstructBlock, selectEvidence, visibleIndex } from "./evidence.ts";
import { chunkChars } from "./lib.ts";
import { window } from "../../src/retrieval/search.ts";

test("B2 window and production window both cover the densest rare-term region rather than the first hit", () => {
	const text = "alpha " + "filler ".repeat(400) + "alpha beta gamma decisive " + "tail ".repeat(400);
	const idf = new Map([["alpha", 1], ["beta", 2], ["gamma", 2]]);
	expect(bestWindow(text, ["alpha", "beta", "gamma"], idf, 200).excerpt).toContain("alpha beta gamma");
	expect(window(text, ["alpha", "beta", "gamma"], 200)).toContain("alpha beta gamma");
});

test("B2 window recovers a fact that straddles every chunk boundary", () => {
	const phrase = "boundary_marker " + "mid ".repeat(28) + "end_marker";
	const text = "x".repeat(869) + " " + phrase + " " + "y".repeat(600);
	const chunks = chunkChars(text).map((c) => ({ char_start: c.start, body: c.text }));
	expect(chunks.some((c) => c.body.includes(phrase))).toBe(false);
	expect(reconstructBlock(chunks)).toBe(text);
	expect(bestWindow(reconstructBlock(chunks), ["boundary_marker", "end_marker"], new Map(), 300).excerpt).toContain(phrase);
});

test("B2 drops content duplicates, demotes visible excerpts, never demotes an exact handle", () => {
	const doc = (id: string) => ({ doc_id: id, session_hash: "s", block_index: 0 });
	const seen = "zeta quota exceeded in region west during deploy of the api gateway stage";
	const cands = [
		{ entry_id: "h", doc: doc("h"), text: `handle named output ${seen} extra`, exact: true, fts_rank: null, score: null },
		{ entry_id: "v", doc: doc("v"), text: seen, exact: false, fts_rank: 1, score: 3 },
		{ entry_id: "dup", doc: doc("dup"), text: seen.toUpperCase().replace(/ /g, "  "), exact: false, fts_rank: 2, score: 2 },
		{ entry_id: "n", doc: doc("n"), text: "zeta handshake timeout on port 22 while connecting to the transfer server endpoint", exact: false, fts_rank: 3, score: 1 },
	];
	const { pool, duplicates } = selectEvidence(cands, ["zeta"], new Map(), visibleIndex(`Earlier: ${seen}.`), 30);
	expect(pool.map((p) => p.entry_id)).toEqual(["h", "n", "v"]);
	expect(duplicates).toBe(1);
	expect(pool[0].visible_coverage).toBeGreaterThanOrEqual(0.5);
	expect(pool.map((p) => p.demoted)).toEqual([false, false, true]);
});

test("B2 end to end: duplicate folded outputs share one slot; the visibly concluded one is demoted", () => {
	const seen = "zeta quota exceeded in region west during deploy of the api gateway stage";
	const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: {} });
	const fold = (id: string, parentId: string, targetId: string) => ({ id, parentId, type: "context_edit", targetId, replacement: { content: [{ type: "text", text: "[folded by pi-zip · bash]" }] } });
	const es: any[] = [
		m("u1", null, "user", "task"),
		{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", stopReason: "toolUse", content: [call("c1"), call("c2"), call("c3")] } },
		m("r1", "a1", "toolResult", seen),
		m("r2", "r1", "toolResult", seen),
		m("r3", "r2", "toolResult", "zeta handshake timeout on port 22 while connecting to the transfer server endpoint"),
		m("a2", "r3", "assistant", `Earlier: ${seen}.`),
		fold("f1", "a2", "r1"), fold("f2", "f1", "r2"), fold("f3", "f2", "r3"),
		m("u2", "f3", "user", "zeta?"),
	];
	const run = collect([source(es)]);
	const r = Bun.spawnSync(["bun", join(import.meta.dir, "retrieve-fts.ts"), "--run", run, "--arms", "B,B2"]);
	expect(r.exitCode).toBe(0);
	const rows = readJsonl<any>(join(run, "fts_hits.jsonl")).filter((x) => x.query_id.endsWith(":u2"));
	const b = rows.find((x) => x.arm === "B"), b2 = rows.find((x) => x.arm === "B2");
	expect(b.pool.map((p: any) => p.entry_id).sort()).toEqual(["r1", "r2", "r3"]);
	expect(b2.pool[0].entry_id).toBe("r3");
	expect(b2.pool.length).toBe(2);
	expect(["r1", "r2"]).toContain(b2.pool[1].entry_id);
	expect(b2.pool[1].demoted).toBe(true);
	expect(b2.duplicates).toBe(1);
});

test("evaluator accepts a B2 window of the source block and rejects fabricated text", () => {
	for (const [excerpt, ok] of [["identifier.path", true], ["fabricated", false]] as const) {
		const { run } = evaluationFixture();
		const fts = readJsonl<any>(join(run, "fts_hits.jsonl"));
		const artifacts = fts[0].artifacts;
		fts.push({ query_id: "q", arm: "B2", pool: [{ doc_id: "d2", entry_id: "second", session_hash: "s", exact: false, excerpt }], recipe_version: RECIPE_VERSION, artifacts });
		writeJsonl(join(run, "fts_hits.jsonl"), fts);
		if (ok) expect(() => evaluateRun(run, ["B2"])).not.toThrow();
		else expect(() => evaluateRun(run, ["B2"])).toThrow("not source text");
	}
});

test("B2 window stays anchored on the BM25-winning chunk; function-word density elsewhere cannot pull it away", () => {
	// Mirrors the observed failure: frequent words that corpus IDF overrates sit densely in another part of the same block.
	const text = "System 1 decision models explained here. " + "filler ".repeat(300) + "thay plan trong de thay plan trong de " + "tail ".repeat(300);
	const idf = new Map([["system", 2.72], ["thay", 2.62], ["plan", 1.8], ["trong", 2.3], ["de", 2.16]]);
	const terms = [...idf.keys()];
	expect(bestWindow(text, terms, idf, 300).excerpt).not.toContain("System 1"); // unanchored: density wins, topic lost
	const anchored = bestWindow(text, terms, idf, 300, chunkRange(text, { char_start: 0, body: text.slice(0, 200) })).excerpt;
	expect(anchored).toContain("System 1 decision models");
});

// ---------------------------------------------------------------- B3 passage retrieval
import { B3_BUDGET_CHARS, dedupCorpus, PASSAGE_SEPARATOR, selectPassages } from "./passages.ts";

test("B3 ingest dedup indexes repeated content once, represented by the latest eligible copy", () => {
	const d = (doc_id: string, entry_id: string, seq: number, body: string) => ({ doc_id, entry_id, seq, body });
	const docs = [d("1", "old", 1, "same  OUTPUT"), d("2", "mid", 2, "same output"), d("3", "visible", 3, "same output"), d("4", "x", 4, "other")];
	const out = dedupCorpus(docs, new Set(["old", "mid", "x"]));
	expect(out.map((x) => x.entry_id).sort()).toEqual(["mid", "x"]);
	expect(dedupCorpus([d("5", "a", 1, "!!"), d("6", "b", 2, "??")], new Set(["a", "b"])).length).toBe(2); // wordless: never merged
});

test("B3 merges overlapping chunks of one entry, pays only new characters, and skips a chunk that does not fit", () => {
	const raw = "a".repeat(3000);
	const doc = (entry_id: string, char_start: number, len: number) => ({ doc_id: `${entry_id}:${char_start}`, entry_id, session_hash: "s", block_index: 0, char_start, body: raw.slice(char_start, char_start + len) });
	const items = selectPassages([
		{ doc: doc("long", 0, 1000), exact: false, fts_rank: 1, score: 3 },
		{ doc: doc("long", 880, 1000), exact: false, fts_rank: 2, score: 2 }, // overlaps by 120: +880
		{ doc: doc("big", 0, 1000), exact: false, fts_rank: 3, score: 1 }, // 1880 + 1000 > 2300: skipped
		{ doc: doc("small", 0, 400), exact: false, fts_rank: 4, score: 0.5 }, // 2280 fits only if the overlap was not charged twice
	], () => raw, 2300);
	expect(items.map((x) => x.entry_id)).toEqual(["long", "small"]);
	expect(items[0].passages.map((p: any) => [p.start, p.end])).toEqual([[0, 1880]]);
	expect(items[0].chars + items[1].chars).toBe(2280);
});

test("B3 returns two separate passages of one long entry, joined, each verbatim source text", () => {
	const raw = "alpha intro. " + "x ".repeat(1500) + "omega detail.";
	const end = raw.length;
	const doc = (char_start: number, stop: number) => ({ doc_id: `e:${char_start}`, entry_id: "e", session_hash: "s", block_index: 0, char_start, body: raw.slice(char_start, stop) });
	const [item] = selectPassages([{ doc: doc(end - 500, end), exact: false, fts_rank: 1, score: 2 }, { doc: doc(0, 500), exact: false, fts_rank: 2, score: 1 }], () => raw);
	expect(item.passages.length).toBe(2);
	expect(item.passages[0].text.startsWith("alpha intro.")).toBe(true);
	expect(item.passages[1].text.endsWith("omega detail.")).toBe(true);
	expect(item.excerpt).toBe(item.passages.map((p: any) => p.text).join(PASSAGE_SEPARATOR));
});

test("B3 end to end: duplicated folded outputs take one item; budget holds", () => {
	const seen = "zeta quota exceeded in region west during deploy of the api gateway stage";
	const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: {} });
	const fold = (id: string, parentId: string, targetId: string) => ({ id, parentId, type: "context_edit", targetId, replacement: { content: [{ type: "text", text: "[folded by pi-zip · bash]" }] } });
	const es: any[] = [
		m("u1", null, "user", "task"),
		{ id: "a1", parentId: "u1", type: "message", message: { role: "assistant", stopReason: "toolUse", content: [call("c1"), call("c2"), call("c3")] } },
		m("r1", "a1", "toolResult", seen), m("r2", "r1", "toolResult", seen),
		m("r3", "r2", "toolResult", "zeta handshake timeout on port 22 " + "padding ".repeat(1200)),
		m("a2", "r3", "assistant", "noted"),
		fold("f1", "a2", "r1"), fold("f2", "f1", "r2"), fold("f3", "f2", "r3"),
		m("u2", "f3", "user", "zeta?"),
	];
	const run = collect([source(es)]);
	expect(Bun.spawnSync(["bun", join(import.meta.dir, "retrieve-fts.ts"), "--run", run, "--arms", "B,B3"]).exitCode).toBe(0);
	const rows = readJsonl<any>(join(run, "fts_hits.jsonl")).filter((x) => x.query_id.endsWith(":u2"));
	const b3 = rows.find((x) => x.arm === "B3");
	expect(b3.pool.filter((p: any) => ["r1", "r2"].includes(p.entry_id)).length).toBe(1);
	expect(b3.pool.some((p: any) => p.entry_id === "r3")).toBe(true);
	expect(b3.pool.reduce((n: number, p: any) => n + p.chars, 0)).toBeLessThanOrEqual(B3_BUDGET_CHARS);
});

test("evaluator accepts B3 passages of the source and rejects fabricated or over-budget ones", () => {
	const cases: [any[], string | null][] = [
		[[{ block_index: 0, text: "identifier.path" }], null],
		[[{ block_index: 0, text: "fabricated" }], "not source text"],
		[[{ block_index: 0, text: "needle_identifier.path" }, { block_index: 0, text: "identifier.path" }], null], // several passages
	];
	for (const [passages, error] of cases) {
		const { run } = evaluationFixture();
		const fts = readJsonl<any>(join(run, "fts_hits.jsonl"));
		fts.push({ query_id: "q", arm: "B3", pool: [{ doc_id: "d2", entry_id: "second", session_hash: "s", exact: false, passages, excerpt: passages.map((p) => p.text).join(PASSAGE_SEPARATOR) }], recipe_version: RECIPE_VERSION, artifacts: fts[0].artifacts });
		writeJsonl(join(run, "fts_hits.jsonl"), fts);
		if (error) expect(() => evaluateRun(run, ["B3"])).toThrow(error);
		else expect(() => evaluateRun(run, ["B3"])).not.toThrow();
	}
	const { run } = evaluationFixture();
	const fts = readJsonl<any>(join(run, "fts_hits.jsonl"));
	const big = Array.from({ length: Math.ceil(B3_BUDGET_CHARS / 15) + 1 }, () => ({ block_index: 0, text: "identifier.path" }));
	fts.push({ query_id: "q", arm: "B3", pool: [{ doc_id: "d2", entry_id: "second", session_hash: "s", exact: false, passages: big, excerpt: big.map((p) => p.text).join(PASSAGE_SEPARATOR) }], recipe_version: RECIPE_VERSION, artifacts: fts[0].artifacts });
	writeJsonl(join(run, "fts_hits.jsonl"), fts);
	expect(() => evaluateRun(run, ["B3"])).toThrow("exceeds budget");
});
