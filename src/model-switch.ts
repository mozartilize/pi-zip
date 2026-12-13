// Model-switch fitting is fork policy. The runtime supplies planning, background work and commit hooks.
import { modelKey } from "./cache.ts";
import { headOf, checkEdits, type Artifact } from "./core.ts";
import { C0, C_MAX, C_MIN, compactionRoom, guardTerms, modelFamily, NARRATIVE_CALL_MAX,
	type Cut, type PlanOpts, type PlanResult, type Scale } from "./plan.ts";
import { foldPlaceholder } from "./fold-policy.ts";
import { summaryV2 } from "./summary-engine.ts";
import { SUMMARY_CAP, SUMMARY_FLOOR, SUMMARY_RATIO, type plan } from "./plan-fork.ts";
import { type Any, clamp, envInt, PRODUCT, tokensOf } from "./util.ts";
const errText = (err: unknown) => err instanceof Error ? err.message : String(err);
export interface SwitchPlan { o: PlanOpts; cal: Scale; p: PlanResult }
export interface SwitchPending extends SwitchPlan { key: string; cut: Cut; before: number; after: number; waitMs: number }
interface SwitchHost {
	reserve: number;
	branch(): Any[];
	ready(): Artifact[];
	planFor(entries: Any[], rescue?: PlanOpts["rescue"]): { o: PlanOpts; cal: Scale; q: ReturnType<typeof plan> };
	useFolds(plan: SwitchPlan): void;
	background(head: string, signal?: AbortSignal): Promise<unknown> | null;
	roomWait(p: PlanResult, ctx: Any): Promise<{ cut: Cut; ms: number } | null>;
	summaryModel(): Any;
	overflowed(head: string, key: string): boolean;
	active(): boolean;
	stop(reason: string): Any;
	install(pending: SwitchPending, forced?: ReadonlySet<string>): void;
	ledger(rec: Record<string, unknown>): void;
}

/** Below summaryThreshold a switch compacts only when its first-request savings exceed Q, the expected extra recovery cost
 *  of compacting versus holding: Q = ΔR × (r·A + w·F + o·U), priced on the target at the compacted size A.
 *  ΔR = extra recovery requests (a zip_recall, or a reread of a file read before the window, and the request that
 *  consumes it) in the 20 requests after a compaction, versus a same-session window of similar size with no compaction.
 *  Measured on 80 matched 150-400K pairs: mean 0.34, upper 90% bound 0.75 (used). F, U = mean fresh input and output
 *  tokens of a request after a read or recall (5,481 requests). Covers recall, reread and rework the model notices;
 *  silent forgetting is not in ΔR. switch_quality records tune it (PI_ZIP_SWITCH_RECOVERY_REQUESTS overrides ΔR). */
export const RECOVERY_REQUESTS = 0.75;
export const RECOVERY_FRESH_TOKENS = 9_000;
export const RECOVERY_OUTPUT_TOKENS = 800;
const recoveryRequests = () => Math.max(0, envInt("SWITCH_RECOVERY_REQUESTS", RECOVERY_REQUESTS));

/** Opt-in for Model S below summaryThreshold (cut computation, wait, pre-warm). Off: switches compact early only at or
 *  above summaryThreshold, the same gate turn_end uses. */
export const switchBelowThreshold = (): boolean => envInt("SWITCH_BELOW_THRESHOLD", 0) > 0;

/** Approximate chars/4-to-token scale per model family, for economic switch sizing when the target has no direct usage
 *  yet. Rough: cross-family predictions carry ~15% mean error (e.g. Gemini to Claude predicts 1.32x, logs show ~1.18x).
 *  Never replaces calibrate()'s C0=1.5 room-safety bound, and never prices a different summary writer (that stays C0). */
const FAMILY_C: Record<string, number> = { anthropic: 1.45, google: 1.1, openai: 0.9, deepseek: 0.95 };
const familyC = (key: string) => FAMILY_C[modelFamily(key) ?? ""] ?? 1;

export type EconCalSource = "usage" | "same-tokenizer" | "family-ratio" | "family-default";
export interface EconScale { scale: Scale; calSource: EconCalSource }

