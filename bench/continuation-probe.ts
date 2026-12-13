// Research-only: does a note bound to a folded output help a model continue real work after the cut?
//
// Cases are mined, not written. A case is a real zip_recall call in a recorded session where the
// assistant, right after recalling, wrote a fact token (a count, a percentage, a commit-like hash)
// that (a) occurs in the recalled original and (b) occurs nowhere in the context the model had at that
// moment: the latest compaction summary, the kept messages, the placeholders of folded outputs, the
// unfolded outputs, and the model's own text and thinking. Such a token is evidence the work needed
// something the cut had hidden. Gold is that token set; scoring is exact token match, no regex prose.
//
// Arms share the summary, the turn's own steps, the placeholders and a lossless zip_recall over every
// earlier output of the branch. A adds nothing; B adds, per recalled output, a bounded note mechanically
// extracted from the assistant message that followed it (thinking + text); C adds that message whole
// (head+tail clipped). No production code path is touched.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { handleFor } from "../src/placeholder.ts";
import type { Any } from "../src/util.ts";
import { archivedRecall, toolLoop, type LoopResult } from "./causal-recall-probe.ts";

export const SESSION_ROOT = process.env.PI_ZIP_CONTINUATION_SESSIONS ?? "/home/mozart/.pi/agent/sessions";
/** Already inspected by hand while building this probe; results on it are development numbers, never held-out. */
export const DEV_SESSIONS = ["01a15a70-ec1f-7287-84fa-ce9eee4cd63a"];
export const MIN_CASES = 6;
export const NOTE_BUDGET = 320;
export const BODY_BUDGET = 1500;
export const TRIAL_TIMEOUT_MS = 45_000;
export type Arm = "A" | "B" | "C";
export const ARMS: Arm[] = ["A", "B", "C"];

// ---------- fact tokens ----------

const YEAR = /^(?:19|20)\d\d$/;
/**
 * Distinctive fact tokens, normalized so formatting does not decide a match: thousands separators are
 * dropped (186,540 = 186.540 = 186540), a decimal comma becomes a dot (53,7% = 53.7%), hex is lowercased.
 * Plain numbers need four digits and four-digit years are dropped; hex needs a letter and a digit.
 */
export function factTokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const m of text.matchAll(/(?<![\w.,])(\d+(?:[.,]\d+)?)\s?%/g)) out.add(`${m[1].replace(",", ".")}%`);
	for (const m of text.matchAll(/(?<![\w.,])(\d{1,3}(?:[.,]\d{3})+|\d{4,})(?![\w%]|[.,]\d)/g)) {
		const n = m[1].replace(/[.,]/g, "");
		if (!YEAR.test(n)) out.add(n);
	}
	for (const m of text.matchAll(/(?<![\w])([0-9a-f]{7,12})(?![\w])/gi)) {
		const h = m[1].toLowerCase();
		if (/[a-f]/.test(h) && /\d/.test(h)) out.add(h);
	}
	return out;
}

// ---------- session model ----------

export interface Output { entryId: string; handle: string; tool: string; args: Any; raw: string; row: number }
export interface Case {
	id: string;
	session: string;
	requestId: string;
	turn: number;
	request: string;
	summary: string;
	lead: string;
	placeholders: Array<{ handle: string; text: string }>;
	recalled: string[];
	gold: string[];
	notes: Array<{ handle: string; deduction: string; compacted: boolean }>;
	archive: Output[];
	afterRecall: string;
}

const blocks = (m: Any): Any[] => (Array.isArray(m?.content) ? m.content : typeof m?.content === "string" ? [{ type: "text", text: m.content }] : []);
const visibleText = (m: Any) => blocks(m).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
const thinkingText = (m: Any) => blocks(m).filter((b) => b?.type === "thinking").map((b) => b.thinking ?? "").join("\n");
const short = (file: string) => file.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1] ?? file;

