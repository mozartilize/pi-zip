// Activity of a conversation slice, extracted without a model call: files touched, commits and a ranked brief transcript (pi-vcc's
// extractors, vendored in src/vcc). A v3 summary carries it when the summary model did not update the digest, or updated only part of
// it: it stands in for what the stale digest misses until a later narrative call folds it into the digest and drops it. User words
// are not repeated (the summary quotes them under Requests): a user turn shows its request number.
import { isAbsolute, relative } from "node:path";
import type { Block } from "./plan.ts";
import { envInt, type Any } from "./util.ts";
import { compileBrief } from "./vcc/core/brief.ts";
import { filterNoise } from "./vcc/core/filter-noise.ts";
import { capItems, FILES_PER_CATEGORY, stripCapMarker } from "./vcc/core/format.ts";
import { normalize } from "./vcc/core/normalize.ts";
import { selectRankedBriefBlocks } from "./vcc/core/rank.ts";
import type { NormalizedBlock } from "./vcc/types.ts";
import { extractCommits, formatCommits } from "./vcc/extract/commits.ts";
import { extractFiles } from "./vcc/extract/files.ts";

/** The size the activity section stays within (tokens at 4 characters each): its transcript drops its oldest lines first. */
export const ACTIVITY_TOKENS = envInt("SUM_V3_ACTIVITY_TOKENS", 2500);
/** Commits listed, newest kept (pi-vcc's cap). */
const COMMITS_KEPT = 8;
// pi-vcc's ranked brief budget (hooks/before-compact.ts): a floor, a ceiling and a per-block slope, in tokens of 4 characters.
const BRIEF_FLOOR_TOKENS = 1100, BRIEF_CEILING_TOKENS = 2000, BRIEF_TOKENS_PER_BLOCK = 15, CHARS_PER_TOKEN = 4;

export interface Activity {
	modified: string[];
	created: string[];
	read: string[];
	commits: string[]; // "hash: subject" or "subject", oldest first
	transcript: string; // pi-vcc brief: [user] / [assistant] blocks, oldest first
}

const HEAD = { modified: "[Files modified]", created: "[Files created]", read: "[Files read]", commits: "[Commits]", transcript: "[Transcript]" } as const;
const OMITTED_RE = /^\.\.\.\((\d+) earlier lines omitted\)$/;

const emptyActivity = (): Activity => ({ modified: [], created: [], read: [], commits: [], transcript: "" });
const isEmpty = (a: Activity) => !a.modified.length && !a.created.length && !a.read.length && !a.commits.length && !a.transcript.trim();

/** A path under `cwd` relative to it; others as they are. Paths stay comparable across slices (pi-vcc trims a per-slice prefix). */
const shortPath = (p: string, cwd: string) => {
	if (!isAbsolute(p) || !cwd) return p;
	const r = relative(cwd, p);
	return r && !r.startsWith("..") && !isAbsolute(r) ? r : p;
};

/** Oldest first, each once at its newest position. */
const union = (older: readonly string[], newer: readonly string[]) => {
	const out: string[] = [];
	for (const x of [...older, ...newer]) {
		const i = out.indexOf(x);
		if (i >= 0) out.splice(i, 1);
		out.push(x);
	}
	return out;
};

/** One commit per line: a hashless line is the commit its hashed twin names (one side did not see the hash). */
const unionCommits = (older: readonly string[], newer: readonly string[]) => {
	const bare = (c: string) => c.replace(/^[0-9a-f]{7,12}: /, "");
	const out: string[] = [];
	for (const c of [...older, ...newer]) {
		const i = out.findIndex((o) => o === c || (bare(o) === bare(c) && (o === bare(o) || c === bare(c))));
		if (i < 0) out.push(c);
		else if (out[i] === bare(out[i]) && c !== bare(c)) out[i] = c;
	}
	return out;
};

export interface ActivityOptions {
	cwd?: string;
	/** The activity an earlier summary carried: this slice's is merged after it. */
	previous?: Activity | null;
	/** Request number by user entry id (the v3 summary's R numbers). */
	requests?: ReadonlyMap<string, number>;
	budgetTokens?: number;
}

/** The marker a user turn leaves in the transcript: the user's words are quoted under the summary's Requests, so only the number is. */
export const requestRef = (n: number) => `R${n}`;

/** The activity of `slice` (pi-zip blocks, the summary block excluded), merged after `o.previous`. A user turn shows only its request
 *  number (`o.requests`); its words, which the summary quotes under Requests, are not repeated. A user message without a number (an
 *  extension's message) is left out. */
