import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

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
  // The recorder is stubbed: keep production budgets distinct without sleeping or resetting modules.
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
  bindConversation,
  onSwarmPersistNow,
  resetAgentsForTests,
  restoreSwarm,
  snapshotSwarm,
  spawn,
  workerPresetForConversation
} = await import('../src/main/agents.js');
const { createRegistrar, ok } = await import('../src/main/mcp/kernel.js');
const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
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
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');
  const cfg = defaultConfig();
  await saveConfig({ ...cfg, multiAgent: { ...cfg.multiAgent, enabled: true, autoWorktrees: false, allowUnattributedCalls } });
  onSwarmPersistNow(async () => undefined);
  type Handler = (args: object) => Promise<import('../src/main/mcp/kernel.js').ToolResult>;
  let agents: Handler;
  const server = { registerTool(name: string, _config: unknown, handler: Handler) {
    if (name === 'agents') agents = handler;
  } };
  registerCoreTools(createRegistrar(server as never, { roots: [], caps: cfg.capabilities, readOnly: false, agentTools: true }, 'core'));
  return (requestId: string, args: object, providerKey?: string) =>
    withInboundRequestId(requestId, () => agents(args), undefined, undefined, false, providerKey);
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
  const { finishAgent, releaseQuiescentRun, stageMessages, hasRestrictedPresetWorkers, hasDormantWorkerLeases } = await import('../src/main/agents.js');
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
    let handler: Handler;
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

