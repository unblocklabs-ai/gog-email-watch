import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  DispatchAcceptedTurnInput,
  IngestCommitReceipt,
  IngestMessageInput,
  OodaHostContext,
  OodaPluginApi,
  OodaService,
  OodaTool,
  RunnerTurnResult,
  ToolCallContext,
} from '@unblocklabs/ooda-sdk';
import oodaPlugin, { createGogEmailWatchOodaPlugin } from '../src/ooda.js';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function writeFakeGog(dir: string) {
  const fixturePath = join(dir, 'mail.json');
  const gogPath = join(dir, 'gog.mjs');
  writeFileSync(fixturePath, '{}');
  writeFileSync(gogPath, `#!${process.execPath}
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const account = args[args.indexOf('--account') + 1];
const command = args.slice(args.indexOf('gmail'));
const messages = JSON.parse(readFileSync(${JSON.stringify(fixturePath)}, 'utf8'))[account] ?? [];
const result = command[1] === 'messages'
  ? { messages: messages.map(({ id, threadId }) => ({ id, threadId })) }
  : command[1] === 'thread'
    ? { thread: { id: command[3], messages: messages.filter((message) => message.threadId === command[3]) } }
    : command[1] === 'labels'
      ? { labels: [] }
      : undefined;
if (!result) throw new Error('unexpected mailbox command: ' + command.join(' '));
process.stdout.write(JSON.stringify(result));
`);
  chmodSync(gogPath, 0o755);
  return { fixturePath, gogPath };
}

function createHarness(options: {
  pluginConfig: Record<string, unknown>;
  stateDir: string;
  onCommit?: (input: IngestMessageInput) => IngestCommitReceipt;
  onDispatch?: (input: DispatchAcceptedTurnInput & { signal?: AbortSignal }) => Promise<RunnerTurnResult>;
}) {
  const tools = new Map<string, OodaTool>();
  const rpcs = new Map<string, (params: unknown, ctx: { signal: AbortSignal }) => Promise<unknown> | unknown>();
  const abortedSessions: string[] = [];
  const commits: IngestMessageInput[] = [];
  const dispatches: Array<DispatchAcceptedTurnInput & { signal?: AbortSignal }> = [];
  const errors: string[] = [];
  let service: OodaService | undefined;
  let seq = 0;

  const host = {
    agentId: 'main',
    configPath: join(options.stateDir, 'ooda.json'),
    stateDir: options.stateDir,
    pluginConfig: options.pluginConfig,
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(message: string) { errors.push(message); },
    },
    registerRpc(method: string, handler: (params: unknown, ctx: { signal: AbortSignal }) => Promise<unknown> | unknown) {
      rpcs.set(method, handler);
    },
    commitIngress(input: IngestMessageInput): IngestCommitReceipt {
      commits.push(input);
      if (options.onCommit) return options.onCommit(input);
      seq += 1;
      return {
        accepted: true,
        eventId: `evt-${seq}`,
        sessionId: `sess-${seq}`,
        conversationId: `conv-${seq}`,
        seq,
      };
    },
    async dispatchTurn(input: DispatchAcceptedTurnInput & { signal?: AbortSignal }): Promise<RunnerTurnResult> {
      dispatches.push(input);
      if (options.onDispatch) return options.onDispatch(input);
      return {
        runId: `run-${seq}`,
        sessionId: input.sessionId,
        text: 'ok',
        aborted: false,
      } as RunnerTurnResult;
    },
    async abortSession(sessionId: string): Promise<boolean> {
      abortedSessions.push(sessionId);
      return true;
    },
  } as unknown as OodaHostContext;

  const api: OodaPluginApi = {
    host,
    registerTool(tool) { tools.set(tool.name, tool); },
    registerMedium() {},
    registerRunner() {},
    registerWakeContributor() {},
    registerObservationSink() {},
    registerService(svc) { service = svc; },
  };

  const plugin = createGogEmailWatchOodaPlugin();
  plugin.register(api);
  assert.ok(service, 'service registered');

  const callTool = async (name: string, params: Record<string, unknown>, sessionKey = 'agent:main:main') => {
    const tool = tools.get(name);
    assert.ok(tool, `tool registered: ${name}`);
    const ctx = {
      agentId: 'main',
      sessionId: 'sess-tool',
      sessionKey,
      conversationId: 'conv-tool',
      runId: 'run-tool',
      lane: 'subagent',
      principal: { medium: 'gog-email-watch', chatType: 'direct', senderVerified: true },
      workspace: options.stateDir,
    } as ToolCallContext;
    return tool.execute(params, ctx);
  };

  return { plugin, host, service: service!, tools, rpcs, commits, dispatches, abortedSessions, errors, callTool };
}

