import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolResult } from '../src/main/mcp/kernel.js';

const ran = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false })
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: async () => undefined }
}));

vi.mock('../src/main/session/recorder.js', async (original) => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  // Keep production 15 s / 30 s windows in this file; awaitFreshCallOrigin is mocked and never sleeps.
  evidenceWindow: (milliseconds: number) => milliseconds,
  awaitFreshCallOrigin: vi.fn(async () => null),
  freshCallOrigin: (_tool: string, _at: number, request: string | null) =>
    request?.startsWith('req-') ? request.slice(4) : null,
  recordToolCall: async () => null
}));

vi.mock('../src/main/session/store.js', async (original) => ({
  ...await original<typeof import('../src/main/session/store.js')>(),
  conversationAttachment: async () => 'current'
}));

vi.mock('../src/main/session/input.js', () => ({
  offerToolInput: async () => ({ messages: [], reminder: '' }),
  acknowledgeToolInput: async () => undefined,
  TOOL_INPUT_HEADER: '\n--- New instructions from the user ---\n'
}));

const recorder = await import('../src/main/session/recorder.js');
const logger = await import('../src/main/logger.js');
const { originTitle } = await import('../src/shared/session.js');
const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { spawnAgentWorkers } = await import('../src/main/agent-admission.js');
const {
  archiveWorkerAssignments,
  bindConversation,
  finishAgent,
  hasDormantWorkerLeases,
  hasRestrictedPresetWorkers,
  onSpawnRequest,
  onSwarmPersistNow,
  pendingWorkerRevivals,
  releaseQuiescentRun,
  requestWorkerBootstraps,
  resetAgentsForTests,
  restoreSwarm,
  snapshotSwarm,
  spawn,
  stageMessages,
  workerPresetForConversation
} = await import('../src/main/agents.js');
const { createRegistrar, ok, reviewerRefusal } = await import('../src/main/mcp/kernel.js');
const textOf = (result: ToolResult | null | undefined): string =>
  (result?.content[0] as { text?: string } | undefined)?.text ?? '';
const { runInCallContext } = await import('../src/main/mcp/call-context.js');
const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');
const { removeTempDir } = await import('./helpers.js');

let tmpDir = '';

beforeEach(async () => {
  vi.mocked(recorder.awaitFreshCallOrigin).mockReset();
  ran.calls.length = 0;
  resetAgentsForTests();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-agent-roles-'));
  initConfigPath(tmpDir);
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false } });
});

afterEach(async () => {
  resetAgentsForTests();
  if (tmpDir) await removeTempDir(tmpDir);
  tmpDir = '';
});

function buildKernelCaller() {
  const calls = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
  const server = {
    registerTool: (name: string, _schema: unknown, callback: (args: object) => Promise<never>) => {
      calls.set(name, callback);
    }
  };
  const caps = { ...defaultConfig().capabilities, edit: true, create: true, command: true };
  const registrar = createRegistrar(server as never, { roots: [], caps, readOnly: false }, 'core');
  const tool = (name: string, readOnly: boolean) =>
    registrar.register(
      name,
      {
        description: name,
        inputSchema: z.object({ action: z.string().optional(), cmd: z.string().optional() }),
        ...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {})
      },
      async () => {
        ran.calls.push(name);
        return ok(`${name} ran`);
      }
    );
  tool('read', true);
  tool('apply_patch', false);
  tool('exec_command', false);
  tool('write_stdin', false);
  tool('agents', false);
  return (name: string, chat: string | null, args: object = {}, providerKey?: string) =>
    withInboundRequestId(chat ? `req-${chat}` : `unknown-${name}`, () => calls.get(name)!(args), undefined, undefined, false, providerKey);
}

async function coreAgents(allowUnattributedCalls: boolean) {
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, multiAgent: { ...cfg.multiAgent, enabled: true, autoWorktrees: false, allowUnattributedCalls } });
  onSwarmPersistNow(async () => undefined);
  type Handler = (args: object) => Promise<ToolResult>;
  let agents!: Handler;
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      if (name === 'agents') agents = handler;
    }
  };
  registerCoreTools(createRegistrar(server as never, { roots: [], caps: cfg.capabilities, readOnly: false, agentTools: true }, 'core'));
  return (requestId: string, args: object, providerKey?: string) =>
    withInboundRequestId(requestId, () => agents(args), undefined, undefined, false, providerKey);
}

async function withWorkerStore(run: (store: typeof import('../src/main/session/store.js')) => Promise<void>) {
  const store = await import('../src/main/session/store.js');
  const durable = await import('../src/main/durable.js');
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  store.initSessionStore(tmpDir);
  durable.initDurableStore(tmpDir);
  resetWorkspaces();
  try {
    await run(store);
  } finally {
    await store.flushSessions();
    store.resetSessionStoreForTests();
    store.unsetSessionRootForTests();
    durable.resetDurableForTests();
    resetWorkspaces();
  }
}

function registerRealCoreHandlers(
  roots: Array<{ name: string; path: string }>,
  caps = { ...defaultConfig().capabilities, read: true, edit: true, create: true, command: true },
  agentTools = false
) {
  const handlers = new Map<string, (args: object) => Promise<ToolResult>>();
  const server = { registerTool: (name: string, _cfg: unknown, cb: (args: object) => Promise<never>) => { handlers.set(name, cb); } };
  registerCoreTools(createRegistrar(server as never, { roots, caps, readOnly: false, sessionTools: false, agentTools }, 'core'));
  return handlers;
}