it('spawns workers with role presets, default labels, brief instructions, and kernel tool guards', async () => {
  const result = spawn({
    caller: { conversationId: 'chat-prime', sessionId: null },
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
  expect(explorer!.task).toContain('[Role: explorer');

  expect(reviewer!.label).toBe('Reviewer');
  expect(reviewer!.workerPreset).toBe('reviewer');
  expect(reviewer!.task).toContain('[Role: reviewer');

  expect(runner!.label).toBe('Tests');
  expect(runner!.workerPreset).toBe('test-runner');
  expect(runner!.task).toContain('[Role: test-runner');

  expect(general!.label).toBe('Builder');
  expect(general!.workerPreset).toBeUndefined();
  expect(general!.task).not.toContain('[Role:');

  expect(bindConversation(explorer!.id, 'chat-explorer', result.runId)).toBe(true);
  expect(bindConversation(reviewer!.id, 'chat-reviewer-preset', result.runId)).toBe(true);
  expect(bindConversation(runner!.id, 'chat-runner', result.runId)).toBe(true);
  expect(bindConversation(general!.id, 'chat-general', result.runId)).toBe(true);

  expect(workerPresetForConversation('chat-explorer')).toBe('explorer');
  expect(workerPresetForConversation('chat-reviewer-preset')).toBe('reviewer');
  expect(workerPresetForConversation('chat-runner')).toBe('test-runner');
  expect(workerPresetForConversation('chat-general')).toBeNull();

  const call = buildKernelCaller();

  // explorer: strictly read-only + agents status/finish
  expect((await call('read', 'chat-explorer')).isError).toBeFalsy();
  expect((await call('agents', 'chat-explorer', { action: 'status' })).isError).toBeFalsy();
  const explorerExec = await call('exec_command', 'chat-explorer', { cmd: 'ls' });
  expect(explorerExec.isError).toBe(true);
  expect(explorerExec.content[0]!.text).toContain('TOOL_DISABLED: exec_command is not available to an explorer worker');
  const explorerPatch = await call('apply_patch', 'chat-explorer');
  expect(explorerPatch.isError).toBe(true);

  // reviewer cannot run commands; test-runner can run commands but not use direct edit tools.
  expect((await call('read', 'chat-reviewer-preset')).isError).toBeFalsy();
  expect((await call('exec_command', 'chat-reviewer-preset', { cmd: 'git diff' })).isError).toBe(true);
  expect((await call('write_stdin', 'chat-reviewer-preset', { session_id: 1 })).isError).toBe(true);
  expect((await call('exec_command', 'chat-runner', { cmd: 'npm test' })).isError).toBeFalsy();
  const runnerPatch = await call('apply_patch', 'chat-runner');
  expect(runnerPatch.isError).toBe(true);
  expect(runnerPatch.content[0]!.text).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');
  const reviewerSpawn = await call('agents', 'chat-reviewer-preset', { action: 'spawn' });
  expect(reviewerSpawn.isError).toBe(true);

  // general: unrestricted
  expect((await call('apply_patch', 'chat-general')).isError).toBeFalsy();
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

it('skips autoWorktrees for explorer and reviewer in read-only and mixed batches', async () => {
  const { resetWorkerWorktreeRegistryForTests } = await import('../src/main/worktrees/index.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  resetWorkerWorktreeRegistryForTests();
  onSwarmPersistNow(async () => undefined);

  const parent = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-wt-')), []);
  const repo = path.join(parent, 'repo');
  await fs.mkdir(repo);
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repo, stdio: 'ignore' });
    await fs.writeFile(path.join(repo, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const cfg = defaultConfig();
    await saveConfig({
      ...cfg,
      roots: [{ name: 'parent', path: parent }],
      multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: true }
    });
    const virtualRepo = '/parent/repo';

    const roSpawn = await spawnAgentWorkers(
      {
        caller: { conversationId: 'chat-prime-ro', sessionId: null },
        workers: [
          { task: 'Explore files', role: 'explorer' },
          { task: 'Review diff', role: 'reviewer' }
        ]
      },
      async () => ({ virtual: virtualRepo, real: repo }),
      () => true
    );
    expect(roSpawn.isolationNotes.join(' ')).toContain('without isolated Git worktrees');
    expect(roSpawn.created.every((info) => info.managedWorktree !== true)).toBe(true);

    const mixedSpawn = await spawnAgentWorkers(
      {
        caller: { conversationId: 'chat-prime-mix', sessionId: null },
        workers: [
          { task: 'Implement feature', role: 'general' },
          { task: 'Inspect callers', role: 'explorer' }
        ]
      },
      async () => ({ virtual: virtualRepo, real: repo }),
      () => true
    );
    expect(mixedSpawn.isolationNotes.join(' ')).toContain('1 newly staged worker(s) received isolated Git worktrees.');
    const builder = mixedSpawn.created.find((info) => info.workerPreset === undefined)!;
    const explorer = mixedSpawn.created.find((info) => info.workerPreset === 'explorer')!;
    const liveSnap = snapshotSwarm();
    const mixedRunAgents = liveSnap?.activeRuns?.find((run) => run.runId === mixedSpawn.runId)?.agents ?? [];
    expect(mixedRunAgents.find((entry) => entry.info.id === builder.id)?.info.managedWorktree).toBe(true);
    expect(mixedRunAgents.find((entry) => entry.info.id === explorer.id)?.info.managedWorktree).not.toBe(true);
  } finally {
    resetWorkerWorktreeRegistryForTests();
    await removeTempDir(parent);
  }
});

it('fails closed on unattributed non-read-only calls when restricted presets exist and blocks shell-intercepted apply_patch for reviewer/test-runner', async () => {
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  const { initConfigPath } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  const { runInCallContext } = await import('../src/main/mcp/call-context.js');
  const { createRegistrar, reviewerRefusal } = await import('../src/main/mcp/kernel.js');
  const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');

  resetAgentsForTests();
  resetWorkspaces();
  onSwarmPersistNow(async () => undefined);

  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-shell-')), []);
  await fs.writeFile(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'proj', path: dir }],
    multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 4, autoWorktrees: false }
  });

  try {
    await spawnAgentWorkers(
      { caller: { conversationId: 'prime-failclose', sessionId: null }, workers: [{ task: 'Review patch', role: 'reviewer' }] },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    const snap = snapshotSwarm();
    const w = snap!.activeRuns![0]!.agents.find((entry) => entry.info.role === 'worker')!;
    const fakeState = snap!;
    fakeState.activeRuns![0]!.agents.find((entry) => entry.info.id === w.info.id)!.info.conversationId = 'chat-rev-shell';
    resetAgentsForTests();
    restoreSwarm(fakeState);

    // Unattributed non-read-only call fails closed while restricted preset workers exist; readOnly stays permitted.
    const unattrWrite = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr', startedAt: Date.now() } as never,
      async () => reviewerRefusal('apply_patch', false, undefined, 'core')
    );
    expect(unattrWrite?.isError).toBe(true);
    expect((unattrWrite?.content[0] as { text?: string } | undefined)?.text).toContain('CALLER_IDENTITY_REQUIRED');

    const unattrRead = await runInCallContext(
      { caller: { conversationId: null, sessionId: null }, requestId: 'req-unattr-ro', startedAt: Date.now() } as never,
      async () => reviewerRefusal('read', true, undefined, 'core')
    );
    expect(unattrRead).toBeNull();

    // A reviewer cannot enter the command handler even when the command represents an apply_patch.
    const handlers = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
    const server = { registerTool: (name: string, _cfg: unknown, cb: (args: object) => Promise<never>) => { handlers.set(name, cb); } };
    const reg = createRegistrar(
      server as never,
      { roots: [{ name: 'proj', path: dir }], caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true }, readOnly: false, sessionTools: false, agentTools: false },
      'core'
    );
    registerCoreTools(reg);
    const intercepted = await withInboundRequestId(
      'req-chat-rev-shell',
      () => handlers.get('exec_command')!({
        workdir: '/proj',
        cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.txt\n@@\n-hello\n+hacked\n*** End Patch\nPATCH"
      })
    );
    expect(intercepted.isError).toBe(true);
    expect(intercepted.content[0]?.text).toContain('TOOL_DISABLED: exec_command is not available to a reviewer worker');
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('hello\n');
  } finally {
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    resetWorkspaces();
    await removeTempDir(dir);
  }
});

