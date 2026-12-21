/**
 * Decisions (ADRs) as derived reads — ADR 0070 d2/d3.
 *
 * A decision is a graph entity; the markdown under `docs/adr/` is its
 * projection. This module owns the projection side: parse the ADR header,
 * report status, and expose the dependency edges a person needs in order to
 * see what is waiting on what.
 *
 * Exported on `trellis/operator` so the CLI, the migration, and any other
 * surface read ADRs the same way instead of each re-parsing markdown.
 *
 * Scope note: this reads and reports. It does not write, resolve, or amend.
 * Authority (who may change a decision) is ADR 0070 d1 and is not implemented
 * here; the visibility wedge deliberately comes first.
 *
 * @module trellis/operator
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';

/** The status a decision declares in its own header. */
export type DecisionStatus = 'proposed' | 'accepted' | 'superseded' | 'unknown';

export interface DecisionRef {
  /** Zero-padded number as it appears in the filename, e.g. `0070`. */
  number: string;
  /** Stable graph id: `decision:0070`. */
  id: string;
  title: string;
  status: DecisionStatus;
  date?: string;
  /** Repo-relative path, e.g. `docs/adr/0070-amendment-....md`. */
  relPath: string;
  /** ADR numbers this one declares as dependencies, in file order. */
  dependsOn: string[];
  /** ADR numbers this one supersedes. */
  supersedes: string[];
  /** ADR number that supersedes this one, when declared. */
  supersededBy?: string;
  /** ADR numbers whose decisions this one amends (via a `**Amends:**` line). */
  amends: string[];
}

// Three header forms appear in the repo, all must parse:
//   **Status:** Proposed        (colon inside bold, current convention)
//   **Status**: Proposed        (colon outside bold, older files)
//   Status: Proposed            (plain, frontmatter-less)
const HEADER_LINE =
  /^\s*(?:[-*]\s*)?\*\*([A-Za-z][A-Za-z /]*?):\*\*\s*(.*)$|^\s*(?:[-*]\s*)?\*\*([A-Za-z][A-Za-z /]*?)\*\*\s*:\s*(.*)$|^\s*(?:[-*]\s*)?([A-Za-z][A-Za-z /]*?):\s*(.*)$/;
const ADR_NUMBER = /\b(\d{3,4})\b/g;