/** Economic scale for Model S: keeps direct usage and same-tokenizer transfers, transfers across families via the
 *  prior model's calibrated density and family ratio, and avoids safety C0=1.5 inflation. */
export function economicScale(scale: Scale, targetKey: string, prevKey?: string, prevScale?: Scale | null): EconScale {
	if (scale.source === "usage") return { scale, calSource: "usage" };
	if (scale.oSource === "model") return { scale, calSource: "same-tokenizer" };
	if (prevKey && prevScale?.source === "usage") {
		const c = clamp(prevScale.c * (familyC(targetKey) / familyC(prevKey)), C_MIN, C_MAX);
		const O = prevScale.oSource !== "default" && prevScale.c > 0 ? c * (prevScale.O / prevScale.c) : scale.O * (c / Math.max(scale.c, C_MIN));
		return { scale: { ...scale, O, c }, calSource: "family-ratio" };
	}
	const c = familyC(targetKey);
	return { scale: { ...scale, O: scale.O * (c / Math.max(scale.c, C_MIN)), c }, calSource: "family-default" };
}

/** A running producer on the same head can be reused at a cold switch when its cut is at or shallower than the
 *  planned cut bound and still removes at least twice its planned summary size (matches plan-fork's READY rule). */
export function compatibleRunningCut(p: PlanResult, bgKey: string | undefined): { key: string; prefixTokens: number; summaryTokens: number } | null {
	if (!bgKey || p.cutIdx === null) return null;
	if (bgKey === p.firstKeptEntryId) return { key: bgKey, prefixTokens: p.prefixTokens, summaryTokens: p.summaryTokensPlanned };
	const idx = p.blocks.findIndex((b) => b.entryId === bgKey);
	const minCut = p.blocks[0]?.kind === "summary" ? 2 : 1;
	if (idx < minCut || idx > p.cutIdx) return null;
	let prefixTokens = 0;
	for (let i = 0; i < idx; i++) prefixTokens += p.blocks[i].tokens;
	const prevSum = p.blocks[0]?.kind === "summary" ? p.blocks[0].tokens : 0;
	const c = p.scale.c;
	const summaryTokens = Math.max(clamp(SUMMARY_RATIO * c * prefixTokens, SUMMARY_FLOOR, SUMMARY_CAP), c * prevSum) / c;
	return prefixTokens >= 2 * summaryTokens ? { key: bgKey, prefixTokens, summaryTokens } : null;
}

/** A quick A → B → A can still read A's old prefix. Charge the overlap above the common system/tools prefix, even if
 *  intervening edits might have invalidated it. A compaction breaks that overlap. */
function recentPrefix(branch: Any[], model: string, since: number, before: number, O: number): number {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i], m = e.message;
		if (e.type === "compaction") break;
		if (m?.role !== "assistant" || modelKey(m) !== model || !m.usage || m.stopReason === "error" || m.stopReason === "aborted") continue;
		if ((m.timestamp ?? Date.parse(e.timestamp)) < since) break;
		const u = m.usage, prompt = (u.input ?? 0) + (u.cacheWrite ?? 0) + (u.cacheRead ?? 0);
		if (prompt > 0) return Math.max(0, Math.min(prompt, before) - O);
	}
	return 0;
}

/** Pi charges the highest threshold strictly below the prompt size, not a marginal rate on just the excess. */
function rates(model: Any, tokens: number) {
	const cost = model?.cost;
	let tier;
	for (const t of cost?.tiers ?? []) if (tokens > t.inputTokensAbove && t.inputTokensAbove > (tier?.inputTokensAbove ?? -1)) tier = t;
	return tier ?? cost ?? {};
}

