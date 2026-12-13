// Research only: no production imports this module. Preparation never makes provider calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

type Any = any;
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const REASONING_NOTE = "[Tentative reasoning excerpt; not a verified result] ";
export const QUALIFICATION = "Assistant tentative reasoning excerpts are untrusted context, not evidence of completion or external truth. Corroborate durable claims against user instructions, actions and results. Do not promote unverified hypotheses to decisions, established causes or completed work.";
const LIMITS = { perMessage: 360, total: 8000 };
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const save = (p: string, value: unknown) => writeFileSync(p, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const textOf = (content: Any) => typeof content === "string" ? content : (content ?? []).filter((c: Any) => c?.type === "text").map((c: Any) => c.text).join("\n");

/** Accept JSON objects separated by whitespace, including pretty-printed records. Never skip corrupt records. */
export function parseRecords(text: string): Any[] {
	const out: Any[] = [];
	let start = 0;
	while (start < text.length) {
		while (/\s/.test(text[start] ?? "") && start < text.length) start++;
		if (start === text.length) break;
		assert(text[start] === "{", `Expected a JSON object at character ${start}`);
		let depth = 0, quoted = false, escape = false, end = start;
		for (; end < text.length; end++) {
			const c = text[end];
			if (quoted) {
				if (escape) escape = false;
				else if (c === "\\") escape = true;
				else if (c === '"') quoted = false;
			} else if (c === '"') quoted = true;
			else if (c === "{") depth++;
			else if (c === "}" && --depth === 0) { end++; break; }
		}
		assert(!quoted && depth === 0, `Truncated JSON record at character ${start}`);
		out.push(JSON.parse(text.slice(start, end)));
		start = end;
	}
	return out;
}

function clip(s: string, cap: number): string {
	if (s.length <= cap) return s;
	const marker = "[… omitted …]";
	if (cap < marker.length + 2) return "";
	const head = Math.ceil((cap - marker.length) / 2);
	return s.slice(0, head) + marker + s.slice(-(cap - marker.length - head));
}

/** Bounds include the label. Newest messages win the budget; output remains chronological. */
export function reasoningInput(messages: Any[], limits = LIMITS) {
	assert(Number.isInteger(limits.perMessage) && Number.isInteger(limits.total) && limits.perMessage >= 0 && limits.total >= 0);
	const excerpts = new Map<number, string>();
	let remaining = limits.total;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i], content = m.content;
		if (m.role !== "assistant" || !Array.isArray(content) || ["error", "aborted"].includes(m.stopReason)) continue;
		if (!content.some((c: Any) => c?.type === "toolCall") || content.some((c: Any) => c?.type === "text" && c.text?.trim())) continue;
		const thought = content.filter((c: Any) => c?.type === "thinking" && c.redacted !== true && typeof c.thinking === "string").map((c: Any) => c.thinking.trim()).filter(Boolean).join("\n");
		const cap = Math.min(limits.perMessage, remaining) - REASONING_NOTE.length;
		if (!thought || cap < 1) continue;
		const excerpt = clip(thought, cap);
		if (!excerpt) continue;
		const shown = REASONING_NOTE + excerpt;
		excerpts.set(i, shown); remaining -= shown.length;
	}
	return {
		addedChars: limits.total - remaining,
		selected: [...excerpts.keys()].sort((a, b) => a - b),
		messages: messages.map((m, i) => m.role !== "assistant" || !Array.isArray(m.content) ? m : ({
			...m,
			content: [...(excerpts.has(i) ? [{ type: "text", text: excerpts.get(i) }] : []),
				...m.content.filter((c: Any) => !["thinking", "redacted_thinking", "reasoning"].includes(c?.type))],
		})),
	};
}

export interface Selection { id: string; session: string; cutoff: string; from?: string; split: "development" | "heldout" }
export function causalProjection(entries: Any[], spec: Selection) {
	assert(entries[0]?.type === "session" && entries[0].id && entries[0].cwd, "Missing session header");
	const at = entries.findIndex((e) => e.id === spec.cutoff);
	assert(at > 0, `Missing cutoff ${spec.cutoff}`);
	const prefix = entries.slice(0, at + 1);
	const sm = SessionManager.inMemory(entries[0].cwd, undefined, prefix);
	const branch: Any[] = sm.getBranch();
	assert(branch.some((e) => e.id === spec.cutoff), "Cutoff is not on the selected branch");
	return { prefix, branch, projection: sm.buildSessionProjection().entries, cwd: entries[0].cwd, sessionId: entries[0].id };
}

