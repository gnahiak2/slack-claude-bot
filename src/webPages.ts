/**
 * The public web pages served by the OAuth callback server.
 *
 * Every page is a fixed string built once at start-up: nothing from a request,
 * the configuration, a workspace or a user is ever interpolated. There is no
 * script, no external font, image or request, and no `style` attribute. The
 * one inline stylesheet is allowed by the Content-Security-Policy through its
 * SHA-256 hash, computed here from the very constant that is served, so the two
 * cannot drift apart.
 */

import { createHash } from "node:crypto";

import type { SlackOAuthPaths } from "./slackPaths.js";

export const PROJECT_URL = "https://github.com/gnahiak2/slack-claude-bot";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escape, then turn `backtick` spans of our own literals into <code>. */
function inline(text: string): string {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

// ---------------------------------------------------------------------------
// Stylesheet
// ---------------------------------------------------------------------------

export const PAGE_STYLE = `
:root{
  color-scheme:light dark;
  --bg:#f5f2ea;--ink:#1d1c19;--muted:#585449;--rule:#d6d0c1;--wash:#ebe6d9;
  --accent:#0a6657;--on-accent:#f5f2ea;
  --serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Charter,Georgia,serif;
  --sans:-apple-system,"Segoe UI",Roboto,"Helvetica Neue","Noto Sans","Liberation Sans",Arial,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
@media (prefers-color-scheme:dark){
  :root{
    --bg:#15181a;--ink:#ecebe5;--muted:#aeada4;--rule:#33383a;--wash:#1e2326;
    --accent:#62d3ba;--on-accent:#10211d;
  }
}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{
  margin:0;min-height:100vh;min-height:100dvh;
  background:var(--bg);color:var(--ink);
  font:1.0625rem/1.6 var(--sans);
}
.page{
  min-height:inherit;display:grid;grid-template-rows:auto 1fr auto;
  width:100%;max-width:44rem;margin:0 auto;
  padding:0 max(1.25rem,env(safe-area-inset-right)) 0 max(1.25rem,env(safe-area-inset-left));
}
.top{
  display:flex;flex-wrap:wrap;justify-content:space-between;gap:.25rem 1rem;
  padding:1.25rem 0 .9rem;border-bottom:1px solid var(--rule);
  font:.8125rem/1.4 var(--mono);letter-spacing:.02em;
}
.brand{font-weight:700}
.tag{color:var(--muted)}
main{padding:clamp(2.5rem,9vw,5.5rem) 0 clamp(2.5rem,7vw,4rem)}
.mark{display:block;width:4rem;height:4rem;margin:0 0 1.5rem;color:var(--ink)}
.mark .ring{fill:none;stroke:currentColor;stroke-width:2}
.mark .glyph{fill:none;stroke:currentColor;stroke-width:2.75;stroke-linecap:round;stroke-linejoin:round}
.mark .dot{fill:currentColor}
.mark.ok{color:var(--accent)}
.mark.ok .ring{fill:var(--accent)}
.mark.ok .glyph{stroke:var(--on-accent)}
.kicker{
  margin:0 0 .75rem;font:700 .8125rem/1.4 var(--mono);
  letter-spacing:.14em;text-transform:uppercase;color:var(--muted);
}
.kicker.ok{color:var(--accent)}
h1{
  margin:0;font:700 clamp(2.1rem,8.5vw,3.5rem)/1.08 var(--serif);
  letter-spacing:-.015em;text-wrap:balance;
}
.lede{margin:1.25rem 0 0;max-width:34rem;font-size:1.1875rem;line-height:1.55}
.next{
  display:grid;grid-template-columns:auto 1fr;gap:.25rem 1.25rem;align-items:baseline;
  margin:2.5rem 0 0;padding:1.1rem 0 0;border-top:2px solid var(--ink);max-width:34rem;
}
.next dt{font:700 .8125rem/1.5 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.next dd{margin:0}
code{
  font:.92em var(--mono);padding:.1em .38em;background:var(--wash);
  border:1px solid var(--rule);border-radius:.3rem;white-space:nowrap;
}
a{color:var(--accent);text-underline-offset:.2em;text-decoration-thickness:.08em}
a:hover{text-decoration-thickness:.16em}
a:focus-visible{outline:3px solid var(--accent);outline-offset:3px;border-radius:2px}
.steps{list-style:none;margin:2.75rem 0 0;padding:0;counter-reset:step;max-width:36rem}
.steps li{
  counter-increment:step;display:grid;grid-template-columns:3rem 1fr;gap:0 .5rem;
  padding:1.1rem 0;border-top:1px solid var(--rule);
}
.steps li:last-child{border-bottom:1px solid var(--rule)}
.steps li::before{
  content:counter(step,decimal-leading-zero);
  font:700 1.5rem/1.3 var(--serif);color:var(--accent);
}
.steps strong{display:block;font-weight:700}
.steps span{color:var(--muted)}
.facts{margin:2.5rem 0 0;max-width:36rem}
.facts h2{margin:0 0 .5rem;font:700 .8125rem/1.5 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.facts ul{margin:0;padding:0 0 0 1.1rem}
.facts li{margin:.35rem 0}
.facts li::marker{color:var(--accent)}
.cta{margin:2.25rem 0 0;font-weight:600}
.foot{
  padding:1.1rem 0 1.5rem;border-top:1px solid var(--rule);
  color:var(--muted);font-size:.875rem;line-height:1.5;
}
.foot p{margin:0;max-width:34rem}
@media (prefers-reduced-motion:no-preference){
  main{animation:rise .5s cubic-bezier(.2,.7,.2,1) both}
  @keyframes rise{from{opacity:0;transform:translateY(.6rem)}to{opacity:1;transform:none}}
}
@media (prefers-contrast:more){
  :root{--muted:var(--ink)}
}
`.trim();

/** CSP source for exactly the served stylesheet. */
export const STYLE_HASH = `'sha256-${createHash("sha256").update(PAGE_STYLE, "utf8").digest("base64")}'`;

/** The whole policy: everything denied, except this one stylesheet. */
export const CONTENT_SECURITY_POLICY =
  `default-src 'none'; style-src ${STYLE_HASH}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function layout(args: { title: string; main: string }): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="robots" content="noindex">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(args.title)}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    "</head>",
    "<body>",
    '<div class="page">',
    '<header class="top"><span class="brand">slack-claude-bot</span><span class="tag">independent, unofficial project</span></header>',
    `<main id="main">${args.main}</main>`,
    '<footer class="foot"><p>An independent, unofficial project. Not affiliated with, endorsed by or sponsored by Anthropic or Slack.</p></footer>',
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// State pages
// ---------------------------------------------------------------------------

export type PageKind = "ok" | "denied" | "failed" | "mismatch" | "missing" | "busy" | "method";

const MARKS: Record<PageKind, string> = {
  ok: '<path class="glyph" d="M15 25.5l7 7 12-15"/>',
  denied: '<path class="glyph" d="M15 33L33 15"/>',
  failed: '<path class="glyph" d="M16.5 16.5l15 15M31.5 16.5l-15 15"/>',
  mismatch: '<path class="glyph" d="M15.5 19.5h17M15.5 28.5h17M29 14l-10 20"/>',
  missing:
    '<path class="glyph" d="M18.5 19c0-3.2 2.4-5.2 5.5-5.2s5.5 2 5.5 5c0 4.2-5.5 4.4-5.5 8.7"/><circle class="dot" cx="24" cy="33.5" r="1.9"/>',
  busy: '<path class="glyph" d="M24 14v10.5l6.5 4"/>',
  method: '<path class="glyph" d="M14.5 24h17M25 17l7 7-7 7"/>',
};

export interface ResultPageArgs {
  title: string;
  heading: string;
  body: string;
  /** What to do next; `backticks` become code. */
  next?: string;
  /** Short label above the heading. */
  kicker?: string;
  kind?: PageKind;
}

/**
 * One state page. Nothing from the request is reflected: every page is a fixed
 * string, so these parameters are only ever the callers' own literals.
 */
export function resultPage(args: ResultPageArgs): string {
  const kind = args.kind;
  const mark =
    kind === undefined
      ? ""
      : `<svg class="mark ${kind === "ok" ? "ok" : "no"}" viewBox="0 0 48 48" aria-hidden="true" focusable="false"><circle class="ring" cx="24" cy="24" r="22"/>${MARKS[kind]}</svg>`;
  const kicker =
    args.kicker === undefined
      ? ""
      : `<p class="kicker${kind === "ok" ? " ok" : ""}">${escapeHtml(args.kicker)}</p>`;
  const next =
    args.next === undefined
      ? ""
      : `<dl class="next"><dt>Next</dt><dd>${inline(args.next)}</dd></dl>`;
  return layout({
    title: args.title,
    main: `${mark}${kicker}<h1>${escapeHtml(args.heading)}</h1><p class="lede">${inline(args.body)}</p>${next}`,
  });
}

export const PAGE_OK = resultPage({
  kind: "ok",
  kicker: "All set",
  title: "Slack connected",
  heading: "Slack connected",
  body: "Only you can see or use this connection.",
  next: "Close this tab and go back to Slack.",
});
export const PAGE_DENIED = resultPage({
  kind: "denied",
  kicker: "Cancelled",
  title: "Connection cancelled",
  heading: "Connection cancelled",
  body: "Slack access was not granted, so nothing was connected.",
  next: "Start again from Slack whenever you like by sending the bot `!slack connect`.",
});
export const PAGE_FAILED = resultPage({
  kind: "failed",
  kicker: "Link problem",
  title: "Connection failed",
  heading: "Connection failed",
  body: "This connection link did not work. The link is single use and expires after ten minutes.",
  next: "Go back to Slack and send the bot `!slack connect` for a fresh link.",
});
export const PAGE_MISMATCH = resultPage({
  kind: "mismatch",
  kicker: "Wrong account",
  title: "Connection rejected",
  heading: "Connection rejected",
  body: "That Slack account does not match the person who started this connection, so nothing was connected.",
  next: "Start again from Slack, signed in as the person who asked for the link.",
});
export const PAGE_NOT_FOUND = resultPage({
  kind: "missing",
  kicker: "Error 404",
  title: "Not found",
  heading: "Not found",
  body: "This page does not exist.",
  next: "Check the address, or start again from Slack.",
});
export const PAGE_BUSY = resultPage({
  kind: "busy",
  kicker: "Slow down",
  title: "Too many requests",
  heading: "Too many requests",
  body: "There were too many attempts in a short time.",
  next: "Wait a minute, then start again from Slack with `!slack connect`.",
});
export const PAGE_METHOD = resultPage({
  kind: "method",
  kicker: "Error 405",
  title: "Method not allowed",
  heading: "Method not allowed",
  body: "This page only answers GET requests.",
  next: "Open this address as a normal link in your browser.",
});

// ---------------------------------------------------------------------------
// Landing page
// ---------------------------------------------------------------------------

export const PAGE_LANDING = layout({
  title: "slack-claude-bot",
  main: [
    '<p class="kicker">A Slack bot</p>',
    "<h1>Claude in Slack, on your own account.</h1>",
    '<p class="lede">slack-claude-bot lets people in a Slack workspace talk to Claude in threads and DMs. Every person uses their own Claude credential: there is no shared account or shared billing.</p>',
    '<ol class="steps">',
    `<li><div><strong>Add your Claude credential</strong><span>In Slack, run ${inline("`/claude-login`")} and paste your own token or API key.</span></div></li>`,
    `<li><div><strong>Say hello to the bot</strong><span>Send it a direct message, or mention it in a channel.</span></div></li>`,
    `<li><div><strong>Optional: connect your Slack account</strong><span>DM the bot ${inline("`!slack connect`")} for a private, single-use link that expires after ten minutes. Only you can use that connection.</span></div></li>`,
    "</ol>",
    `<p class="cta">Source and setup notes: <a href="${PROJECT_URL}" rel="noreferrer noopener">github.com/gnahiak2/slack-claude-bot</a></p>`,
  ].join(""),
});

/**
 * The public prefix root, in every form the proxy may deliver it: `/<prefix>`,
 * `/<prefix>/` and the prefix-stripped `/`. Without a prefix only `/`. Never
 * includes a callback or health path, so it cannot shadow them.
 */
export function landingPaths(paths: SlackOAuthPaths): readonly string[] {
  const candidates = paths.prefix === null ? ["/"] : [`/${paths.prefix}`, `/${paths.prefix}/`, "/"];
  const taken = new Set([...paths.acceptedCallbackPaths, ...paths.healthPaths]);
  return candidates.filter((path) => !taken.has(path));
}
