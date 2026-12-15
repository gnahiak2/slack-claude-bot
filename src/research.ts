/**
 * Prompt and report helpers for `!research <question>`.
 *
 * Every research run gets its own report path. A fixed path would let a stale
 * file from an earlier run (or another thread) be uploaded when the model did
 * not write a report this time, which would look like a fresh report but be old
 * content. The run id makes the path unique per run and namespaced per thread.
 */

import { sanitizeFilename } from "./uploads.js";

export const RESEARCH_REPORT_DIR = "reports";

/**
 * A per-run report path, e.g. `reports/research-3f2b1c9a.md`.
 *
 * `runId` must be unique per run (a UUID). Only a conservative slice of it is
 * used so the path is a predictable, safe file name.
 */
export function researchReportPath(runId: string): string {
  const safe = sanitizeFilename(runId).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return `${RESEARCH_REPORT_DIR}/research-${safe || "run"}.md`;
}

/**
 * The research prompt: delegate to the researcher subagent, require multiple
 * independent sources with citations, write the report file and return only a
 * short summary in chat (the bot uploads the report separately).
 */
export function buildResearchPrompt(question: string, reportPath: string): string {
  return [
    `Research this question thoroughly: ${question}`,
    "",
    "Use the researcher subagent (delegate to it with the Agent tool) to gather information from multiple independent sources, and read primary sources with WebFetch before citing them. Cross-check facts and note disagreements and uncertainty.",
    `Write a Markdown report to \`${reportPath}\` in your workspace with: a title, a short executive summary, findings grouped by theme, limitations, and a final \`## Sources\` section numbering every source with its title, URL and what it supports.`,
    "Your chat reply must be a short summary (3-5 bullets at most) of the key findings, pointing to the report; do not paste the whole report into Slack. Never cite a URL you did not actually open.",
  ].join("\n");
}
