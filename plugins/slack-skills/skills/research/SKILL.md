---
name: research
description: Investigate a question across multiple sources, cross-check claims, and produce a Markdown report with cited source URLs.
---

# Research

Use this skill for open-ended research tasks, `!research` requests, or when the
user wants a sourced brief rather than a quick answer.

## Workflow

1. Restate the core question and list the sub-questions that decide it. If the
   scope is huge, say so and research the main axis first.
2. Delegate to the `researcher` subagent when the task is broad, or search
   directly with `WebSearch` and `WebFetch` when it is narrow. Prefer at least
   three independent sources and include both primary material (official
   documentation, filings, papers, release notes) and reputable secondary
   coverage. Read a source before citing it; do not cite a snippet you did not
   open.
3. Cross-check numbers, dates and names across sources. Mark disagreements
   explicitly and say which source is stronger. Separate established facts from
   inference. Note publication dates when freshness matters.
4. Write the report as Markdown at `reports/research-report.md` (for `!research`,
   use exactly that path). Structure it as: title, short executive summary,
   findings grouped by sub-question, uncertainties/limits, then a `## Sources`
   section with one numbered entry per source giving title, URL and what it
   supported.
5. In the chat reply, give a short summary (a few bullets) and point to the
   report file. Never present a claim as sourced if the URL does not actually
   support it.

## Useful tools

`beautifulsoup4` is installed if you need to extract clean text from fetched
HTML in a Python script. The `researcher` subagent has WebSearch, WebFetch and
workspace read tools, and no Slack access.
