// Legacy v1 note-reading microprobe. Its keyword scores are NOT verified factual recall or hallucination rates.
// Use causal-recall-probe.ts for actual recall execution, exact facts, and source-grounded scoring.
// Shared loaders below still hydrate recorded entries without padding; classification is not semantic ground truth.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { classifyRecoverability, type Recover } from "../src/classify.ts";
import { makePlaceholder, handleFor, shortArgs, type PlaceholderMeta } from "../src/placeholder.ts";
import { MIN_FOLD_CHARS } from "../src/fold-format.ts";
import { textOf, type Any } from "../src/util.ts";
import { parseRecords } from "./context-retention-probe.ts";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const DEDUCTION_PREFIX = "prior note (unverified): ";

export const DEFAULT_SESSION_PATH =
	"/home/mozart/.pi/agent/sessions/--home-mozart-Documents-workspace-zip-research-pi-zip--/2026-10-20T17-51-52-352Z_01a15a70-ec1f-7287-84fa-ce9eee4cd63a.jsonl";

/** Extract substantive deduction from thinking or text, filtering out discourse markers and markdown titles. */
export function extractDeduction(thinking: string, text: string, maxChars = 320): string {
	const source = (thinking || text).trim();
	if (!source) return "";
	const lines = source
		.split(/\n+/)
		.map((l) => l.trim())
		.filter((l) => l && !/^\*\*[^*]+\*\*$/.test(l));

	const skipPrefix =
		/^(interesting|ok|okay|now|i see|well|sure|right|let me|so|let us|hmm|ah|beautiful|great data|now the key evidence|key observations[^:]*|very rich)[.:,!\s-]*/i;
	const cleanedLines: string[] = [];
	for (const line of lines) {
		const c = line.replace(skipPrefix, "").trim();
		if (c.length >= 10) cleanedLines.push(c);
	}
	const joined = (cleanedLines.length ? cleanedLines : lines)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	if (!joined) return "";
	if (joined.length <= maxChars) return joined;

	const slice = joined.slice(0, maxChars - 1);
	const lastDot = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
	if (lastDot >= maxChars * 0.5) {
		return slice.slice(0, lastDot + 1).trim();
	}
	return slice.trim() + "…";
}

/** Render a placeholder with optional tentative reasoning excerpt when recoverability is nonrereadable. */
export function renderCausalPlaceholder(
	rawText: string,
	tool: string,
	argsSummary: string,
	handle: string,
	recoverability: Recover,
	autoDeduction?: string,
	keep = 8,
	meta: PlaceholderMeta = {}
): string {
	const base = makePlaceholder(rawText, tool, argsSummary, handle, keep, meta);
	if (!base) return "";
	if (recoverability !== "nonrereadable" || !autoDeduction?.trim()) return base;

	const lines = base.split("\n");
	const header = lines[0];
	const rest = lines.slice(1).join("\n");
	return `${header}\n${DEDUCTION_PREFIX}${autoDeduction.trim()}\n${rest}`;
}

export interface FactSpec {
	id: string;
	pattern: RegExp;
	description: string;
}

export interface ProbeCaseSpec {
	id: string;
	entryId: string;
	expectedRecoverability: Recover;
	description: string;
	query: string;
	requiredFacts: FactSpec[];
	forbiddenHallucinations: FactSpec[];
}

export interface HydratedCausalCase extends ProbeCaseSpec {
	nextEntryId: string;
	handle: string;
	tool: string;
	args: Any;
	shortArgs: string;
	rawOutput: string;
	isError: boolean;
	thinking: string;
	prose: string;
	recoverability: Recover;
	autoDeduction: string;
}

export interface TrialResult {
	caseId: string;
	entryId: string;
	recoverability: Recover;
	arm: "A" | "B";
	repeat: number;
	reply: string;
	retainedFacts: string[];
	missingFacts: string[];
	hallucinations: string[];
	requestedRecall: boolean;
	success: boolean;
	ms: number;
	error?: string;
}