it.each([
  ['general', true], ['explorer', true], ['general', false], ['explorer', false]
] as const)('scopes Core status by provider (role=%s, allowUnattributed=%s)', async (role, allowUnattributed) => {
  const call = await coreAgents(allowUnattributed);
  const owner = 'a'.repeat(64);
  const run = spawn({ caller: { conversationId: null, sessionId: null, providerSessionKey: owner }, workers: [{ role, task: 'Inspect' }] });
  expect(bindConversation(run.created[0]!.id, 'worker', run.runId)).toBe(true);
  const status = { action: 'status' };
  const wait = vi.mocked(recorder.awaitFreshCallOrigin);
  expect((await call('owner', status, owner)).structuredContent).toMatchObject({ run_id: run.runId, self: 'prime' });
  expect(wait).not.toHaveBeenCalled();
  expect((await call('independent', status, 'b'.repeat(64))).structuredContent).toMatchObject({
    action: 'status', run_id: null, self: null, agents: [], identity_mode: 'provider-session'
  });
  expect(wait).toHaveBeenCalledTimes(1);
  wait.mockClear();
  const anonymous = await call('anonymous', status);
  expect(anonymous.isError).toBe(true);
  expect(anonymous.content[0]).toMatchObject({ text: expect.stringContaining(allowUnattributed ? 'AGENTS_NO_CHAT' : 'WORKER_IDENTITY_LOST') });
  expect(wait).toHaveBeenCalledTimes(allowUnattributed ? 0 : 1);
});

it('does not extend provider ownership of agents to unrelated tools', async () => {
  const key = 'a'.repeat(64);
  spawn({ caller: { conversationId: null, sessionId: null, providerSessionKey: key }, workers: [{ role: 'explorer', task: 'Inspect' }] });
  expect((await buildKernelCaller()('exec_command', null, { cmd: 'pwd' }, key)).isError).toBe(true);
  expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(1);
  expect(ran.calls).toEqual([]);
});

for (const role of ['general', 'explorer'] as const) {
  it.each([1_000, 18_000, null])(`keeps one Core spawn window (role=${role}, evidence=%s ms)`, async arrival => {
    const call = await coreAgents(false);
    const run = spawn({ caller: { conversationId: 'prime-a', sessionId: null }, workers: [{ role, task: 'Inspect' }] });
    expect(bindConversation(run.created[0]!.id, 'worker-a', run.runId)).toBe(true);
    const wait = vi.mocked(recorder.awaitFreshCallOrigin);
    wait.mockImplementation(async (_tool, _start, budget) => arrival !== null && budget >= arrival ? 'prime-b' : null);
    const result = await call('independent-spawn', { action: 'spawn', workers: [{ task: 'Review' }] });
    expect(wait).toHaveBeenCalledTimes(1);
    const budget = wait.mock.calls[0]![2];
    expect(budget).toBeGreaterThanOrEqual(18_000);
    expect(budget).toBeLessThanOrEqual(30_000);
    if (arrival === null) {
      expect(result.isError).toBe(true);
      expect(snapshotSwarm()?.activeRuns).toHaveLength(1);
    } else {
      expect(result.structuredContent).toMatchObject({ action: 'spawn', self: 'prime', became_prime: true });
      expect(result.structuredContent?.run_id).not.toBe(run.runId);
    }
  });
}

it('distinguishes a dormant lease from a preset slot across wake, rollback and independent activity', async () => {
  const prime = { conversationId: 'prime', sessionId: null };
  const run = spawn({ caller: prime, workers: [{ role: 'explorer', task: 'Inspect' }] });
  const id = run.created[0]!.id;
  expect(bindConversation(id, 'worker', run.runId)).toBe(true);
  finishAgent({ conversationId: 'worker', sessionId: null }, 'done');
  const call = buildKernelCaller();
  expect((await call('apply_patch', null)).isError).not.toBe(true);
  expect(workerPresetForConversation('worker')).toBe('explorer');
  expect(recorder.awaitFreshCallOrigin).not.toHaveBeenCalled();

  // A dormant lease has its own page wait, independent of the preset slot.
  expect(releaseQuiescentRun()).toBe(true);
  expect(hasDormantWorkerLeases()).toBe(true);
  expect(hasRestrictedPresetWorkers()).toBe(false);
  const wake = stageMessages(prime, [{ to: id, text: 'Inspect again' }]);
  try {
    expect(wake.waking).toEqual([id]);
    expect(hasRestrictedPresetWorkers()).toBe(true);
    expect((await call('apply_patch', null)).isError).toBe(true);
    expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(1);
  } finally {
    wake.rollback();
  }
  expect(hasRestrictedPresetWorkers()).toBe(false);
  expect(hasDormantWorkerLeases()).toBe(true);
  vi.mocked(recorder.awaitFreshCallOrigin).mockClear();
  expect((await call('apply_patch', null)).isError).not.toBe(true);
  expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(1);
  // A tool call from the worker is itself a sign of life and resumes its slot.
  expect((await call('apply_patch', 'worker')).isError).toBe(true);
  expect(hasRestrictedPresetWorkers()).toBe(true);
});