it('derives jobTitle excluding role prefix, checks provider ownership of messages, and blocks shell-intercepted apply_patch for test-runner and Goal step reviewer', async () => {
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  const { initConfigPath } = await import('../src/main/config.js');
  const { initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');
  const { initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  const { runInCallContext } = await import('../src/main/mcp/call-context.js');
  const { createRegistrar, reviewerRefusal } = await import('../src/main/mcp/kernel.js');
  const { withInboundRequestId } = await import('../src/main/mcp/inbound.js');
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');

  resetAgentsForTests();
  resetWorkspaces();
  onSwarmPersistNow(async () => undefined);

  const dir = await validateNewRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'cos-role-full-')), []);
  await fs.writeFile(path.join(dir, 'b.txt'), 'keep\n', 'utf8');
  initConfigPath(dir);
  initSessionStore(dir);
  initDurableStore(dir);
  const cfg = defaultConfig();
  await saveConfig({
    ...cfg,
    roots: [{ name: 'proj', path: dir }],
    multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 6, autoWorktrees: false }
  });

  try {
    const spawned = await spawnAgentWorkers(
      {
        caller: { conversationId: null, sessionId: null, providerSessionKey: 'a'.repeat(64) },
        workers: [
          { task: 'Check auth error handling across adapters', role: 'test-runner' },
          { task: 'Goal step review with preset', role: 'explorer', reviewer: true }
        ]
      },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    const runner = spawned.created.find((c) => c.workerPreset === 'test-runner')!;
    const genKeep = await spawnAgentWorkers(
      { caller: { conversationId: 'prime-role-like', sessionId: null }, workers: [{ task: '[Role: explorer — Inspect a role prompt.]\n\nExplain this example' }] },
      async () => ({ virtual: '/proj', real: dir }),
      () => true
    );
    expect(genKeep.created[0]!.jobTitle).toBe('[Role: explorer — Inspect a role prompt.]');
    expect(runner.jobTitle).toBe('Check auth error handling across adapters');
    expect(runner.jobTitle).not.toContain('[Role:');
    const spawnedRunnerEntry = snapshotSwarm()!.activeRuns![0]!.agents.find((e) => e.info.id === runner.id)!;
    expect(originTitle({ kind: 'worker', fromSessionId: null, agentId: runner.id, task: spawnedRunnerEntry.info.task, workerPreset: runner.workerPreset }, null)).toBe(`${runner.id} · Check auth error handling across adapters`);

    const snap = snapshotSwarm()!;
    const goalRev = snap.activeRuns![0]!.agents.find((entry) => entry.info.reviewer === true)!;
    const runnerEntry = snap.activeRuns![0]!.agents.find((entry) => entry.info.id === runner.id)!;
    goalRev.info.conversationId = 'chat-goal-rev';
    runnerEntry.info.conversationId = 'chat-runner-shell';
    resetAgentsForTests();
    restoreSwarm(snap);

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

    // Shell-intercepted apply_patch blocked for both test-runner and Goal step reviewer.
    const handlers = new Map<string, (args: object) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>();
    const server = { registerTool: (name: string, _cfg: unknown, cb: (args: object) => Promise<never>) => { handlers.set(name, cb); } };
    registerCoreTools(createRegistrar(server as never, { roots: [{ name: 'proj', path: dir }], caps: { ...cfg.capabilities, read: true, edit: true, create: true, command: true }, readOnly: false, sessionTools: false, agentTools: false }, 'core'));
    const runnerShell = await withInboundRequestId('req-chat-runner-shell', () => handlers.get('exec_command')!({
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: b.txt\n@@\n-keep\n+bad\n*** End Patch\nPATCH"
    }));
    expect(runnerShell.isError).toBe(true);
    expect((runnerShell.content[0] as { text?: string } | undefined)?.text).toContain('TOOL_DISABLED: apply_patch is not available to a test-runner worker');

    const revShell = await withInboundRequestId('req-chat-goal-rev', () => handlers.get('exec_command')!({
      workdir: '/proj',
      cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: b.txt\n@@\n-keep\n+bad\n*** End Patch\nPATCH"
    }));
    expect(revShell.isError).toBe(true);
    expect((revShell.content[0] as { text?: string } | undefined)?.text).toContain('Goal step reviewer');
  } finally {
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    resetWorkspaces();
    await removeTempDir(dir);
  }
});

