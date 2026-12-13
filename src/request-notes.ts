// Request-local fork notes. Keep insertion positions stable across requests to preserve the cache prefix.
// A retrieval note, once sent, is sent again after the same message in every later request of the process: a note that vanished in a
// later run changed the prefix right after the earlier prompt, and every provider then re-read the rest of the history uncached
// (an explicit-breakpoint cache back to the system prompt and tools, an automatic prefix cache back to that prompt).
import { buildBlocks, compactionRoom, sizeOf, wireTokensOf, type Block, type Scale } from "./plan.ts";
import { handleFor, PH_MARK } from "./placeholder.ts";
import { resolveHandlesInBranch } from "./recall-extended.ts";
import { type Judge, citesWork, latestUserText, requestOpen } from "./judge.ts";
import { lookupRefs, lookupText, type LookupRef } from "./lookup.ts";
import { type Any, attempt, textOf } from "./util.ts";

export interface RequestMemory {
	current(ctx: Any): { prompt: string; pending?: string; text: string | null; found?: boolean; delivered?: boolean } | null;
	injected(chars: number, at: number, kind?: "pending" | "final"): void;
	reinjected(): void;
	cancelRetrieval(): void;
	awaitNote?(ctx: Any, signal?: AbortSignal, toolCallId?: string): Promise<string | null>;
	query?(ctx: Any, question: string, signal?: AbortSignal, toolCallId?: string): Promise<{ text: string; found: boolean; cited: string[]; isError?: boolean }>;
}

interface NoteHost {
	inRun: boolean;
	recallMode: string;
	steerIds: Set<string>;
	foldedCalls: Map<string, string>;
	recalled: Set<string>;
	judgeReq: number;
	judge: Judge;
	branch(ctx: Any): Any[];
	scaleOf(ctx: Any, entries?: Any[]): Scale;
	reserve(ctx: Any): number;
	appendHint(handles: string[]): void;
}

/** A message's identity across requests: folds and summaries rebuild message objects, never their role, timestamp or call id. */
const msgKey = (m: Any): string | null =>
	m && typeof m.role === "string" && Number.isFinite(m.timestamp) ? `${m.role}|${m.timestamp}|${m.toolCallId ?? ""}` : null;

/** A retrieval note as first sent: its text and the message it follows, both frozen so later requests repeat it byte for byte. */
interface StickyNote { anchor: string; prompt: string; kind: "pending" | "final"; text: string; ts: unknown }

/**
 * The run's prompt in `messages`. Another extension's context hook may decorate it (pi-auto-model-router appends a router note as
 * an extra text block, as a new message object with the same timestamp), so the persisted branch's copy, which is undecorated, is
 * matched first and found by its key. Without a branch, a message whose text is the prompt followed by more lines counts.
 */
function findPromptIndex(messages: Any[], idx: Map<string, number>, prompt: string, ours: WeakSet<object>, branch: Any[]): number {
	let branchAt = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const m = branch[i]?.type === "message" ? branch[i].message : null;
		if (m?.role === "user" && textOf(m.content) === prompt) {
			const k = msgKey(m);
			const hit = k ? idx.get(k) : undefined;
			if (hit !== undefined) { branchAt = hit; break; }
		}
	}
	const exactAt = messages.findLastIndex((m: Any) => !ours.has(m) && m?.role === "user" && textOf(m.content) === prompt);
	const best = Math.max(branchAt, exactAt);
	if (best >= 0) return best;
	return messages.findLastIndex((m: Any) => !ours.has(m) && m?.role === "user" && textOf(m.content).startsWith(`${prompt}\n`));
}

