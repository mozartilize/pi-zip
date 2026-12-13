// Offline paired experiment for bounded raw-evidence selection (Probe #1).
// Never edits source sessions or enables experimental evidence selection in production.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Judge, JUDGE_PROTOCOL, JUDGE_SYSTEM, judgeInput, parseFacts, type EvidenceSpan } from "../src/judge.ts";
import { buildBlocks, toolCallIndex, type Block } from "../src/plan.ts";
import { type Calls } from "../src/fold-policy.ts";
import { type Verdict } from "../src/plan-fork.ts";
import { handleFor, outcomeHint, pickKeyLines, RECALL_TOOL, shortArgs } from "../src/placeholder.ts";
import { textOf, tok4, type Any } from "../src/util.ts";
import { replayJudge, type JudgeCapture } from "./judge-replay.ts";
import { schedule, validateAnnotations, verdicts, visibleSource, type Annotation, type Base, type Snapshot, type Trial } from "./judge-summary-probe.ts";

export interface SpecItem {
	id: string;
	session: string;
	cutoff: string;
}

export interface EvidenceSnapshot extends Snapshot {
	session: string;
	variantB: Base;
	stats: {
		budgetChars: number;
		usedCharsA: number;
		usedCharsB: number;
		rowsA: number;
		rowsB: number;
		usersA: number;
		usersB: number;
		milestonesA: number;
		milestonesB: number;
		dedupedToolsB: number;
	};
}

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const readJSON = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const readLines = (p: string): Any[] => existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const save = (p: string, value: unknown) => writeFileSync(p, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });

const clipHead = (s: string, n: number) => (s.length <= n ? s : n <= 1 ? "" : s.slice(0, n - 1) + "…");

/** Keep both opening context and final outcome/error line within `n` characters. */
export function clipHeadTail(s: string, n: number): string {
	if (s.length <= n) return s;
	if (n <= 1) return "";
	if (n <= 6) return clipHead(s, n);
	const sep = "\n…\n";
	const avail = n - sep.length;
	const head = Math.ceil(avail * 0.55);
	const tail = avail - head;
	return s.slice(0, head) + sep + s.slice(s.length - tail);
}

/** Format an assistant block so visible text and `call <tool> <args>` lines survive verbose thinking blocks. */
export function formatAssistantEvidence(msg: Any): { prose: string; shown: string; recall: boolean; isMilestone: boolean } {
	const content = msg?.content;
	if (typeof content === "string") {
		const isMilestone = content.trim().length > 0;
		return { prose: content, shown: clipHeadTail(content, isMilestone ? 1500 : 1000), recall: false, isMilestone };
	}
	const parts: Any[] = Array.isArray(content) ? content : [];
	const recall = parts.some((c) => c?.type === "toolCall" && c.name === RECALL_TOOL);
	const kept = parts.filter((c) => !(c?.type === "toolCall" && c.name === RECALL_TOOL));
	const textParts = kept.filter((c) => c?.type === "text").map((c) => String(c.text ?? "")).filter((s) => s.trim());
	const thinkParts = kept.filter((c) => c?.type === "thinking").map((c) => String(c.thinking ?? "")).filter((s) => s.trim());
	const callParts = kept.filter((c) => c?.type === "toolCall").map((c) => `call ${`${c.name ?? "tool"} ${shortArgs(c.arguments)}`.trim()}`);
	const prose = kept.map((c) => (c?.type === "text" ? c.text : c?.type === "thinking" ? c.thinking : "") ?? "").filter(Boolean).join("\n");
	const textStr = textParts.join("\n").trim();
	const thinkStr = thinkParts.join("\n").trim();
	const callStr = callParts.join("\n");
	const isMilestone = callParts.length === 0 && textStr.length > 0;
	if (isMilestone) {
		return { prose, shown: clipHeadTail(textStr, 1500), recall, isMilestone: true };
	}
	const lead = textStr ? clipHeadTail(textStr, 650) : clipHead(thinkStr, 300);
	const combined = [lead, callStr].filter(Boolean).join("\n");
	return { prose, shown: clipHeadTail(combined, 1000), recall, isMilestone: false };
}