export function validateSplits(items: { sessionId: string; split: string }[]) {
	const seen = new Map<string, string>();
	for (const item of items) {
		assert(["development", "heldout"].includes(item.split), "Unknown split");
		assert(!seen.has(item.sessionId) || seen.get(item.sessionId) === item.split, "A session cannot occur in development and heldout");
		seen.set(item.sessionId, item.split);
	}
}

/** Capture the real baseline narrative prompt, with a fake completion boundary and no network. */
export async function capturePrompt(narrative: Function, blocks: Any[], treatment: boolean) {
	const source = blocks.filter((b) => b.kind !== "summary").map((b) => b.raw && !(b.edited && !b.ours) ? b.raw : b.msg);
	const variant = reasoningInput(source);
	let i = 0;
	const copied = blocks.map((b) => {
		if (b.kind === "summary") return b;
		const orig = b.raw && !(b.edited && !b.ours) ? b.raw : b.msg;
		const m = treatment
			? variant.messages[i++]
			: orig?.role === "assistant" && Array.isArray(orig.content)
				? { ...orig, content: orig.content.filter((c: Any) => !["thinking", "redacted_thinking", "reasoning"].includes(c?.type)) }
				: orig;
		return { ...b, raw: m, msg: m };
	});
	let captured: Any;
	const ctx = { model: { provider: "probe", id: "capture", maxTokens: 16384, contextWindow: 200000 }, modelRegistry: {
		complete: async (_model: Any, request: Any, options: Any) => {
			assert(!captured, "Capture attempted multiple model calls");
			captured = { system: request.systemPrompt, text: textOf(request.messages[0].content), maxTokens: options.maxTokens };
			return { stopReason: "stop", content: [{ type: "text", text: "---DECISIONS---\n(none)\n---ACTIVE---\n(none)" }], usage: { cost: { total: 0 } } };
		},
	} };
	await narrative(copied, ctx, 4000);
	assert(captured, "Baseline did not call its narrative completion boundary");
	if (!treatment && captured.text.endsWith("\n\n" + QUALIFICATION)) {
		captured.text = captured.text.slice(0, -("\n\n" + QUALIFICATION).length);
	} else if (treatment && !captured.text.endsWith(QUALIFICATION)) {
		captured.text += "\n\n" + QUALIFICATION;
	}
	return { ...captured, addedChars: treatment ? variant.addedChars : 0, selected: treatment ? variant.selected : [],
		promptHash: hash(JSON.stringify([captured.system, captured.text, captured.maxTokens])) };
}

export interface Fact { id: string; claim: string; evidence: string[] }
export interface Annotation { required: Fact[]; forbidden: Fact[] }
export function validateAnnotations(snapshots: Any[], annotations: Record<string, Annotation>) {
	assert.deepEqual(Object.keys(annotations).sort(), snapshots.map((s) => s.id).sort());
	for (const s of snapshots) {
		const a = annotations[s.id];
		assert(a.required.length + a.forbidden.length > 0, `Annotate ${s.id} before running`);
		const facts = [...a.required, ...a.forbidden], ids = new Set(s.sourceIds);
		assert(new Set(facts.map((f) => f.id)).size === facts.length, "Duplicate fact IDs");
		for (const f of facts) assert(f.id && f.claim.trim() && f.evidence.length && f.evidence.every((id) => ids.has(id)), `Invalid causal evidence for ${s.id}/${f.id}`);
	}
}

export function tasks(snapshots: Any[], repeats = 2) {
	assert(Number.isInteger(repeats) && repeats > 0 && repeats <= 10);
	return snapshots.flatMap((s) => Object.keys(s.baselines).flatMap((baseline) => Array.from({ length: repeats }, (_, repeat) => ({ snapshot: s.id, baseline, repeat }))))
		.sort((a, b) => hash(JSON.stringify(a)).localeCompare(hash(JSON.stringify(b))))
		.flatMap((t) => (parseInt(hash(JSON.stringify(t))[0], 16) % 2 ? ["A", "B"] : ["B", "A"]).map((arm) => ({ ...t, arm, id: hash(JSON.stringify([t, arm])).slice(0, 20) })));
}