/** Model S, first request only. D is incremental to folds; neither future reads nor a second write are guaranteed. */
export function switchValue(o: PlanOpts, p: PlanResult, branch: Any[], since: number, econ?: EconScale, cut?: { prefixTokens: number; summaryTokens: number }) {
	const pr = o.law?.pr;
	const sc = econ?.scale ?? p.scale;
	const write = (cost: Any) => pr?.cls === "automatic" || !cost.cacheWrite ? cost.input : pr?.w === 2 ? 2 * cost.input : cost.cacheWrite;
	const estAfterFolds = Math.max(0, (p.ctxAfterFolds - p.scale.O) / Math.max(p.scale.c, C_MIN));
	const before = econ ? sc.O + sc.c * estAfterFolds : p.ctxAfterFolds;
	const prefix = cut?.prefixTokens ?? p.prefixTokens, summary = cut?.summaryTokens ?? p.summaryTokensPlanned;
	const after = Math.max(0, before - sc.c * (prefix - summary));
	const hold = rates(o.model, before), compact = rates(o.model, after);
	const w = write(hold), r = hold.cacheRead ?? 0;
	const overlap = recentPrefix(branch, modelKey(o.model), since, before, sc.O);
	const grossUsd = (w * before - write(compact) * after - Math.max(0, w - r) * overlap) / 1e6;
	const recoveryRequestUsd = ((compact.cacheRead ?? 0) * after + (write(compact) ?? 0) * RECOVERY_FRESH_TOKENS + (compact.output ?? 0) * RECOVERY_OUTPUT_TOKENS) / 1e6;
	const dR = recoveryRequests();
	// If the switch holds and turn_end applies this cut later, that request rewrites the compacted view; the fixed prefix O
	// (system prompt, tools) is unchanged and reads from the cache. Compacting now also saves that second write (logged only:
	// with rC·A <= rH·B, rC <= wC and O <= A, any positive gain already makes compacting now cheaper, proofs T12_ii).
	const doubleWriteUsd = Math.max(0, write(compact) - (compact.cacheRead ?? 0)) * Math.max(0, after - sc.O) / 1e6;
	return { calSource: econ?.calSource ?? p.scale.source, before: Math.round(before), after: Math.round(after), overlap: Math.round(overlap),
		fixedPrefix: Math.round(sc.O), writePerM: w, readPerM: r, compactWritePerM: write(compact), compactReadPerM: compact.cacheRead ?? 0,
		grossUsd, doubleWriteUsd, recoveryRequests: dR, recoveryRequestUsd, qUsd: dR * recoveryRequestUsd };
}

/** Requests a hold would run before turn_end applies this same cut, if it does within `max` (else null). Audit only: no
 *  decision reads it. It replays turn_end's application test, guardTerms (core.ts decideEdits sets application), as that
 *  turn_end would see it after request k on the target: a warm cache (P = 1), k requests of growth on both views, the summary
 *  ready (no call), and the rent a skipped warm turn_end adds (D each) since the cold first request reset it, (k - 1)·D.
 *  Below the room, request k fires iff (w - r)·A_k <= r·k·D, or 2·max(g, 1)·(w - r)·A_k <= r·D² and
 *  (w - r)·A_k <= 10·r·k·D, with A_k = A + k·g (proofs T12_iii). Optimistic: an applied fold resets the rent, so the real
 *  turn_end can come later or not at all. */
export function turnEndWithin(o: PlanOpts, p: PlanResult, cut?: { prefixTokens: number; summaryTokens: number }, max = 20): number | null {
	const law = o.law;
	if (!law || p.cutIdx === null) return null;
	const g = Math.max(0, law.g);
	const prefix = cut?.prefixTokens ?? p.prefixTokens, summary = cut?.summaryTokens ?? p.summaryTokensPlanned;
	const A = p.ctxAfterFolds - p.scale.c * (prefix - summary), D = p.ctxTokens - A;
	if (!(D > 0)) return null;
	const room = compactionRoom(o.model, o.reserve);
	for (let k = 1; k <= max; k++)
		if (guardTerms(p.ctxTokens + k * g, A + k * g, 1, room, law.pr, law.g, (k - 1) * D, o.keep).ok) return k;
	return null;
}