/** Format a toolResult block with outcome hint + head/key/error/tail digest and a strict exact-head+tail dedup key. */
export function formatToolEvidence(b: Block, calls: Calls): { shown: string; dedupKey: string } {
	const call = calls.get(b.msg.toolCallId);
	const tool = call?.name ?? b.msg.toolName ?? "tool";
	const raw = textOf(b.msg.content);
	const hint = outcomeHint(raw, tool, b.msg.isError);
	const dedupKey = `${tool}\0${raw.slice(0, 180)}\0${raw.slice(-180)}`;
	if (raw.length <= 480) {
		const body = (hint ? `[${hint}] ` : "") + raw;
		return { shown: clipHeadTail(body, 520), dedupKey };
	}
	const keys = pickKeyLines(raw, 4).map((k) => `${k.no}: ${clipHeadTail(k.text.trim(), 150)}`).join("\n");
	const trimmed = raw.trim();
	const body = keys || `${clipHead(trimmed, 200)}\n…\n${trimmed.slice(-200)}`;
	return { shown: clipHeadTail((hint ? `[${hint}]\n` : "") + body, 560), dedupKey };
}

interface CandidateRow {
	idx: number;
	role: EvidenceSpan["role"];
	shown: string;
	anchor: boolean;
	deduped?: boolean;
}

/**
 * Build Arm B `Recent work` under the exact same `tailTokens * 4` character budget as production `judgeInput`,
 * while keeping `Task`, `Catalogue`, `Current state`, `Latest request`, `known`, `meta`, and `evidence` (for lookup checks)
 * byte-identical to Arm A.
 */