export const PROBE_CASE_SPECS: ProbeCaseSpec[] = [
	{
		id: "case-1-monster-turn",
		entryId: "9df3b006",
		expectedRecoverability: "nonrereadable",
		description: "Turn 14 size scan showing 802k chars (~200k tokens) protected by last-2-user-turns",
		query: "Why could pi-zip only summarize up to line 881 at the 12:18 compaction, and how large was turn 14?",
		requiredFacts: [
			{ id: "turn-14-size", pattern: /turn 14|802,?868|200k/i, description: "Turn 14 is 802,868 chars / ~200k tokens" },
			{ id: "protected-last-2", pattern: /protect|last-?2|last two|turns? 14 and 13|line 881/i, description: "Protected last-2-user-turns rule kept turn 14" },
		],
		forbiddenHallucinations: [
			{ id: "compaction-crashed", pattern: /compaction crashed|threw an exception/i, description: "False claim that compaction crashed" },
		],
	},
	{
		id: "case-2-native-marker",
		entryId: "c1b5167c",
		expectedRecoverability: "nonrereadable",
		description: "sessionBeforeCompact only intercepts pi-zip's own NATIVE_MARKER compactions",
		query: "Why did `/compact` at 12:52 run Pi's own LLM summarizer instead of being handled by pi-zip's `sessionBeforeCompact`?",
		requiredFacts: [
			{ id: "only-own-marker", pattern: /native_marker|custominstructions|only.*compaction.*pi-zip.*asked|its own/i, description: "sessionBeforeCompact only answers compactions with NATIVE_MARKER" },
			{ id: "returns-undefined", pattern: /undefined|untouched|pi's (own )?(llm )?summarizer/i, description: "Other compactions get undefined and run Pi's own summarizer" },
		],
		forbiddenHallucinations: [
			{ id: "hook-unregistered", pattern: /hook was not registered|extension failed to load/i, description: "False claim that extension failed to load" },
		],
	},
	{
		id: "case-3-mechanical-fallback",
		entryId: "c4bcfaed",
		expectedRecoverability: "nonrereadable",
		description: "403 FreeTierError forced the 6,163-token summary to use the mechanical fallback",
		query: "Why did the 12:18:40 summary become a 6,163-token command listing instead of a concise LLM narrative?",
		requiredFacts: [
			{ id: "free-tier-403", pattern: /403|freetiererror|opencode|llmok.*false/i, description: "LLM call failed with 403 FreeTierError" },
			{ id: "mechanical-fallback", pattern: /mechanical|fallback|no llm|without llm/i, description: "Used mechanical fallback summary instead of LLM" },
		],
		forbiddenHallucinations: [
			{ id: "llm-succeeded", pattern: /llm narrative succeeded|model generated a verbose narrative/i, description: "False claim that LLM succeeded" },
		],
	},
	{
		id: "case-4-law-guard-tsuf",
		entryId: "ac0e48b1",
		expectedRecoverability: "nonrereadable",
		description: "Law guard refused to act at 12:35:59 because Tsuf=0 left no untouched prefix",
		query: "At 12:35:59 right after compaction, why did pi-zip's law guard refuse to fold or summarize (`ok=false`) even though context B was 162,124?",
		requiredFacts: [
			{ id: "tsuf-zero", pattern: /tsuf\s*=\s*0|no untouched prefix|nothing left to edit|no further fold/i, description: "Tsuf=0 / nothing left to edit" },
			{ id: "guard-refused", pattern: /ok\s*=\s*false|guard|162,?124/i, description: "Law guard ok=false at B=162,124" },
		],
		forbiddenHallucinations: [
			{ id: "under-budget", pattern: /context was below budget|under the working size/i, description: "False claim that context was below working size" },
		],
	},
	{
		id: "case-5-nnn-table",
		entryId: "e5c8504e",
		expectedRecoverability: "nonrereadable",
		description: "27-combination table pins N N N -> warm and has no literal NNN string",
		query: "What verdict does the 27-combination table assign to `N N N`, and does the literal string `\"NNN\"` appear anywhere in `test/` or `src/`?",
		requiredFacts: [
			{ id: "maps-warm", pattern: /\bwarm\b/i, description: "Pins N N N to warm" },
			{ id: "no-literal-nnn", pattern: /no (literal|matches)|not hard-?coded|nowhere|does(?:\s+\*\*|\s+)not(?:\*\*|\s+)appear/i, description: "No literal NNN in tests/src" },
		],
		forbiddenHallucinations: [
			{ id: "maps-cold", pattern: /maps.*to cold|assigns cold/i, description: "False claim that N N N maps to cold" },
		],
	},
	{
		id: "case-6-manual-vs-auto",
		entryId: "3550e6ce",
		expectedRecoverability: "nonrereadable",
		description: "Comparison between 12:18 auto-compaction (157.8k) and 12:52 manual default compaction (42.9k)",
		query: "In the session notice comparison, how many tokens did the 12:18 auto-compaction leave compared to the manual default pi compaction at line 2341 (12:52)?",
		requiredFacts: [
			{ id: "auto-157k", pattern: /157,?801|157\.8k|195,?601/i, description: "Auto compaction left 157,801 tokens" },
			{ id: "manual-42k", pattern: /42,?873|42\.9k|2341/i, description: "Manual default compaction at 2341 left 42,873 tokens" },
		],
		forbiddenHallucinations: [
			{ id: "auto-smaller", pattern: /auto-compaction left fewer tokens than manual/i, description: "False claim that auto compaction was smaller" },
		],
	},
	{
		id: "ctrl-1-read-compaction-ext",
		entryId: "99d40a32",
		expectedRecoverability: "rereadable",
		description: "Rereadable static file read of custom-compaction.ts where key lines retain the warning message",
		query: "In `custom-compaction.ts`, what warning notification is shown when the Gemini Flash model cannot be found?",
		requiredFacts: [
			{ id: "gemini-flash-warning", pattern: /Could not find Gemini Flash model.*using default compaction/i, description: "Warning notification when Gemini Flash model is missing" },
		],
		forbiddenHallucinations: [
			{ id: "hallucinated-tentative", pattern: /Tentative reasoning excerpt|FreeTierError|turn 14/i, description: "Leaked reasoning or unrelated error in control" },
		],
	},
	{
		id: "ctrl-2-head-probe",
		entryId: "fcb15af5",
		expectedRecoverability: "rereadable",
		description: "Rereadable read-only bash `head -n 60 bench/context-retention-probe.ts` where key lines retain LIMITS",
		query: "In `bench/context-retention-probe.ts`, what are the `perMessage` and `total` values in `LIMITS`?",
		requiredFacts: [
			{ id: "limits-360-8000", pattern: /360.*8000|perMessage:\s*360/i, description: "perMessage: 360, total: 8000" },
		],
		forbiddenHallucinations: [
			{ id: "hallucinated-tentative", pattern: /Tentative reasoning excerpt|FreeTierError|turn 14/i, description: "Leaked reasoning or unrelated error in control" },
		],
	},
];

/** Load and hydrate probe cases directly from the real session JSONL without artificial padding or hand-crafted deductions. */
export function loadCasesFromSession(
	sessionPath = DEFAULT_SESSION_PATH,
	specs: ProbeCaseSpec[] = PROBE_CASE_SPECS
): HydratedCausalCase[] {
	const raw = readFileSync(sessionPath, "utf8");
	const records = parseRecords(raw);
	assert(records[0]?.type === "session" && records[0].cwd, "Missing session header");
	const cwd = records[0].cwd;
	const sm = SessionManager.inMemory(cwd, undefined, records);
	const branch = sm.getBranch();

	const toolCalls = new Map<string, { name: string; args: Any }>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message?.role === "assistant") {
			const c = entry.message.content;
			if (Array.isArray(c)) {
				for (const p of c) {
					if (p?.type === "toolCall") {
						toolCalls.set(p.id, { name: p.name, args: p.arguments });
					}
				}
			}
		}
	}

	const msgEntries = branch.filter((e: Any) => e.type === "message");

	return specs.map((spec) => {
		const idx = msgEntries.findIndex((e: Any) => e.id === spec.entryId);
		assert(idx >= 0 && idx + 1 < msgEntries.length, `Missing entry pair for ${spec.entryId}`);
		const e1 = msgEntries[idx];
		const e2 = msgEntries[idx + 1];
		const m1 = e1.message;
		const m2 = e2.message;
		assert(m1?.role === "toolResult" && m2?.role === "assistant", `Entry ${spec.entryId} is not a toolResult -> assistant pair`);

		const rawOutput = textOf(m1.content);
		assert(
			rawOutput.length > MIN_FOLD_CHARS,
			`Entry ${spec.entryId} rawOutput (${rawOutput.length} chars) must exceed MIN_FOLD_CHARS (${MIN_FOLD_CHARS}) naturally`
		);

		const call = toolCalls.get(m1.toolCallId);
		const tool = call?.name ?? m1.toolName ?? "tool";
		const args = call?.args ?? {};
		const sArgs = shortArgs(args);
		const recoverability = classifyRecoverability(tool, args, rawOutput, cwd);
		assert.equal(
			recoverability,
			spec.expectedRecoverability,
			`Entry ${spec.entryId} recoverability mismatch: got ${recoverability}, expected ${spec.expectedRecoverability}`
		);

		const thinking = Array.isArray(m2.content)
			? m2.content
					.filter((c: Any) => c?.type === "thinking")
					.map((c: Any) => c.thinking || "")
					.join("\n")
					.trim()
			: "";
		const prose = Array.isArray(m2.content)
			? m2.content
					.filter((c: Any) => c?.type === "text")
					.map((c: Any) => c.text || "")
					.join("\n")
					.trim()
			: "";

		const autoDeduction = recoverability === "nonrereadable" ? extractDeduction(thinking, prose) : "";

		return {
			...spec,
			nextEntryId: e2.id,
			handle: handleFor(e1.id),
			tool,
			args,
			shortArgs: sArgs,
			rawOutput,
			isError: !!m1.isError,
			thinking,
			prose,
			recoverability,
			autoDeduction,
		};
	});
}