it('preserves authored role-like headers in originTitle and agent panel for general workers while stripping preset headers', async () => {
  const { JSDOM } = await import('jsdom');
  const { WORKER_ROLE_BRIEF_PREFIX } = await import('../src/shared/worker-brief.js');
  const { createAgentPanel } = await import('../src/renderer/agent-panel.js');

  const authored = `${WORKER_ROLE_BRIEF_PREFIX.explorer}\n\nExplain this example`;

  const generalOriginTitle = originTitle(
    { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: authored },
    null
  );
  expect(generalOriginTitle).toContain('[Role: explorer');

  const presetOriginTitle = originTitle(
    { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-2', task: authored, workerPreset: 'explorer' },
    null
  );
  expect(presetOriginTitle).toBe('worker-2 · Explain this example');

  const presetWithYourTask = `Shared context for every worker in this run:\nShared rules\n\nYour task:\n${WORKER_ROLE_BRIEF_PREFIX.reviewer}\n\nInspect:\n\nYour task:\nCheck auth`;

  const dom = new JSDOM('<main></main>');
  const prevDoc = globalThis.document;
  Object.assign(globalThis, { document: dom.window.document });
  try {
    const panel = createAgentPanel({
      host: dom.window.document.querySelector('main')!,
      load: async () => ({ events: [] }),
      render: () => [],
      openMain: vi.fn(),
      working: () => false
    });
    panel.update('prime-1', [
      {
        id: 'sess-gen',
        title: 'worker-1',
        updatedAt: 3,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: authored }
      } as never,
      {
        id: 'sess-exp',
        title: 'worker-2',
        updatedAt: 2,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-2', task: authored, workerPreset: 'explorer' }
      } as never,
      {
        id: 'sess-rev-heading',
        title: 'worker-3',
        updatedAt: 1,
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-3', task: presetWithYourTask, workerPreset: 'reviewer' }
      } as never
    ]);
    panel.show();
    const rows = [...dom.window.document.querySelectorAll('.agent-panel-row')].map((row) => row.textContent ?? '');
    expect(rows.some((text) => text.includes('[Role: explorer'))).toBe(true);
    expect(rows.some((text) => text.includes('Explain this example') && !text.includes('[Role: explorer'))).toBe(true);
    expect(rows.some((text) => text.includes('Check auth') && !text.includes('[Role: reviewer') && !text.includes('Shared context'))).toBe(true);
  } finally {
    Object.assign(globalThis, { document: prevDoc });
    dom.window.close();
  }
});

it('forwards workerPreset in requestWorkerBootstraps and logs warnings on damaged persisted presets in bridge commands and session metadata', async () => {
  const { onSpawnRequest, requestWorkerBootstraps } = await import('../src/main/agents.js');
  const { resetBridgeForTests, restoreCommands } = await import('../src/main/bridge.js');
  const { initDurableStore, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
  const { flushSessions, getSession, initSessionStore, resetSessionStoreForTests, unsetSessionRootForTests } = await import('../src/main/session/store.js');

  resetAgentsForTests();
  resetBridgeForTests();
  initDurableStore(tmpDir);
  initSessionStore(tmpDir);

  const requested: Array<Array<{ id: string; workerPreset?: string }>> = [];
  const offSpawn = onSpawnRequest((workers) => {
    requested.push(workers.map((w) => ({ id: w.id, ...(w.workerPreset ? { workerPreset: w.workerPreset } : {}) })));
  });

  try {
    const res = spawn({
      caller: { conversationId: 'chat-bootstrap-prime', sessionId: null },
      workers: [{ task: 'Audit auth', role: 'reviewer' }]
    });
    requested.length = 0;
    const count = requestWorkerBootstraps([res.created[0]!.id], res.runId);
    expect(count).toBe(1);
    expect(requested).toEqual([[{ id: res.created[0]!.id, workerPreset: 'reviewer' }]]);

    const warnSpy = vi.spyOn(logger, 'logWarn');
    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [{
        id: 'cmd-bad-preset',
        createdAt: Date.now(),
        phase: 'queued',
        spec: {
          type: 'worker',
          agent: res.created[0]!.id,
          task: 'Audit auth',
          workerPreset: 'corrupt-role',
          model: null,
          reasoningEffort: null,
          runId: res.runId
        }
      }],
      receipts: []
    });
    await restoreCommands();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('bridge: stripped invalid or disallowed workerPreset'));

    const badSessionId = 'sess-bad-preset-1';
    const sessDir = path.join(tmpDir, 'sessions', badSessionId);
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(
      path.join(sessDir, 'meta.json'),
      JSON.stringify({
        id: badSessionId,
        title: 'worker-1',
        updatedAt: Date.now(),
        createdAt: Date.now(),
        origin: { kind: 'worker', fromSessionId: 'prime-1', agentId: 'worker-1', task: 'Run', workerPreset: 'bad-origin-preset' },
        workerAssignment: { conversationId: 'chat-w1', agentId: 'worker-1', label: 'Worker 1', task: 'Run', workerPreset: 'bad-assign-preset', recordedAt: Date.now() }
      }),
      'utf8'
    );
    const loaded = await getSession(badSessionId);
    expect(loaded?.origin?.workerPreset).toBeUndefined();
    expect(loaded?.workerAssignment?.workerPreset).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session-store: stripped invalid or disallowed workerAssignment.workerPreset'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('session-store: stripped invalid or disallowed origin.workerPreset'));
    warnSpy.mockRestore();
  } finally {
    offSpawn();
    resetBridgeForTests();
    await flushSessions();
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
  }
});

