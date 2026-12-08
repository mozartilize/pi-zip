// Every test process learns into its own throwaway cache-survival file, never into ~/.pi/agent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_ZIP_CACHE_STATS = join(mkdtempSync(join(tmpdir(), "pi-zip-test-")), "cache-survival.json");
// ... and has already seen the one-time welcome line (test/ui.test.ts removes the flag where it tests the welcome).
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
writeFileSync(join(dirname(process.env.PI_ZIP_CACHE_STATS), "welcomed"), "test\n");
// ... and keeps its recall files (file recall, src/recallfile.ts) in a throwaway cache directory, never in ~/.cache.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-zip-test-cache-"));
// ... and reads Pi's global settings (cacheWarming, src/run.ts idleWarming) from a throwaway agent directory, never ~/.pi/agent.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-zip-test-agent-"));
// ... and writes summaries on the test's session model: a PI_ZIP_SUMMARY_MODEL from the developer's shell names a model the test
// registries do not have, so every summary would take the no-model fallback (tests that need the override set it themselves).
delete process.env.PI_ZIP_SUMMARY_MODEL;
// ... and picks retrieval models from each test's own registry: a PI_ZIP_RETRIEVAL_MODEL from the shell would override them.
delete process.env.PI_ZIP_RETRIEVAL_MODEL;
