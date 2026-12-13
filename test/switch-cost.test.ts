import { expect, test } from "bun:test";
import { compatibleRunningCut, economicScale, RECOVERY_REQUESTS, switchValue, turnEndWithin, switchWaitMs, switchWriterUsd } from "../src/model-switch.ts";
import type { PlanResult, Scale } from "../src/plan.ts";
import { lawPrices } from "../src/learn.ts";

const model = { provider: "p", id: "target", cost: { cacheWrite: 5, input: 4, cacheRead: 0.2, output: 20 } };
const p = { ctxTokens: 620_000, ctxAfterFolds: 500_000, prefixTokens: 105_000, summaryTokensPlanned: 5_000,
	scale: { c: 2, O: 20_000, source: "usage", oSource: "first" }, blocks: [{ tokens: 105_000 }], cutIdx: 1 } as PlanResult;
const value = (cls: string, branch: any[]) => switchValue({ model, law: { pr: { cls } } } as any, p, branch, 1000);

test("price the 200K removed after folds, not the 320K total; automatic caches pay input", () => {
	expect(value("explicit", [])).toMatchObject({ before: 500_000, after: 300_000, grossUsd: 1, overlap: 0 });
	expect(value("automatic", []).grossUsd).toBeCloseTo(0.8);
});

test("the two views can pay different prompt tiers; 1h explicit writes pay twice input", () => {
	const cost = { ...model.cost, tiers: [{ inputTokensAbove: 300_000, input: 6, cacheWrite: 7.5, cacheRead: 0.3 }] };
	const o = { model: { ...model, cost }, law: { pr: { cls: "explicit", w: 2 } } } as any;
	// Hold at 500K: $6. Compact at exactly 300K: $2.40, not $3.60.
	expect(switchValue(o, p, [], 0).grossUsd).toBeCloseTo(3.6);
});

test("a return to a recently cached target can lose more than it saves; TTL and compaction bound reuse", () => {
	const entry = (timestamp: number, provider = "p") => ({ type: "message", message: { role: "assistant", provider, model: "target", timestamp,
		usage: { input: 1000, cacheWrite: 19_000, cacheRead: 300_000 } } });
	// Hold: 320K reads + 180K writes. Compact: 20K reads + 280K writes.
	const recent = value("explicit", [entry(1000), entry(1100, "other")]);
	expect(recent.overlap).toBe(300_000);
	expect(recent.grossUsd).toBeCloseTo(0.964 - 1.404);
	expect(value("explicit", [entry(999)]).grossUsd).toBe(1);
	expect(value("explicit", [entry(1000), { type: "compaction" }]).grossUsd).toBe(1);
});

test("only the new call is priced, with the writer's own input rate, window and output limit", () => {
	const writer = { ...model, id: "cheap", contextWindow: 100_000, maxTokens: 8000, cost: { input: 1, cacheWrite: 100, output: 5 } };
	// A writer other than the target is sized at C0=1.5 (157.5K), clamped to its 92K room.
	expect(switchWriterUsd(p, writer, model)).toBeCloseTo(0.092 + 0.04);
	expect(switchWriterUsd(p, model, model)).toBeCloseTo(0.84 + 0.32);
	expect(switchWriterUsd(p, {}, model)).toBe(Infinity);
});