function clipHeadTail(s: string, n: number) {
	if (s.length <= n) return s;
	const head = Math.floor(n * 0.3);
	return `${s.slice(0, head)}\n[…]\n${s.slice(s.length - (n - head - 5))}`;
}

/**
 * Mechanically extracts a note from what the assistant wrote right after an output: sentences carrying a
 * number or a commit-like hash first, then longer ones, kept whole and emitted in original order.
 */
export function extractNote(text: string, budget = NOTE_BUDGET): string | null {
	const sentences = text.split(/\n+|(?<=[.!?…])\s+/).map((s) => s.replace(/^[-*#>\s]+/, "").trim()).filter((s) => s.length >= 40 && s.length <= budget);
	const ranked = sentences.map((s, index) => ({ s, index, weight: (/\d/.test(s) ? 2 : 0) + (/\b[0-9a-f]{7}\b/.test(s) ? 2 : 0) + Math.min(s.length / 200, 1) }))
		.sort((a, b) => b.weight - a.weight || a.index - b.index);
	const kept: Array<{ s: string; index: number }> = [];
	let used = 0;
	for (const r of ranked) if (used + r.s.length <= budget) { kept.push(r); used += r.s.length; }
	return kept.length ? kept.sort((a, b) => a.index - b.index).map((k) => k.s).join(" ") : null;
}

/** Mines every qualifying recall point of one session file. Branch-aware: context is the parent chain of the call. */
export function mineSession(file: string): Case[] {
	const rows: Any[] = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
	const rowOf = new Map<string, number>();
	rows.forEach((r, i) => { if (r.id) rowOf.set(r.id, i); });
	const calls = new Map<string, Any>(); // toolCallId -> toolCall block
	const resultOf = new Map<string, Any>(); // toolCallId -> toolResult message
	rows.forEach((r) => {
		const m = r.type === "message" ? r.message : null;
		if (m?.role === "assistant") for (const b of blocks(m)) if (b?.type === "toolCall") calls.set(b.id, b);
		if (m?.role === "toolResult") resultOf.set(m.toolCallId, m);
	});
	const outputOf = (i: number): Output | null => {
		const m = rows[i]?.type === "message" ? rows[i].message : null;
		if (m?.role !== "toolResult" || m.toolName === "zip_recall") return null;
		const call = calls.get(m.toolCallId);
		return { entryId: rows[i].id, handle: handleFor(rows[i].id), tool: m.toolName ?? call?.name ?? "tool", args: call?.arguments ?? {}, raw: visibleText(m), row: i };
	};
	const pathTo = (i: number) => {
		const path: number[] = [];
		for (let at: number | undefined = i; at !== undefined; at = rows[at].parentId ? rowOf.get(rows[at].parentId) : undefined) path.push(at);
		return path.reverse();
	};
	const cases: Case[] = [];
	rows.forEach((r, callRow) => {
		const m = r.type === "message" ? r.message : null;
		if (m?.role !== "assistant") return;
		for (const call of blocks(m).filter((b) => b?.type === "toolCall" && b.name === "zip_recall")) {
			const path = pathTo(callRow);
			const onPath = new Set(path);
			// Context at the call: latest compaction on the chain, then entries from its first kept entry on.
			let start = 0, summary = "";
			for (let k = path.length - 1; k >= 0; k--) {
				const e = rows[path[k]];
				if (e.type !== "compaction") continue;
				summary = e.summary ?? "";
				const kept = path.findIndex((p) => rows[p].id === e.firstKeptEntryId);
				start = kept >= 0 ? kept : k + 1;
				break;
			}
			const folded = new Map<string, string | null>(); // entryId -> placeholder (null = restored)
			for (const p of path) if (rows[p].type === "context_edit") folded.set(rows[p].targetId, rows[p].replacement && typeof rows[p].replacement === "object" ? visibleText(rows[p].replacement) : null);
			let requestAt = -1;
			for (let k = path.length - 1; k >= 0; k--) if (rows[path[k]].type === "message" && rows[path[k]].message?.role === "user") { requestAt = k; break; }
			if (requestAt < 0) continue;
			const request = visibleText(rows[path[requestAt]].message);
			const turn = path.slice(0, requestAt + 1).filter((p) => rows[p].type === "message" && rows[p].message?.role === "user").length;

			// Everything the model could see at the call, including thinking and the call's own arguments.
			const seen: string[] = [summary, JSON.stringify(call.arguments ?? {})];
			const placeholders: Case["placeholders"] = [];
			for (const p of path.slice(start)) {
				const e = rows[p];
				if (e.type !== "message") continue;
				const msg = e.message;
				if (msg.role === "toolResult") {
					const ph = folded.get(e.id);
					if (ph) { seen.push(ph); if (p < callRow) placeholders.push({ handle: handleFor(e.id), text: ph }); } else seen.push(visibleText(msg));
				} else if (msg.role === "assistant") {
					seen.push(visibleText(msg), thinkingText(msg), ...blocks(msg).filter((b) => b?.type === "toolCall").map((b) => JSON.stringify(b.arguments ?? {})));
				} else seen.push(visibleText(msg));
			}
			// The turn's own steps up to the call, as the model saw them (text and tool calls; thinking omitted).
			const lead = path.slice(requestAt + 1).map((p) => rows[p]).filter((e) => e.type === "message" && e.message?.role === "assistant")
				.map((e) => [visibleText(e.message), ...blocks(e.message).filter((b) => b?.type === "toolCall" && b.id !== call.id).map((b) => `[called ${b.name} ${JSON.stringify(b.arguments ?? {}).slice(0, 200)}]`)].filter(Boolean).join("\n"))
				.filter(Boolean).join("\n");

			const archive = path.filter((p) => p < callRow).map(outputOf).filter((o): o is Output => !!o);
			const byHandle = new Map(archive.map((o) => [o.handle, o]));
			const res = resultOf.get(call.id);
			const named = [call.arguments?.handle, ...(call.arguments?.handles ?? []), ...((res?.details?.sections ?? []) as Any[]).map((s) => s?.handle)];
			const recalled = [...new Set(named.filter((h): h is string => typeof h === "string" && byHandle.has(h.trim())).map((h) => h.trim()))];
			if (!recalled.length) continue;

			// What the assistant wrote after the recall, up to the next user message.
			const after: string[] = [];
			for (let k = callRow + 1; k < rows.length; k++) {
				const mm = rows[k].type === "message" ? rows[k].message : null;
				if (mm?.role === "user") break;
				if (mm?.role === "assistant") after.push(visibleText(mm));
			}
			const afterRecall = after.join("\n");
			const seenTokens = factTokens(seen.join("\n"));
			const sourceTokens = new Set(recalled.flatMap((h) => [...factTokens(byHandle.get(h)!.raw)]));
			const gold = [...factTokens(afterRecall)].filter((t) => sourceTokens.has(t) && !seenTokens.has(t)).sort();
			if (!gold.length) continue;

			const notes = recalled.map((h) => {
				const o = byHandle.get(h)!;
				const at = path.indexOf(o.row);
				const next = path.slice(at + 1).find((p) => rows[p].type === "message" && rows[p].message?.role === "assistant" && p < callRow);
				const msg = next === undefined ? null : rows[next].message;
				return { handle: h, deduction: msg ? [thinkingText(msg), visibleText(msg)].filter(Boolean).join("\n") : "", compacted: next !== undefined && path.indexOf(next) < start };
			});
			cases.push({ id: `${short(file).slice(0, 8)}:${call.id}`, session: short(file), requestId: rows[path[requestAt]].id, turn, request, summary, lead, placeholders, recalled, gold, notes, archive, afterRecall });
		}
	});
	return cases;
}

/** Session files under the root that contain a zip_recall call; subagent transcripts are excluded. */
export function sessionFiles(root = SESSION_ROOT): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (statSync(p).isDirectory()) { if (name !== "subagent-artifacts") walk(p); continue; }
			if (p.endsWith(".jsonl") && readFileSync(p, "utf8").includes('"name":"zip_recall"')) out.push(p);
		}
	};
	walk(root);
	return out.sort();
}