it('enforces connector-scoped plugin roles across reads, writes, re-declarations, and nested exec without double waiting', async () => {
  const { pluginManager } = await import('../src/main/plugins/manager.js');
  const { registerPluginTools } = await import('../src/main/mcp/tools-plugins.js');
  const run = spawn({
    caller: { conversationId: 'prime', sessionId: null },
    workers: [
      { role: 'explorer', task: 'Inspect' },
      { role: 'test-runner', task: 'Run tests' }
    ]
  });
  expect(bindConversation(run.created[0]!.id, 'worker', run.runId)).toBe(true);
  expect(bindConversation(run.created[1]!.id, 'runner', run.runId)).toBe(true);
  let inspectReadOnly = true;
  const tools = vi.spyOn(pluginManager, 'tools').mockImplementation(() => [
    { name: 'inspect', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: inspectReadOnly } },
    { name: 'change', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: false } },
    { name: 'exec_command', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: false } },
    { name: 'agents', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: false } }
  ]);
  const invoke = vi.spyOn(pluginManager, 'call').mockResolvedValue({ content: [] });
  try {
    type Handler = (request: { params: { name: string; arguments?: object } }, context: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
    let handler!: Handler;
    registerPluginTools({ server: {
      setRequestHandler(method: string, callback: Handler) { if (method === 'tools/call') handler = callback; },
      projectCallToolResult: (result: unknown) => result
    } } as never);
    const call = (name: string, id: string, args: object = {}) =>
      withInboundRequestId(id, () => handler({ params: { name, arguments: args } }, {}));
    expect((await call('inspect', 'read')).isError).not.toBe(true);
    expect(recorder.awaitFreshCallOrigin).not.toHaveBeenCalled();
    vi.mocked(recorder.awaitFreshCallOrigin).mockResolvedValueOnce('prime').mockResolvedValueOnce('worker');
    expect((await call('change', 'owner')).isError).not.toBe(true);
    expect((await call('change', 'restricted')).isError).toBe(true);
    expect((await call('change', 'unknown')).isError).toBe(true);
    expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(['inspect', 'change']);

    // Core-only names (exec_command, agents action=status) are NOT exempt on the Plugins surface.
    const pluginExecCmd = await call('exec_command', 'req-runner', { cmd: 'pwd' });
    expect(pluginExecCmd.isError).toBe(true);
    expect(pluginExecCmd.content[0]?.text).toContain('TOOL_DISABLED: exec_command');
    const pluginAgents = await call('agents', 'req-worker', { action: 'status' });
    expect(pluginAgents.isError).toBe(true);
    expect(pluginAgents.content[0]?.text).toContain('TOOL_DISABLED: agents');

    // Live catalog re-declaration: flipping inspect to non-read-only starts waiting and refuses explorer.
    inspectReadOnly = false;
    vi.mocked(recorder.awaitFreshCallOrigin).mockClear().mockResolvedValueOnce('worker');
    expect((await call('inspect', 'redeclared')).isError).toBe(true);
    expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(1);

    // Plugins Code Mode exec: outer call waits once for page proof; nested write does not wait again.
    vi.mocked(recorder.awaitFreshCallOrigin).mockClear().mockResolvedValueOnce('prime');
    invoke.mockClear();
    const nested = await call('exec', 'plugin-code-mode', { code: 'const r = await tools.change({}); text(String(r.isError ?? false));' });
    expect(nested.isError).not.toBe(true);
    expect(recorder.awaitFreshCallOrigin).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(['change']);
  } finally {
    invoke.mockRestore();
    tools.mockRestore();
  }
});