test("economicScale keeps usage and same-tokenizer, transfers across families without C0=1.5 inflation", () => {
	const def: Scale = { O: 60_000, c: 1.5, real: 0, est: 0, source: "default", oSource: "default" };
	const sameTok: Scale = { O: 30_000, c: 1.25, real: 0, est: 0, source: "default", oSource: "model" };
	const opusPrev: Scale = { O: 40_000, c: 1.45, real: 300_000, est: 180_000, source: "usage", oSource: "first" };
	expect(economicScale(p.scale, "anthropic/claude-opus-5-5").calSource).toBe("usage");
	expect(economicScale(sameTok, "anthropic/claude-opus-5-5")).toMatchObject({ calSource: "same-tokenizer", scale: { c: 1.25 } });
	// Claude (1.45) -> OpenAI (0.90): c drops from safety 1.5 to 0.90, avoiding +100% Astra overestimation.
	const toAstra = economicScale(def, "openai-codex/gpt-6.2-astra", "anthropic/claude-opus-5-5", opusPrev);
	expect(toAstra.calSource).toBe("family-ratio");
	expect(toAstra.scale.c).toBeCloseTo(0.9);
	const astraPlan = { ...p, ctxAfterFolds: 231_000, prefixTokens: 80_000, summaryTokensPlanned: 8_000, scale: def } as PlanResult;
	const astraVal = switchValue({ model: { provider: "openai-codex", id: "gpt-6.2-astra", cost: { input: 8, cacheRead: 0.4 } }, law: { pr: { cls: "automatic" } } } as any, astraPlan, [], 0, toAstra);
	expect(astraVal.before).toBeLessThan(140_000); // ~127K instead of 231K
	expect(economicScale(def, "openai-codex/gpt-6.2-astra").calSource).toBe("family-default");
});

test("compatibleRunningCut reuses exact or valid shallower running cuts and rejects deeper or tiny cuts", () => {
	const blocks = [
		{ entryId: "b0", kind: "user", tokens: 30_000 },
		{ entryId: "b1", kind: "assistant", tokens: 30_000 },
		{ entryId: "b2", kind: "user", tokens: 30_000 },
		{ entryId: "b3", kind: "assistant", tokens: 30_000 },
	];
	const plan = { blocks, cutIdx: 2, firstKeptEntryId: "b2", prefixTokens: 60_000, summaryTokensPlanned: 6_000, scale: { O: 0, c: 1, source: "usage" } } as any;
	expect(compatibleRunningCut(plan, "b2")).toEqual({ key: "b2", prefixTokens: 60_000, summaryTokens: 6_000 });
	expect(compatibleRunningCut(plan, "b1")).toEqual({ key: "b1", prefixTokens: 30_000, summaryTokens: 3_000 });
	expect(compatibleRunningCut(plan, "b3")).toBeNull(); // deeper than cutIdx
	expect(compatibleRunningCut(plan, "b0")).toBeNull(); // before minCut
});

test("latency uses the smaller of the time and net-dollar limits; no wait at break-even", () => {
	const before = [process.env.PI_ZIP_SWITCH_WAIT_MS, process.env.PI_ZIP_SWITCH_MS_PER_USD];
	try {
		delete process.env.PI_ZIP_SWITCH_WAIT_MS;
		delete process.env.PI_ZIP_SWITCH_MS_PER_USD;
		expect(switchWaitMs(1)).toBe(180_000);
		process.env.PI_ZIP_SWITCH_WAIT_MS = "30000";
		process.env.PI_ZIP_SWITCH_MS_PER_USD = "10000";
		expect([0, -1, NaN, 0.125, 4].map(switchWaitMs)).toEqual([0, 0, 0, 1250, 30000]);
		process.env.PI_ZIP_SWITCH_WAIT_MS = "0";
		expect(switchWaitMs(5)).toBe(0);
	} finally {
		["PI_ZIP_SWITCH_WAIT_MS", "PI_ZIP_SWITCH_MS_PER_USD"].forEach((key, i) => {
			if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i];
		});
	}
});

test("Q prices the measured recovery delta on the target at the compacted size, with tiers, and can be overridden", () => {
	const tiered = { ...model, cost: { ...model.cost, tiers: [{ inputTokensAbove: 200_000, input: 8, cacheWrite: 10, cacheRead: 0.4, output: 30 }] } };
	const v = switchValue({ model: tiered, law: { pr: { cls: "explicit" } } } as any, p, [], 0);
	// A = 500K - 2*(105K-5K) = 300K, above the 200K tier: r=0.4, w=10, o=30.
	expect(v.after).toBe(300_000);
	expect(v.recoveryRequestUsd).toBeCloseTo((0.4 * 300_000 + 10 * 9000 + 30 * 800) / 1e6, 9);
	expect(v.qUsd).toBeCloseTo(RECOVERY_REQUESTS * v.recoveryRequestUsd, 9);
	const before = process.env.PI_ZIP_SWITCH_RECOVERY_REQUESTS;
	try {
		process.env.PI_ZIP_SWITCH_RECOVERY_REQUESTS = "0.34";
		expect(switchValue({ model: tiered, law: { pr: { cls: "explicit" } } } as any, p, [], 0).qUsd).toBeCloseTo(0.34 * v.recoveryRequestUsd, 9);
		process.env.PI_ZIP_SWITCH_RECOVERY_REQUESTS = "-1";
		expect(switchValue({ model: tiered, law: { pr: { cls: "explicit" } } } as any, p, [], 0).qUsd).toBe(0);
	} finally { if (before === undefined) delete process.env.PI_ZIP_SWITCH_RECOVERY_REQUESTS; else process.env.PI_ZIP_SWITCH_RECOVERY_REQUESTS = before; }
});