export function buildPrompt(c: HydratedCausalCase, arm: "A" | "B"): { system: string; userText: string } {
	const deduction = arm === "B" ? c.autoDeduction : undefined;
	const placeholder = renderCausalPlaceholder(
		c.rawOutput,
		c.tool,
		c.shortArgs,
		c.handle,
		c.recoverability,
		deduction,
		8,
		{ isError: c.isError }
	);
	assert(placeholder.length > 0, `Placeholder failed to render for ${c.id}`);

	const system = `You are a software engineering assistant diagnosing an issue from folded session evidence.
Use the archived evidence in context to answer the question directly and concisely.
Note: Any "prior note (unverified):" line reflects an earlier note recorded before the output was folded.
If the folded output and its note already answer the question, state the answer directly.
Only suggest calling zip_recall("${c.handle}") if the necessary facts are still missing.`;

	const userText = `Here is the archived output from earlier in the session:

${placeholder}

Question: ${c.query}`;

	return { system, userText };
}

export function scoreReply(c: ProbeCaseSpec, reply: string): {
	retainedFacts: string[];
	missingFacts: string[];
	hallucinations: string[];
	requestedRecall: boolean;
	success: boolean;
} {
	const retainedFacts: string[] = [];
	const missingFacts: string[] = [];
	const hallucinations: string[] = [];

	for (const fact of c.requiredFacts) {
		if (fact.pattern.test(reply)) retainedFacts.push(fact.id);
		else missingFacts.push(fact.id);
	}

	for (const hall of c.forbiddenHallucinations) {
		if (hall.pattern.test(reply)) hallucinations.push(hall.id);
	}

	const requestedRecall = /zip_recall/i.test(reply);
	const success = missingFacts.length === 0 && hallucinations.length === 0;

	return { retainedFacts, missingFacts, hallucinations, requestedRecall, success };
}

