import { expect, it } from 'vitest';
import { WORKER_ROLE_BRIEF_PREFIX, workerAssignmentTask, workerBrief, workerOwnTask } from '../src/shared/worker-brief.js';

it('removes shared context only when the legacy boundary is unambiguous', () => {
  expect(workerOwnTask(workerBrief('Shared rules', 'Run tests'))).toBe('Run tests');
  expect(workerOwnTask('Run tests')).toBe('Run tests');
});

it.each([
  ['Shared rules', 'Review this prompt:\n\nYour task:\nExplain the result'],
  ['Prompt example:\n\nYour task:\nFollow the rules', 'Run tests']
])('preserves authored content when a heading occurs inside context or task', (context, task) => {
  const brief = workerBrief(context, task);
  expect(workerOwnTask(brief)).toBe(brief);
  expect(workerOwnTask(brief)).toContain(task);
});

it('strips shared context and generated role prefix for restricted presets even when the user task contains Your task:', () => {
  const taskWithHeading = 'Inspect this prompt:\n\nYour task:\nExplain the bug';
  const brief = workerBrief('Shared rules', `[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]\n\n${taskWithHeading}`);
  expect(workerOwnTask(brief, 'explorer')).toBe(taskWithHeading);
  expect(workerOwnTask(brief, 'general')).toBe(brief);
});

it('does not infer a role from authored text when a saved assignment has no role', () => {
  const task = `${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nQuote this header verbatim`;
  expect(workerOwnTask(task)).toBe(task);
  expect(workerOwnTask(task, 'explorer')).toBe(task);
});

it('removes a matching role header with CRLF separators', () => {
  const task = `${WORKER_ROLE_BRIEF_PREFIX.reviewer}\r\n\r\nInspect the changes`;
  expect(workerOwnTask(task, 'reviewer')).toBe('Inspect the changes');
});

it('recognizes the legacy test-runner instruction but keeps an authored copy in the task', () => {
  const legacy = '[Role: test-runner — Run targeted build, typecheck, and test commands and report pass/fail diagnostics without modifying files.]';
  const task = `${legacy}\n\nExplain this example`;
  expect(workerOwnTask(task, 'test-runner')).toBe('Explain this example');
  expect(workerOwnTask(workerBrief('', task, 'test-runner'), 'test-runner')).toBe(task);
});

it('strips CRLF context and role separators while preserving LF and CRLF inside authored text', () => {
  const authored = 'Line 1\r\nLine 2\nLine 3';
  const brief =
    `Shared context for every worker in this run:\r\nShared rules\r\n\r\nYour task:\r\n` +
    `${WORKER_ROLE_BRIEF_PREFIX.reviewer}\r\n\r\n${authored}`;
  expect(workerOwnTask(brief, 'reviewer')).toBe(authored);

  const legacyExplorer = '[Role: explorer — Inspect files, symbols, and architecture read-only; do not edit files or run mutating commands.]';
  const crlfLegacy =
    `Shared context for every worker in this run:\r\nShared rules\r\n\r\nYour task:\r\n` +
    `${legacyExplorer}\r\n\r\n${authored}\r\n\r\nYour task:\r\nSub-item`;
  expect(workerOwnTask(crlfLegacy, 'explorer')).toBe(`${authored}\r\n\r\nYour task:\r\nSub-item`);
});

it('ignores a quoted role prefix without a full separator but keeps genuinely ambiguous boundaries intact', () => {
  const inlineQuote = workerBrief(
    `Example\n\nYour task:\n${WORKER_ROLE_BRIEF_PREFIX.reviewer} is a prefix`,
    'Review',
    'reviewer'
  );
  expect(workerOwnTask(inlineQuote, 'reviewer')).toBe('Review');

  const singleNewlineQuote = workerBrief(
    `Example\n\nYour task:\n${WORKER_ROLE_BRIEF_PREFIX.reviewer}\nReview note`,
    'Review',
    'reviewer'
  );
  expect(workerOwnTask(singleNewlineQuote, 'reviewer')).toBe('Review');

  const fullSeparatorQuote = workerBrief(
    `Example\n\nYour task:\n${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nQuoted task`,
    'Review',
    'reviewer'
  );
  expect(workerOwnTask(fullSeparatorQuote, 'reviewer')).toBe(fullSeparatorQuote);
});

it('handles unknown runtime presets and inherited Object.prototype property names without throwing or losing text', () => {
  const samples = ['undefined\n\nReal task', 'function toString() { [native code] }\n\nReal task', 'Real task'];
  const badPresets = ['unknown-preset', 'toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'];
  for (const preset of badPresets) {
    for (const sample of samples) {
      expect(workerOwnTask(sample, preset as never)).toBe(sample);
      expect(workerBrief('', sample, preset as never)).toBe(sample);
    }
  }
});

it('keeps verbatim quotes and surrounding whitespace in wake messages via workerAssignmentTask', () => {
  const wakeText = `  ${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nQuote verbatim  `;
  expect(workerAssignmentTask({ task: wakeText, workerPreset: 'reviewer', taskFromMessage: true })).toBe(wakeText);
});
