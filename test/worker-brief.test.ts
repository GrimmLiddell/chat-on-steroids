import { expect, it } from 'vitest';
import { workerBrief, workerOwnTask } from '../src/shared/worker-brief.js';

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

it('strips CRLF shared-context boundaries while preserving LF and CRLF inside authored text', () => {
  const authored = 'Line 1\r\nLine 2\nLine 3';
  const brief = `Shared context for every worker in this run:\r\nShared rules\r\n\r\nYour task:\r\n${authored}`;
  expect(workerOwnTask(brief)).toBe(authored);
});

it('preserves authored role-like headers verbatim', () => {
  const quoted = '[Role: reviewer — Inspect code]\n\nQuote this header verbatim';
  expect(workerOwnTask(quoted)).toBe(quoted);
  expect(workerOwnTask(workerBrief('Shared rules', quoted))).toBe(quoted);
});
