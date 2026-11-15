// Fork summary threshold, in real tokens.
import { envInt } from "./util.ts";

/** Summary threshold: 80% of the active model's safe compaction room, capped at 400K tokens. A summary is written and applied only
 * from this context size on. Below it a finished summary would not be applied, and a later one for a deeper cut reads the whole
 * prefix again, so writing early only spends calls.
 * Unknown windows cannot establish pressure unless PI_ZIP_SUMMARY_AT overrides the real-token threshold. */
export const summaryThreshold = (room: number | null): number => {
	const over = envInt("SUMMARY_AT", -1);
	if (over >= 0) return over;
	return room === null ? Infinity : Math.min(0.8 * room, 400_000);
};

export function recordSummaryPressure(o: { foldsOnly?: boolean; summaryGate?: SummaryGate }, before: number, after: number, target: number, room: number | null): void {
	const threshold = summaryThreshold(room);
	const eligible = !o.foldsOnly && Number.isFinite(threshold) && after > target && after >= threshold;
	const reason = o.foldsOnly ? "folds-only" : !Number.isFinite(threshold) ? "unknown-window" : after <= target ? "below-target" : eligible ? "pressure" : "below-pressure";
	o.summaryGate = { before, afterFolds: after, target, threshold: Number.isFinite(threshold) ? threshold : null, room, eligible, reason };
}
export interface SummaryGate {
	before: number; afterFolds: number; target: number; threshold: number | null; room: number | null;
	eligible: boolean;
	reason: "folds-only" | "unknown-window" | "below-target" | "below-pressure" | "pressure";
}