it('spawns workers with pure authored tasks, role metadata, default labels, truthful bootstrap/revival wording, and kernel guards', async () => {
  const { workerBriefForTests } = await import('../src/main/bridge.js');
  const prime = { conversationId: 'chat-prime', sessionId: null };
  const result = spawn({
    caller: prime,
    context: 'Repo conventions.',
    workers: [
      { task: 'Inspect codebase', role: 'explorer' },
      { task: 'Review diff', role: 'reviewer' },
      { task: 'Run vitest', role: 'test-runner' },
      { label: 'Builder', task: 'Implement feature', role: 'general' }
    ]
  });

  expect(result.created).toHaveLength(4);
  const [explorer, reviewer, runner, general] = result.created;
  expect(explorer!.label).toBe('Explorer');
  expect(explorer!.workerPreset).toBe('explorer');
  expect(explorer!.task).toBe('Shared context for every worker in this run:\nRepo conventions.\n\nYour task:\nInspect codebase');

  expect(reviewer!.label).toBe('Reviewer');
  expect(reviewer!.workerPreset).toBe('reviewer');
  expect(reviewer!.task).not.toContain('[Role:');

  expect(runner!.label).toBe('Tests');
  expect(runner!.workerPreset).toBe('test-runner');
  expect(runner!.task).not.toContain('[Role:');

  expect(general!.label).toBe('Builder');
  expect(general!.workerPreset).toBeUndefined();

  // Bootstrap text carries role guidance without contradicting kernel restrictions.
  for (const preset of ['explorer', 'reviewer', 'test-runner'] as const) {
    const boot = workerBriefForTests('worker-1', 'Do task', preset);
    expect(boot).toContain('Do task');
    expect(boot).toContain(`${preset} worker`);
    expect(boot).toContain('action=finish once at the end');
    expect(boot).not.toContain('action=message to="prime"');
    expect(boot).not.toContain('read-only audit becoming an edit task');
  }
  const generalBoot = workerBriefForTests('worker-4', 'Implement feature');
  expect(generalBoot).toContain('action=message to="prime" as you go');
  expect(generalBoot).toContain('read-only audit becoming an edit task');

  expect(bindConversation(explorer!.id, 'chat-explorer', result.runId)).toBe(true);
  expect(bindConversation(reviewer!.id, 'chat-reviewer-preset', result.runId)).toBe(true);
  expect(bindConversation(runner!.id, 'chat-runner', result.runId)).toBe(true);
  expect(bindConversation(general!.id, 'chat-general', result.runId)).toBe(true);

  expect(workerPresetForConversation('chat-explorer')).toBe('explorer');
  expect(workerPresetForConversation('chat-reviewer-preset')).toBe('reviewer');
  expect(workerPresetForConversation('chat-runner')).toBe('test-runner');
  expect(workerPresetForConversation('chat-general')).toBeNull();

  const call = buildKernelCaller();
  // explorer: read + agents status allowed; commands, edits, message, spawn refused
  expect((await call('read', 'chat-explorer')).isError).toBeFalsy();
  expect((await call('agents', 'chat-explorer', { action: 'status' })).isError).toBeFalsy();
  const explorerExec = await call('exec_command', 'chat-explorer', { cmd: 'ls' });
  expect(explorerExec.isError).toBe(true);
  expect(explorerExec.content[0]!.text).toContain('TOOL_DISABLED: exec_command is not available to an explorer worker');
  expect((await call('apply_patch', 'chat-explorer')).isError).toBe(true);
  expect((await call('agents', 'chat-explorer', { action: 'message' })).isError).toBe(true);

  // reviewer: read allowed; commands, write_stdin, spawn refused
  expect((await call('read', 'chat-reviewer-preset')).isError).toBeFalsy();
  expect((await call('exec_command', 'chat-reviewer-preset', { cmd: 'git diff' })).isError).toBe(true);
  expect((await call('write_stdin', 'chat-reviewer-preset', { session_id: 1 })).isError).toBe(true);
  expect((await call('agents', 'chat-reviewer-preset', { action: 'spawn' })).isError).toBe(true);

  // test-runner: commands allowed; direct file edits refused
  expect((await call('exec_command', 'chat-runner', { cmd: 'npm test' })).isError).toBeFalsy();
  const runnerPatch = await call('apply_patch', 'chat-runner');
  expect(runnerPatch.isError).toBe(true);
  expect(runnerPatch.content[0]!.text).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');

  // general: unrestricted
  expect((await call('apply_patch', 'chat-general')).isError).toBeFalsy();

  // Revival text also matches allowed actions for each preset vs general.
  finishAgent({ conversationId: 'chat-explorer', sessionId: null }, 'done');
  finishAgent({ conversationId: 'chat-general', sessionId: null }, 'done');
  stageMessages(prime, [
    { to: explorer!.id, text: 'Check one more file' },
    { to: general!.id, text: 'Apply the fix' }
  ]).commit();
  const revivals = pendingWorkerRevivals();
  const explorerRevival = revivals.find(r => r.id === explorer!.id)!;
  const generalRevival = revivals.find(r => r.id === general!.id)!;
  expect(explorerRevival.text).toContain('keeps the explorer preset');
  expect(explorerRevival.text).toContain('action=finish when this piece is done');
  expect(explorerRevival.text).not.toContain('action=message to="prime"');
  expect(generalRevival.text).toContain('action=message to="prime" as you go');
});

it.each([
  { saved: undefined, command: true, edit: true },
  { saved: 'general', command: true, edit: true },
  { saved: 'reviewer', command: false, edit: false },
  { saved: 'explorer', command: false, edit: false },
  { saved: 'test-runner', command: true, edit: false },
  { saved: 'unknown-preset', command: false, edit: false },
  { saved: null, command: false, edit: false }
])('restores worker permissions twice for saved role $saved', async ({ saved, command, edit }) => {
  const chat = 'restored-worker';
  const run = spawn({ caller: { conversationId: 'prime' }, workers: [{ task: 'Check this file' }] });
  expect(bindConversation(run.created[0]!.id, chat, run.runId)).toBe(true);
  let snapshot = snapshotSwarm();
  const worker = snapshot!.activeRuns!.flatMap(family => family.agents).find(entry => entry.info.conversationId === chat)!;
  if (saved === undefined) delete worker.info.workerPreset;
  else Object.assign(worker.info, { workerPreset: saved });
  const call = buildKernelCaller();
  for (let restore = 0; restore < 2; restore++) {
    resetAgentsForTests();
    restoreSwarm(snapshot);
    if (saved === null || saved === 'unknown-preset') {
      expect(workerPresetForConversation(chat)).toBe('explorer');
      expect(logger.getLog().some(row => row.message.includes('restored as read-only explorer'))).toBe(true);
    }
    ran.calls.length = 0;
    expect((await call('read', chat)).isError).toBeFalsy();
    expect(Boolean((await call('exec_command', chat, { cmd: 'echo ok' })).isError)).toBe(!command);
    expect(Boolean((await call('apply_patch', chat)).isError)).toBe(!edit);
    expect(ran.calls).toEqual(['read', ...(command ? ['exec_command'] : []), ...(edit ? ['apply_patch'] : [])]);
    snapshot = snapshotSwarm();
  }
});