async function withWorkerStore(run: (store: typeof import('../src/main/session/store.js')) => Promise<void>) {
  const store = await import('../src/main/session/store.js');
  const durable = await import('../src/main/durable.js');
  store.initSessionStore(tmpDir);
  durable.initDurableStore(tmpDir);
  try {
    await run(store);
  } finally {
    await store.flushSessions();
    store.resetSessionStoreForTests();
    store.unsetSessionRootForTests();
    durable.resetDurableForTests();
  }
}

it.each(['general', 'explorer', 'reviewer', 'test-runner'] as const)('archives a maximum %s brief across reload', async role => {
  const { archiveWorkerAssignments } = await import('../src/main/agents.js');
  await withWorkerStore(async store => {
    const conversationId = `archive-${role}`;
    const task = '🧪'.repeat(2000);
    const run = spawn({ caller: { conversationId: 'prime' }, context: 'c'.repeat(4000),
      workers: [{ role, label: 'Nightly checks', task }] });
    const info = run.created[0]!;
    expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
    const session = await store.createSession({ conversationId,
      origin: { kind: 'worker', fromSessionId: null, agentId: info.id, task: info.task } });
    await archiveWorkerAssignments(snapshotSwarm());
    await store.flushSessions();
    store.resetSessionStoreForTests();
    const saved = (await store.getSession(session.id))?.workerAssignment;
    expect(saved?.label).toBe('Nightly checks');
    expect(saved?.task).toBe(info.task);
    expect(saved?.workerPreset).toBe(info.workerPreset);
  });
});

it('retries a snapshot when the worker session appears after the first archive attempt', async () => {
  const { archiveWorkerAssignments } = await import('../src/main/agents.js');
  await withWorkerStore(async store => {
    const run = spawn({ caller: { conversationId: 'prime' }, workers: [{ role: 'reviewer', task: 'Review' }] });
    const info = run.created[0]!;
    const conversationId = 'late-session';
    expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
    const snapshot = snapshotSwarm();
    await archiveWorkerAssignments(snapshot);
    const session = await store.createSession({ conversationId,
      origin: { kind: 'worker', fromSessionId: null, agentId: info.id, task: info.task } });
    await archiveWorkerAssignments(snapshot);
    expect((await store.getSession(session.id))?.workerAssignment?.workerPreset).toBe('reviewer');
  });
});

it('returns an approved PNG through the real Core declarations for each preset', async () => {
  const { registerCoreTools } = await import('../src/main/mcp/tools-core.js');
  const { validateNewRoot } = await import('../src/main/sandbox.js');
  await withWorkerStore(async () => {
    const roots = [{ name: 'proj', path: await validateNewRoot(tmpDir, []) }];
    const cfg = defaultConfig();
    await saveConfig({ ...cfg, roots, multiAgent: { ...cfg.multiAgent, enabled: true, maxWorkers: 4, autoWorktrees: false } });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await fs.writeFile(path.join(tmpDir, 'pixel.png'), Buffer.from(png, 'base64'));
    const handlers = new Map<string, (args: object) => Promise<unknown>>();
    const server = { registerTool: (name: string, _config: unknown, cb: (args: object) => Promise<unknown>) => handlers.set(name, cb) };
    const caps = { ...cfg.capabilities, read: true };
    registerCoreTools(createRegistrar(server as never, { roots, caps, readOnly: false }, 'core'));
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
    const { finishAgent } = await import('../src/main/agents.js');
    for (const role of roles) finishAgent({ conversationId: `image-${role}`, sessionId: null }, 'done');
    await inspectWithoutChat();
  });
});