export class RequestNotes {
	private sticky: StickyNote[] = [];
	private readonly ours = new WeakSet<object>(); // messages this class adds: never an anchor
	private lookup: { scope: string; pending: LookupRef[] } = { scope: "\0", pending: [] };
	private readonly lookupOn = process.env.PI_ZIP_LOOKUP !== "0";
	constructor(private readonly ledger: (rec: Record<string, unknown>) => void) {}
	resetLookup() { this.lookup = { scope: "\0", pending: [] }; }
	withMemory(messages: Any[], ctx: Any, memory: RequestMemory | null, host: NoteHost): Any[] | null {
		if (!host.inRun) return null;
		try {
			const idx = new Map<string, number>();
			messages.forEach((m, i) => { const k = this.ours.has(m) ? null : msgKey(m); if (k) idx.set(k, i); });
			const fresh: StickyNote[] = [];
			const note = memory?.current(ctx) ?? null;
			const branch = note ? attempt(() => host.branch?.(ctx) ?? [], []) : [];
			const at = note ? findPromptIndex(messages, idx, note.prompt, this.ours, branch) : -1;
			const promptKey = at >= 0 ? msgKey(messages[at]) : null;
			if (note && promptKey) {
				const shown = (kind: StickyNote["kind"]) => this.sticky.some((s) => s.prompt === promptKey && s.kind === kind);
				const pending = shown("pending"), final = shown("final");
				const ready = note.text !== null && note.text !== undefined;
				const ts = messages[at].timestamp;
				// findings follow the newest message of the first request after they are ready (the prompt when that is the first request);
				// "nothing relevant" only closes a pending note that was shown
				if (!final && ready && note.text && !note.delivered && (pending || note.found !== false)) {
					const last = messages.findLastIndex((m) => !this.ours.has(m) && msgKey(m) !== null);
					if (last >= at) fresh.push({ anchor: msgKey(messages[last])!, prompt: promptKey, kind: "final", text: note.text, ts });
				} else if (!pending && !final && !ready && note.pending) fresh.push({ anchor: promptKey, prompt: promptKey, kind: "pending", text: note.pending, ts });
			}
			const live = this.sticky.filter((s) => idx.has(s.anchor)); // an anchor a summary cut away takes its note with it
			if (!live.length && !fresh.length) return null;
			const wire = (s: StickyNote) => { const m = { role: "user", content: [{ type: "text", text: s.text }], timestamp: s.ts }; this.ours.add(m); return m; };
			const room = compactionRoom(ctx?.model, host.reserve(ctx));
			if (fresh.length && room !== null) {
				const body = messages.filter((m) => m?.role !== "system").reduce((n: number, m: Any) => n + wireTokensOf(m), 0);
				const add = [...live, ...fresh].reduce((n, s) => n + wireTokensOf(wire(s)), 0);
				if (sizeOf(host.scaleOf(ctx), body + add) > room) fresh.length = 0; // a new note waits; notes already sent stay where they were
			}
			if (!live.length && !fresh.length) return null;
			if (live.some((s) => s.prompt === promptKey)) memory?.reinjected();
			for (const s of fresh) {
				this.sticky.push(s);
				memory?.injected(s.text.length, idx.get(s.anchor)! + 1, s.kind);
			}
			// after its anchor, notes in the order they were first sent (a pending note before the findings that close it)
			const after = new Map<number, Any[]>();
			for (const s of [...live, ...fresh]) { const i = idx.get(s.anchor)!; after.set(i, [...(after.get(i) ?? []), wire(s)]); }
			return messages.flatMap((m, i) => [m, ...(after.get(i) ?? [])]);
		} catch (err) {
			this.ledger({ type: "error", where: "memory_inject", error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	}

	withHint(messages: Any[], ctx: Any, host: NoteHost): Any[] | null {
		const judging = host.judge.enabled;
		if ((!judging && !this.lookupOn) || !host.inRun || host.recallMode !== "tool" || requestOpen(messages)) return null;
		try {
			const entries = ((ctx?.sessionManager?.buildSessionProjection?.() as Any)?.entries ?? []) as Any[];
			const blocks = buildBlocks(entries, host.steerIds);
			const scope = latestUserText(blocks);
			const cwd = (ctx?.cwd as string) ?? process.cwd();
			const cue = this.lookupOn ? this.lookupCue(scope, messages, blocks, ctx, cwd, host) : null;
			let hint: ReturnType<Judge["proposeHints"]> = null;
			if (judging) {
				const folded = new Set<string>([...host.foldedCalls.values(), ...blocks.filter((b) => b.ours && b.entryId).map((b) => handleFor(b.entryId!))]);
				const resolvable = new Set(resolveHandlesInBranch(host.branch(ctx), [...folded]).items.filter((it) => it.text != null).map((it) => it.handle));
				hint = host.judge.proposeHints({ folded: resolvable, recalled: host.recalled, reqCount: host.judgeReq, scope, cited: (h, loc) => citesWork(blocks, h, loc, cwd) });
			}
			if (!cue && !hint) return null;
			const msg = { role: "user", content: [cue?.text, hint?.text].filter(Boolean).join("\n") };
			this.ours.add(msg);
			const sc = host.scaleOf(ctx, entries);
			const body = messages.filter((m) => m?.role !== "system").reduce((n: number, m: Any) => n + wireTokensOf(m), 0);
			const room = compactionRoom(ctx?.model, host.reserve(ctx));
			if (room !== null && sizeOf(sc, body + wireTokensOf(msg)) > room) {
				if (cue) this.ledger({ type: "lookup_hint", shown: cue.shown, dropped: "room" });
				if (hint) host.judge.hintNote({ shown: hint.shown, dropped: "room" });
				return null;
			}
			if (cue) {
				const shown = new Set(cue.shown);
				this.lookup.pending = this.lookup.pending.filter((r) => !shown.has(r.handle));
				this.ledger({ type: "lookup_hint", shown: cue.shown, via: cue.via, left: this.lookup.pending.length });
			}
			if (hint) {
				host.judge.hintNote({ shown: hint.shown, skipped: hint.skipped });
				host.judge.commitHints(hint.shown, hint.skipped);
				attempt(() => host.appendHint(hint!.shown), undefined);
			}
			return [...messages, msg];
		} catch (err) {
			this.ledger({ type: "error", where: "judge_hint", error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	}

	private lookupCue(scope: string, messages: Any[], blocks: Block[], ctx: Any, cwd: string, host: NoteHost): { text: string; shown: string[]; via: string[] } | null {
		const fresh = scope !== this.lookup.scope;
		if (fresh) this.lookup = { scope, pending: [] };
		if (!scope || (!fresh && !this.lookup.pending.length)) return null;
		const entryOf = new Map<string, string>();
		for (const b of blocks) if (b.kind === "toolResult" && b.entryId && b.msg.toolCallId) entryOf.set(b.msg.toolCallId, b.entryId);
		const live = new Set<string>();
		for (const m of messages) {
			const id = m?.role === "toolResult" && !textOf(m.content).startsWith(PH_MARK) ? entryOf.get(m.toolCallId) : undefined;
			if (id) live.add(handleFor(id));
		}
		const current = lookupRefs(scope, host.branch(ctx), cwd, live);
		if (fresh) this.lookup.pending = current;
		else {
			const valid = new Set(current.map((r) => r.handle));
			this.lookup.pending = this.lookup.pending.filter((r) => valid.has(r.handle) && !host.recalled.has(r.handle));
		}
		const pending = this.lookup.pending;
		if (!pending.length) return null;
		const packed = lookupText(pending);
		if (!packed.shown.length) return null;
		return { ...packed, via: packed.shown.map((h) => pending.find((r) => r.handle === h)!.via) };
	}

}
