import type { WorkerAssignmentSummary, WorkerRolePreset } from './session.js';

/**
 * A worker's brief: the run's shared context, when the prime gave one, before the worker's own
 * task. Both sides live here, so the format the worker receives and the task the app shows from
 * it cannot drift apart.
 */
const CONTEXT_HEADING = 'Shared context for every worker in this run:';
const TASK_HEADING = '\n\nYour task:\n';
const CONTEXT_HEADING_RE = /^Shared context for every worker in this run:\r?\n/;
const TASK_HEADING_RE = /(?:\r?\n){2}Your task:\r?\n/g;
const ROLE_SEPARATOR_RE = /^(?:\r?\n){2}/;

// The shared context has its own budget; it does not reduce any individual task.
export const MAX_CONTEXT_CHARS = 4000;
export const MAX_TASK_CHARS = 4000;
const CONTEXT_PREFIX = `${CONTEXT_HEADING}\n`;
const ROLE_SEPARATOR = '\n\n';

export const WORKER_ROLE_BRIEF_PREFIX = {
  explorer: '[Role: explorer — Inspect files, symbols, and architecture using read-only tools; do not edit files or run commands.]',
  reviewer: '[Role: reviewer — Inspect code, diffs, and tests critically for bugs or regressions; do not modify files or spawn workers.]',
  'test-runner': '[Role: test-runner — Run targeted checks and report pass/fail diagnostics; do not edit source files. Commands can write test or build artifacts.]'
} as const satisfies Record<Exclude<WorkerRolePreset, 'general'>, string>;

// Persisted briefs from before the command-role wording changed still need to display their task.
const LEGACY_TEST_RUNNER_PREFIX = '[Role: test-runner — Run targeted build, typecheck, and test commands and report pass/fail diagnostics without modifying files.]';

const LEGACY_EXPLORER_PREFIX = '[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]';

// Keep pre-preset archives readable even if the generated instructions get shorter.
const longestPrefix = Math.max(...Object.values(WORKER_ROLE_BRIEF_PREFIX).map(prefix => prefix.length),
  LEGACY_TEST_RUNNER_PREFIX.length, LEGACY_EXPLORER_PREFIX.length);
export const MAX_SAVED_WORKER_BRIEF = Math.max(8200,
  CONTEXT_PREFIX.length + MAX_CONTEXT_CHARS + TASK_HEADING.length + longestPrefix + ROLE_SEPARATOR.length + MAX_TASK_CHARS);

function roleBriefPrefixes(preset: unknown): string[] {
  if (typeof preset !== 'string' || !Object.hasOwn(WORKER_ROLE_BRIEF_PREFIX, preset)) return [];
  const key = preset as keyof typeof WORKER_ROLE_BRIEF_PREFIX;
  const prefixes: string[] = [WORKER_ROLE_BRIEF_PREFIX[key]];
  if (key === 'explorer') prefixes.push(LEGACY_EXPLORER_PREFIX);
  if (key === 'test-runner') prefixes.push(LEGACY_TEST_RUNNER_PREFIX);
  return prefixes;
}

function hasGeneratedRolePrefix(text: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => text.startsWith(prefix) && ROLE_SEPARATOR_RE.test(text.slice(prefix.length)));
}

export function workerBrief(context: string, task: string, preset: WorkerRolePreset = 'general'): string {
  const prefix = typeof preset === 'string' && Object.hasOwn(WORKER_ROLE_BRIEF_PREFIX, preset)
    ? WORKER_ROLE_BRIEF_PREFIX[preset as keyof typeof WORKER_ROLE_BRIEF_PREFIX]
    : undefined;
  const own = prefix ? prefix + ROLE_SEPARATOR + task : task;
  return context ? `${CONTEXT_PREFIX}${context}${TASK_HEADING}${own}` : own;
}

/** A wake carries a message, not a spawn brief, even when the author quotes the role instruction. */
export function workerAssignmentTask(assignment: Pick<WorkerAssignmentSummary, 'task' | 'workerPreset' | 'taskFromMessage'>): string {
  return assignment.taskFromMessage === true ? assignment.task : workerOwnTask(assignment.task, assignment.workerPreset);
}

/** A role-like instruction in authored text is not evidence that the app added it. */
export function workerOwnTask(brief: string, preset: WorkerRolePreset = 'general'): string {
  const prefixes = roleBriefPrefixes(preset);
  let own = brief;
  if (CONTEXT_HEADING_RE.test(brief)) {
    const headings = [...brief.matchAll(TASK_HEADING_RE)];
    const [only] = headings;
    if (headings.length === 1 && only) {
      own = brief.slice(only.index + only[0].length).trim() || brief;
    } else if (headings.length > 1) {
      // A heading in the shared context or the task is ambiguous unless exactly
      // one heading introduces a matching generated role instruction with its separator.
      const matches = headings.filter(match => hasGeneratedRolePrefix(brief.slice(match.index + match[0].length), prefixes));
      const [matched] = matches;
      if (matches.length === 1 && matched) own = brief.slice(matched.index + matched[0].length).trim() || brief;
    }
  }
  for (const prefix of prefixes) {
    if (!own.startsWith(prefix)) continue;
    const rest = own.slice(prefix.length);
    if (ROLE_SEPARATOR_RE.test(rest)) return rest.trim() || own;
  }
  return own;
}
