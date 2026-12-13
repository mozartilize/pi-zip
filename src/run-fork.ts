// Fork runtime: inherit the upstream lifecycle/producer and implement only the extension policies.
import { Zip, NATIVE_MARKER, errText, waitFor, type NativeRun } from "./run.ts";
import { type Any, attempt, PRODUCT, textOf } from "./util.ts";
import { lastPrompt, modelKey, ttlFor, type ColdInfo } from "./cache.ts";
import { artifactsOf, candidateOf, checkEdits, headOf, type Avail } from "./core.ts";
import { buildBlocks, coldTarget, compactionRoom, settings, sizeOf, toolCallIndex, wireTokensOf,
	type Block, type Cut, type FoldTarget, type PlanOpts, type PlanResult, type RunPlan, type Scale } from "./plan.ts";
import { formatRequestsLedger, branchOutputs, recalledHandlesFromBranch, resolveHandlesInBranch } from "./recall-extended.ts";
import { materialize, recallRoot } from "./recallfile.ts";
import { buildCut } from "./summary-engine.ts";
import { plan } from "./plan-fork.ts";
import { Judge, HINT_CUSTOM, JUDGE_CUSTOM, latestProjectedUser } from "./judge.ts";
import { DecisionLog } from "./decision-log.ts";
import { RequestNotes, type RequestMemory } from "./request-notes.ts";
import { compatibleRunningCut, economicScale, fitModelSwitch, switchBelowThreshold, switchValue, turnEndWithin, switchWaitMs, switchWriterUsd } from "./model-switch.ts";
import { summaryWriter } from "./summary.ts";
import { modelRef } from "./model-pick.ts";
import { recoverLength } from "./length-recovery.ts";

const SWITCH_MARKER = `${NATIVE_MARKER} model-switch`;

/** Requests observed after a switch decision: the window Q's recovery delta was measured over. */
const QUALITY_WINDOW = 20;
/** Rough signal of a correction the user had to make (Vietnamese and English); counted, never acted on. */
const USER_CORRECTION = /\b(sai rồi|sai|không phải|đã nói|tao nói|mày quên|quên rồi|nhắc lại|wrong|you forgot|i said|already told|not what i)\b/i;
const READ_TOOLS = new Set(["read", "tilth_read"]);

/** One switch decision followed over the next QUALITY_WINDOW requests, for tuning Q (compact arm vs hold arm) and as a
 *  replay anchor (sessionFile, headEntryId, cutKey) for offline full-versus-compacted comparisons. */
interface QualityWatch {
	rec: Record<string, unknown>;
	model: string;
	preRead: Set<string>;
	reread: Set<string>;
	requests: number; recalls: number; rereads: number; recoveryRequests: number; recoveryUsd: number; totalUsd: number;
	corrections: number; pending: boolean; compacted: boolean; laterCompactionAt: number | null;
}

/** File paths a read tool call names. */
function readPaths(m: Any): string[] {
	const out: string[] = [];
	for (const c of Array.isArray(m?.content) ? m.content : []) {
		if (c?.type !== "toolCall" || !READ_TOOLS.has(c.name)) continue;
		const a = c.arguments ?? {};
		if (typeof a.path === "string") out.push(a.path);
		if (Array.isArray(a.paths)) for (const x of a.paths) if (typeof x === "string") out.push(x);
	}
	return out;
}
const recallCalls = (m: Any): number => (Array.isArray(m?.content) ? m.content : []).filter((c: Any) => c?.type === "toolCall" && c.name === "zip_recall").length;

/** Registry rates estimate usage, not the user's bill. Keep the selected model's limits and identity. */
function priced(ctx: Any, model: Any) {
	const cost = ctx.modelRegistry?.find?.(model.provider, model.id)?.cost;
	return cost ? { ...model, cost } : model;
}

export class ZipFork extends Zip {

	private judge = new Judge((rec) => this.ledger(rec));
	private judgeReq = 0;
	private judgePrompt = "";
	private stuckNoted = false;
	// model switch: the folds-only plan a cancelled threshold compaction hands this run, the compaction Pi is committing, the rescue folds
	// allowed in protected turns until committed, and the newest request's model (its larger window reads a prefix the new one cannot)
	private switchInput = false;
	private switchWait: AbortController | null = null;
	private switchRun: { o: PlanOpts; cal: Scale; p: PlanResult } | null = null;
	private switchPending: (NativeRun & { key: string; waitMs: number }) | null = null;
	private overflowFailedKeys = new Set<string>();
	private rescueIds = new Set<string>();
	private lastReqModel: Any = null;
	private lastReqFailed = false; // the newest request's response ended in an error (quota, rate limit, auth, outage)
	private decisionLog = new DecisionLog();
	private quality: QualityWatch | null = null;
	private qualitySeq = 0;