it('skips autoWorktrees for explorer/reviewer only when autoWorktrees is enabled, and handles mixed batches', async () => {
  const { resetWorkerWorktreeRegistryForTests } = await import('../src/main/worktrees/index.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');

  await withWorkerStore(async () => {
    onSwarmPersistNow(async () => undefined);
    resetWorkerWorktreeRegistryForTests();
    const repo = path.join(tmpDir, 'repo');
    await fs.mkdir(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    await fs.writeFile(path.join(repo, 'README.md'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const validatedRoot = await validateNewRoot(tmpDir, []);
    const cfg = defaultConfig();
    try {
      // With autoWorktrees disabled, read-only presets must not emit spurious worktree notes.
      await saveConfig({
        ...cfg,
        roots: [{ name: 'work', path: validatedRoot }],
        multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false }
      });
      const disabledSpawn = await spawnAgentWorkers(
        { caller: { conversationId: 'prime-no-wt', sessionId: null }, workers: [{ task: 'Inspect', role: 'explorer' }] },
        async () => ({ virtual: '/work/repo', real: repo }),
        () => true
      );
      expect(disabledSpawn.isolationNotes).toEqual([]);
      expect(disabledSpawn.created[0]!.managedWorktree).not.toBe(true);

      // With autoWorktrees enabled, read-only batch skips worktrees with an explicit note.
      resetAgentsForTests();
      onSwarmPersistNow(async () => undefined);
      await saveConfig({
        ...cfg,
        roots: [{ name: 'work', path: validatedRoot }],
        multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: true }
      });
      const roSpawn = await spawnAgentWorkers(
        {
          caller: { conversationId: 'prime-ro', sessionId: null },
          workers: [
            { task: 'Map files', role: 'explorer' },
            { task: 'Review code', role: 'reviewer' }
          ]
        },
        async () => ({ virtual: '/work/repo', real: repo }),
        () => true
      );
      expect(roSpawn.isolationNotes.join(' ')).toContain('without isolated Git worktrees');
      expect(roSpawn.created.every((info) => info.managedWorktree !== true)).toBe(true);

      // Mixed batch: only general gets a worktree; explorer stays on the prime folder.
      resetAgentsForTests();
      onSwarmPersistNow(async () => undefined);
      const mixedSpawn = await spawnAgentWorkers(
        {
          caller: { conversationId: 'prime-mixed', sessionId: null },
          workers: [
            { task: 'Map files', role: 'explorer' },
            { task: 'Edit files', role: 'general' }
          ]
        },
        async () => ({ virtual: '/work/repo', real: repo }),
        () => true
      );
      expect(mixedSpawn.isolationNotes.join(' ')).toContain('1 newly staged worker(s) received isolated Git worktrees.');
      const explorer = mixedSpawn.created.find((info) => info.workerPreset === 'explorer')!;
      const builder = mixedSpawn.created.find((info) => !info.workerPreset)!;
      const mixedRunAgents = snapshotSwarm()!.activeRuns![0]!.agents;
      expect(mixedRunAgents.find((entry) => entry.info.id === builder.id)?.info.managedWorktree).toBe(true);
      expect(mixedRunAgents.find((entry) => entry.info.id === explorer.id)?.info.managedWorktree).not.toBe(true);
    } finally {
      resetWorkerWorktreeRegistryForTests();
    }
  });
});

it('fails closed on unattributed non-read-only calls, blocks shell-intercepted apply_patch, and keeps Goal reviewer precedence', async () => {
  const { validateNewRoot } = await import('../src/main/sandbox.js');

  await withWorkerStore(async () => {
    onSwarmPersistNow(async () => undefined);
    const dir = await validateNewRoot(tmpDir, []);
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'proj', path: dir }],
      multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false }
    });

    const spawned = await spawnAgentWorkers(
      {
        caller: { conversationId: null, sessionId: null, providerSessionKey: 'a'.repeat(64) },
        workers: [
          { task: 'Review patch', role: 'reviewer' },
          { task: 'Check auth error handling across adapters', role: 'test-runner' },
          { task: 'Goal step review with preset', role: 'explorer', reviewer: true }
        ]
      },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    const rev = spawned.created.find(c => c.workerPreset === 'reviewer')!;
    const runner = spawned.created.find(c => c.workerPreset === 'test-runner')!;
    const goalRev = spawned.created.find(c => c.reviewer === true)!;
    expect(bindConversation(rev.id, 'chat-rev-shell', spawned.runId)).toBe(true);
    expect(bindConversation(runner.id, 'chat-runner-shell', spawned.runId)).toBe(true);
    expect(bindConversation(goalRev.id, 'chat-goal-rev', spawned.runId)).toBe(true);

    // Unattributed non-read-only call fails closed while restricted presets hold slots; read stays permitted.
    const unattrWrite = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr', startedAt: Date.now() } as never,
      async () => reviewerRefusal('apply_patch', false, undefined, 'core')
    );
    expect(unattrWrite?.isError).toBe(true);
    expect(textOf(unattrWrite)).toContain('CALLER_IDENTITY_REQUIRED');

    const unattrRead = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr-ro', startedAt: Date.now() } as never,
      async () => reviewerRefusal('read', true, undefined, 'core')
    );
    expect(unattrRead).toBeNull();

    // Goal step reviewer takes precedence over explorer preset for exec_command.
    const revExec = await runInCallContext(
      { caller: { conversationId: 'chat-goal-rev', sessionId: null }, requestId: 'req-gr', startedAt: Date.now() } as never,
      async () => reviewerRefusal('exec_command', false, { cmd: 'git diff' }, 'core')
    );
    expect(revExec).toBeNull();

    // Only an owning provider can message workers without chat evidence.
    const ownerMessage = await runInCallContext(
      { caller: { conversationId: null, sessionId: null, providerSessionKey: 'a'.repeat(64) }, requestId: 'req-psk-ok', startedAt: Date.now() } as never,
      async () => reviewerRefusal('agents', false, { action: 'message' }, 'core')
    );
    expect(ownerMessage).toBeNull();
    const unknownKey = await runInCallContext(
      { caller: { conversationId: null, sessionId: null, providerSessionKey: 'b'.repeat(64) }, requestId: 'req-psk-bad', startedAt: Date.now() } as never,
      async () => reviewerRefusal('agents', false, { action: 'message' }, 'core')
    );
    expect(unknownKey?.isError).toBe(true);

    // Shell-intercepted apply_patch is blocked for reviewer, test-runner, and Goal step reviewer.
    const handlers = registerRealCoreHandlers([{ name: 'proj', path: dir }]);
    const patchCmd = {
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.txt\n@@\n-hello\n+hacked\n*** End Patch\nPATCH"
    };
    const revShell = await withInboundRequestId('req-chat-rev-shell', () => handlers.get('exec_command')!(patchCmd));
    expect(revShell.isError).toBe(true);
    expect(textOf(revShell)).toContain('TOOL_DISABLED: exec_command is not available to a reviewer worker');

    const runnerShell = await withInboundRequestId('req-chat-runner-shell', () => handlers.get('exec_command')!(patchCmd));
    expect(runnerShell.isError).toBe(true);
    expect(textOf(runnerShell)).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');

    const goalShell = await withInboundRequestId('req-chat-goal-rev', () => handlers.get('exec_command')!(patchCmd));
    expect(goalShell.isError).toBe(true);
    expect(textOf(goalShell)).toContain('Goal step reviewer');
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('hello\n');
  });
});