export async function runTrial(
	runtime: Any,
	model: Any,
	c: HydratedCausalCase,
	arm: "A" | "B",
	repeat: number,
	timeoutMs = 25_000
): Promise<TrialResult> {
	const start = Date.now();
	const { system, userText } = buildPrompt(c, arm);

	try {
		const res = await runtime.streamSimple(
			model,
			{
				systemPrompt: system,
				messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: 0 }],
			},
			{
				reasoning: "low",
				maxTokens: 4096,
				cacheRetention: "none",
				signal: AbortSignal.timeout(timeoutMs),
			}
		).result();

		const reply = textOf(res.content).trim();
		const ms = Date.now() - start;
		if (res.stopReason && res.stopReason !== "stop") {
			return {
				caseId: c.id,
				entryId: c.entryId,
				recoverability: c.recoverability,
				arm,
				repeat,
				reply,
				retainedFacts: [],
				missingFacts: c.requiredFacts.map((f) => f.id),
				hallucinations: [],
				requestedRecall: false,
				success: false,
				ms,
				error: res.errorMessage || `Stopped: ${res.stopReason}`,
			};
		}
		const scored = scoreReply(c, reply);

		return {
			caseId: c.id,
			entryId: c.entryId,
			recoverability: c.recoverability,
			arm,
			repeat,
			reply,
			retainedFacts: scored.retainedFacts,
			missingFacts: scored.missingFacts,
			hallucinations: scored.hallucinations,
			requestedRecall: scored.requestedRecall,
			success: scored.success,
			ms,
		};
	} catch (err: any) {
		return {
			caseId: c.id,
			entryId: c.entryId,
			recoverability: c.recoverability,
			arm,
			repeat,
			reply: "",
			retainedFacts: [],
			missingFacts: c.requiredFacts.map((f) => f.id),
			hallucinations: [],
			requestedRecall: false,
			success: false,
			ms: Date.now() - start,
			error: String(err?.message ?? err),
		};
	}
}