export function buildActivity(slice: readonly Block[], o: ActivityOptions = {}): Activity | null {
	const cwd = o.cwd ?? "", budgetTokens = o.budgetTokens ?? ACTIVITY_TOKENS;
	// the summariser reads unfolded originals; so does the extraction (a placeholder names no path or command)
	const kept = slice.filter((b) => b.kind !== "summary");
	const messages: Any[] = kept.map((b) => (b.raw && !(b.edited && !b.ours) ? b.raw : b.msg));
	// each block's message index is kept only to find a user turn's request number, then dropped: pi-zip recalls by handle and by
	// grep, not by pi-vcc's #N refs
	const blocks = filterNoise(normalize(messages, messages.map((_, i) => i))).flatMap((b): NormalizedBlock[] => {
		const { sourceIndex, ...rest } = b;
		if (b.kind !== "user") return [rest as NormalizedBlock];
		const n = b.injected || sourceIndex === undefined ? undefined : o.requests?.get(kept[sourceIndex]?.entryId ?? "");
		return n ? [{ kind: "user", text: requestRef(n) }] : [];
	});
	const files = extractFiles(blocks, undefined, false);
	for (const p of files.modified) files.created.delete(p);
	const brief = compileBrief(selectRankedBriefBlocks(blocks, {
		maxBriefChars: BRIEF_FLOOR_TOKENS * CHARS_PER_TOKEN,
		maxBriefCharsCeiling: BRIEF_CEILING_TOKENS * CHARS_PER_TOKEN,
		briefCharsPerBlock: BRIEF_TOKENS_PER_BLOCK * CHARS_PER_TOKEN,
	})).trim();
	const short = (s: Set<string>) => [...s].map((p) => shortPath(p, cwd));
	const prev = o.previous ?? emptyActivity();
	const out: Activity = {
		modified: union(prev.modified, short(files.modified)),
		created: union(prev.created, short(files.created)),
		read: union(prev.read, short(files.read)),
		commits: unionCommits(prev.commits, formatCommits(extractCommits(blocks), Infinity)).slice(-COMMITS_KEPT),
		transcript: "",
	};
	// a file read earlier and modified now is listed as modified only
	out.read = out.read.filter((p) => !out.modified.includes(p) && !out.created.includes(p));
	out.transcript = fitTranscript(prev.transcript, brief, Math.max(0, budgetTokens * CHARS_PER_TOKEN - renderActivity({ ...out, transcript: "" }).length));
	return isEmpty(out) ? null : out;
}

const SPEAKER_RE = /^\[(?:user|assistant)\]$/;

/** The older transcript, then the fresh one; over `maxChars` the oldest lines go first. A block cut in its middle keeps its speaker
 *  line, so no line is shown without who said it. */
function fitTranscript(older: string, fresh: string, maxChars: number): string {
	const strip = (t: string) => t.split("\n").filter((l) => !OMITTED_RE.test(l.trim()));
	const prevOmitted = Number(OMITTED_RE.exec(older.split("\n")[0]?.trim() ?? "")?.[1] ?? 0);
	const lines = [...strip(older), ...(older.trim() && fresh ? [""] : []), ...strip(fresh)];
	let omitted = 0, speaker = "";
	const lead = () => (lines.length && speaker && !SPEAKER_RE.test(lines[0]) ? speaker.length + 1 : 0);
	const drop = () => {
		const l = lines.shift()!;
		if (SPEAKER_RE.test(l)) speaker = l;
		else if (l.trim()) omitted++;
	};
	while (lines.length && !lines[0].trim()) drop();
	while (lines.length && lines.join("\n").length + lead() > maxChars) drop();
	while (lines.length && !lines[0].trim()) drop();
	if (lead()) lines.unshift(speaker);
	const total = prevOmitted + omitted;
	return lines.length ? `${total ? `...(${total} earlier lines omitted)\n` : ""}${lines.join("\n")}` : "";
}

/** The activity as section text (each part only when it has something). */
export function renderActivity(a: Activity): string {
	const parts: string[] = [];
	const list = (head: string, items: readonly string[]) => {
		if (items.length) parts.push(`${head} ${capItems(items, FILES_PER_CATEGORY, ", ")}`);
	};
	list(HEAD.modified, a.modified);
	list(HEAD.created, a.created);
	list(HEAD.read, a.read);
	if (a.commits.length) parts.push([HEAD.commits, ...a.commits.map((c) => `- ${c}`)].join("\n"));
	if (a.transcript.trim()) parts.push(`${HEAD.transcript}\n${a.transcript.trim()}`);
	return parts.join("\n");
}

/** What the activity holds, for the ledger: list sizes, transcript lines kept and omitted, request turns named, tokens. */
export function activityStats(a: Activity) {
	const lines = a.transcript.split("\n");
	return {
		tokens: Math.ceil(renderActivity(a).length / CHARS_PER_TOKEN),
		modified: a.modified.length,
		created: a.created.length,
		read: a.read.length,
		commits: a.commits.length,
		transcriptLines: lines.filter((l) => l.trim() && !OMITTED_RE.test(l.trim())).length,
		omittedLines: Number(OMITTED_RE.exec(lines[0]?.trim() ?? "")?.[1] ?? 0),
		requestRefs: lines.filter((l, i) => lines[i - 1] === "[user]" && /^R\d+$/.test(l)).length,
	};
}

/** renderActivity's inverse (a list cut to its newest entries keeps those entries only). */
export function parseActivity(text: string | undefined | null): Activity | null {
	if (!text?.trim()) return null;
	const a = emptyActivity();
	const files = (rest: string) => stripCapMarker(rest).split(", ").map((s) => s.trim()).filter(Boolean);
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (l.startsWith(`${HEAD.modified} `)) a.modified = files(l.slice(HEAD.modified.length + 1));
		else if (l.startsWith(`${HEAD.created} `)) a.created = files(l.slice(HEAD.created.length + 1));
		else if (l.startsWith(`${HEAD.read} `)) a.read = files(l.slice(HEAD.read.length + 1));
		else if (l === HEAD.commits) {
			while (lines[i + 1]?.startsWith("- ")) a.commits.push(lines[++i].slice(2));
		} else if (l === HEAD.transcript) {
			a.transcript = lines.slice(i + 1).join("\n");
			break;
		}
	}
	return isEmpty(a) ? null : a;
}