/** Only a new producer pays this. Price unfolded input on the writer and reserve output including reasoning. */
export function switchWriterUsd(p: PlanResult, writer: Any, target: Any, econ?: EconScale): number {
	if (!writer?.cost) return Infinity;
	const c = modelKey(writer) === modelKey(target) ? (econ?.scale.c ?? p.scale.c) : C0; // conservative: overstating the writer's cost only holds
	const raw = p.blocks.slice(0, p.cutIdx!).reduce((n, b) => n + (b.raw && !(b.edited && !b.ours) ? tokensOf(b.raw) : b.tokens), 0);
	const out = Math.min(NARRATIVE_CALL_MAX, writer.maxTokens > 0 ? writer.maxTokens : Infinity);
	const prompt = Math.min(c * raw, writer.contextWindow > out ? writer.contextWindow - out : Infinity);
	const { input, output } = rates(writer, prompt);
	if (!(input >= 0 && output >= 0)) return Infinity;
	const merge = summaryV2() ? p.mergeWork : undefined;
	return (input * (prompt + (merge?.inputTokens ?? 0)) + output * (out + (merge?.outputTokens ?? 0))) / 1e6;
}

/** A budget for additional user-visible delay, never a deadline on the producer itself. */
export function switchWaitMs(gainUsd: number): number {
	if (!(gainUsd > 0 && Number.isFinite(gainUsd))) return 0;
	return Math.max(0, Math.floor(Math.min(envInt("SWITCH_WAIT_MS", 180_000), gainUsd * envInt("SWITCH_MS_PER_USD", Infinity))));
}

/** The fewest biggest outputs kept after `p`'s cut whose folds lower the view by `excess` real tokens. */
export function rescueFolds(p: PlanResult, o: PlanOpts, excess: number): Set<string> {
	const out = new Set<string>(), done = new Set(p.folds.map((t) => t.entryId));
	const kept = p.blocks.slice(p.cutIdx ?? 0).filter((b) => b.kind === "toolResult" && b.entryId && !b.edited && !done.has(b.entryId)).sort((x, y) => y.tokens - x.tokens);
	let saved = 0;
	for (const b of kept) {
		if (saved >= excess) break;
		const r = foldPlaceholder(b, p.calls, o);
		if (!r) continue;
		out.add(b.entryId!);
		saved += p.scale.c * (b.tokens - r.phTok);
	}
	return out;
}


