// Vendored from pi-vcc (https://github.com/sting8k/pi-vcc, MIT, Copyright (c) 2026 sting8k), src/sections.ts at fd079ae.
// Local changes: relative imports carry the .ts extension.
export interface SectionData {
  filesAndChanges: string[];
  commits: string[];
  userMessages: string[];
  /** Populated only when settings.trackCommands is non-empty -- see
   * core/settings.ts. Empty array otherwise, same as any other section
   * with nothing to report. */
  trackedCommands: string[];
  briefTranscript: string;
}