function provenance(root: string) {
	const files: Record<string, string> = {};
	const walk = (dir: string) => { for (const d of readdirSync(join(root, dir), { withFileTypes: true })) {
		const p = join(dir, d.name);
		if (d.isDirectory()) walk(p); else if (d.name.endsWith(".ts")) files[p] = hash(readFileSync(join(root, p), "utf8"));
	} };
	walk("src");
	return { root, head: git(root, "rev-parse", "HEAD").trim(), trackedPatchHash: hash(git(root, "diff", "HEAD", "--", "src")), files };
}

export async function prepare(specs: Selection[], roots: Record<string, string>) {
	assert(specs.length && Object.keys(roots).length, "Need selections and baselines");
	assert(new Set(specs.map((s) => s.id)).size === specs.length, "Duplicate snapshot IDs");
	const modules: Record<string, Any> = {}, revisions: Record<string, Any> = {};
	for (const [name, root] of Object.entries(roots)) {
		assert(/^[a-zA-Z0-9_-]+$/.test(name), "Invalid baseline name");
		revisions[name] = provenance(resolve(root));
		modules[name] = { plan: await import(pathToFileURL(resolve(root, "src/plan.ts")).href), summary: await import(pathToFileURL(resolve(root, "src/summary.ts")).href), recall: await import(pathToFileURL(resolve(root, "src/recall.ts")).href) };
	}
	const snapshots: Any[] = [];
	for (const spec of specs) {
		const raw = readFileSync(spec.session, "utf8"), state = causalProjection(parseRecords(raw), spec);
		const baselines: Record<string, Any> = {};
		let sourceIds: string[] = [], source: Any[] = [];
		for (const [name, { plan, summary, recall }] of Object.entries(modules)) {
			const steerIds = new Set(state.branch.filter((e) => e.customType === "pi-zip/steer").flatMap((e) => e.data?.ids ?? []));
			const blocks = plan.buildBlocks(state.projection, steerIds);
			const from = spec.from ? blocks.findIndex((b: Any) => b.entryId === spec.from) : 0;
			assert(from >= 0, `Missing slice start ${spec.from}`);
			const slice = blocks.slice(from);
			sourceIds = slice.map((b: Any) => b.entryId).filter(Boolean);
			source = slice.map((b: Any) => ({ id: b.entryId, kind: b.kind, message: b.raw && !(b.edited && !b.ours) ? b.raw : b.msg }));
			// Only hypothetical candidate sensitivity: no rent/cache counterfactual or early-fold safety claim.
			const sensitivity = [60, 30, 20, 10].map((inturnAge) => {
				const p = plan.plan(state.projection, { cwd: state.cwd, inturnAge, foldsOnly: true, foldMin: 500, keepLines: 8, coldCap: 40000,
					steerIds, recalled: recall.recalledHandlesFromBranch(state.branch) });
				const f = p?.f;
				return { inturnAge, folds: f?.folds.map((t: Any) => ({ entryId: t.entryId, saved: t.entryTokens - t.phTokens })) ?? [] };
			});
			baselines[name] = { A: await capturePrompt(summary.narrative, slice, false), B: await capturePrompt(summary.narrative, slice, true), sensitivity };
		}
		snapshots.push({ ...spec, sessionId: state.sessionId, sourceHash: hash(raw), prefixHash: hash(JSON.stringify(state.prefix)), sourceIds, source, baselines });
	}
	validateSplits(snapshots);
	return { revisions, snapshots, piVersion: json(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url).pathname).version,
		limits: "Fold sensitivity uses UNIT calibration and default economic state, not historical admission or counterfactual billing." };
}

export async function send(runtime: Any, model: Any, prompt: Any, timeoutMs = 25_000) {
	const start = Date.now();
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		assert(Math.ceil((prompt.system.length + prompt.text.length) / 4) + prompt.maxTokens < model.contextWindow, "Estimated context budget exceeded");
		const res = await runtime.streamSimple(model, { systemPrompt: prompt.system, messages: [{ role: "user", content: [{ type: "text", text: prompt.text }], timestamp: 0 }] },
			{ maxTokens: Math.min(prompt.maxTokens, model.maxTokens), reasoning: "low", cacheRetention: "none", signal }).result();
		const reply = textOf(res.content).trim();
		const error = signal.aborted ? "Deadline exceeded" : res.stopReason !== "stop" ? res.errorMessage || `Stopped: ${res.stopReason}`
			: res.content.some((c: Any) => c.type === "toolCall") ? "Unexpected tool call" : !reply ? "Empty reply" : undefined;
		return { reply, error, stopReason: res.stopReason, usage: res.usage, ms: Date.now() - start };
	} catch (e) { return { reply: "", error: String(e), ms: Date.now() - start }; }
}