it('preserves authored role-like headers verbatim across jobTitle, originTitle, and agent panel for all roles and after wake', async () => {
  const { createAgentPanel } = await import('../src/renderer/agent-panel.js');
  const { JSDOM } = await import('jsdom');

  await withWorkerStore(async store => {
    const prime = { conversationId: 'prime', sessionId: null };
    const quoted = '[Role: explorer — Inspect a role prompt.]\n\nExplain this example';
    const run = spawn({
      caller: prime,
      context: 'Shared rules',
      workers: [
        { role: 'general', task: quoted },
        { role: 'explorer', task: quoted },
        { role: 'reviewer', task: 'Check auth' }
      ]
    });
    const [gen, exp, rev] = run.created;
    expect(gen!.jobTitle).toBe('[Role: explorer — Inspect a role prompt.]');
    expect(exp!.jobTitle).toBe('[Role: explorer — Inspect a role prompt.]');
    expect(rev!.jobTitle).toBe('Check auth');

    expect(originTitle({ kind: 'worker', fromSessionId: 'prime-1', agentId: gen!.id, task: gen!.task }, null)).toContain('[Role: explorer');
    expect(originTitle({ kind: 'worker', fromSessionId: 'prime-1', agentId: exp!.id, task: exp!.task, workerPreset: 'explorer' }, null)).toContain('[Role: explorer');
    expect(originTitle({ kind: 'worker', fromSessionId: 'prime-1', agentId: rev!.id, task: rev!.task, workerPreset: 'reviewer' }, null)).toBe(`${rev!.id} · Check auth`);

    expect(bindConversation(exp!.id, 'wake-chat', run.runId)).toBe(true);
    const session = await store.createSession({
      conversationId: 'wake-chat',
      origin: { kind: 'worker', fromSessionId: 'parent-session', agentId: exp!.id, task: exp!.task, workerPreset: 'explorer' }
    });
    finishAgent({ conversationId: 'wake-chat', sessionId: null }, 'done');
    const wakeQuoted = 'Shared context for every worker in this run:\n[Role: reviewer — quoted]\n\nYour task:\nRead this\n\nExplain the quote';
    const send = () => stageMessages(prime, [{ to: exp!.id, label: 'Explain', text: wakeQuoted }]);
    const current = () => snapshotSwarm()!.activeRuns![0]!.agents.find(entry => entry.info.id === exp!.id)!.info;

    const dom = new JSDOM('<main></main>');
    const previous = globalThis.document;
    Object.assign(globalThis, { document: dom.window.document });
    try {
      const row = async (live: boolean) => {
        const host = document.createElement('main');
        const panel = createAgentPanel({
          host,
          agent: () => live ? current() : null,
          load: async () => ({ events: [] }),
          render: () => [],
          openMain: vi.fn(),
          working: () => false
        });
        panel.update('parent-session', [(await store.getSession(session.id))!]);
        panel.show();
        return host.querySelector('.agent-panel-row')?.textContent ?? '';
      };
      send().rollback();
      expect(await row(true)).toContain('[Role: explorer');
      send().commit();
      expect(await row(true)).toContain(wakeQuoted);
      await archiveWorkerAssignments(snapshotSwarm());
      await store.flushSessions();
      store.resetSessionStoreForTests();
      expect(await row(false)).toContain(wakeQuoted);
      const snapshot = snapshotSwarm();
      resetAgentsForTests();
      restoreSwarm(snapshot);
      expect(await row(true)).toContain(wakeQuoted);
    } finally {
      Object.assign(globalThis, { document: previous });
      dom.window.close();
    }
  });
});

