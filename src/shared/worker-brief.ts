import type { WorkerAssignmentSummary, WorkerRolePreset } from './session.js';

/**
 * A worker's brief: the run's shared context, when the prime gave one, before the worker's own
 * task. Both sides live here, so the format the worker receives and the task the app shows from
 * it cannot drift apart.
 */
const CONTEXT_HEADING = 'Shared context for every worker in this run:';
const TASK_HEADING = '\n\nYour task:\n';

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

export function workerBrief(context: string, task: string, preset: WorkerRolePreset = 'general'): string {
  const own = preset === 'general' ? task : WORKER_ROLE_BRIEF_PREFIX[preset] + ROLE_SEPARATOR + task;
  return context ? `${CONTEXT_PREFIX}${context}${TASK_HEADING}${own}` : own;
}

/** A wake carries a message, not a spawn brief, even when the author quotes the role instruction. */
export function workerAssignmentTask(assignment: Pick<WorkerAssignmentSummary, 'task' | 'workerPreset' | 'taskFromMessage'>): string {
  return assignment.taskFromMessage === true ? assignment.task : workerOwnTask(assignment.task, assignment.workerPreset);
}

/** A role-like instruction in authored text is not evidence that the app added it. */
export function workerOwnTask(brief: string, preset: WorkerRolePreset = 'general'): string {
  const prefixes: string[] = preset === 'general' ? [] : [WORKER_ROLE_BRIEF_PREFIX[preset]];
  if (preset === 'explorer') prefixes.push(LEGACY_EXPLORER_PREFIX);
  if (preset === 'test-runner') prefixes.push(LEGACY_TEST_RUNNER_PREFIX);
  let own = brief;
  if (brief.startsWith(CONTEXT_HEADING)) {
    const first = brief.indexOf(TASK_HEADING);
    if (first >= 0 && brief.indexOf(TASK_HEADING, first + TASK_HEADING.length) < 0) {
      own = brief.slice(first + TASK_HEADING.length).trim() || brief;
    } else if (first >= 0) {
      // A heading in the shared context or the task is ambiguous unless exactly
      // one heading introduces the matching generated role instruction.
      const matches = prefixes.flatMap(prefix => {
        const marker = `${TASK_HEADING}${prefix}`;
        const at = brief.indexOf(marker);
        if (at < 0) return [];
        const next = brief.indexOf(marker, at + marker.length);
        return next < 0 ? [at] : [at, next];
      });
      if (matches.length === 1) own = brief.slice(matches[0]! + TASK_HEADING.length).trim() || brief;
    }
  }
  for (const prefix of prefixes) {
    if (!own.startsWith(prefix)) continue;
    const rest = own.slice(prefix.length);
    if (/^(?:\r?\n){2}/.test(rest)) return rest.trim() || own;
  }
  return own;
}