test('ooda adapter wires manifest, multi-mailbox isolation, tool context routing, and RPC status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gog-email-watch-ooda-'));
  const stateRoot = join(dir, 'state');
  const { fixturePath, gogPath } = writeFakeGog(dir);
  const accounts = ['first@example.com', 'second@example.com'];
  const broken = 'broken@example.com';

  const brokenDir = join(stateRoot, 'gog-email-watch', createHash('sha256').update(broken).digest('hex').slice(0, 16));
  mkdirSync(join(stateRoot, 'gog-email-watch'), { recursive: true });
  writeFileSync(brokenDir, 'not-a-directory');

  let harness!: ReturnType<typeof createHarness>;
  harness = createHarness({
    stateDir: stateRoot,
    pluginConfig: {
      ooda: { lane: 'subagent', model: 'gpt-6.3-astra', contextStrategy: 'situated' },
      mailboxes: [broken, ...accounts].map((account) => ({
        account,
        domains: ['example.com'],
        gogPath,
        pollIntervalSeconds: 1,
        settings: { reconcileIntervalSeconds: 1 },
      })),
    },
    async onDispatch(input) {
      const jobId = /^Job ID: ([a-f0-9]{24})$/m.exec(input.prompt)?.[1];
      assert.ok(jobId, 'prompt contains Job ID');
      const account = accounts.find((value) => input.sessionKey.includes(`:${value}:`));
      assert.ok(account, 'sessionKey contains account');
      const other = accounts.find((value) => value !== account)!;

      await assert.rejects(
        harness.callTool('gog_email_skip', { account: other, jobId, reason: 'cross-account' }, input.sessionKey),
        /conflicts/,
      );
      const context = await harness.callTool('gog_email_context', { jobId }, input.sessionKey);
      assert.ok(context.details && 'messages' in context.details);
      await harness.callTool('gog_email_skip', { jobId, reason: 'Handled via OODA' }, input.sessionKey);
      return { runId: 'r1', sessionId: input.sessionId, text: 'done', aborted: false } as RunnerTurnResult;
    },
  });

  assert.equal(oodaPlugin.manifest.id, 'gog-email-watch');
  assert.equal(harness.tools.size, 12);
  assert.equal(harness.tools.get('gog_email_status')?.readOnly, true);
  assert.equal(harness.tools.get('gog_email_context')?.readOnly, true);
  assert.equal(harness.tools.get('gog_email_reply')?.readOnly, undefined);
  assert.ok(harness.rpcs.has('gog-email-watch.status'));
  assert.ok(harness.rpcs.has('gog-email-watch.scan'));

  try {
    await harness.service.start();
    const getStatus = async () => (await harness.callTool('gog_email_status', {})).details as {
      running: boolean;
      mailboxes: Array<{ account: string; running: boolean; startupError?: string; lastPoll: number }>;
    };
    await waitFor(async () => (await getStatus()).mailboxes.filter((m) => accounts.includes(m.account)).every((m) => m.lastPoll > 0));

    const health = await getStatus();
    assert.equal(health.running, true);
    assert.equal(health.mailboxes.find((m) => m.account === broken)?.running, false);
    assert.ok(health.mailboxes.find((m) => m.account === broken)?.startupError);

    const rpcStatus = await harness.rpcs.get('gog-email-watch.status')!({}, { signal: new AbortController().signal }) as { running: boolean };
    assert.equal(rpcStatus.running, true);

    const mail = Object.fromEntries(accounts.map((account) => [account, [{
      id: 'aa01',
      threadId: 'bb01',
      internalDate: String(Date.now() + 1000),
      labelIds: ['INBOX'],
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: 'bek@example.com' },
          { name: 'To', value: account },
          { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=example.com' },
        ],
        body: { data: Buffer.from('Please handle this request').toString('base64url') },
      },
    }]]));
    writeFileSync(fixturePath, JSON.stringify(mail));

    await waitFor(() => harness.dispatches.length === 2);
    assert.equal(harness.dispatches[0].lane, 'subagent');
    assert.equal(harness.dispatches[0].model, 'gpt-6.3-astra');
    assert.equal(harness.dispatches[0].contextStrategy, 'situated');

    for (const account of accounts) {
      await waitFor(async () => {
        const res = await harness.callTool('gog_email_inspect', { account, id: 'aa01' });
        const list = (res.details as { value?: Array<{ job?: { status?: string }; message?: { status?: string } }> })?.value;
        return list?.[0]?.job?.status === 'skipped';
      });
    }
  } finally {
    await harness.service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ooda adapter survives waitForRun timeout polls and no-op config reloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gog-email-watch-ooda-edge-'));
  const stateRoot = join(dir, 'state');
  const { fixturePath, gogPath } = writeFakeGog(dir);
  const account = 'agent@example.com';

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  let harness!: ReturnType<typeof createHarness>;
  harness = createHarness({
    stateDir: stateRoot,
    pluginConfig: {
      account,
      domains: ['example.com'],
      gogPath,
      pollIntervalSeconds: 1,
      settings: { reconcileIntervalSeconds: 1, agentWaitTimeoutSeconds: 1 },
    },
    async onDispatch(input) {
      await turnGate;
      const jobId = /^Job ID: ([a-f0-9]{24})$/m.exec(input.prompt)?.[1];
      assert.ok(jobId);
      await harness.callTool('gog_email_skip', { jobId, reason: 'completed after slow turn' }, input.sessionKey);
      return { runId: 'r-slow', sessionId: input.sessionId, text: 'ok', aborted: false } as RunnerTurnResult;
    },
  });

  try {
    await harness.service.start();
    await waitFor(async () => {
      const s = (await harness.callTool('gog_email_status', {})).details as { lastPoll?: number };
      return (s.lastPoll ?? 0) > 0;
    });

    // No-op config reload must not disturb running watcher.
    await harness.service.onConfigReload?.({
      account,
      domains: ['example.com'],
      gogPath,
      pollIntervalSeconds: 1,
      settings: { reconcileIntervalSeconds: 1, agentWaitTimeoutSeconds: 1 },
    });

    writeFileSync(fixturePath, JSON.stringify({
      [account]: [{
        id: 'cc01',
        threadId: 'dd01',
        internalDate: String(Date.now() + 1000),
        labelIds: ['INBOX'],
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: 'bek@example.com' },
            { name: 'To', value: account },
            { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=example.com' },
          ],
          body: { data: Buffer.from('Slow request').toString('base64url') },
        },
      }],
    }));

    await waitFor(() => harness.dispatches.length === 1);
    // Let waitForRun hit at least one 1s observation timeout while the turn is still running.
    await new Promise((resolve) => setTimeout(resolve, 1300));
    releaseTurn();

    await waitFor(async () => {
      const res = await harness.callTool('gog_email_inspect', { id: 'cc01' });
      const list = (res.details as { value?: Array<{ job?: { status?: string } }> })?.value;
      return list?.[0]?.job?.status === 'skipped';
    });
  } finally {
    await harness.service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ooda adapter fails closed on aborted/duplicate turns and aborts active sessions on stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gog-email-watch-ooda-failclosed-'));
  const stateRoot = join(dir, 'state');
  const { fixturePath, gogPath } = writeFakeGog(dir);
  const account = 'agent@example.com';

  // Case 1: commitIngress returns accepted=false -> job enters needs_review without dispatching.
  const dupHarness = createHarness({
    stateDir: join(stateRoot, 'dup'),
    pluginConfig: { account, domains: ['example.com'], gogPath, pollIntervalSeconds: 1, settings: { reconcileIntervalSeconds: 1 } },
    onCommit: () => ({ accepted: false, eventId: '', sessionId: 's-dup', conversationId: 'c-dup', seq: 0 }),
  });
  try {
    await dupHarness.service.start();
    await waitFor(async () => ((await dupHarness.callTool('gog_email_status', {})).details as { lastPoll?: number }).lastPoll! > 0);
    writeFileSync(fixturePath, JSON.stringify({
      [account]: [{
        id: 'ee01', threadId: 'ff01', internalDate: String(Date.now() + 1000), labelIds: ['INBOX'],
        payload: { mimeType: 'text/plain', headers: [
          { name: 'From', value: 'bek@example.com' }, { name: 'To', value: account },
          { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=example.com' },
        ], body: { data: Buffer.from('Duplicate ingress test').toString('base64url') } },
      }],
    }));
    await waitFor(async () => {
      const res = await dupHarness.callTool('gog_email_inspect', { id: 'ee01' });
      const list = (res.details as { value?: Array<{ job?: { status?: string } }> })?.value;
      return list?.[0]?.job?.status === 'needs_review';
    });
    assert.equal(dupHarness.dispatches.length, 0);
  } finally {
    await dupHarness.service.stop();
  }

  // Case 2: stop() aborts in-flight OODA session cleanly.
  const abortHarness = createHarness({
    stateDir: join(stateRoot, 'abort'),
    pluginConfig: { account, domains: ['example.com'], gogPath, pollIntervalSeconds: 1, settings: { reconcileIntervalSeconds: 1 } },
    onDispatch: (input) => new Promise<RunnerTurnResult>((resolve) => {
      input.signal?.addEventListener('abort', () => resolve({ runId: 'r-ab', sessionId: input.sessionId, text: '', aborted: true } as RunnerTurnResult), { once: true });
    }),
  });
  try {
    writeFileSync(fixturePath, '{}');
    await abortHarness.service.start();
    await waitFor(async () => ((await abortHarness.callTool('gog_email_status', {})).details as { lastPoll?: number }).lastPoll! > 0);
    writeFileSync(fixturePath, JSON.stringify({
      [account]: [{
        id: 'ee02', threadId: 'ff02', internalDate: String(Date.now() + 1000), labelIds: ['INBOX'],
        payload: { mimeType: 'text/plain', headers: [
          { name: 'From', value: 'bek@example.com' }, { name: 'To', value: account },
          { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=example.com' },
        ], body: { data: Buffer.from('In-flight stop abort test').toString('base64url') } },
      }],
    }));
    await waitFor(() => abortHarness.dispatches.length === 1);
    await abortHarness.service.stop();
    assert.equal(abortHarness.abortedSessions.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ooda adapter rejects invalid ooda config options, string decisionModel, preserves watchers on failed reload, and scopes mail-wake sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gog-email-watch-ooda-guard-'));
  const stateRoot = join(dir, 'state');
  const { gogPath } = writeFakeGog(dir);

  // 1. Unknown ooda option fails validation.
  const badCfg = createHarness({
    stateDir: join(stateRoot, 'bad'),
    pluginConfig: { account: 'agent@example.com', domains: ['example.com'], ooda: { unknownKey: true } },
  });
  await assert.rejects(() => badCfg.service.start(), /unknown ooda option/);

  // 2. String triage.decisionModel is rejected explicitly under OODA.
  const stringModel = createHarness({
    stateDir: join(stateRoot, 'str-model'),
    pluginConfig: {
      account: 'agent@example.com',
      domains: ['example.com'],
      gogPath,
      triage: { decisionModel: 'liquid/d1.2-ultra', policy: { prompt: 'triage', deletePrompt: '', queueMinutes: 5, labels: [{ name: 'A', description: 'a', action: 'skip' }] } },
    },
  });
  await assert.rejects(() => stringModel.service.start(), /string triage\.decisionModel is not supported under OODA/);

  // 3. Failed reload keeps existing watchers running; mail-wake sessions cannot run admin tools or read other mailboxes.
  const accounts = ['first@example.com', 'second@example.com'];
  const validConfig = {
    mailboxes: accounts.map((account) => ({ account, domains: ['example.com'], gogPath, pollIntervalSeconds: 1 })),
  };
  const live = createHarness({ stateDir: join(stateRoot, 'live'), pluginConfig: validConfig });
  try {
    await live.service.start();
    await waitFor(async () => {
      const s = (await live.callTool('gog_email_status', {})).details as { mailboxes?: Array<{ lastPoll: number }> };
      return !!s.mailboxes?.every((m) => m.lastPoll > 0);
    });

    // Bad reload throws AND leaves live mailboxes running.
    await assert.rejects(async () => { await live.service.onConfigReload!({ ooda: { lane: 'bogus' }, ...validConfig }); }, /ooda\.lane/);
    const afterFailedReload = (await live.callTool('gog_email_status', {})).details as { running: boolean; mailboxes: unknown[] };
    assert.equal(afterFailedReload.running, true);
    assert.equal(afterFailedReload.mailboxes.length, 2);

    // Reverting to original valid config (with reordered keys) is a clean no-op and stays running.
    await live.service.onConfigReload!({ mailboxes: validConfig.mailboxes });
    assert.equal(((await live.callTool('gog_email_status', {})).details as { running: boolean }).running, true);

    // Mail-wake session: status is scoped to its own mailbox (no mailboxes array from other accounts), and admin tools are blocked.
    const mailSession = 'agent:main:gog-email-watch:first@example.com:thread-1';
    const scopedStatus = (await live.callTool('gog_email_status', {}, mailSession)).details as { account?: string; mailboxes?: unknown };
    assert.equal(scopedStatus.account, 'first@example.com');
    assert.equal(scopedStatus.mailboxes, undefined);

    for (const adminTool of ['gog_email_scan', 'gog_email_policy_update', 'gog_email_policy_preview', 'gog_email_resolve']) {
      const tool = live.tools.get(adminTool)!;
      assert.equal(tool.isAvailable?.({ sessionKey: mailSession } as never), false, `${adminTool} hidden in mail wake`);
      assert.equal(tool.isAvailable?.({ sessionKey: 'agent:main:main' } as never), true, `${adminTool} available in operator session`);
      await assert.rejects(
        live.callTool(adminTool, { jobId: 'x', note: 'y', from: '2026-01-01', to: '2026-01-02', expectedVersion: 1, settings: {} }, mailSession),
        /not available inside an automated mail-wake session/,
      );
    }
  } finally {
    await live.service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