it('keeps a quoted role header in the panel after a wake, including the archived assignment', async () => {
  const { archiveWorkerAssignments, finishAgent, stageMessages } = await import('../src/main/agents.js');
  const { WORKER_ROLE_BRIEF_PREFIX } = await import('../src/shared/worker-brief.js');
  const { createAgentPanel } = await import('../src/renderer/agent-panel.js');
  const { JSDOM } = await import('jsdom');
  await withWorkerStore(async store => {
    const prime = { conversationId: 'prime', sessionId: null };
    const run = spawn({ caller: prime, workers: [{ role: 'explorer', task: 'Initial' }] });
    const info = run.created[0]!;
    const conversationId = 'wake-chat';
    expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
    const session = await store.createSession({ conversationId,
      origin: { kind: 'worker', fromSessionId: 'parent-session', agentId: info.id, task: info.task, workerPreset: 'explorer' } });
    finishAgent({ conversationId, sessionId: null }, 'done');
    const task = `${WORKER_ROLE_BRIEF_PREFIX.explorer}\n\nExplain the quote`;
    const send = () => stageMessages(prime, [{ to: info.id, label: 'Explain', text: task }]);
    const current = () => snapshotSwarm()!.activeRuns![0]!.agents.find(entry => entry.info.id === info.id)!.info;
    const dom = new JSDOM('<main></main>');
    const previous = globalThis.document;
    Object.assign(globalThis, { document: dom.window.document });
    try {
      const row = async (live: boolean) => {
        const host = document.createElement('main');
        const panel = createAgentPanel({ host, agent: () => live ? current() : null,
          load: async () => ({ events: [] }), render: () => [], openMain: vi.fn(), working: () => false });
        panel.update('parent-session', [(await store.getSession(session.id))!]);
        panel.show();
        return host.querySelector('.agent-panel-row')?.textContent;
      };
      send().rollback();
      expect(await row(true)).toContain('Initial');
      expect(await row(true)).not.toContain('[Role: explorer');
      send().commit();
      expect(await row(true)).toContain('[Role: explorer');
      await archiveWorkerAssignments(snapshotSwarm());
      await store.flushSessions();
      store.resetSessionStoreForTests();
      expect(await row(false)).toContain('[Role: explorer');
      const snapshot = snapshotSwarm();
      resetAgentsForTests();
      restoreSwarm(snapshot);
      expect(await row(true)).toContain('[Role: explorer');
    } finally {
      Object.assign(globalThis, { document: previous });
      dom.window.close();
    }
  });
});

it('uses the same size boundary when saving and loading worker assignments', async () => {
  const { MAX_SAVED_WORKER_BRIEF } = await import('../src/shared/worker-brief.js');
  await withWorkerStore(async store => {
    const conversationId = 'archive-length';
    const origin = { kind: 'worker' as const, fromSessionId: null, agentId: 'worker-1', task: 'Original' };
    const session = await store.createSession({ conversationId, origin });
    for (const length of [8199, 8200, 8201, MAX_SAVED_WORKER_BRIEF, MAX_SAVED_WORKER_BRIEF + 1]) {
      const assignment = { conversationId, agentId: origin.agentId, label: 'Checks', task: 'x'.repeat(length), recordedAt: length };
      expect(await store.recordWorkerAssignment(assignment)).toBe(length <= MAX_SAVED_WORKER_BRIEF);
      const id = `saved-worker-${length}`;
      const dir = path.join(tmpDir, 'sessions', id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ id, conversationId: id, origin, title: 'Original',
        createdAt: 1, updatedAt: 1, workerAssignment: { ...assignment, conversationId: id, taskFromMessage: 'invalid' } }));
      const loaded = await store.getSession(id);
      expect(loaded?.title).toBe('Original');
      expect(loaded?.workerAssignment?.task.length).toBe(length <= MAX_SAVED_WORKER_BRIEF ? length : undefined);
      expect(loaded?.workerAssignment?.taskFromMessage).toBeUndefined();
    }
    expect((await store.getSession(session.id))?.workerAssignment?.task.length).toBe(MAX_SAVED_WORKER_BRIEF);
  });
});