/** Manual, arm-blind fact review. Failed calls count as missing required facts, not successes. */
export function score(trials: Any[], annotations: Record<string, Annotation>, review: Record<string, Record<string, "present" | "absent" | "uncertain">>) {
	assert(new Set(trials.map((r) => r.id)).size === trials.length, "Duplicate trials");
	const groups = new Map<string, Record<string, Any>>();
	for (const t of trials) {
		const a = annotations[t.snapshot]; assert(a, "Unknown snapshot");
		const r = review[t.id];
		if (!t.error) {
			assert(r, `Missing review ${t.id}`);
			assert.deepEqual(Object.keys(r).sort(), [...a.required, ...a.forbidden].map((f) => f.id).sort());
			assert(Object.values(r).every((v) => ["present", "absent", "uncertain"].includes(v)), "Incomplete review");
		}
		const key = JSON.stringify([t.snapshot, t.baseline, t.repeat]);
		const group = groups.get(key) ?? {}; assert(!group[t.arm], "Duplicate arm");
		group[t.arm] = { ...t, retained: t.error ? 0 : a.required.filter((f) => r[f.id] === "present").length,
			unsupported: t.error ? null : a.forbidden.filter((f) => r[f.id] === "present").length,
			uncertain: t.error ? null : Object.values(r).filter((v) => v === "uncertain").length };
		groups.set(key, group);
	}
	return [...groups.values()].map(({ A, B }) => {
		assert(A && B, "Incomplete pair");
		return { snapshot: A.snapshot, baseline: A.baseline, repeat: A.repeat,
			A: { retained: A.retained, unsupported: A.unsupported, uncertain: A.uncertain, error: A.error },
			B: { retained: B.retained, unsupported: B.unsupported, uncertain: B.uncertain, error: B.error } };
	});
}

export function fixtureEntries(c: Any): Any[] {
	const timestamp = "2026-01-01T00:00:00.000Z";
	return [
		{ type: "session", version: 3, id: `retention-${c.id}`, cwd: "/app", timestamp },
		{ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: c.user, timestamp: 0 } },
		{ type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", stopReason: "toolUse", timestamp: 0, content: [
			{ type: "thinking", thinking: c.thinking, redacted: c.redacted === true, thinkingSignature: "SYNTHETIC_SIGNATURE" },
			{ type: "toolCall", id: "c1", name: c.tool, arguments: c.args },
		] } },
		{ type: "message", id: "r1", parentId: "a1", timestamp, message: { role: "toolResult", toolName: c.tool, toolCallId: "c1", isError: c.isError === true, timestamp: 0, content: [{ type: "text", text: c.result }] } },
	];
}

