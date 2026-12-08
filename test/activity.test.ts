// The activity a stale v3 digest carries (src/activity.ts). Expected values are worked out by hand from pi-vcc's extraction rules.
import { expect, test } from "bun:test";
import { activityStats, buildActivity, parseActivity, renderActivity, type Activity } from "../src/activity.ts";
import type { Block } from "../src/plan.ts";

let next = 0;
const block = (kind: Block["kind"], msg: any, entryId = `e${next++}`): Block => ({ idx: 0, entryId, kind, msg, raw: msg, tokens: 1, userTurn: 1, edited: false, ours: false, age: 0 }) as any;
const user = (text: string, entryId?: string) => block("user", { role: "user", content: text }, entryId);
const say = (text: string) => block("assistant", { role: "assistant", content: [{ type: "text", text }] });
const run = (id: string, name: string, args: any, out: string) => [
	block("assistant", { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }),
	block("toolResult", { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: out }] }),
];

test("files, commits and transcript of a slice; paths under the cwd are relative, others stay absolute; a user turn is its request number", () => {
	const a = buildActivity([
		user("Fix the refresh bug", "u7"),
		...run("c1", "read", { path: "/repo/src/auth.ts" }, "code"),
		...run("c2", "read", { path: "/etc/hosts" }, "127.0.0.1"),
		...run("c3", "edit", { path: "/repo/src/auth.ts", oldText: "a", newText: "b" }, "ok"),
		...run("c4", "write", { path: "/repo/test/auth.test.ts", content: "t" }, "ok"),
		...run("c5", "bash", { command: 'git commit -m "fix(auth): refresh token"' }, "[main abc1234] fix(auth): refresh token"),
		say("Fixed and committed."),
	], { cwd: "/repo", requests: new Map([["u7", 12]]) })!;
	// read, then edited: modified only; a written file is modified, not created (pi-vcc counts write as both and shows it once, as modified)
	expect(a.modified).toEqual(["src/auth.ts", "test/auth.test.ts"]);
	expect(a.created).toEqual([]);
	expect(a.read).toEqual(["/etc/hosts"]);
	expect(a.commits).toEqual(["abc1234: fix(auth): refresh token"]);
	// the user's words are quoted under the summary's Requests: the transcript names the request only
	expect(a.transcript.startsWith("[user]\nR12\n\n[assistant]\n")).toBe(true);
	expect(a.transcript).not.toContain("Fix the refresh bug");
	expect(a.transcript.endsWith("Fixed and committed.")).toBe(true);
	expect(parseActivity(renderActivity(a))).toEqual(a);
	expect(activityStats(a)).toMatchObject({ modified: 2, created: 0, read: 1, commits: 1, omittedLines: 0, requestRefs: 1, tokens: Math.ceil(renderActivity(a).length / 4) });
	expect(buildActivity([], { cwd: "/repo" })).toBeNull();
});

test("a user message without a request number (an extension's message) is left out, and so is its text", () => {
	const a = buildActivity([user("memory note: earlier you decided X"), say("Continuing."), user("Go on", "u1"), say("Done.")], { requests: new Map([["u1", 3]]) })!;
	expect(a.transcript).toBe("[assistant]\nContinuing.\n\n[user]\nR3\n\n[assistant]\nDone.");
	// no request map at all: no user line
	expect(buildActivity([user("Go on", "u1"), say("Done.")])!.transcript).toBe("[assistant]\nDone.");
});

test("a later slice merges after the earlier activity: newest position wins, a read file later modified is modified, hashless commits meet their hash", () => {
	const earlier: Activity = { modified: ["src/a.ts"], created: [], read: ["src/b.ts", "src/c.ts"], commits: ["fix(auth): refresh token"], transcript: "[user]\nR1\n\n[assistant]\nfirst" };
	const a = buildActivity([
		user("second", "u2"),
		...run("c1", "edit", { path: "/repo/src/b.ts", oldText: "x", newText: "y" }, "ok"),
		...run("c2", "edit", { path: "/repo/src/a.ts", oldText: "x", newText: "y" }, "ok"),
		...run("c3", "bash", { command: 'git commit -m "fix(auth): refresh token"' }, "[main abc1234] fix(auth): refresh token"),
	], { cwd: "/repo", previous: earlier, requests: new Map([["u2", 2]]) })!;
	expect(a.modified).toEqual(["src/b.ts", "src/a.ts"]);
	expect(a.read).toEqual(["src/c.ts"]);
	expect(a.commits).toEqual(["abc1234: fix(auth): refresh token"]);
	expect(a.transcript.indexOf("first")).toBeLessThan(a.transcript.indexOf("[user]\nR2"));
	expect(activityStats(a).requestRefs).toBe(2);
});

test("over its budget the transcript drops its oldest lines, keeps the cut block's speaker and counts what it dropped across merges", () => {
	const long = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
	const a = buildActivity([user("first request", "u1"), say(long)], { requests: new Map([["u1", 1], ["u2", 2]]), budgetTokens: 200 })!;
	const [head, speaker, first] = a.transcript.split("\n");
	const omitted = Number(/^\.\.\.\((\d+) earlier lines omitted\)$/.exec(head)?.[1]);
	// the user turn and the oldest lines of the assistant block went; the cut block keeps its speaker line
	expect(omitted).toBeGreaterThan(1);
	expect(speaker).toBe("[assistant]");
	expect(first).toMatch(/^line \d+ x+$/);
	expect(a.transcript.endsWith("line 39 " + "x".repeat(30))).toBe(true);
	expect(renderActivity(a).length).toBeLessThanOrEqual(200 * 4 + 40); // the budget, plus the omitted-lines note
	expect(activityStats(a).omittedLines).toBe(omitted);
	const b = buildActivity([user("next request", "u2"), say("ok")], { previous: a, requests: new Map([["u2", 2]]), budgetTokens: 200 })!;
	expect(activityStats(b).omittedLines).toBeGreaterThanOrEqual(omitted);
	expect(b.transcript.endsWith("[user]\nR2\n\n[assistant]\nok")).toBe(true);
});
