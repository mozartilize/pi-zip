// Vendored from pi-vcc (https://github.com/sting8k/pi-vcc, MIT, Copyright (c) 2026 sting8k), src/core/skill-collapse.ts at fd079ae.
// Local changes: relative imports carry the .ts extension.
/** Shared skill-tag collapse utilities */

/** Collapse <skill name="X" ...>...</skill> blocks in raw text */
export const SKILL_BLOCK_RE = /<skill\s+name="([^"]+)"[^>]*>[\s\S]*?(?:<\/skill>|$)/g;
export const collapseSkillText = (text: string): string =>
  text.replace(SKILL_BLOCK_RE, (_, name) => `[skill: ${name}]`);
