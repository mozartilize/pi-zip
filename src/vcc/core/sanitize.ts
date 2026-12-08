// Vendored from pi-vcc (https://github.com/sting8k/pi-vcc, MIT, Copyright (c) 2026 sting8k), src/core/sanitize.ts at fd079ae.
// Local changes: relative imports carry the .ts extension.
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

export const sanitize = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(ANSI_RE, "").replace(CTRL_RE, "");