	/** Start following a final switch decision (apply or hold). A replaced watch with no request yet is the same switch
	 *  decided again (a recheck), so it is dropped, not logged. */
	private watchSwitch(ctx: Any, rec: Record<string, unknown>) {
		if (this.quality?.requests) this.closeQuality("next-switch");
		const branch = this.branch(ctx);
		const preRead = new Set<string>();
		for (const e of branch) if (e.message?.role === "assistant") for (const f of readPaths(e.message)) preRead.add(f);
		const sessionFile = attempt(() => ctx.sessionManager?.getSessionFile?.(), undefined);
		this.quality = {
			rec: { switchId: `${this.ledgerSid || "s"}-${++this.qualitySeq}`, decision: rec.action, reason: rec.reason, model: rec.model,
				from: this.lastModelKey || this.prevKey || lastPrompt(branch).key || null, sessionFile: typeof sessionFile === "string" ? sessionFile : null,
				headEntryId: branch.at(-1)?.id ?? null, cutKey: rec.key ?? null, aboveThreshold: rec.aboveThreshold ?? null,
				belowOptIn: switchBelowThreshold(), turnEndWithin: rec.turnEndWithin ?? null, before: rec.before ?? null, after: rec.after ?? null, gainUsd: rec.gainUsd ?? rec.grossUsd ?? null,
				qUsd: rec.qUsd ?? null, recoveryRequestUsd: rec.recoveryRequestUsd ?? null, minGainUsd: rec.minGainUsd ?? null, digest: rec.digest ?? null },
			model: String(rec.model ?? modelKey(ctx.model)), preRead, reread: new Set(),
			requests: 0, recalls: 0, rereads: 0, recoveryRequests: 0, recoveryUsd: 0, totalUsd: 0, corrections: 0,
			pending: false, compacted: false, laterCompactionAt: null,
		};
	}

	private closeQuality(ended: string) {
		const w = this.quality;
		if (!w) return;
		this.quality = null;
		const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
		this.ledger({ type: "switch_quality", ...w.rec, ended, window: w.requests, compacted: w.compacted, laterCompactionAt: w.laterCompactionAt,
			recalls: w.recalls, rereads: w.rereads, recoveryRequests: w.recoveryRequests, recoveryUsd: r6(w.recoveryUsd), totalUsd: r6(w.totalUsd),
			corrections: w.corrections });
	}