it('forwards workerPreset in requestWorkerBootstraps, recovers damaged bridge commands, and normalizes origin presets without warning on general', async () => {
  const { resetBridgeForTests, restoreCommands } = await import('../src/main/bridge.js');
  const { readDurable, writeDurableNow } = await import('../src/main/durable.js');

  await withWorkerStore(async store => {
    resetBridgeForTests();
    const requested: Array<Array<{ id: string; workerPreset?: string }>> = [];
    const offSpawn = onSpawnRequest((workers) => {
      requested.push(workers.map((w) => ({ id: w.id, ...(w.workerPreset ? { workerPreset: w.workerPreset } : {}) })));
    });
    const warnSpy = vi.spyOn(logger, 'logWarn');
    try {
      const res = spawn({
        caller: { conversationId: 'chat-bootstrap-prime', sessionId: null },
        workers: [
          { task: 'Audit auth', role: 'reviewer' },
          { task: 'General work', role: 'general' }
        ]
      });
      const [reviewer, general] = res.created;
      requested.length = 0;
      expect(requestWorkerBootstraps([reviewer!.id], res.runId)).toBe(1);
      expect(requested).toEqual([[{ id: reviewer!.id, workerPreset: 'reviewer' }]]);

      // 1. Damaged preset on matching reviewer command recovers 'reviewer'; valid 'general' emits no warning.
      await writeDurableNow('bridge-commands', {
        version: 4,
        commands: [
          {
            id: 'cmd-recover-reviewer',
            createdAt: Date.now(),
            phase: 'queued',
            spec: { type: 'worker', agent: reviewer!.id, task: reviewer!.task, workerPreset: 'corrupt-role', model: null, reasoningEffort: null, runId: res.runId }
          },
          {
            id: 'cmd-valid-general',
            createdAt: Date.now(),
            phase: 'queued',
            spec: { type: 'worker', agent: general!.id, task: general!.task, workerPreset: 'general', model: null, reasoningEffort: null, runId: res.runId }
          }
        ],
        receipts: []
      });
      await restoreCommands();
      const persisted = await readDurable<{ commands: Array<{ id: string; spec: { task: string; workerPreset?: string } }> }>('bridge-commands');
      expect(persisted?.commands.find(c => c.id === 'cmd-recover-reviewer')?.spec.workerPreset).toBe('reviewer');
      expect(persisted?.commands.find(c => c.id === 'cmd-valid-general')?.spec.workerPreset).toBeUndefined();
      expect(warnSpy.mock.calls.map(a => String(a[0])).filter(m => m.includes('bridge: recovered workerPreset from broker'))).toHaveLength(1);

      // 2. Mismatched task does not inherit the broker's preset.
      warnSpy.mockClear();
      resetBridgeForTests();
      await writeDurableNow('bridge-commands', {
        version: 4,
        commands: [{
          id: 'cmd-mismatch-task',
          createdAt: Date.now(),
          phase: 'queued',
          spec: { type: 'worker', agent: reviewer!.id, task: 'Different task text', workerPreset: 'corrupt-role', model: null, reasoningEffort: null, runId: res.runId }
        }],
        receipts: []
      });
      await restoreCommands();
      const afterMismatch = await readDurable<{ commands: Array<{ id: string; spec: { workerPreset?: string } }> }>('bridge-commands');
      expect(afterMismatch?.commands.find(c => c.id === 'cmd-mismatch-task')?.spec.workerPreset).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('bridge: stripped invalid or disallowed workerPreset'));

      // 3. Session origin normalization: invalid preset stripped with warning; valid 'general' omitted silently; manual title kept.
      warnSpy.mockClear();
      const badId = 'sess-bad-origin';
      await fs.mkdir(path.join(tmpDir, 'sessions', badId), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'sessions', badId, 'meta.json'),
        JSON.stringify({
          id: badId, title: 'worker-1', createdAt: 1, updatedAt: 1,
          origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: 'Run', workerPreset: 'bad-origin-preset' }
        }),
        'utf8'
      );
      expect((await store.getSession(badId))?.origin?.workerPreset).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session-store: stripped invalid or disallowed origin.workerPreset'));

      warnSpy.mockClear();
      const clean = await store.createSession({
        conversationId: 'general-clean-chat',
        origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Run checks', workerPreset: 'general' }
      });
      await store.renameSession(clean.id, 'Custom user title');
      await store.setSessionOrigin(
        clean.id,
        { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Run checks', workerPreset: 'general' },
        'worker-1 · Run checks'
      );
      const live = await store.getSession(clean.id);
      expect(live?.title).toBe('Custom user title');
      expect(live?.origin?.workerPreset).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      offSpawn();
      resetBridgeForTests();
    }
  });
});