export function buildBoundedEvidencePrompt(blocks: Block[], calls: Calls, base: Base, tailTokens = 6000): {
	variantB: Base;
	stats: EvidenceSnapshot["stats"];
} {
	const budgetChars = Math.max(0, tailTokens * 4);
	const candidates: CandidateRow[] = [];
	const seenToolKeys = new Map<string, number>();
	let dedupedToolsB = 0;

	// Scan newest-first so the latest occurrence of an identical tool output keeps its full digest and older repeats collapse.
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		if (b.msg?.role === "custom" && (b.msg.customType === "pi-zip/need" || b.msg.customType === "pi-zip/lookup-hint")) continue;
		if (b.kind === "user") {
			const prose = textOf(b.msg.content);
			if (!prose.trim()) continue;
			candidates.push({ idx: i, role: "user", shown: `user: ${clipHeadTail(prose, 900)}`, anchor: true });
		} else if (b.kind === "assistant") {
			if (["error", "aborted"].includes(b.msg?.stopReason)) continue;
			const body = formatAssistantEvidence(b.msg);
			if ((body.recall && !body.prose) || !body.shown.trim()) continue;
			candidates.push({ idx: i, role: "assistant", shown: `assistant: ${body.shown}`, anchor: body.isMilestone });
		} else if (b.kind === "toolResult") {
			const call = calls.get(b.msg.toolCallId);
			if ((call?.name ?? b.msg.toolName) === RECALL_TOOL || b.ours) continue;
			const d = formatToolEvidence(b, calls);
			const newerIdx = seenToolKeys.get(d.dedupKey);
			if (newerIdx !== undefined) {
				const tool = call?.name ?? b.msg.toolName ?? "tool";
				const hint = outcomeHint(textOf(b.msg.content), tool, b.msg.isError);
				const short = `toolResult: [${ [hint, "repeated head+tail"].filter(Boolean).join("; ") }] ${clipHead(textOf(b.msg.content).trim(), 120)}`;
				candidates.push({ idx: i, role: "toolResult", shown: clipHead(short, 180), anchor: false, deduped: true });
				dedupedToolsB++;
			} else {
				seenToolKeys.set(d.dedupKey, i);
				candidates.push({ idx: i, role: "toolResult", shown: `toolResult: ${d.shown}`, anchor: false });
			}
		}
	}

	// Pass 1: reserve up to 35% of budget (8,400 chars) for the newest causal anchors (user prompts + assistant milestone replies).
	const selected = new Map<number, string>();
	let remaining = budgetChars;
	let anchorBudget = Math.floor(budgetChars * 0.35);
	for (const c of candidates) {
		if (!c.anchor || anchorBudget <= 0 || remaining <= 0) continue;
		const cap = Math.min(anchorBudget, remaining);
		const row = clipHeadTail(c.shown, cap);
		if (!row) continue;
		selected.set(c.idx, row);
		anchorBudget -= row.length;
		remaining -= row.length;
	}

	// Pass 2: fill the remaining budget with the newest step-by-step rows (assistant tool-call steps + toolResult digests).
	for (const c of candidates) {
		if (remaining <= 0) break;
		if (selected.has(c.idx)) continue;
		const row = clipHeadTail(c.shown, remaining);
		if (!row) break;
		selected.set(c.idx, row);
		remaining -= row.length;
	}

	// Emit in strict chronological order (`idx` ascending).
	const ordered = [...selected.entries()].sort((a, b) => a[0] - b[0]);
	const recentLines = ordered.map(([, shown], i) => `E${i + 1} ${shown}`);
	const splitMark = "\nRecent work:\n";
	const splitAt = base.text.indexOf(splitMark);
	assert(splitAt >= 0, "Base prompt missing Recent work section");
	const header = base.text.slice(0, splitAt + splitMark.length);
	const recentA = base.text.slice(splitAt + splitMark.length);
	const rowsAList = recentA ? recentA.split(/\n(?=E\d+ )/) : [];
	const stripId = (line: string) => line.replace(/^E\d+\s+/, "");
	const usedCharsA = rowsAList.reduce((acc, r) => acc + stripId(r).length, 0);
	const usedCharsB = ordered.reduce((acc, [, s]) => acc + s.length, 0);
	assert(usedCharsB <= budgetChars, `Arm B Recent work (${usedCharsB}) exceeded budget (${budgetChars})`);

	const isMilestoneBlock = (idx: number) => {
		const b = blocks[idx];
		return b?.kind === "assistant" && formatAssistantEvidence(b.msg).isMilestone;
	};
	const usersA = base.evidence.filter((e) => e.role === "user").length;
	const usersB = ordered.filter(([idx]) => blocks[idx]?.kind === "user").length;
	const milestonesA = rowsAList.filter((r) => r.startsWith("E") && r.includes(" assistant: ") && !r.includes("\ncall ") && !r.includes(" assistant: call ")).length;
	const milestonesB = ordered.filter(([idx]) => isMilestoneBlock(idx)).length;

	return {
		variantB: {
			...base,
			text: header + recentLines.join("\n"),
		},
		stats: {
			budgetChars,
			usedCharsA,
			usedCharsB,
			rowsA: rowsAList.length,
			rowsB: ordered.length,
			usersA,
			usersB,
			milestonesA,
			milestonesB,
			dedupedToolsB,
		},
	};
}