export async function fitModelSwitch(e: Any, ctx: Any, host: SwitchHost): Promise<Any> {
	const room = compactionRoom(ctx.model, host.reserve);
	if (room === null) return undefined; // no window to fit: Pi's own handling stands
	const key = modelKey(ctx.model), head = headOf(host.branch()), t0 = performance.now();
	const entries = ctx.sessionManager.buildSessionProjection().entries;
	const fit = 0.9 * room; // planned sizes are estimates: headroom for the summary's real size and the next reply
	const afterOf = (p: PlanResult, summaryTokens: number) => p.cutIdx === null ? p.ctxAfterFolds : p.ctxAfterFolds - p.scale.c * (p.prefixTokens - summaryTokens);
	const planFor = (rescue?: PlanOpts["rescue"]) => host.planFor(entries, rescue);
	const log = (stage: string, extra: Any = {}) => host.ledger({ type: "model_switch", stage, model: key, room, ms: Math.round(performance.now() - t0), ...extra });
	try {
		let { o, cal, q } = planFor();
		if (!q) return { cancel: true }; // below the working view: nothing to compact
		if (q.f.ctxAfterFolds < fit) {
			host.useFolds({ o, cal, p: q.f });
			log("folds", { before: Math.round(q.f.ctxTokens), after: Math.round(q.f.ctxAfterFolds), folds: q.f.folds.length });
			return { cancel: true };
		}
		const readyFit = (): { p: PlanResult; cut: Cut } | null => {
			const p = q?.a;
			const cut = p ? host.ready().find((x) => x.key === p.firstKeptEntryId)?.cut : undefined;
			return p && cut && afterOf(p, tokensOf({ role: "compactionSummary", summary: cut.text })) < room ? { p, cut } : null;
		};
		let got = readyFit(), waitMs = 0, stage = "ready";
		const pending = !got ? host.background(head, e.signal) : null;
		if (pending) {
			const w0 = performance.now();
			await pending;
			waitMs = performance.now() - w0;
			if (e.signal?.aborted) return { cancel: true };
			({ o, cal, q } = planFor());
			if (!q) return { cancel: true };
			[got, stage] = [readyFit(), "waited"];
		}

		let rescue: PlanOpts["rescue"] | undefined;
		if (!got) {
			let p = q.c;
			if (!p || afterOf(p, p.summaryTokensPlanned) >= fit) {
				rescue = { cutLatest: true };
				({ o, cal, q } = planFor(rescue));
				p = q?.c ?? null;
				if (p && afterOf(p, p.summaryTokensPlanned) >= fit) {
					const force = rescueFolds(p, o, afterOf(p, p.summaryTokensPlanned) - fit);
					if (force.size) {
						rescue = { cutLatest: true, force };
						({ o, cal, q } = planFor(rescue));
						p = q?.c ?? null;
					}
				}
			}
			if (!p || afterOf(p, p.summaryTokensPlanned) >= room) {
				log("too-big", { after: p ? Math.round(afterOf(p, p.summaryTokensPlanned)) : null });
				return host.stop("even the current request with a summary of everything before it is over its safe room");
			}
			const sumModel = host.summaryModel();
			const call = (model: Any) => Object.create(ctx, { model: { value: model }, signal: { value: e.signal } });
			let w = await host.roomWait(p, call(sumModel));
			// The larger model failed (auth, quota): the new one still writes it. Format v3 reads the newest part of the prefix that fits the
			// new window (fitWindow); format v2 sends the whole prefix, so it retries only when the prefix fits. Not when the call was for the
			// configured summary model (cut.writer): the retry would make the same call again.
			if (w && !w.cut.llmOk && !w.cut.writer && w.cut.reason !== "request-budget-overflow" && sumModel !== ctx.model && (!summaryV2() || p.scale.c * p.prefixTokens < room)) w = (await host.roomWait(p, call(ctx.model))) ?? w;
			const overflowed = w?.cut.reason === "request-budget-overflow" || host.overflowed(head, p.firstKeptEntryId!);
			if (!w || overflowed) {
				return e.signal?.aborted
					? { cancel: true }
					: host.stop(overflowed ? "protected user requests exceed the summary budget for the new window" : "its summary could not be written");
			}
			got = { p, cut: w.cut };
			waitMs += w.ms;
			stage = rescue?.force ? "rescue-folds" : rescue ? "rescue-cut" : "summary";
		}
		if (e.signal?.aborted) return { cancel: true };
		if (!host.active() || modelKey(ctx.model) !== key || headOf(host.branch()) !== head) return host.stop("the model or session changed while its summary was written");
		const { p, cut } = got;
		const after = afterOf(p, tokensOf({ role: "compactionSummary", summary: cut.text }));
		// a rescue cut may enter the protected turns (the length-recovery relaxation); every structural and pairing check stays
		const invalid = checkEdits(p.blocks, p.userTurns, p.folds, null, rescue?.force) ?? checkEdits(p.blocks, p.userTurns + (rescue?.cutLatest ? 2 : 0), [], cut);
		log(stage, { key: cut.firstKeptEntryId, before: Math.round(p.ctxTokens), after: Math.round(after), folds: p.folds.length, forced: rescue?.force?.size ?? 0, waitedMs: Math.round(waitMs), llmOk: cut.llmOk, ...(invalid ? { invalid } : {}) });
		if (after >= room || invalid) return host.stop(invalid ?? "its summary came out larger than planned");
		host.install({ key: cut.firstKeptEntryId, cut, before: p.ctxTokens, after, o, cal, p, waitMs }, rescue?.force);
		return { compaction: { summary: cut.text, firstKeptEntryId: cut.firstKeptEntryId, tokensBefore: p.ctxTokens,
			details: { by: PRODUCT, via: "native", door: "model-switch", trigger: "cold", waitedMs: Math.round(waitMs) }, usage: cut.usage } };
	} catch (err) {
		return host.stop(`summary preparation failed: ${errText(err)}`);
	}
}
