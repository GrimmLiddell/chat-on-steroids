/**
 * A worker's brief: the run's shared context, when the prime gave one, before the worker's own
 * task. Both sides live here, so the format the worker receives and the task the app shows from
 * it cannot drift apart.
 */
const CONTEXT_HEADING = 'Shared context for every worker in this run:';
const TASK_HEADING = '\n\nYour task:\n';
const CONTEXT_HEADING_RE = /^Shared context for every worker in this run:\r?\n/;
const TASK_HEADING_RE = /(?:\r?\n){2}Your task:\r?\n/g;

// The shared context has its own budget; it does not reduce any individual task.
export const MAX_CONTEXT_CHARS = 4000;
export const MAX_TASK_CHARS = 4000;

export function workerBrief(context: string, task: string): string {
  if (!context) return task;
  return `${CONTEXT_HEADING}\n${context}${TASK_HEADING}${task}`;
}

/** Inbox messages can themselves quote a complete brief, including both headings. */
export function workerAssignmentTask(assignment: { task: string; taskFromMessage?: boolean }): string {
  return assignment.taskFromMessage === true ? assignment.task : workerOwnTask(assignment.task);
}

/** The worker's own task from its brief: the shared context, the same for every worker, removed. */
export function workerOwnTask(brief: string): string {
  if (!CONTEXT_HEADING_RE.test(brief)) return brief;
  const headings = [...brief.matchAll(TASK_HEADING_RE)];
  // Legacy briefs are plain text, not an escaped wire format. A heading can occur in
  // either authored section: with more than one boundary, preserve rather than guess.
  const [only] = headings;
  if (headings.length !== 1 || !only) return brief;
  return brief.slice(only.index + only[0].length).trim() || brief;
}