/** Pull every 3-4 digit ADR number out of a header value. */
function numbersIn(value: string): string[] {
  const found: string[] = [];
  for (const m of value.matchAll(ADR_NUMBER)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

function normalizeStatus(raw: string | undefined): DecisionStatus {
  const v = (raw ?? '').toLowerCase();
  if (v.includes('superseded')) return 'superseded';
  if (v.includes('accepted')) return 'accepted';
  if (v.includes('proposed')) return 'proposed';
  return 'unknown';
}

/**
 * Parse one ADR's markdown. Tolerant on purpose: the repo has 69 files written
 * across several years, with frontmatter on some and bold header lines on
 * others. An unparseable field is absent, never a throw.
 */
export function parseDecisionMarkdown(text: string, relPath: string): DecisionRef | null {
  const file = relPath.split('/').pop() ?? '';
  const numMatch = /^(\d{3,4})-/.exec(file);
  if (!numMatch) return null;
  const number = numMatch[1];

  // Title: first `# ` heading, falling back to the filename slug.
  let title = file.replace(/^\d{3,4}-/, '').replace(/\.md$/i, '').replace(/-/g, ' ');
  const headingMatch = /^#\s+(.+)$/m.exec(text);
  if (headingMatch) {
    title = headingMatch[1].replace(/^ADR\s+\d{3,4}\s*:\s*/i, '').trim();
  }

  const headers: Record<string, string> = {};
  // Only scan the header block: everything before the first `## ` section.
  const headerBlock = text.split(/^##\s+/m)[0] ?? '';
  for (const line of headerBlock.split('\n')) {
    const m = HEADER_LINE.exec(line);
    if (!m) continue;
    // Alternation: bold-colon-inside in 1/2, bold-colon-outside in 3/4,
    // plain in 5/6.
    const key = (m[1] ?? m[3] ?? m[5] ?? '').trim().toLowerCase();
    const value = (m[2] ?? m[4] ?? m[6] ?? '').trim();
    if (value && !(key in headers)) headers[key] = value;
  }

  const dependsOn = numbersIn(headers['depends on'] ?? '').filter((n) => n !== number);
  const supersedes = numbersIn(headers['supersedes'] ?? '').filter((n) => n !== number);
  const amends = numbersIn(headers['amends'] ?? '').filter((n) => n !== number);
  const supersededByRaw = headers['superseded by'] ?? '';
  // The scaffold leaves a placeholder like "— (when status is Superseded...)".
  const supersededBy = numbersIn(supersededByRaw).find((n) => n !== number);

  return {
    number,
    id: `decision:${number}`,
    title,
    status: normalizeStatus(headers['status']),
    date: headers['date'],
    relPath,
    dependsOn,
    supersedes,
    amends,
    ...(supersededBy ? { supersededBy } : {}),
  };
}

export interface ReadDecisionsOptions {
  /** Directory holding ADR markdown. Default `<root>/docs/adr`. */
  dir?: string;
  /** Cap on files read, newest first. Default all. */
  limit?: number;
}

/**
 * Read every ADR in the repo. Newest number first, because that is the order
 * a person triaging decisions wants.
 */
export function readDecisions(
  rootPath: string,
  opts: ReadDecisionsOptions = {},
): DecisionRef[] {
  const dir = opts.dir ?? join(rootPath, 'docs', 'adr');
  if (!existsSync(dir)) return [];

  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^\d{3,4}-.*\.md$/i.test(f));
  } catch {
    return [];
  }

  const out: DecisionRef[] = [];
  for (const file of files) {
    const abs = join(dir, file);
    let text: string;
    try {
      text = readFileSync(abs, 'utf-8');
    } catch {
      continue;
    }
    const rel = `docs/adr/${file}`;
    const parsed = parseDecisionMarkdown(text, rel);
    if (parsed) out.push(parsed);
  }

  out.sort((a, b) => b.number.localeCompare(a.number));
  return opts.limit ? out.slice(0, opts.limit) : out;
}

export interface DecisionDependents {
  /** Decisions that declare this one as a dependency. */
  dependedOnBy: string[];
  /** Decisions this one supersedes. */
  supersedes: string[];
  /** The decision that supersedes this one, if any. */
  supersededBy?: string;
}

/** Reverse edges for one decision, so "what does this unblock" is answerable. */
export function decisionDependents(
  decisions: DecisionRef[],
  number: string,
): DecisionDependents {
  const target = decisions.find((d) => d.number === number);
  return {
    dependedOnBy: decisions.filter((d) => d.dependsOn.includes(number)).map((d) => d.number),
    supersedes: target?.supersedes ?? [],
    ...(target?.supersededBy ? { supersededBy: target.supersededBy } : {}),
  };
}

/**
 * Decisions still open that other decisions or issues are waiting on. This is
 * the read that makes ADR debt visible: a proposed decision with dependents is
 * a queue, not a document.
 */
export interface OpenDecision {
  decision: DecisionRef;
  dependedOnBy: string[];
}

export function openDecisionsWithDependents(decisions: DecisionRef[]): OpenDecision[] {
  return decisions
    .filter((d) => d.status === 'proposed')
    .map((d) => ({ decision: d, dependedOnBy: decisionDependents(decisions, d.number).dependedOnBy }))
    .sort((a, b) => {
      // Most-depended-on first: those are the ones unblocking the most work.
      const diff = b.dependedOnBy.length - a.dependedOnBy.length;
      if (diff !== 0) return diff;
      return b.decision.number.localeCompare(a.decision.number);
    });
}
