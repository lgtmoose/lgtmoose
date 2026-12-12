// Checks that every docs/*.md file opens with a plain-text lead paragraph of 140-160 characters
// (the text extracted for <meta name="description"> on lgtmoose.dev/docs).
//
//   node tools/docs/check-leads.mjs [docs-dir]

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const MIN_LEAD_CHARS = 140;
export const MAX_LEAD_CHARS = 160;

/** Strips inline Markdown syntax into normalized plain text, matching the docs renderer. */
export function stripMarkdownInline(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extracts the opening paragraph immediately after the page's H1 heading. */
export function extractLead(markdown) {
  const withoutFrontMatter = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = withoutFrontMatter.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed === "" || trimmed.startsWith("<!--") || /^#\s+/.test(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }

  const first = (lines[index] ?? "").trim();
  if (first === "" || /^#{1,6}\s/.test(first) || /^```|^~~~|^>|^\||^[-*+]\s|^\d+\.\s/.test(first)) {
    return "";
  }

  const paragraph = [];
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || /^#{1,6}\s|^```|^~~~|^>|^\||^[-*+]\s|^\d+\.\s/.test(trimmed)) {
      break;
    }
    paragraph.push(trimmed);
    index += 1;
  }

  return stripMarkdownInline(paragraph.join(" "));
}

/** Validates opening lead lengths across every Markdown page under `root`. */
export function checkLeads(root, options = {}) {
  const min = options.min ?? MIN_LEAD_CHARS;
  const max = options.max ?? MAX_LEAD_CHARS;
  const pages = readdirSync(root)
    .filter((name) => name.endsWith(".md"))
    .sort();
  const problems = [];

  for (const page of pages) {
    const lead = extractLead(readFileSync(join(root, page), "utf8"));
    if (lead.length < min || lead.length > max) {
      problems.push(`${page}: lead is ${lead.length} chars (expected ${min}-${max}): ${lead}`);
    }
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = resolve(process.argv[2] ?? "docs");
  const problems = checkLeads(root);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log(`Lead paragraphs in ${root} are ${MIN_LEAD_CHARS}-${MAX_LEAD_CHARS} chars.`);
}