	/** A recovery request is the one that consumes a recall or a reread of a file read before the decision. */
	private observeQuality(m: Any) {
		const w = this.quality;
		if (!w) return;
		if (m?.role === "user") {
			if (USER_CORRECTION.test(textOf(m.content).slice(0, 400))) w.corrections++;
			return;
		}
		if (m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") return;
		if (modelKey(m) !== w.model) return this.closeQuality("model-changed");
		const cost = Number(m.usage?.cost?.total) || 0;
		w.requests++;
		w.totalUsd += cost;
		if (w.pending) { w.recoveryRequests++; w.recoveryUsd += cost; }
		const recalls = recallCalls(m);
		const rereads = readPaths(m).filter(f => w.preRead.has(f) && !w.reread.has(f));
		for (const f of rereads) w.reread.add(f);
		w.recalls += recalls;
		w.rereads += rereads.length;
		w.pending = recalls > 0 || rereads.length > 0;
		if (w.requests >= QUALITY_WINDOW) this.closeQuality("window");
	}

	override ledger(rec: Record<string, unknown>) {
		this.decisionLog.write(rec);
		const w = this.quality;
		if (w && rec.type === "summary") {
			if (w.requests === 0) w.compacted = true;
			else w.laterCompactionAt ??= w.requests;
		}
	}
	get ledgerSid() { return this.decisionLog.sid; }
	set ledgerSid(sid: string) { this.decisionLog.sid = sid; }
	override ledgerOn() { return this.decisionLog.enabled(); }
	private rotateLedger() { this.decisionLog.rotate(); }
	/** Fork ledger fields of a law record: the summary pressure gate and the fold decision. */
	protected override lawFields(o: PlanOpts): Record<string, unknown> {
		const sg = o.summaryGate ? { before: Math.round(o.summaryGate.before), afterFolds: Math.round(o.summaryGate.afterFolds), target: Math.round(o.summaryGate.target), threshold: o.summaryGate.threshold === null ? null : Math.round(o.summaryGate.threshold), room: o.summaryGate.room === null ? null : Math.round(o.summaryGate.room), eligible: o.summaryGate.eligible, reason: o.summaryGate.reason } : undefined;
		return { ...(sg ? { summaryGate: sg } : {}), ...(o.foldDecision ? { foldDecision: o.foldDecision } : {}) };
	}
	protected override onSessionStart(ctx: Any) {
		this.switchWait?.abort();
		this.closeQuality("session");
		this.decisionLog.sessionFile = typeof ctx?.sessionManager?.getSessionFile === "function" ? () => ctx.sessionManager.getSessionFile() : undefined;
		const previous = this.judge;
		const judge = this.judge = new Judge((rec) => { if (this.judge === judge) this.ledger(rec); });
		previous.stop("session-changed");
		// A call of a replaced judge (an earlier session) settling late must not write into this one.
		judge.persistStats = (delta) => { if (this.judge === judge) this.pi.appendEntry(JUDGE_CUSTOM, delta); };
		this.ledgerSid = this.sessionId(ctx); // this session's ledger file, before the first record names it
		this.rotateLedger();
		this.judgeReq = 0;
		this.judgePrompt = "";
	}
	/** Write `requests.txt` (raw-branch-v2 request ledger) for file-based recall when `zip_recall` is hidden. */
	protected override materializeRequests(ctx: Any): string | null {
		const sid = this.recallSid(ctx);
		if (!sid) return null;
		const text = formatRequestsLedger(this.branch(ctx));
		const out = materialize(recallRoot(), sid, [{ handle: "requests", text }]);
		this.ledger({ type: "recall_file", requests: true, chars: text.length });
		return out.get("requests") ?? null;
	}
	protected override onBeforeAgentStart(ctx: Any, e?: Any) {
		this.switchWait?.abort();
		this.judgePrompt = typeof e?.prompt === "string" ? e.prompt : "";
	}
	protected override onAgentEnd() {
		this.judge.stop("run-ended", true);
	}
	protected override onBeginRun(ctx: Any) {
		this.stuckNoted = false;
		this.judge.startRun();
		this.notes.resetLookup(); // a cue is request-local: a new run with the same text gets it again
		if (!this.judgePrompt) this.judgePrompt = textOf([...this.branch(ctx)].reverse().find((e) => e.message?.role === "user")?.message?.content);
	}
	private switchedModel(ctx: Any): boolean {
		// Pi may check compaction before the first agent_start after reopening a session restores prevKey.
		const previous = this.lastModelKey || this.prevKey || lastPrompt(this.branch(ctx)).key;
		return !!previous && !!ctx?.model && previous !== modelKey(ctx.model);
	}

	private stopSwitch(ctx: Any, reason: string) {
		this.ledger({ type: "model_switch_blocked", model: modelKey(ctx.model), reason });
		this.notify(ctx, `${PRODUCT}: the context does not fit ${ctx.model?.id ?? "the selected model"} (${reason}); the run stopped with the history intact. Select a larger-window model, or shorten the latest request.`);
		// Awaiting abort from an active hook deadlocks: Pi waits for this handler before it can settle.
		void Promise.resolve(ctx.abort?.()).catch((err) => this.ledger({ type: "error", where: "switch_abort", error: errText(err) }));
		return { cancel: true };
	}

	/** The next request of this run plans again: its run plan was made for the previous model's window. */
	private replan() {
		this.runPlan = null;
		this.runEdits = false;
		this.runChecked = false;
	}

	/** The newest request's model when its window is larger: it can still read a prefix the new model cannot. Not when that request's
	 *  response failed: a model out of quota or rate limited would fail the summary call too, so the new model writes it. */
	private summaryModel(ctx: Any): Any {
		const old = this.lastReqModel;
		return old && !this.lastReqFailed && modelKey(old) !== modelKey(ctx.model) && Number(old.contextWindow) > Number(ctx.model?.contextWindow) ? old : ctx.model;
	}


	private switchPlan(ctx: Any, entries: Any[], rescue?: PlanOpts["rescue"]) {
		const avail = this.ready(this.branch(ctx)).filter(a => !a.running);
		const { o, cal } = this.opts(ctx, false, entries, 0, true, undefined, false, avail.map(a => a.key));
		o.readySizes = Object.fromEntries(avail.filter(a => a.summaryTokens !== undefined).map(a => [a.key, a.summaryTokens!]));
		if (rescue) o.rescue = rescue;
		return { o, cal, q: plan(entries, o) };
	}

	private econScale(ctx: Any, entries: Any[], branch: Any[], p: PlanResult) {
		const targetKey = modelKey(ctx.model);
		if (p.scale.source === "usage" || p.scale.oSource === "model") return economicScale(p.scale, targetKey);
		const prevKey = lastPrompt(branch).key;
		const prevScale = prevKey && prevKey !== targetKey ? this.scaleAt(ctx, entries, prevKey) : null;
		return economicScale(p.scale, targetKey, prevKey || undefined, prevScale);
	}

	protected override switchSummaryAllowed(): boolean { return switchBelowThreshold(); }

	/** Above means the same summaryGate turn_end uses. Below it the switch compacts early only with
	 *  PI_ZIP_SWITCH_BELOW_THRESHOLD=1, and only for a gain above the recovery cost Q. */
	private switchGate(o: PlanOpts): { above: boolean; below: boolean; minGain: (price: { qUsd: number }) => number } {
		const above = !!o.summaryGate?.eligible, below = !above && switchBelowThreshold();
		return { above, below, minGain: (price) => below ? price.qUsd : 0 };
	}

	/** Model S at READY application. At or above summaryThreshold any READY summary with a positive first-request gain applies,
	 *  a stale or partial one included: whenever turn_end would apply that same summary after k >= 1 held requests, compacting
	 *  now costs less (proofs T12_ii), so no second cache write. Its weak case, a stale summary turn_end would not apply soon
	 *  (it trades verbatim history early), is logged as `turnEndWithin: null`, not acted on. Below the threshold only a current
	 *  digest applies early, with the opt-in and a gain above the recovery cost Q. */
	protected override allowSwitchReady(ctx: Any, o: PlanOpts, p: PlanResult, cut: Cut, clk: ColdInfo, entries: Any[]): boolean {
		const branch = this.branch(ctx), econ = this.econScale(ctx, entries, branch, p);
		const price = switchValue({ ...o, model: priced(ctx, ctx.model) }, p, branch, Date.now() - clk.ttl.ms, econ);
		const { above, minGain: q } = this.switchGate(o), minGain = q(price);
		const digest = cut.summaryDiagnostics?.digestState;
		const stale = !cut.llmOk || (digest && digest !== "current");
		const reason = stale && !above ? "stale-digest"
			: price.writePerM === 0 ? "zero-price"
			: !Number.isFinite(price.grossUsd) ? (above ? "ordinary-ready" : "unknown-price")
			: econ.calSource === "family-default" ? (above ? "ordinary-ready" : "uncalibrated")
			: price.grossUsd > minGain ? "positive-gain" : "no-gain";
		const apply = reason === "positive-gain" || reason === "ordinary-ready";
		const rec = { type: "switch_eval", model: modelKey(ctx.model), key: cut.firstKeptEntryId, state: "ready", action: apply ? "apply" : "hold",
			reason, aboveThreshold: above, turnEndWithin: above ? turnEndWithin(o, p) : null, minGainUsd: minGain, digest, ...price, extraWriterUsd: 0, gainUsd: price.grossUsd };
		this.ledger(rec);
		this.watchSwitch(ctx, rec);
		return apply;
	}

	/** Optional wait at typed input only. Reuses a compatible running producer on the same head (including one a pre-warm
	 *  started while the writer was being resolved), never cancels it on expiry and never enters the rescue path. */
	protected override async waitForSwitch(ctx: Any, o: PlanOpts, p: PlanResult | null, clk: ColdInfo, entries: Any[]): Promise<string | null> {
		const model = modelKey(ctx.model), branch = this.branch(ctx), head = headOf(branch);
		const start = performance.now();
		let bg = this.bg;
		const rec: Any = { type: "switch_eval", model, key: p?.firstKeptEntryId ?? null, state: bg ? "running" : "missing", threshold: o.summaryGate?.threshold };
		const hold = (reason: string) => {
			const out = { ...rec, action: "hold", reason, waitedMs: Math.round(performance.now() - start) };
			this.ledger(out);
			this.watchSwitch(ctx, out);
			return null;
		};
		if (!p || !p.firstKeptEntryId) return hold(o.summaryGate?.eligible ? "no-cut" : o.summaryGate?.reason ?? "no-plan");
		const { above, below, minGain: q } = this.switchGate(o);
		if (!above && !below) return hold(o.summaryGate?.reason ?? "below-threshold");
		const adopt = (b: typeof bg) => b && !b.aborted && b.head === head ? compatibleRunningCut(p, b.key) : null;
		let compat = adopt(bg);
		if (bg && !compat) return hold("different-producer");
		const econ = this.econScale(ctx, entries, branch, p);
		const priceAt = () => switchValue({ ...o, model: priced(ctx, ctx.model) }, p, branch, Date.now() - clk.ttl.ms, econ, compat ?? undefined);
		let price = priceAt();
		rec.key = compat?.key ?? p.firstKeptEntryId;
		let minGain = q(price);
		const within = () => above ? turnEndWithin(o, p, compat ?? undefined) : null;
		Object.assign(rec, price, { aboveThreshold: above, turnEndWithin: within(), minGainUsd: minGain });
		if (econ.calSource === "family-default") return hold("uncalibrated");
		if (!price.writePerM) return hold(price.writePerM === 0 ? "zero-price" : "unknown-price");
		if (!(price.grossUsd > minGain)) return hold("no-gain");
		const maxMs = switchWaitMs(price.grossUsd - minGain);
		if (!maxMs) return hold("no-wait-budget");
		if (ctx.signal?.aborted || this.inRun || !this.active()) return hold("interrupted");

		const ctl = this.switchWait = new AbortController();
		const abort = () => ctl.abort();
		ctx.signal?.addEventListener("abort", abort, { once: true });
		const timeout = () => ctl.abort("timeout");
		let timer = setTimeout(timeout, maxMs);
		try {
			const writer = bg ? null : await waitFor(summaryWriter(ctx), ctl.signal);
			if (ctl.signal.aborted || this.inRun || !this.active() || modelKey(ctx.model) !== model || headOf(this.branch(ctx)) !== head)
				return hold(ctl.signal.reason === "timeout" ? "timeout" : "interrupted");
			if (!bg && this.bg) {
				// Another producer started during the writer lookup: adopt it if compatible, never start a second one.
				bg = this.bg;
				compat = adopt(bg);
				rec.state = "running";
				rec.adopted = true;
				if (!compat) return hold("different-producer");
				price = priceAt();
				minGain = q(price);
				rec.key = compat.key;
				Object.assign(rec, price, { turnEndWithin: within(), minGainUsd: minGain });
			}
			if (!bg && !writer?.model) return hold("writer-unavailable");
			const waitKey = compat?.key ?? p.firstKeptEntryId;
			const extraWriterUsd = bg ? 0 : switchWriterUsd(p, priced(ctx, writer!.model), ctx.model, econ);
			const gainUsd = price.grossUsd - extraWriterUsd;
			const budgetMs = gainUsd > minGain ? switchWaitMs(gainUsd - minGain) : 0;
			const writerKey = bg ? modelRef(process.env.PI_ZIP_SUMMARY_MODEL?.trim(), [])?.ref ?? bg.model : modelKey(writer!.model);
			const previous = artifactsOf(branch).reverse().find(a => a.cut?.llmOk && (a.cut.writer ?? a.model) === writerKey);
			const elapsedMs = bg ? Math.round(start - bg.startedAt) : 0;
			const remainingMs = previous?.cut ? Math.max(0, previous.cut.ms - elapsedMs) : null;
			Object.assign(rec, { writer: writerKey, extraWriterUsd, gainUsd, budgetMs, elapsedMs, remainingMs });
			if (!budgetMs) return hold(gainUsd > minGain ? "no-wait-budget" : "no-gain");
			const left = budgetMs - (performance.now() - start);
			if (left <= 0 || (remainingMs !== null && remainingMs > left)) return hold("latency");
			clearTimeout(timer);
			timer = setTimeout(timeout, left);
			if (!bg && !this.startBg(p, ctx)) return hold("producer-unavailable");
			const call = bg ?? this.bg!;
			const cut = await this.working(ctx, `${PRODUCT}: finishing a summary before switching to ${ctx.model.id}`, waitFor(call.promise, ctl.signal));
			const waitedMs = Math.round(performance.now() - start);
			if (ctl.signal.aborted) return hold(ctl.signal.reason === "timeout" ? "timeout" : "interrupted");
			if (waitedMs > budgetMs) return hold("timeout");
			if (!cut || call.aborted || cut.firstKeptEntryId !== waitKey) return hold("no-summary");
			this.ledger({ ...rec, action: "recheck", waitedMs });
			return waitKey;
		} finally {
			clearTimeout(timer);
			ctx.signal?.removeEventListener("abort", abort);
			if (this.switchWait === ctl) this.switchWait = null;
		}
	}

	/** Idle model_select pre-warm, only with the below-threshold opt-in and only below summaryThreshold (at or above it the
	 *  ordinary model_select producer already runs). Starts the summary while the user types, never mutates the branch.
	 *  Its writer cost is lost if no prompt follows on this model; that is not priced, `switch_prewarm` records it for audit. */
	protected override async prewarmSwitch(ctx: Any): Promise<void> {
		if (!switchBelowThreshold() || this.switchWait || !this.switchedModel(ctx) || this.inRun || !this.active() || this.bg || this.shouldSkipSwitchProducer(ctx)) return;
		const branch = this.branch(ctx), head = headOf(branch), model = modelKey(ctx.model);
		const entries = ctx.sessionManager.buildSessionProjection().entries;
		const avail = this.ready(branch).filter(a => !a.running);
		const { o } = this.opts(ctx, true, entries, 0, true, undefined, false, avail.map(a => a.key));
		o.readySizes = Object.fromEntries(avail.filter(a => a.summaryTokens !== undefined).map(a => [a.key, a.summaryTokens!]));
		o.switchSummary = true;
		const qp = plan(entries, o);
		if (!qp?.c || qp.a || qp.c.atRoom || !qp.c.firstKeptEntryId) return;
		const cand = qp.c;
		const { below, minGain: q } = this.switchGate(o);
		if (!below) return;
		const econ = this.econScale(ctx, entries, branch, cand);
		const price = switchValue({ ...o, model: priced(ctx, ctx.model) }, cand, branch, Date.now() - ttlFor(ctx.model, branch), econ);
		const minGain = q(price);
		if (econ.calSource === "family-default" || !price.writePerM || !(price.grossUsd > minGain)) return;
		const writer = await summaryWriter(ctx);
		if (!this.active() || this.inRun || this.bg || this.switchWait || modelKey(this.model) !== model || headOf(this.branch(ctx)) !== head || !writer?.model) return;
		const extraWriterUsd = switchWriterUsd(cand, priced(ctx, writer.model), ctx.model, econ);
		const gainUsd = price.grossUsd - extraWriterUsd;
		if (!(gainUsd > minGain) || !switchWaitMs(gainUsd - minGain)) return;
		if (this.startBg(cand, ctx))
			this.ledger({ type: "switch_prewarm", model, key: cand.firstKeptEntryId, aboveThreshold: false, minGainUsd: minGain, ...price, extraWriterUsd, gainUsd });
	}

	/** Pi's estimate/threshold can miss our calibrated safe room. Fit at idle input, before compact() would abort the new run. */
	protected override async inputCompaction(ctx: Any): Promise<NativeRun | null> {
		if (!this.switchedModel(ctx) || typeof ctx.compact !== "function") return null;
		const room = compactionRoom(ctx.model, this.reserve(ctx));
		if (room === null) return null;
		const { q } = this.switchPlan(ctx, ctx.sessionManager.buildSessionProjection().entries);
		if (!q || q.f.ctxAfterFolds < room) return null;
		this.cancelTimer();
		this.cancelDoor();
		this.nativeRun = null;
		this.switchInput = true;
		try {
			return await new Promise<NativeRun | null>((resolve) => ctx.compact({
				customInstructions: SWITCH_MARKER,
				onComplete: () => resolve(this.nativeRun),
				onError: (err: unknown) => {
					this.ledger({ type: "model_switch_compaction_failed", error: errText(err) });
					resolve(null);
				},
			}));
		} finally {
			this.switchInput = false;
			if (this.switchPending) this.rescueIds.clear();
			this.switchPending = null;
		}
	}

	override sessionBeforeCompact(e?: Any, ctx?: Any): Any {
		if (e?.customInstructions !== SWITCH_MARKER) return super.sessionBeforeCompact(e, ctx);
		if (!this.switchInput || !ctx || !this.active() || !this.switchedModel(ctx)) return { cancel: true };
		this.switchInput = false; // answer only the preflight we asked for, never a late or replayed marker
		return this.switchCompact(e, ctx);
	}

	/**
	 * Pi checks its compaction threshold before context hooks, so a switch to a smaller window is fitted here, least loss first:
	 * 1. folds alone fit: cancel Pi's compaction; this run's next request carries the folds;
	 * 2. a READY prefix summary fits with the kept turns after their folds: Pi compacts with it;
	 * 3. a summary being written: wait for it, then 2;
	 * 4. write the cut this window needs now, its narrative read by the previous model when that window is larger;
	 * 5. the two protected turns alone are too big: cut up to the current user message, then fold its biggest outputs as needed.
	 * The run stops only when even the current request cannot fit. Folds ride the run plan (nativeRun); Pi's entry is the summary.
	 */
	private async switchCompact(e: Any, ctx: Any): Promise<Any> {
		return fitModelSwitch(e, ctx, {
			reserve: this.reserve(ctx), branch: () => this.branch(ctx), ready: () => this.readyArts(this.branch(ctx)),
			planFor: (entries, rescue) => this.switchPlan(ctx, entries, rescue),
			useFolds: p => { this.switchRun = p; this.replan(); },
			background: (head, signal) => {
				const bg = this.bg;
				return bg && !bg.aborted && bg.head === head
					? this.working(ctx, `${PRODUCT}: finishing a summary for ${ctx.model?.id ?? modelKey(ctx.model)}`, waitFor(bg.promise, signal)) : null;
			},
			roomWait: (p, c) => this.roomWait(p, c), summaryModel: () => this.summaryModel(ctx),
			overflowed: (head, key) => this.overflowFailedKeys.has(`${head}:${key}`), active: () => this.active(),
			stop: reason => this.stopSwitch(ctx, reason), ledger: rec => this.ledger(rec),
			install: (pending, forced) => { this.cancelTimer(); this.rescueIds = new Set(forced ?? []); this.switchPending = pending; },
		});
	}

	/** Book only the switch compaction Pi actually committed (another extension can replace or cancel it); its folds ride the run plan. */
	sessionCompact(e: Any, _ctx: Any) {
		const entry = e.compactionEntry, s = this.switchPending;
		this.switchPending = null;
		if (!s || entry?.details?.by !== PRODUCT || entry.details.door !== "model-switch" || entry.firstKeptEntryId !== s.key || entry.summary !== s.cut.text) {
			if (s) this.rescueIds.clear();
			return;
		}
		const { cut } = s, c = s.p.scale.c, saved = Math.round(c * (cut.prefixTokens - cut.summaryTokens));
		this.stats.summaries++;
		this.stats.summarizedTokens += saved;
		this.stats.activeSaved += saved;
		this.stats.writeSavedTokens += saved;
		this.rent = 0;
		this.nextEdit = 0;
		this.discardBg("replaced");
		this.replan();
		this.nativeRun = { cut, before: s.before, after: s.after, o: s.o, cal: s.cal, p: s.p, waitMs: s.waitMs };
		this.ledger({ type: "summary", via: "native", door: "model-switch", trigger: "cold", count: cut.count, tokensBefore: entry.tokensBefore,
			prefixTokens: Math.round(c * cut.prefixTokens), summaryTokens: Math.round(c * cut.summaryTokens), waitedMs: Math.round(s.waitMs),
			ms: cut.ms, llmOk: cut.llmOk, llmError: cut.llmError, costUsd: cut.costUsd, ...this.usageOf(cut), ...this.digestOf(cut) });
	}
	/** A cut whose summary overflowed its request budget counts as running: no plan waits for it or starts it again. */
	protected override extendAvailability(branch: Any[], out: Avail[]) {
		const head = headOf(branch);
		for (const k of this.overflowFailedKeys) {
			if (!k.startsWith(`${head}:`)) continue;
			const fk = k.slice(head.length + 1);
			if (!out.some((a) => a.key === fk)) out.push({ key: fk, running: true });
		}
	}
	/** A switch can land after Pi's pre-request compaction check. Context hooks cannot persist a summary: fail closed. */
	protected override contextBlocked(ctx: Any, messages: Any[]): boolean {
		if (!this.switchedModel(ctx)) return false;
		const room = compactionRoom(ctx.model, this.reserve(ctx));
		const tokens = sizeOf(this.scaleOf(ctx), messages.filter((m: Any) => m.role !== "system").reduce((n: number, m: Any) => n + wireTokensOf(m), 0));
		if (room === null || tokens < room) return false;
		this.stopSwitch(ctx, "the request still exceeds the new model's safe room");
		return true;
	}
	memory: RequestMemory | null = null;
	private notes = new RequestNotes(rec => this.ledger(rec));
	retrievalNote = (ctx: Any, signal?: AbortSignal, toolCallId?: string): Promise<string | null> =>
		this.memory?.awaitNote && this.inRun ? this.memory.awaitNote(ctx, signal, toolCallId) : Promise.resolve(null);
	retrievalQuery = (query: string, ctx: Any, signal?: AbortSignal, toolCallId?: string) =>
		this.memory?.query ? this.memory.query(ctx, query, signal, toolCallId) : Promise.resolve(null);

	private noteHost() {
		return { inRun: this.inRun, recallMode: this.recallMode, steerIds: this.steerIds, foldedCalls: this.foldedCalls,
			recalled: this.recalled, judgeReq: this.judgeReq, judge: this.judge,
			branch: (ctx: Any) => this.branch(ctx), scaleOf: (ctx: Any, entries?: Any[]) => this.scaleOf(ctx, entries),
			reserve: (ctx: Any) => this.reserve(ctx), appendHint: (handles: string[]) => this.pi.appendEntry(HINT_CUSTOM, { handles }) };
	}
	private withMemory(messages: Any[], ctx: Any) { return this.notes.withMemory(messages, ctx, this.memory, this.noteHost()); }
	private withHint(messages: Any[], ctx: Any) { return this.notes.withHint(messages, ctx, this.noteHost()); }

	/** Request-local lookup/judge hint, then the retrieval note after the prompt; null: nothing to add. */
	protected override requestNotes(messages: Any[], ctx: Any): Any[] | null {
		const hinted = this.withHint(messages, ctx);
		return this.withMemory(hinted ?? messages, ctx) ?? hinted;
	}
	/** A repaired length stop has one chance to take its summary at this boundary (length-recovery.ts). */
	protected override async recoverBoundary(e: Any, ctx: Any): Promise<Any> {
		const recovered = await recoverLength(e, ctx, {
			steerIds: this.steerIds, branch: () => this.branch(ctx), active: () => this.active(),
			candidate: (entries, branch) => candidateOf(entries, (cutAt, foldsOnly, ready) => this.opts(ctx, true, entries, 1, false, cutAt, foldsOnly, ready), this.avail(branch), "length").r.p,
			prepare: (p, branch) => {
				if (this.bg && (this.bg.head !== headOf(branch) || this.bg.key !== p.firstKeptEntryId)) this.discardBg("replaced");
				const cut = this.readyArts(branch).find(a => a.key === p.firstKeptEntryId)?.cut;
				if (!cut && (!this.bg || this.bg.aborted)) this.startBg(p, ctx, true);
				const bg = this.bg;
				return { cut, promise: !cut && bg && !bg.aborted && bg.key === p.firstKeptEntryId ? bg.promise : null };
			},
			wait: async promise => {
				this.inRun = true;
				try { return await this.working(ctx, `${PRODUCT}: recovering from the context limit`, promise); }
				finally { this.inRun = false; }
			},
			commit: (e, ctx, plan, o) => this.commit(e, ctx, plan, o),
		});
		if (!recovered) return null;
		this.rent = 0;
		this.cancelTimer();
		this.cancelDoor();
		return { entries: [...recovered.entries, ...this.drafts()], continue: true };
	}
	/** A summary over its request budget is never adopted: its key is not produced again for this head. */
	private forkBgOverflow(c: Cut, head: string, key: string, estUsd: number, room: unknown): null {
		this.overflowFailedKeys.add(`${head}:${key}`);
		const usd = c.costUsd || estUsd;
		this.stats.summaryUsd += usd;
		this.record({ head, key, usd, ...(c.costUsd ? {} : { estimated: true }), lost: "request-budget-overflow", error: "request-budget-overflow" });
		this.ledger({ type: "summary_overflow", where: room ? "room" : "background", key, reason: c.reason, ...(c.overflow ?? {}) });
		return null;
	}
	/** Invalidate old judge advice before this boundary's planner reads it; never drop this turn's edits for an optional hint. */
	protected override beforeTurnEnd(e: Any, ctx: Any) {
		if (!this.judge.enabled || !this.inRun || !this.active() || e.message?.stopReason !== "toolUse") return;
		try {
			for (const h of recalledHandlesFromBranch(this.branch(ctx))) this.recalled.add(h);
			this.judgeBoundary(e, ctx, buildBlocks(e.context?.contextEntries ?? [], this.steerIds));
		} catch (err) {
			this.ledger({ type: "error", where: "judge", error: errText(err) });
		}
	}
	private judgeBoundary(e: Any, ctx: Any, blocks: Block[]) {
		if (!this.judge.enabled || !this.inRun || !this.active() || e.message?.stopReason !== "toolUse") return;
		const entries = e.context.contextEntries;
		const { o, cal: sc } = this.opts(ctx, false, entries, 1, false);
		this.judge.maybeRun(ctx, blocks, toolCallIndex(blocks), this.judgePrompt, this.judgeReq,
			sizeOf(sc, blocks.reduce((n, b) => n + b.tokens, 0)), coldTarget(settings().coldCap, sc.O, compactionRoom(ctx.model, this.reserve(ctx))), o);
	}
	/** Once per run: over the working size with nothing left to fold or summarise. */
	protected override afterTurnDecision(ctx: Any, d: Any, runPlan: RunPlan | null) {
		const carriedWork = !!(runPlan && (runPlan.folds.length || runPlan.cut || runPlan.native));
		if (d.stuck && !d.room && !d.produce && !carriedWork && !(d.p && (d.p.folds.length || d.p.cutIdx != null)) && !this.quiet && !this.stuckNoted) {
			this.stuckNoted = true;
			this.notify(ctx, `${PRODUCT}: context is still over the working size, and no further fold or summary is available`);
	}
	}
	/** At a repaired length stop there is no upcoming prompt: the recovery cut may keep only the current runnable turn. Fold protections
	 *  and all structural/pairing checks stay; only the two-turn margin is relaxed for that cut. Rescue folds may enter protected turns. */
	protected override validateEdits(o: { blocks: Block[]; userTurns: number; allowLatestCut?: boolean }, live: FoldTarget[], cut: Cut | null) {
		return o.allowLatestCut && cut
			? checkEdits(o.blocks, o.userTurns, live, null, this.rescueIds) ?? checkEdits(o.blocks, o.userTurns + 2, [], cut)
			: checkEdits(o.blocks, o.userTurns, live, cut, this.rescueIds);
	}
	protected override onModelSelect() {
		this.switchWait?.abort();
		this.judge.stop("model-changed");
		this.judge.verdicts.clear();
		if (this.inRun) this.judge.startRun();
	}
	/** Smaller-window overflow switches are handled by fitModelSwitch/inputCompaction (which uses the larger previous model to write
	 *  the cut); starting an ordinary background call on the smaller model here would truncate the prefix or race that flow. */
	protected override shouldSkipSwitchProducer(ctx: Any): boolean {
		if (!this.switchedModel(ctx)) return false;
		const room = compactionRoom(ctx.model, this.reserve(ctx));
		if (room === null) return false;
		const { q } = this.switchPlan(ctx, ctx.sessionManager.buildSessionProjection().entries);
		return !!q && q.f.ctxAfterFolds >= room;
	}
	protected override onSetOff(off: boolean) {
		if (!off && this.inRun) this.judge.startRun();
		if (off) {
			this.switchWait?.abort();
			this.memory?.cancelRetrieval();
			this.judge.stop("disabled");
		}
	}
	protected override configurePlan(o: PlanOpts, entries: Any[]) {
		o.earlyFoldAge = 10;
		if (this.inRun && this.active()) o.verdicts = this.judge.labels(this.judgeReq, latestProjectedUser(entries));
	}
	protected override onConflict() { this.switchWait?.abort(); this.memory?.cancelRetrieval(); }
	protected override restoreExtensionState(branch: Any[]) {
		for (const en of branch) {
			if (en?.type !== "custom") continue;
			if (en.customType === HINT_CUSTOM && Array.isArray(en.data?.handles)) this.judge.restoreHinted(en.data.handles);
			else if (en.customType === JUDGE_CUSTOM) this.judge.restoreStats(en.data);
		}
	}
	protected override onShutdown() { this.switchWait?.abort(); this.closeQuality("shutdown"); this.judge.stop("shutdown"); }
	protected override thresholdCompaction(e: Any, ctx: Any): Any {
		if (e?.reason === "threshold" && ctx && this.active() && this.switchedModel(ctx)) return this.switchCompact(e, ctx);
	}
	protected override takeRunOverride() { const p = this.switchRun; this.switchRun = null; return p; }
	protected override forcedFolds() { return this.rescueIds; }
	protected override onSettle() { this.judge.stop("settle", true); }
	protected override canProduce(head: string, key: string, room: boolean) { return room || !this.overflowFailedKeys.has(`${head}:${key}`); }
	protected override rejectSummary(c: Cut, head: string, key: string, estUsd: number, room: boolean): boolean {
		if (c.reason !== "request-budget-overflow") return false;
		this.forkBgOverflow(c, head, key, estUsd, room);
		return true;
	}
	protected override onFoldsCommitted(folds: FoldTarget[]) { for (const t of folds) this.rescueIds.delete(t.entryId); }
	protected override onRequestModel(model: Any) { this.lastReqModel = model; this.lastReqFailed = false; }
	protected override onMessageEnd(m: Any) {
		this.observeQuality(m);
		if (m?.role !== "assistant" || m.stopReason === "aborted") return;
		this.lastReqFailed = m.stopReason === "error";
		if (!this.lastReqFailed) this.judgeReq++;
	}
	protected override cardExtras() { return this.judge.enabled ? { judge: { ...this.judge.stats } } : {}; }
	protected override statusExtra(): string {
		return this.judge.enabled ? `\njudge ${this.judge.stats.calls} calls $${this.judge.stats.costUsd.toFixed(4)} · ${this.judge.stats.unknown} unknown · ${this.judge.stats.errors} errors` : "";
	}
	protected override buildSummary(p: PlanResult, ctx: Any, signal: AbortSignal) { return buildCut(p, ctx, signal); }
	protected override outputs(branch: Any[]) { return branchOutputs(branch); }
	protected override recalledInBranch(branch: Any[]) { return recalledHandlesFromBranch(branch); }
	protected override resolveHandles(branch: Any[], handles: string[]) { return resolveHandlesInBranch(branch, handles); }

}