export async function reconstructEvidenceSnapshot(entries: Any[], cutoff: string, id: string, sessionPath: string): Promise<EvidenceSnapshot> {
	const at = entries.findIndex((e) => e.id === cutoff);
	assert(at > 0, `Missing cutoff ${cutoff} in ${sessionPath}`);
	const prefix = entries.slice(0, at + 1), cwd = prefix[0].cwd;
	const sm = SessionManager.inMemory(cwd, undefined, prefix);
	const branch = sm.getBranch(), blocks = buildBlocks(sm.buildSessionProjection().entries), calls = toolCallIndex(blocks);
	const first = branch.find((e: Any) => e.type === "message" && e.message.role === "user") as Any;
	const reqCount = branch.filter((e: Any) => e.type === "message" && e.message.role === "assistant" && !["error", "aborted"].includes(e.message.stopReason)).length;
	let captured: { text: string; known: Set<string> } | undefined;
	const enabled = process.env.PI_ZIP_JUDGE;
	let judge: Judge;
	try { process.env.PI_ZIP_JUDGE = "1"; judge = new Judge(() => {}); }
	finally { if (enabled === undefined) delete process.env.PI_ZIP_JUDGE; else process.env.PI_ZIP_JUDGE = enabled; }
	judge.startRun();
	(judge as Any).complete = async (_ctx: Any, text: string, known: Set<string>) => { captured = { text, known }; };
	judge.maybeRun({ cwd }, blocks, calls, textOf(first?.message.content), reqCount, 1_000_000, 40_000, { cwd });
	await judge.running;
	assert(captured && captured.known.size >= 8, `${id}: fewer than eight submitted candidates`);
	const all = judgeInput(blocks, calls, textOf(first?.message.content), 6000, new Map(), reqCount, cwd, captured.known);
	assert.equal(all.text, captured.text, "Reconstructed prompt differs from network-boundary capture");
	const pool = [...all.manifest], n = Math.min(10, pool.length);
	const selected = new Set(Array.from({ length: n }, (_, i) => pool[Math.round(i * (pool.length - 1) / (n - 1))]));
	const input = judgeInput(blocks, calls, textOf(first?.message.content), 6000, all.catalogue, reqCount, cwd, selected);
	assert.deepEqual(input.evidence, all.evidence);
	assert.deepEqual([...input.manifest], [...selected]);
	const base: Base = {
		protocol: JUDGE_PROTOCOL,
		system: JUDGE_SYSTEM,
		text: input.text,
		known: [...input.manifest],
		evidence: input.evidence,
		meta: [...input.manifest].map((h) => [h, { folded: input.folded.has(h), locator: input.catalogue.get(h)?.locator ?? null }]),
	};
	const { variantB, stats } = buildBoundedEvidencePrompt(blocks, calls, base, 6000);
	return {
		id,
		session: sessionPath,
		cutoff,
		timestamp: entries[at].timestamp,
		prefixHash: hash(JSON.stringify(prefix)),
		eligibleCount: pool.length,
		base,
		variantB,
		stats,
		source: visibleSource(blocks),
		candidates: blocks.filter((b) => b.entryId && selected.has(handleFor(b.entryId))).map((b) => ({
			handle: handleFor(b.entryId!),
			entryId: b.entryId!,
			call: calls.get(b.msg.toolCallId),
			original: textOf((b.raw ?? b.msg).content),
		})),
	};
}