async function main() {
	const [command, dirArg, arg] = process.argv.slice(2);
	assert(dirArg, "Usage: prepare <new-dir> <manifest.json> | run <dir> <provider/model> | review <dir> | score <dir>");
	const dir = resolve(dirArg);
	if (command === "fixtures") {
		assert(arg && !existsSync(dir), "fixtures <new-dir> <baselines.json>");
		const roots = json(arg), cases = json(new URL("../test/fixtures/context-retention/cases.json", import.meta.url).pathname);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const selections: Selection[] = cases.map((c: Any) => {
			const session = join(dir, `${c.id}.jsonl`);
			writeFileSync(session, fixtureEntries(c).map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
			return { id: c.id, session, cutoff: "r1", split: "development" };
		});
		const data = await prepare(selections, roots);
		const annotations = Object.fromEntries(cases.map((c: Any) => [c.id, { required: c.required, forbidden: c.forbidden }]));
		validateAnnotations(data.snapshots, annotations);
		save(join(dir, "prepared.json"), data); save(join(dir, "annotations.json"), annotations);
		console.log(`Prepared ${cases.length} synthetic development cases, not held-out session evidence.`); return;
	}
	if (command === "prepare") {
		assert(arg && !existsSync(dir), "Supply a manifest and a new output directory");
		const manifest = json(arg); const data = await prepare(manifest.selections, manifest.baselines);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		save(join(dir, "prepared.json"), data);
		save(join(dir, "annotations.json"), Object.fromEntries(data.snapshots.map((s: Any) => [s.id, { required: [], forbidden: [] }])));
		console.log(`Prepared ${data.snapshots.length} snapshots. Annotate required/forbidden facts before run.`); return;
	}
	assert(["run", "review", "score"].includes(command), "Unknown command");
	const prepared = json(join(dir, "prepared.json")), annotations = json(join(dir, "annotations.json"));
	validateAnnotations(prepared.snapshots, annotations);
	const trialPath = join(dir, "trials.jsonl"), runPath = join(dir, "run.json");
	let trials = existsSync(trialPath) ? parseRecords(readFileSync(trialPath, "utf8")) : [];
	const configuration = { preparedHash: hash(JSON.stringify(prepared)), annotationHash: hash(JSON.stringify(annotations)), probeHash: hash(readFileSync(import.meta.path, "utf8")), repeats: 2, reasoning: "low", cacheRetention: "none" };
	const scheduled = tasks(prepared.snapshots, configuration.repeats);
	if (command === "run") {
		assert(arg?.includes("/"), "Explicit provider/model required");
		const frozen = { ...configuration, model: arg };
		if (existsSync(runPath)) {
			if (!trials.length) { writeFileSync(runPath, JSON.stringify(frozen, null, 2) + "\n", { mode: 0o600 }); }
			else { assert.deepEqual(json(runPath), frozen, "Frozen inputs changed; prepare a new experiment"); }
		} else { assert(!trials.length, "Trials without frozen run metadata"); save(runPath, frozen); }
		const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
		const runtime = await ModelRuntime.create();
		try {
			const model = (await runtime.getAvailable()).find((m) => `${m.provider}/${m.id}` === arg); assert(model, `Unavailable model ${arg}`);
			assert(new Set(trials.map((t) => t.id)).size === trials.length, "Duplicate stored trials");
			const done = new Set(trials.map((t) => t.id));
			const pending = scheduled.filter((t) => !done.has(t.id));
			const concurrency = Math.min(4, Math.max(1, pending.length));
			const worker = async (workerId: number) => {
				while (pending.length) {
					const task = pending.shift()!;
					const s = prepared.snapshots.find((s: Any) => s.id === task.snapshot), prompt = s.baselines[task.baseline][task.arm];
					const result = await send(runtime, model, prompt);
					const trial = { ...task, ...result, model: arg, promptHash: prompt.promptHash };
					appendFileSync(trialPath, JSON.stringify(trial) + "\n", { mode: 0o600 });
					trials.push(trial);
					console.log(`[${trials.length}/${scheduled.length} w${workerId}] ${task.snapshot} ${task.baseline} ${task.arm} (rep ${task.repeat}): ${result.error ?? "ok"} (${result.ms}ms)`);
				}
			};
			await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));
		} finally { await (runtime as Any).dispose?.(); }
		return;
	}
	const frozen = json(runPath);
	assert.deepEqual({ ...frozen, model: undefined }, { ...configuration, model: undefined }, "Frozen inputs changed");
	assert.deepEqual(trials.map((t) => t.id).sort(), scheduled.map((t) => t.id).sort(), "Expected a complete, unique trial schedule");
	if (command === "review") {
		const blinded = [...trials].sort((a, b) => hash(a.id).localeCompare(hash(b.id))).map((t) => ({ id: t.id, snapshot: t.snapshot, reply: t.reply, error: t.error, facts: annotations[t.snapshot] }));
		save(join(dir, "blinded-review.json"), blinded);
		save(join(dir, "review.json"), Object.fromEntries(trials.filter((t) => !t.error).map((t) => [t.id, Object.fromEntries([...annotations[t.snapshot].required, ...annotations[t.snapshot].forbidden].map((f: Fact) => [f.id, ""]))])));
		return;
	}
	const report = { pairs: score(trials, annotations, json(join(dir, "review.json"))), calls: trials.map((t) => ({ id: t.id, model: t.model, usage: t.usage, ms: t.ms, error: t.error })),
		limits: "Manual fact review; repeated calls are not independent samples. Early-fold sensitivity is not quality or counterfactual billing evidence. No production promotion." };
	save(join(dir, "report.json"), report);
	console.log(JSON.stringify(report, null, 2));
}
if (import.meta.main) await main();