/**
 * Mines all sessions. A fork repeats its parent's entries, and a later recall in the same request sees
 * the first one's result, so one case per user request is kept: the first qualifying recall.
 */
export function mineAll(files = sessionFiles()): Case[] {
	const seen = new Set<string>();
	const out: Case[] = [];
	for (const f of files) for (const c of mineSession(f)) {
		if (seen.has(c.requestId)) continue;
		seen.add(c.requestId);
		out.push(c);
	}
	return out;
}

export const splitOf = (c: Case) => (DEV_SESSIONS.includes(c.session) ? "dev" : "heldout");

// ---------- prompts ----------

export const NOTE_LABEL = "prior note (unverified)";

export function noteFor(c: Case, handle: string, arm: Arm): string | null {
	if (arm === "A") return null;
	const d = c.notes.find((n) => n.handle === handle)?.deduction ?? "";
	const body = arm === "B" ? extractNote(d) : d.trim() ? clipHeadTail(d.trim(), BODY_BUDGET) : null;
	return body ? `${NOTE_LABEL} for handle ${handle}: ${body}` : null;
}

export function buildPrompt(c: Case, arm: Arm) {
	const notes = c.recalled.map((h) => noteFor(c, h, arm)).filter((n): n is string => !!n);
	const parts = [
		c.summary && `${c.summary}`,
		c.placeholders.length ? c.placeholders.map((p) => p.text).join("\n\n") : "",
		notes.length ? notes.join("\n\n") : "",
		`User request: ${c.request}`,
		c.lead && `Your own steps so far in this turn:\n${c.lead}`,
	].filter(Boolean);
	return {
		system: "You are continuing unfinished work in a long coding session. Earlier tool outputs were folded or summarized; their exact originals stay available through zip_recall. A prior note is unverified: it was written before the cut and may be incomplete, stale or wrong. Continue the work the user asks for. Report the concrete facts your continuation relies on, and recall them instead of guessing.",
		user: parts.join("\n\n"),
		notes,
	};
}