export function scoreEvidenceProbe(records: Trial[]) {
	const groups = new Map<string, Partial<Record<"A" | "B", Trial>>>();
	const confusion: Any = { A: {}, B: {} }, paired: Any[] = [];
	const splitMark = "\nRecent work:\n";
	for (const r of records) {
		const key = `${r.snapshot}:${r.repeat}`, group = groups.get(key) ?? {};
		assert(!group[r.arm], `Duplicate trial ${key}:${r.arm}`); group[r.arm] = r; groups.set(key, group);
		for (const [h, expected] of Object.entries(r.expected ?? {})) {
			const k = `${expected.join("|")} -> ${verdicts(r).get(h)}`;
			confusion[r.arm][k] = (confusion[r.arm][k] ?? 0) + 1;
		}
	}
	let improved = 0, regressed = 0, newFalseCold = 0, removedFalseCold = 0;
	for (const [key, { A, B }] of groups) {
		assert(A && B, `Incomplete pair ${key}`);
		assert.deepEqual(A.known, B.known); assert.deepEqual(A.meta, B.meta); assert.deepEqual(A.evidence, B.evidence);
		assert.equal(A.system, B.system); assert.equal(A.model, B.model); assert.deepEqual(A.expected, B.expected);
		const aSplit = A.text.indexOf(splitMark), bSplit = B.text.indexOf(splitMark);
		assert(aSplit > 0 && aSplit === bSplit, "Missing or misaligned Recent work marker");
		assert.equal(A.text.slice(0, aSplit + splitMark.length), B.text.slice(0, bSplit + splitMark.length), "Arm B must only change Recent work");
		const av = verdicts(A), bv = verdicts(B);
		for (const [h, expected] of Object.entries(A.expected ?? {})) {
			const a = av.get(h)!, b = bv.get(h)!;
			if (a === b) continue;
			const ac = expected.includes(a), bc = expected.includes(b);
			if (!ac && bc) improved++;
			if (ac && !bc) regressed++;
			if (!expected.includes("cold") && b === "cold") newFalseCold++;
			if (!expected.includes("cold") && a === "cold") removedFalseCold++;
			paired.push({ snapshot: A.snapshot, repeat: A.repeat, handle: h, expected, A: a, B: b, improved: !ac && bc, regressed: ac && !bc });
		}
	}
	const arm = (a: "A" | "B") => replayJudge(records.filter((r) => r.arm === a).map((r) => ({ ...r, reply: r.error ? "" : r.reply })));
	return {
		A: arm("A"),
		B: arm("B"),
		improved,
		regressed,
		newFalseCold,
		removedFalseCold,
		confusion,
		paired,
		perSnapshot: [...new Set(records.map((r) => r.snapshot))].map((id) => ({
			id,
			A: replayJudge(records.filter((r) => r.snapshot === id && r.arm === "A").map((r) => ({ ...r, reply: r.error ? "" : r.reply }))),
			B: replayJudge(records.filter((r) => r.snapshot === id && r.arm === "B").map((r) => ({ ...r, reply: r.error ? "" : r.reply }))),
		})),
	};
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	if (command === "prepare") {
		const [selection, dir] = args;
		assert(selection && dir, "prepare <selection.json> <new-output-dir>");
		const spec: SpecItem[] = readJSON(selection);
		assert(!existsSync(dir), "Use a new output directory");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const cache = new Map<string, Any[]>();
		const snapshots: EvidenceSnapshot[] = [];
		for (const { id, session, cutoff } of spec) {
			if (!cache.has(session)) cache.set(session, readLines(session));
			const s = await reconstructEvidenceSnapshot(cache.get(session)!, cutoff, id, session);
			snapshots.push(s);
			console.log(`${id}: ${s.base.known.length}/${s.eligibleCount} candidates, rows A=${s.stats.rowsA}->B=${s.stats.rowsB}, users A=${s.stats.usersA}->B=${s.stats.usersB}, milestones A=${s.stats.milestonesA}->B=${s.stats.milestonesB}`);
		}
		save(join(dir, "snapshots.json"), snapshots);
		save(join(dir, "annotations.json"), Object.fromEntries(snapshots.map((s) => [s.id, Object.fromEntries(s.base.known.map((h) => [h, { accepted: [], reason: "", evidence: [] }]))])));
		save(join(dir, "provenance.json"), {
			selection: spec,
			preparedAt: new Date().toISOString(),
			method: "Held-out & audited snapshots; Arm A = production judgeInput(6000); Arm B = bounded raw-evidence selection under identical 24000-char budget, identical Task/Catalogue/Current state/Latest request/evidence lookup guard",
			codeHashes: Object.fromEntries(["src/judge.ts", "src/plan.ts", "bench/judge-evidence-probe.ts"].map((p) => [p, hash(readFileSync(p, "utf8"))])),
		});
		return;
	}
	assert(command === "run" || command === "score", "Commands: prepare, run, score");
	const [dir, ref = "github-copilot/gpt-6-luna"] = args;
	assert(dir, "run|score <output-dir> [provider/model]");
	const snapshots: EvidenceSnapshot[] = readJSON(join(dir, "snapshots.json"));
	const annotations = readJSON(join(dir, "annotations.json"));
	validateAnnotations(snapshots, annotations);
	const trialPath = join(dir, "trials.jsonl");
	if (command === "run") {
		const configuration = {
			ref,
			reasoning: "low",
			repeats: 3,
			seed: 20261023,
			judgeTimeoutMs: 30_000,
			annotationHash: hash(JSON.stringify(annotations)),
			snapshotHash: hash(JSON.stringify(snapshots)),
			probeHash: hash(readFileSync(new URL(import.meta.url), "utf8")),
			judgeHash: hash(readFileSync(new URL("../src/judge.ts", import.meta.url), "utf8")),
		};
		const runPath = join(dir, "run.json");
		if (existsSync(runPath)) assert.deepEqual(readJSON(runPath), configuration, "Frozen experiment changed; use a new run directory");
		else save(runPath, configuration);
		const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
		const runtime = await ModelRuntime.create();
		const models = await runtime.getAvailable(), model = models.find((m) => `${m.provider}/${m.id}` === ref);
		assert(model, `Unavailable model ${ref}`);
		const send = async (system: string, text: string, maxTokens: number, timeout: number, sessionId: string) => {
			assert(tok4(system + text) + maxTokens < model.contextWindow, "Input exceeds context budget");
			const started = Date.now();
			try {
				const signal = AbortSignal.timeout(timeout);
				const res = await runtime.streamSimple(model, { systemPrompt: system, messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }] },
					{ reasoning: "low", maxTokens, signal, cacheRetention: "short", sessionId }).result();
				const reply = textOf(res.content).trim();
				const error = signal.aborted ? "Deadline exceeded" : ["error", "aborted", "length"].includes(res.stopReason)
					? res.errorMessage || `Stopped: ${res.stopReason}` : res.content.some((c) => c.type === "toolCall") ? "Unexpected tool call" : undefined;
				return { reply, error, stopReason: res.stopReason, usage: res.usage, costUsd: res.usage?.cost?.total, ms: Date.now() - started };
			} catch (e) { return { reply: "", error: String(e), ms: Date.now() - started }; }
		};
		const done = new Set(readLines(trialPath).map((r) => `${r.snapshot}:${r.repeat}:${r.arm}`));
		for (const t of schedule(snapshots.map((s) => s.id))) {
			const key = `${t.snapshot}:${t.repeat}:${t.arm}`; if (done.has(key)) continue;
			const s = snapshots.find((x) => x.id === t.snapshot)!;
			const base = t.arm === "A" ? s.base : s.variantB;
			const r = await send(base.system, base.text, Math.min(16_384, model.maxTokens), configuration.judgeTimeoutMs, `judge-ev-${s.prefixHash}-${t.arm}-${t.repeat}`);
			const expected = Object.fromEntries(Object.entries(annotations[s.id] as Record<string, Annotation>).filter(([, a]) => a.accepted.length).map(([h, a]) => [h, a.accepted]));
			const record: Trial = { ...base, ...t, ...r, model: ref, expected };
			appendFileSync(trialPath, JSON.stringify(record) + "\n", { mode: 0o600 });
			console.log(`judge ${key}: ${r.ms}ms ${r.error ?? "ok"}`);
		}
	}
	const records: Trial[] = readLines(trialPath);
	assert.equal(records.length, snapshots.length * 6, "Expected three trials per arm per snapshot");
	const report = {
		...scoreEvidenceProbe(records),
		stats: snapshots.map((s) => ({ id: s.id, ...s.stats })),
		limits: "Purposive held-out snapshots across 3 sessions, agent-authored causal annotations frozen before judge calls, 3 repeats/arm on github-copilot/gpt-6-luna; no significance claim. Production unchanged.",
	};
	writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
	console.log(JSON.stringify({ A: report.A, B: report.B, improved: report.improved, regressed: report.regressed, newFalseCold: report.newFalseCold, removedFalseCold: report.removedFalseCold }, null, 2));
}
if (import.meta.main) await main();