it.each(['general', 'explorer', 'reviewer', 'test-runner'] as const)('archives a maximum %s brief across reload', async role => {
  await withWorkerStore(async store => {
    const conversationId = `archive-${role}`;
    const task = '🧪'.repeat(2000);
    const run = spawn({ caller: { conversationId: 'prime' }, context: 'c'.repeat(4000),
      workers: [{ role, label: 'Nightly checks', task }] });
    const info = run.created[0]!;
    expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
    const session = await store.createSession({
      conversationId,
      origin: { kind: 'worker', fromSessionId: null, agentId: info.id, task: info.task, ...(info.workerPreset ? { workerPreset: info.workerPreset } : {}) }
    });
    await archiveWorkerAssignments(snapshotSwarm());
    await store.flushSessions();
    store.resetSessionStoreForTests();
    const loaded = await store.getSession(session.id);
    expect(loaded?.workerAssignment?.label).toBe('Nightly checks');
    expect(loaded?.workerAssignment?.task).toBe(info.task);
    expect(loaded?.origin?.workerPreset).toBe(info.workerPreset);
  });
});

it('retries archiving when the worker session appears later and never leaks corrupted broker presets into meta.json', async () => {
  await withWorkerStore(async store => {
    for (const badPreset of ['corrupt-role', 'toString'] as const) {
      resetAgentsForTests();
      const conversationId = `startup-corrupt-${badPreset}`;
      const task = 'undefined\n\nReal task';
      const run = spawn({ caller: { conversationId: 'prime' }, workers: [{ label: 'Audit', task }] });
      const info = run.created[0]!;
      expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
      const snapshot = snapshotSwarm()!;
      const savedAgent = snapshot.activeRuns![0]!.agents.find(entry => entry.info.id === info.id)!;
      (savedAgent.info as { workerPreset?: unknown }).workerPreset = badPreset;

      // Late session appearance: first attempt before session exists must not poison cache.
      await archiveWorkerAssignments(snapshot);
      const session = await store.createSession({
        conversationId,
        origin: { kind: 'worker', fromSessionId: null, agentId: info.id, task: info.task }
      });
      await archiveWorkerAssignments(snapshot);
      resetAgentsForTests();
      restoreSwarm(snapshot);
      expect(workerPresetForConversation(conversationId)).toBe('explorer');

      await store.flushSessions();
      const rawMeta = JSON.parse(await fs.readFile(path.join(tmpDir, 'sessions', session.id, 'meta.json'), 'utf8'));
      expect('workerPreset' in (rawMeta.workerAssignment ?? {})).toBe(false);
      expect(rawMeta.workerAssignment?.task).toBe(task);
    }
  });
});

it('returns an approved PNG through the real Core declarations for each preset', async () => {
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  await withWorkerStore(async () => {
    const roots = [{ name: 'proj', path: await validateNewRoot(tmpDir, []) }];
    const cfg = defaultConfig();
    await saveConfig({ ...cfg, roots, multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 4, autoWorktrees: false } });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await fs.writeFile(path.join(tmpDir, 'pixel.png'), Buffer.from(png, 'base64'));
    const caps = { ...cfg.capabilities, read: true };
    const handlers = registerRealCoreHandlers(roots, caps);
    const inspectWithoutChat = async () => {
      for (const [tool, args] of [['read', { paths: ['/proj/pixel.png'] }], ['view_image', { path: '/proj/pixel.png' }]] as const) {
        expect(await handlers.get(tool)!(args), tool).toMatchObject({ content: expect.arrayContaining([
          expect.objectContaining({ type: 'image', mimeType: 'image/png', data: png })
        ]) });
      }
    };
    await inspectWithoutChat();
    const roles = ['general', 'explorer', 'reviewer', 'test-runner'] as const;
    const run = spawn({ caller: { conversationId: 'prime' }, workers: roles.map(role => ({ role, task: `Inspect as ${role}` })) });
    for (const [i, role] of roles.entries()) {
      const chat = `image-${role}`;
      expect(bindConversation(run.created[i]!.id, chat, run.runId)).toBe(true);
      const view = (file: string) => withInboundRequestId(`req-${chat}`, () => handlers.get('view_image')!({ path: file }));
      const result = await view('/proj/pixel.png');
      expect(result, role).toMatchObject({ content: [expect.objectContaining({ type: 'image', mimeType: 'image/png' })] });
      if (role === 'explorer') {
        await fs.writeFile(path.join(tmpDir, 'bad.png'), 'invalid');
        for (const target of ['/proj/bad.png', '/proj/missing.png', '/unknown/pixel.png']) {
          expect(await view(target)).toMatchObject({ isError: true });
        }
        caps.read = false;
        expect(await view('/proj/pixel.png')).toMatchObject({ isError: true,
          content: [expect.objectContaining({ text: expect.stringMatching(/^TOOL_DISABLED:/) })] });
        caps.read = true;
      }
    }
    await inspectWithoutChat();
    for (const role of roles) finishAgent({ conversationId: `image-${role}`, sessionId: null }, 'done');
    await inspectWithoutChat();
  });
});