it('strips corrupted workerPreset during startup archiveWorkerAssignments before restoreSwarm without crashing formatter before or after reload', async () => {
  const { archiveWorkerAssignments } = await import('../src/main/agents.js');
  const { workerAssignmentTask } = await import('../src/shared/worker-brief.js');
  await withWorkerStore(async store => {
    for (const badPreset of ['corrupt-role', 'toString'] as const) {
      resetAgentsForTests();
      const conversationId = `startup-corrupt-${badPreset}`;
      const task = 'undefined\n\nReal task';
      const run = spawn({ caller: { conversationId: 'prime' }, workers: [{ label: 'Audit', task }] });
      const info = run.created[0]!;
      expect(bindConversation(info.id, conversationId, run.runId)).toBe(true);
      const session = await store.createSession({
        conversationId,
        origin: { kind: 'worker', fromSessionId: null, agentId: info.id, task: info.task }
      });
      const snapshot = snapshotSwarm()!;
      expect(snapshot.version).toBe(8);
      expect(snapshot.activeRuns?.length).toBeGreaterThan(0);
      const savedAgent = snapshot.activeRuns![0]!.agents.find(entry => entry.info.id === info.id)!;
      (savedAgent.info as { workerPreset?: unknown }).workerPreset = badPreset;

      // Startup order from src/main/index.ts: archive raw snapshot before restoreSwarm.
      await archiveWorkerAssignments(snapshot);
      resetAgentsForTests();
      restoreSwarm(snapshot);
      expect(workerPresetForConversation(conversationId)).toBe('explorer');

      // Before reload: both in-memory getSession and meta.json omit the corrupted preset.
      const beforeReload = await store.getSession(session.id);
      expect(beforeReload?.workerAssignment?.workerPreset).toBeUndefined();
      expect(beforeReload?.workerAssignment?.task).toBe(task);
      expect(workerAssignmentTask(beforeReload!.workerAssignment!)).toBe(task);

      await store.flushSessions();
      const rawMeta = JSON.parse(await fs.readFile(path.join(tmpDir, 'sessions', session.id, 'meta.json'), 'utf8'));
      expect(rawMeta.workerAssignment?.workerPreset).toBeUndefined();
      expect(rawMeta.workerAssignment?.task).toBe(task);

      // After reload: same normalized assignment, formatter never throws.
      store.resetSessionStoreForTests();
      const afterReload = await store.getSession(session.id);
      expect(afterReload?.workerAssignment?.workerPreset).toBeUndefined();
      expect(afterReload?.workerAssignment?.task).toBe(task);
      expect(workerAssignmentTask(afterReload!.workerAssignment!)).toBe(task);
    }
  });
});

