import { expect, test } from "bun:test";
import {
	extractDeduction,
	renderCausalPlaceholder,
	scoreReply,
	buildPrompt,
	loadCasesFromSession,
	PROBE_CASE_SPECS,
	DEDUCTION_PREFIX,
} from "../bench/causal-deduction-probe.ts";
import { PH_MARK } from "../src/placeholder.ts";
import { MIN_FOLD_CHARS } from "../src/fold-format.ts";

test("extractDeduction extracts multi-sentence substantive analysis while stripping markdown headers and fillers", () => {
	const t1 = "**Analyzing compaction**\n\nInteresting. Line 2185's notice: 195601 → 157801 (auto compaction). Note default pi compaction happened at 2341 leaving 42,873 tokens.";
	const ded1 = extractDeduction(t1, "");
	expect(ded1).not.toContain("**Analyzing");
	expect(ded1).not.toMatch(/^Interesting/i);
	expect(ded1).toContain("195601 → 157801");
	expect(ded1).toContain("42,873 tokens");

	// Empty input
	expect(extractDeduction("", "")).toBe("");
});

test("extractDeduction bounds output length to maxChars at sentence boundary when possible", () => {
	const longText = "First sentence is complete and clear. Second sentence is also complete and adds important context. Third sentence is very long and exceeds the cap so it should be dropped cleanly at the period.";
	const clipped = extractDeduction(longText, "", 110);
	expect(clipped.length).toBeLessThanOrEqual(110);
	expect(clipped).toBe("First sentence is complete and clear. Second sentence is also complete and adds important context.");
});

test("renderCausalPlaceholder gates tentative reasoning strictly on nonrereadable recoverability", () => {
	const raw = "Error: something failed\nline 2\nline 3\n" + "x".repeat(1100);
	const deduction = "Torn write at end of file; retry needed.";

	// Arm A (no deduction)
	const armA = renderCausalPlaceholder(raw, "bash", "run test", "1234567890", "nonrereadable", undefined);
	expect(armA).toContain(PH_MARK);
	expect(armA).not.toContain(DEDUCTION_PREFIX);

	// Arm B on nonrereadable -> injects DEDUCTION_PREFIX
	const armBNonRereadable = renderCausalPlaceholder(raw, "bash", "run test", "1234567890", "nonrereadable", deduction);
	const lines = armBNonRereadable.split("\n");
	expect(lines[0]).toStartWith(PH_MARK);
	expect(lines[1]).toBe(`${DEDUCTION_PREFIX}${deduction}`);

	// Arm B on rereadable -> MUST NOT inject deduction even if passed
	const armBRereadable = renderCausalPlaceholder(raw, "read", "src/a.ts", "1234567890", "rereadable", deduction);
	expect(armBRereadable).not.toContain(DEDUCTION_PREFIX);
	expect(armBRereadable).not.toContain(deduction);
});

test("loadCasesFromSession hydrates real session entries >1000 chars without padding or hand-crafted strings", () => {
	const cases = loadCasesFromSession();
	expect(cases.length).toBe(PROBE_CASE_SPECS.length);

	for (const c of cases) {
		expect(c.rawOutput.length).toBeGreaterThan(MIN_FOLD_CHARS);
		// Verify no artificial whitespace padding at the end
		expect(c.rawOutput.endsWith("          ")).toBe(false);
		expect(c.recoverability).toBe(c.expectedRecoverability);

		if (c.recoverability === "nonrereadable") {
			expect(c.autoDeduction.length).toBeGreaterThan(30);
			expect(c.autoDeduction.length).toBeLessThanOrEqual(320);
		} else {
			expect(c.autoDeduction).toBe("");
		}
	}
});

test("buildPrompt differentiates Arm A and Arm B on nonrereadable and keeps rereadable controls identical", () => {
	const cases = loadCasesFromSession();
	const nonReread = cases.find((c) => c.recoverability === "nonrereadable")!;
	const reread = cases.find((c) => c.recoverability === "rereadable")!;

	const pA = buildPrompt(nonReread, "A");
	const pB = buildPrompt(nonReread, "B");
	expect(pA.userText).not.toContain(DEDUCTION_PREFIX);
	expect(pB.userText).toContain(DEDUCTION_PREFIX + nonReread.autoDeduction);

	const ctrlA = buildPrompt(reread, "A");
	const ctrlB = buildPrompt(reread, "B");
	expect(ctrlA.userText).toBe(ctrlB.userText);
	expect(ctrlB.userText).not.toContain(DEDUCTION_PREFIX);
});