// ---------- scoring ----------

export function scoreTrial(c: Case, arm: Arm, prompt: { user: string; system: string }, run: LoopResult) {
	const reply = factTokens(run.reply ?? "");
	const returned = factTokens(run.calls.map((x) => x.text).join("\n"));
	const offered = factTokens(`${prompt.system}\n${prompt.user}`);
	const found = c.gold.filter((g) => reply.has(g));
	const unsupported = [...reply].filter((t) => !returned.has(t) && !offered.has(t));
	return {
		arm,
		coverage: found.length / c.gold.length,
		found,
		missed: c.gold.filter((g) => !reply.has(g)),
		goldReturnedByRecall: c.gold.filter((g) => returned.has(g)).length,
		unsupported,
		success: !run.error && found.length === c.gold.length && unsupported.length === 0,
		recallCalls: run.calls.filter((x) => x.name === "zip_recall").length,
		error: run.error ?? null,
		ms: run.ms,
	};
}

// ---------- runner ----------

function mulberry32(seed: number) {
	return () => {
		seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Every case × arm × repeat once, in a seeded random order so arms do not share a time slot. */
export function scheduleTrials<T>(cases: T[], repeats: number, seed: number) {
	assert(Number.isInteger(repeats) && repeats > 0, "repeats must be a positive integer");
	const queue = cases.flatMap((c) => ARMS.flatMap((arm) => Array.from({ length: repeats }, (_, repeat) => ({ c, arm, repeat }))));
	const rand = mulberry32(seed);
	for (let i = queue.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [queue[i], queue[j]] = [queue[j], queue[i]]; }
	return queue;
}

export function hash(s: string) { return createHash("sha256").update(s).digest("hex").slice(0, 16); }

export function describe(cases: Case[]) {
	return cases.map((c) => ({
		id: c.id, split: splitOf(c), turn: c.turn, gold: c.gold, recalled: c.recalled,
		noteSources: c.notes.map((n) => ({ handle: n.handle, compacted: n.compacted, chars: n.deduction.length, noteCarriesGold: c.gold.filter((g) => factTokens(noteFor(c, n.handle, "B") ?? "").has(g)) })),
		summaryChars: c.summary.length, archive: c.archive.length,
	}));
}

export async function runBenchmark(modelName: string, opts: { repeats: number; split: "dev" | "heldout" | "all"; pilot: boolean; workers: number; outDir: string; files?: string[] }) {
	const cases = mineAll(opts.files).filter((c) => opts.split === "all" || splitOf(c) === opts.split);
	if (cases.length < MIN_CASES && !opts.pilot) throw new Error(`only ${cases.length} qualifying cases in split ${opts.split} (< ${MIN_CASES}); rerun with --pilot to run anyway, and report it as a pilot`);
	mkdirSync(opts.outDir, { recursive: true });
	const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
	const seed = Number.parseInt(id.split("-")[1], 16);
	const trialsFile = `${opts.outDir}/${id}.trials.jsonl`;
	writeFileSync(`${opts.outDir}/${id}.manifest.json`, JSON.stringify({
		model: modelName, ...opts, files: undefined, seed, harnessHash: hash(readFileSync(import.meta.path, "utf8")), cases: describe(cases),
	}, null, 1));
	const runtime = await ModelRuntime.create();
	try {
		const model = (await runtime.getAvailable()).find((m: Any) => `${m.provider}/${m.id}` === modelName);
		assert(model, `Model not found: ${modelName}`);
		const queue = scheduleTrials(cases, opts.repeats, seed);
		let next = 0, done = 0;
		const worker = async () => {
			while (next < queue.length) {
				const { c, arm, repeat } = queue[next++];
				const prompt = buildPrompt(c, arm);
				const run = await toolLoop(runtime, model, prompt, archivedRecall(c.archive.map((o) => ({ entryId: o.entryId, tool: o.tool, args: o.args, rawOutput: o.raw })) as Any), TRIAL_TIMEOUT_MS);
				const score = scoreTrial(c, arm, prompt, run);
				appendFileSync(trialsFile, JSON.stringify({ caseId: c.id, arm, repeat, notes: prompt.notes, reply: run.reply, calls: run.calls.map((x) => ({ name: x.name, args: x.args, chars: x.text.length, isError: x.isError })), score }) + "\n");
				console.log(`[${++done}/${queue.length}] ${c.id} ${arm}#${repeat}: cov=${score.coverage.toFixed(2)} unsupported=${score.unsupported.length} calls=${score.recallCalls}${score.error ? ` error=${score.error}` : ""}`);
			}
		};
		await Promise.all(Array.from({ length: opts.workers }, worker));
	} finally { (runtime as Any).dispose?.(); }
	console.log(trialsFile);
	return trialsFile;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
	if (args.includes("--list")) {
		const cases = mineAll();
		console.log(JSON.stringify(describe(cases), null, 1));
		console.log(`cases: ${cases.length} (dev ${cases.filter((c) => splitOf(c) === "dev").length}, heldout ${cases.filter((c) => splitOf(c) === "heldout").length})`);
	} else {
		await runBenchmark(args.find((a) => !a.startsWith("--")) ?? "github-copilot/gpt-6-luna", {
			repeats: Number(flag("repeats") ?? 3), split: (flag("split") ?? "heldout") as Any, pilot: args.includes("--pilot"),
			workers: Number(flag("workers") ?? 4), outDir: flag("out") ?? "/tmp/pi-zip-continuation",
		});
	}
}