test("turnEndWithin replays turn_end's guard with rent (k - 1)·D; it matches the closed form proved as T12_iii", () => {
	// Below the room, request k fires iff (w - r)A_k <= r·k·D, or 2·max(g, 1)(w - r)A_k <= r·D² and (w - r)A_k <= 10·r·k·D.
	const fires = (r: number, w: number, D: number, A: number, g: number, k: number) => {
		const Ak = A + k * g, K = (w - r) * Ak;
		return K <= r * k * D || (2 * Math.max(g, 1) * K <= r * D * D && K <= 10 * r * k * D);
	};
	const closed = (r: number, w: number, D: number, A: number, g: number) => {
		for (let k = 1; k <= 20; k++) if (fires(r, w, D, A, g, k)) return k;
		return null;
	};
	const huge = { provider: "p", id: "t", contextWindow: 100_000_000, cost: {} };
	const plan = (B: number, A: number) => ({ cutIdx: 1, ctxTokens: B, ctxAfterFolds: B, prefixTokens: B - A + 4_000, summaryTokensPlanned: 4_000,
		scale: { c: 1, O: 0, source: "usage" } }) as unknown as PlanResult;
	let seed = 7, checked = 0;
	const seen = new Map<string, number>();
	const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
	for (const cls of ["explicit", "automatic"]) for (const hour of [false, true]) {
		const pr = lawPrices(cls, hour);
		for (let i = 0; i < 400; i++) {
			const A = 20_000 + Math.floor(rnd() * 400_000), D = 1_000 + Math.floor(rnd() * 600_000), g = Math.floor(rnd() * 60_000);
			const got = turnEndWithin({ model: huge, law: { pr, g, pWarm: 0 } } as any, plan(A + D, A));
			expect(got, `${cls} hour=${hour} A=${A} D=${D} g=${g}`).toBe(closed(pr.r, pr.w, D, A, g));
			const bucket = got === null ? "null" : got === 1 ? "1" : "later";
			seen.set(bucket, (seen.get(bucket) ?? 0) + 1);
			checked++;
		}
	}
	expect(checked).toBe(1600);
	for (const b of ["1", "later", "null"]) expect(seen.get(b) ?? 0, `outcome ${b} exercised`).toBeGreaterThan(50);
	// Replayed rows at explicit 5-minute prices, g = 2.5K: the big neon->opus switches apply after request 1; the shape that
	// refutes "turn_end applies it right after request 1" (T12_iv_false) applies after request 2; a small saving not within 20.
	const pr = lawPrices("explicit", false);
	const at = (B: number, A: number) => turnEndWithin({ model: huge, law: { pr, g: 2_500, pWarm: 0 } } as any, plan(B, A));
	expect([at(480_000, 82_000), at(529_000, 201_000), at(660_513, 412_728), at(600_000, 560_000)]).toEqual([1, 1, 2, null]);
	expect(turnEndWithin({ model: huge } as any, { cutIdx: 1 } as any)).toBeNull(); // no law: never assumed
});

test("doubleWriteUsd prices the later rewrite past the cached fixed prefix O", () => {
	const v = switchValue({ model, law: { pr: { cls: "explicit" } } } as any, p, [], 0);
	expect(v.fixedPrefix).toBe(20_000);
	expect(v.doubleWriteUsd).toBeCloseTo((5 - 0.2) * (v.after - 20_000) / 1e6, 9);
});