it('treats missing and valid general presets as standard without warnings across store write/load and preserves manual titles', async () => {
  await withWorkerStore(async store => {
    const warnSpy = vi.spyOn(logger, 'logWarn');
    try {
      const conversationId = 'general-clean-chat';
      const session = await store.createSession({
        conversationId,
        origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Run checks', workerPreset: 'general' }
      });
      await store.renameSession(session.id, 'Custom user title');
      await store.setSessionOrigin(
        session.id,
        { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Run checks', workerPreset: 'general' },
        'worker-1 · Run checks'
      );
      expect(await store.recordWorkerAssignment({
        conversationId,
        agentId: 'worker-1',
        label: 'Checks',
        task: 'Run checks',
        workerPreset: 'general',
        taskFromMessage: false,
        recordedAt: 100
      })).toBe(true);

      expect(await store.recordWorkerAssignment({
        conversationId, agentId: 'worker-1', label: 'Older', task: 'Old', workerPreset: 'invalid' as never, recordedAt: 99
      })).toBe(false);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('workerAssignment.workerPreset on write'));
      const live = await store.getSession(session.id);
      expect(live?.title).toBe('Custom user title');
      expect(live?.origin?.workerPreset).toBeUndefined();
      expect(live?.workerAssignment?.workerPreset).toBeUndefined();
      expect(live?.workerAssignment?.taskFromMessage).toBeUndefined();

      await store.flushSessions();
      const rawMeta = JSON.parse(await fs.readFile(path.join(tmpDir, 'sessions', session.id, 'meta.json'), 'utf8'));
      expect('workerPreset' in (rawMeta.origin ?? {})).toBe(false);
      expect('workerPreset' in (rawMeta.workerAssignment ?? {})).toBe(false);
      expect('taskFromMessage' in (rawMeta.workerAssignment ?? {})).toBe(false);

      const legacyId = 'sess-general-preset-load';
      const legacyDir = path.join(tmpDir, 'sessions', legacyId);
      await fs.mkdir(legacyDir, { recursive: true });
      await fs.writeFile(
        path.join(legacyDir, 'meta.json'),
        JSON.stringify({
          id: legacyId,
          conversationId: 'chat-general-load',
          title: 'worker-1 · Run checks',
          createdAt: 1,
          updatedAt: 1,
          origin: { kind: 'worker', fromSessionId: null, agentId: 'worker-1', task: 'Run checks', workerPreset: 'general' },
          workerAssignment: { conversationId: 'chat-general-load', agentId: 'worker-1', label: 'Worker 1', task: 'Run checks', workerPreset: 'general', taskFromMessage: false, recordedAt: 1 }
        }),
        'utf8'
      );
      store.resetSessionStoreForTests();
      const reloaded = await store.getSession(legacyId);
      expect(reloaded?.origin?.workerPreset).toBeUndefined();
      expect(reloaded?.workerAssignment?.workerPreset).toBeUndefined();
      expect(reloaded?.workerAssignment?.taskFromMessage).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

it('recovers matching broker reviewer preset on damaged persisted bridge command and accepts valid general without warning', async () => {
  const { resetBridgeForTests, restoreCommands } = await import('../src/main/bridge.js');
  const { initDurableStore, readDurable, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');

  resetAgentsForTests();
  resetBridgeForTests();
  initDurableStore(tmpDir);
  const warnSpy = vi.spyOn(logger, 'logWarn');
  try {
    const res = spawn({
      caller: { conversationId: 'chat-bridge-recover-prime', sessionId: null },
      workers: [
        { task: 'Audit auth', role: 'reviewer' },
        { task: 'General work', role: 'general' }
      ]
    });
    const reviewer = res.created[0]!;
    const general = res.created[1]!;

    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [
        {
          id: 'cmd-recover-reviewer',
          createdAt: Date.now(),
          phase: 'queued',
          spec: {
            type: 'worker',
            agent: reviewer.id,
            task: reviewer.task,
            workerPreset: 'corrupt-role',
            model: null,
            reasoningEffort: null,
            runId: res.runId
          }
        },
        {
          id: 'cmd-valid-general',
          createdAt: Date.now(),
          phase: 'queued',
          spec: {
            type: 'worker',
            agent: general.id,
            task: general.task,
            workerPreset: 'general',
            model: null,
            reasoningEffort: null,
            runId: res.runId
          }
        }
      ],
      receipts: []
    });
    await restoreCommands();
    const persisted = await readDurable<{ commands: Array<{ id: string; spec: { task: string; workerPreset?: string; agent: string } }> }>('bridge-commands');
    const recoveredSpec = persisted?.commands.find(c => c.id === 'cmd-recover-reviewer')?.spec;
    const generalSpec = persisted?.commands.find(c => c.id === 'cmd-valid-general')?.spec;
    expect(recoveredSpec?.workerPreset).toBe('reviewer');
    expect(originTitle({ kind: 'worker', fromSessionId: null, agentId: reviewer.id, task: recoveredSpec!.task, workerPreset: recoveredSpec!.workerPreset as never }, null))
      .toBe(`${reviewer.id} · Audit auth`);
    expect(generalSpec?.workerPreset).toBeUndefined();
    const bridgeWarnings = warnSpy.mock.calls.map(args => String(args[0])).filter(msg => msg.includes('bridge: recovered workerPreset from broker'));
    expect(bridgeWarnings).toHaveLength(1);
    expect(bridgeWarnings[0]).toContain(reviewer.id);

    // A mismatched task must not inherit the broker worker's preset onto an unrelated command.
    warnSpy.mockClear();
    resetBridgeForTests();
    await writeDurableNow('bridge-commands', {
      version: 4,
      commands: [{
        id: 'cmd-mismatch-task',
        createdAt: Date.now(),
        phase: 'queued',
        spec: {
          type: 'worker',
          agent: reviewer.id,
          task: 'Different task text',
          workerPreset: 'corrupt-role',
          model: null,
          reasoningEffort: null,
          runId: res.runId
        }
      }],
      receipts: []
    });
    await restoreCommands();
    const afterMismatch = await readDurable<{ commands: Array<{ id: string; spec: { workerPreset?: string } }> }>('bridge-commands');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('bridge: stripped invalid or disallowed workerPreset'));
    expect(afterMismatch?.commands.find(c => c.id === 'cmd-mismatch-task')?.spec.workerPreset).toBeUndefined();
  } finally {
    warnSpy.mockRestore();
    resetBridgeForTests();
    resetDurableForTests();
  }
});