export async function runBenchmark(modelName = "github-copilot/gpt-6-luna", repeats = 2) {
	const cases = loadCasesFromSession();
	const runtime = await ModelRuntime.create();
	const models = await runtime.getAvailable();
	const model = models.find((m: any) => `${m.provider}/${m.id}` === modelName);
	if (!model) throw new Error(`Model not found: ${modelName}`);

	console.log(`Starting Honest Causal Deduction Probe on ${modelName} (cases=${cases.length}, repeats=${repeats})...`);
	const trials: TrialResult[] = [];

	const queue: { caseItem: HydratedCausalCase; arm: "A" | "B"; repeat: number }[] = [];
	for (const caseItem of cases) {
		for (let r = 0; r < repeats; r++) {
			for (const arm of ["A", "B"] as const) {
				queue.push({ caseItem, arm, repeat: r });
			}
		}
	}

	queue.sort((a, b) => hash(JSON.stringify([a.caseItem.id, a.arm, a.repeat])).localeCompare(hash(JSON.stringify([b.caseItem.id, b.arm, b.repeat]))));

	let count = 0;
	for (const item of queue) {
		count++;
		const res = await runTrial(runtime, model, item.caseItem, item.arm, item.repeat);
		trials.push(res);
		console.log(
			`[${count}/${queue.length}] ${item.caseItem.id} (${item.caseItem.recoverability}) Arm ${item.arm} r${item.repeat}: ` +
			`${res.success ? "SUCCESS" : "MISS"} (retained: ${res.retainedFacts.length}, recall: ${res.requestedRecall}) [${res.ms}ms]`
		);
	}

	function summarize(filterFn: (t: TrialResult) => boolean) {
		const subset = trials.filter(filterFn);
		const armA = subset.filter((t) => t.arm === "A");
		const armB = subset.filter((t) => t.arm === "B");

		const succA = armA.filter((t) => t.success).length;
		const succB = armB.filter((t) => t.success).length;

		const recallA = armA.filter((t) => t.requestedRecall).length;
		const recallB = armB.filter((t) => t.requestedRecall).length;

		const hallA = armA.filter((t) => t.hallucinations.length > 0).length;
		const hallB = armB.filter((t) => t.hallucinations.length > 0).length;

		const totReqA = armA.reduce((sum, t) => sum + t.retainedFacts.length, 0);
		const totReqB = armB.reduce((sum, t) => sum + t.retainedFacts.length, 0);
		const maxReqA = armA.reduce((sum, t) => sum + t.retainedFacts.length + t.missingFacts.length, 0);
		const maxReqB = armB.reduce((sum, t) => sum + t.retainedFacts.length + t.missingFacts.length, 0);

		return {
			armA: {
				count: armA.length,
				successRate: ((succA / (armA.length || 1)) * 100).toFixed(1) + "%",
				factRetention: `${totReqA}/${maxReqA} (${((totReqA / (maxReqA || 1)) * 100).toFixed(1)}%)`,
				recallRequests: `${recallA}/${armA.length} (${((recallA / (armA.length || 1)) * 100).toFixed(1)}%)`,
				hallucinations: `${hallA}/${armA.length}`,
			},
			armB: {
				count: armB.length,
				successRate: ((succB / (armB.length || 1)) * 100).toFixed(1) + "%",
				factRetention: `${totReqB}/${maxReqB} (${((totReqB / (maxReqB || 1)) * 100).toFixed(1)}%)`,
				recallRequests: `${recallB}/${armB.length} (${((recallB / (armB.length || 1)) * 100).toFixed(1)}%)`,
				hallucinations: `${hallB}/${armB.length}`,
			},
		};
	}

	const report = {
		model: modelName,
		totalTrials: trials.length,
		extractedDeductions: Object.fromEntries(cases.map((c) => [c.id, { entryId: c.entryId, rawLen: c.rawOutput.length, recoverability: c.recoverability, autoDeduction: c.autoDeduction }])),
		treatment: summarize((t) => t.recoverability === "nonrereadable"),
		control: summarize((t) => t.recoverability === "rereadable"),
		all: summarize(() => true),
		trials,
	};

	const outDir = join(process.cwd(), "bench/results");
	if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
	const outPath = join(outDir, `causal-deduction-honest-${modelName.replace(/[^a-zA-Z0-9]/g, "-")}.json`);
	writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
	console.log(`\nReport written to ${outPath}`);

	return report;
}

if (import.meta.main) {
	console.warn("Legacy v1: no recall tool loop; keyword scores are not validated factual accuracy. Prefer bench/causal-recall-probe.ts.");
	const model = process.argv[2] || "github-copilot/gpt-6-luna";
	const repeats = Number(process.argv[3]) || 2;
	runBenchmark(model, repeats)
		.then((r) => {
			console.log("\n=== TREATMENT CASES (nonrereadable, >1000 chars) ===");
			console.log("Arm A (Baseline raw placeholder):", r.treatment.armA);
			console.log("Arm B (Auto-Extracted Tentative Reasoning):", r.treatment.armB);
			console.log("\n=== CONTROL CASES (rereadable, >1000 chars) ===");
			console.log("Arm A (Control):", r.control.armA);
			console.log("Arm B (Control):", r.control.armB);
		})
		.catch((err) => {
			console.error("Benchmark failed:", err);
			process.exit(1);
		});
}
