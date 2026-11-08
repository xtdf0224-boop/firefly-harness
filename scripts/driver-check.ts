/* Headless check of the command-line drivers and what live.ts does with them: npm run check:driver
   Codex and Claude Code are driven through the real electron/ai drivers, with a tiny fake CLI that
   prints recorded JSON lines (nothing talks to a model). The same fake sits behind a fake desktop
   bridge, so the real live.ts runs a chat and a work run against it: a session the CLI has lost, the
   system prompt that must not change from turn to turn, the permission check, the history sent to an
   API model, and which program path a task is given. The ACP driver (Kimi Code, Qwen Code, MiniMax Code)
   runs against a fake agent that sends a call's arguments after the call, as those agents do. Plain
   assertions, no test runner. */
import { hooks } from './driver-check-env';
import { acpPermissionChecks } from './acp-permission-check';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { systemPrompt, whenText } from '../src/lib/persona';
import type { StartSpec } from '../src/lib/desktop';
import type { Message, Run, Task, TaskEngine, ToolPermission } from '../src/lib/types';
import { actions } from '../src/state/actions';
import * as live from '../src/state/live';
import { modelActions } from '../src/state/models';
import { emptyState } from '../src/state/seed';
import { store } from '../src/state/store';

let failures = 0;
function expect(label: string, cond: boolean, extra = '') {
  console.log(`${cond ? '  ok ' : '  FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}
function eq<T>(label: string, actual: T, expected: T) {
  const same = isDeepStrictEqual(actual, expected);
  expect(label, same, same ? '' : `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

/* ───────────────────────── the fake CLI ───────────────────────── */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-driver-check-'));
const logFile = path.join(dir, 'calls.jsonl');
const work = path.join(dir, 'work');
fs.mkdirSync(work);

// Behaves like Claude Code (stream-json on stdin and stdout) or Codex (`exec`, the prompt on stdin), by its arguments.
// FAKE_MODE picks what it does; every call is appended to FAKE_LOG.
fs.writeFileSync(path.join(dir, 'fake-cli.cjs'), `
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const claude = args.includes('--output-format');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const calls = () => { try { return fs.readFileSync(env.FAKE_LOG, 'utf8').split('\\n').filter(Boolean).length; } catch { return 0; } };
let input = '';
let began = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; if (claude && input.includes('\\n')) begin(); });
process.stdin.on('end', () => { if (claude) process.exit(0); begin(); });
function begin() { if (began) return; began = true; run(); }
function run() {
  const n = calls() + 1;
  const at = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
  const resumed = claude ? at('--resume') : (args[0] === 'exec' && args[1] === 'resume' ? args[args.length - 2] : '');
  const prompt = claude ? JSON.parse(input.split('\\n')[0]).message.content[0].text : input;
  const sf = at('--append-system-prompt-file');
  const system = sf ? fs.readFileSync(sf, 'utf8') : '';
  fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ n, args, resumed, prompt, system }) + '\\n');
  const mode = env.FAKE_MODE || 'ok';
  if (claude) {
    const sid = 'sess-' + n;
    const lost = 'No conversation found with session ID: ' + resumed;
    if (resumed && mode === 'lose-stderr') { process.stderr.write(lost + '\\n'); process.exit(1); }
    const losing = resumed && (mode === 'lose' || mode === 'lose-always') && (!env.FAKE_LOSE || prompt.includes(env.FAKE_LOSE));
    if (losing) return out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [lost], session_id: 'junk-id', queued_turn_count: 0 });
    if (mode === 'lose-always' && !resumed) return out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [lost], session_id: sid, queued_turn_count: 0 });
    if ((mode === 'perm' || mode === 'perm-plain') && prompt.includes('现在执行第')) {
      // A PowerShell write that Claude Code's own safety check flagged (or, in perm-plain, an ordinary request), asked while the step runs.
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
      out({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'PowerShell', tool_use_id: 'tu-1', input: { command: 'Set-Content settings.local.json x' }, decision_reason: 'Claude requested permissions to write to settings.local.json', blocked_path: mode === 'perm' ? env.FAKE_BLOCKED : '' } });
      return setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: '完成。小结：做好了', session_id: sid, queued_turn_count: 0 }), 600);
    }
    if (mode === 'errors') return out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom 1', 'boom 2'], session_id: sid, queued_turn_count: 0 });
    if (mode === 'bare') return out({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: sid, queued_turn_count: 0 });
    const text = prompt.includes('\`\`\`json') ? '好的。\\n\`\`\`json\\n{"steps":[{"title":"第一步","detail":"做点什么","agent":"orchestrator"}]}\\n\`\`\`'
      : prompt.includes('现在执行第') ? '完成。\\n小结：做好了' : '你好，这是第 ' + n + ' 次回复';
    out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
    return out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, queued_turn_count: 0, usage: { input_tokens: 10, output_tokens: 5 } });
  }
  const usage = { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 };
  const reply = () => out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '答好了' } });
  if (mode === 'reconnect') {
    out({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
    out({ type: 'thread.started', thread_id: 'th-1' });
    out({ type: 'error', message: 'Reconnecting... 2/5 (stream disconnected before completion)' });
    reply();
    out({ type: 'turn.completed', usage });
    process.exit(0);
  }
  if (mode === 'recovered') {
    // One blip, then a stream that recovers (no event) and stays quiet for longer than the gap, then another blip.
    out({ type: 'thread.started', thread_id: 'th-1' });
    out({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
    setTimeout(() => {
      out({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' });
      setTimeout(() => { reply(); out({ type: 'turn.completed', usage }); process.exit(0); }, 20);
    }, 300);
    return;
  }
  if (mode === 'fail') { out({ type: 'thread.started', thread_id: 'th-1' }); out({ type: 'error', message: 'bad key' }); out({ type: 'turn.failed', error: { message: 'bad key' } }); process.exit(1); }
  if (mode === 'exit-error') { out({ type: 'error', message: 'out of quota' }); process.exit(1); }
  if (mode === 'lost') { process.stderr.write('Error: thread/resume: thread/resume failed: no rollout found for thread id ' + resumed + '\\n'); process.exit(1); }
  if (mode === 'forever') { setInterval(() => out({ type: 'error', message: 'Reconnecting... waiting for network (Connection failed)' }), 15); return; }
  out({ type: 'thread.started', thread_id: 'th-1' });
  reply();
  out({ type: 'turn.completed', usage });
  process.exit(0);
}
`);
const isWin = process.platform === 'win32';
const fakeExe = path.join(dir, isWin ? 'fake.cmd' : 'fake.sh');
fs.writeFileSync(fakeExe, isWin ? `@"${process.execPath}" "%~dp0fake-cli.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake-cli.cjs')}" "$@"\n`);
if (!isWin) fs.chmodSync(fakeExe, 0o755);

// Speaks ACP over stdio with the message shapes of Kimi Code 2.1.1 (as a real run sent them, 2026-11-04), Qwen Code and MiniMax
// Code (read from their sources, 2026-11-04). FAKE_MODE picks the scenario, FAKE_CMD / FAKE_PATH / FAKE_CWD what it runs, writes or
// runs in; each answer to a permission request is appended to FAKE_LOG. FAKE_DIRECT runs the scenario whatever the prompt.
fs.writeFileSync(path.join(dir, 'fake-acp.cjs'), String.raw`
const fs = require('node:fs');
const env = process.env;
const CMD = env.FAKE_CMD || 'git status';
const FENCE = String.fromCharCode(96).repeat(3);
const out = (o) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, o)) + '\n');
const update = (sid, u) => out({ method: 'session/update', params: { sessionId: sid, update: u } });
const textOf = (t) => [{ type: 'content', content: { type: 'text', text: t } }];
const OPTIONS = [
  { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
  { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];
const waiting = new Map();
let nextId = 1000;
function ask(sid, toolCall) {
  const id = ++nextId;
  return new Promise((resolve) => { waiting.set(id, resolve); out({ id, method: 'session/request_permission', params: { sessionId: sid, options: OPTIONS, toolCall } }); });
}
function settle(sid, id, answer, before) {
  const choice = answer && answer.outcome && answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled';
  fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ mode: env.FAKE_MODE, choice }) + '\n');
  if (before) before();
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: choice === 'approve_once' ? 'completed' : 'failed', content: textOf(choice === 'approve_once' ? 'On branch main' : 'rejected') });
}
// Kimi Code 2.1.1 on the wire: the call is created from the first streamed argument delta (no rawInput, the tool's name as the
// title); every update after it carries all of the arguments' JSON so far as its only text; the permission request has only the id,
// the name and a sentence; rawInput (with the final kind and title) comes once the call runs, after the answer.
const kimiStream = (sid, id, title, kind, args, raw) => {
  const text = raw === undefined ? JSON.stringify(args) : raw;
  update(sid, { sessionUpdate: 'tool_call', toolCallId: id, title, kind, status: 'pending', content: textOf(text.slice(0, 3)) });
  for (let n = 10; n < text.length; n += 10) update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: textOf(text.slice(0, n)) });
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', content: textOf(text) });
};
const kimiRun = (sid, id, kind, args, what) => update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, title: what, kind, status: 'in_progress', rawInput: args, content: textOf(JSON.stringify(args)) });
const cut = (cmd) => (cmd.length > 50 ? cmd.slice(0, 50) + '…' : cmd);
const kimiAsk = (sid, id, title, what, extra) => ask(sid, { toolCallId: id, title, content: (extra || []).concat(textOf('Requesting approval to ' + what)) });
/** A Bash call the Kimi way; said: the command Kimi's sentence names (the real one unless a scenario says otherwise). */
async function kimiBash(sid, id, args, opts) {
  const o = opts || {};
  const what = 'Running: ' + cut(o.said || args.command);
  kimiStream(sid, id, o.firstTitle || 'Bash', o.firstKind || 'execute', args, o.raw);
  const answer = await kimiAsk(sid, id, 'Bash', what);
  settle(sid, id, answer, () => kimiRun(sid, id, 'execute', args, what));
}
const scenarios = {
  async kimi(sid) { await kimiBash(sid, 't1:call_1', { command: CMD, cwd: env.FAKE_CWD || process.cwd() }); },
  // The first delta had no tool name yet: Kimi creates the call as "tool", kind other.
  async unnamed(sid) { await kimiBash(sid, 't1:call_3', { command: CMD }, { firstTitle: 'tool', firstKind: 'other' }); },
  // The stream breaks off before the JSON is whole: nothing to judge the command by.
  async blind(sid) { await kimiBash(sid, 't1:call_4', { command: CMD }, { raw: '{"command": "' + CMD }); },
  // The streamed arguments and Kimi's sentence disagree: the stream is not believed.
  async mismatch(sid) { await kimiBash(sid, 't1:call_6', { command: CMD }, { said: 'rm -rf .' }); },
  // A Kimi write: the path is in the streamed arguments and in its sentence.
  async write(sid) {
    const id = 't1:call_5';
    const args = { path: env.FAKE_PATH, content: 'x' };
    kimiStream(sid, id, 'Write', 'edit', args);
    const answer = await kimiAsk(sid, id, 'Write', 'Writing ' + env.FAKE_PATH);
    settle(sid, id, answer, () => kimiRun(sid, id, 'edit', args, 'Writing ' + env.FAKE_PATH));
  },
  // A Kimi edit whose streamed text is not whole: its request still shows the file as a diff under the full path.
  async edit(sid) {
    const id = 't1:call_7';
    kimiStream(sid, id, 'Edit', 'edit', null, '{"path": "a.md", "old_str');
    const diff = [{ type: 'diff', path: env.FAKE_PATH, oldText: 'a', newText: 'b' }];
    settle(sid, id, await kimiAsk(sid, id, 'Edit', 'Editing a.md', diff));
  },
  // An agent that sends rawInput in an update before it asks, then a progress line (Kimi sets the title to one) and an empty
  // rawInput between the arguments and the question.
  async noise(sid) {
    const id = 't1:call_2';
    update(sid, { sessionUpdate: 'tool_call', toolCallId: id, title: 'Bash', kind: 'execute', status: 'pending' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, title: 'Bash', kind: 'execute', status: 'in_progress', rawInput: { command: CMD } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, title: 'Running…' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', rawInput: {} });
    settle(sid, id, await ask(sid, { toolCallId: id, title: 'Bash' }));
  },
  // Qwen Code: a preparing tool_call with rawInput {} while the model writes the call, a permission request with its own rawInput,
  // kind and title, then the start as a tool_call_update.
  async qwen(sid) {
    const id = 'run_shell_command-1';
    const meta = { toolName: 'run_shell_command' };
    update(sid, { sessionUpdate: 'tool_call', toolCallId: id, status: 'pending', title: 'Shell', kind: 'execute', rawInput: {}, content: [], locations: [], _meta: meta });
    const answer = await ask(sid, { toolCallId: id, status: 'pending', title: CMD, kind: 'execute', rawInput: { command: CMD }, content: [], locations: [], _meta: meta });
    settle(sid, id, answer, () => update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', title: 'Shell: ' + CMD, kind: 'execute', rawInput: { command: CMD }, content: [], locations: [], _meta: meta }));
  },
  // MiniMax Code: tool_call without rawInput while the arguments stream, rawInput in an update with no kind or title, and a
  // permission request under its own id (not the call's) with name, kind and rawInput.
  async minimax(sid) {
    const id = 'toolu_7';
    update(sid, { sessionUpdate: 'tool_call', toolCallId: id, title: 'bash', name: 'bash', kind: 'execute', status: 'pending' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'pending', rawInput: { command: CMD } });
    settle(sid, id, await ask(sid, { toolCallId: 'permission-1', title: 'bash', name: 'bash', kind: 'execute', status: 'pending', rawInput: { command: CMD } }));
  },
};
async function prompt(m) {
  const sid = m.params.sessionId;
  const text = (m.params.prompt || []).map((p) => p.text || '').join('\n');
  const say = (t) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
  if (env.FAKE_DIRECT || text.includes('现在执行第')) { await scenarios[env.FAKE_MODE](sid); say('完成。\n小结：做好了'); }
  else if (text.includes(FENCE + 'json')) say('好的。\n' + FENCE + 'json\n{"steps":[{"title":"第一步","detail":"做点什么","agent":"orchestrator"}]}\n' + FENCE);
  else say('汇报：都做完了。');
  out({ id: m.id, result: { stopReason: 'end_turn' } });
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (d) => {
  buf += d;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === undefined) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m.result); } continue; }
    if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === 'session/new') out({ id: m.id, result: { sessionId: 'acp-1' } });
    else if (m.method === 'session/load') out({ id: m.id, result: {} });
    else if (m.method === 'session/prompt') prompt(m);
    else if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'not here' } });
  }
});
`);
const fakeAcpExe = path.join(dir, isWin ? 'fake-acp.cmd' : 'fake-acp.sh');
fs.writeFileSync(fakeAcpExe, isWin ? `@"${process.execPath}" "%~dp0fake-acp.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake-acp.cjs')}" "$@"\n`);
if (!isWin) fs.chmodSync(fakeAcpExe, 0o755);

const calls = (): Array<{ n: number; args: string[]; resumed: string; prompt: string; system: string }> => {
  try { return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const resetCalls = () => fs.rmSync(logFile, { force: true });

const req = createRequire(path.join(process.cwd(), 'package.json'));
type Ev = Record<string, unknown> & { type: string };
type Driver = (spec: Record<string, unknown>, emit: (ev: Ev) => void) => { done: Promise<void> };
const { runClaude } = req('./electron/ai/claude.cjs') as { runClaude: Driver };
const { runCodex } = req('./electron/ai/codex.cjs') as { runCodex: Driver };

/** Run a driver to its last event. */
async function drive(run: Driver, spec: Record<string, unknown>, mode: string) {
  resetCalls();
  const events: Ev[] = [];
  const ctl = run({ exe: fakeExe, cwd: work, prompt: '你好', env: { FAKE_MODE: mode, FAKE_LOG: logFile }, access: 'chat', sandbox: 'read-only', ...spec }, (ev) => events.push(ev));
  await Promise.race([ctl.done, new Promise((_, no) => setTimeout(() => no(new Error(`driver hung (${mode})`)), 20000))]);
  const end = events.find((e) => e.type === 'done' || e.type === 'error');
  return { events, end, notices: events.filter((e) => e.type === 'notice') };
}

/* ───────────────────────── Codex ───────────────────────── */

console.log('Codex: errors and completion');
{
  const r = await drive(runCodex, {}, 'reconnect');
  eq('a stream that dropped and reconnected is a finished turn', [r.end?.type, r.end?.text], ['done', '答好了']);
  eq('each reconnect is a warning, not a red error', r.notices.map((n) => n.level), ['warn', 'warn']);
  expect('…no error event comes out of it', !r.events.some((e) => e.type === 'error'));
}
{
  // The stream recovered after the first notice (Codex prints nothing for that) and stayed quiet longer than half the limit.
  const r = await drive(runCodex, { reconnectLimitMs: 200 }, 'recovered');
  eq('a later blip after a long quiet stretch starts a new streak: the turn is done', [r.end?.type, r.end?.text], ['done', '答好了']);
}
{
  const r = await drive(runCodex, {}, 'fail');
  eq('turn.failed fails the turn with its message', [r.end?.type, r.end?.message, r.end?.code], ['error', 'bad key', 'EXIT_1']);
}
{
  const r = await drive(runCodex, {}, 'exit-error');
  eq('a non-zero exit after a bare error event uses that error as the reason', [r.end?.type, r.end?.message], ['error', 'out of quota']);
}
{
  const r = await drive(runCodex, { sessionId: 'th-old' }, 'lost');
  eq('resuming a thread Codex no longer has is reported as a lost session', [r.end?.type, r.end?.code], ['error', 'SESSION_LOST']);
  expect('…with the CLI\'s own words', /no rollout found/.test(String(r.end?.message)));
  const r2 = await drive(runCodex, {}, 'lost');
  expect('without a session to resume the same failure is an ordinary exit error', r2.end?.code === 'EXIT_1');
}
{
  const t0 = Date.now();
  const r = await drive(runCodex, { reconnectLimitMs: 120 }, 'forever');
  eq('endless 「Reconnecting…」 is cut off with a clear message', [r.end?.type, r.end?.code], ['error', 'NETWORK']);
  expect('…which says what to check', /网络|代理/.test(String(r.end?.message)));
  expect('…and does not wait for ever', Date.now() - t0 < 15000);
}

/* ───────────────────────── Claude Code ───────────────────────── */

console.log('Claude Code: failed results and lost sessions');
{
  const r = await drive(runClaude, {}, 'ok');
  eq('a normal turn is done', [r.end?.type, r.end?.text], ['done', '你好，这是第 1 次回复']);
}
{
  const r = await drive(runClaude, {}, 'errors');
  eq('a failed result without text reports what is in errors', [r.end?.type, r.end?.message, r.end?.code], ['error', 'boom 1\nboom 2', 'error_during_execution']);
}
{
  const r = await drive(runClaude, {}, 'bare');
  eq('with nothing else the subtype is the message', [r.end?.message, r.end?.code], ['error_max_turns', 'error_max_turns']);
}
{
  const r = await drive(runClaude, { sessionId: 'sess-old' }, 'lose');
  eq('--resume of a session Claude no longer has is a lost session', [r.end?.type, r.end?.code], ['error', 'SESSION_LOST']);
  expect('…and its message is the readable one', /No conversation found/.test(String(r.end?.message)));
  eq('…it was asked to resume that id', calls()[0].resumed, 'sess-old');
}
{
  const r = await drive(runClaude, { sessionId: 'sess-old' }, 'lose-stderr');
  eq('the same said only on stderr is recognised too', [r.end?.type, r.end?.code], ['error', 'SESSION_LOST']);
  const r2 = await drive(runClaude, {}, 'lose-always');
  expect('with no session to resume, "No conversation found" is not a lost session', r2.end?.code !== 'SESSION_LOST', String(r2.end?.code));
}

/* ───────────────────────── ACP: arguments that come after the call ───────────────────────── */

type AcpCtl = { done: Promise<void>; answer: (requestId: string, decision: string) => void };
const { runAcp } = req('./electron/ai/acp.cjs') as { runAcp: (spec: Record<string, unknown>, emit: (ev: Ev) => void) => AcpCtl };
/** What the fake ACP agent was answered, in order. */
const acpChoices = () => (calls() as unknown as Array<{ choice: string }>).map((l) => l.choice);
const inputOf = (e?: Ev) => (e?.input ?? {}) as Record<string, unknown>;

/** Run the ACP driver against the fake agent, allowing every request, to its last event. */
async function driveAcp(scenario: string, env: Record<string, string> = {}) {
  resetCalls();
  const events: Ev[] = [];
  const ctl: AcpCtl = runAcp({ exe: fakeAcpExe, args: ['acp'], cwd: work, prompt: '开始', label: 'Kimi Code', access: 'work', env: { FAKE_MODE: scenario, FAKE_LOG: logFile, FAKE_DIRECT: '1', ...env } }, (ev) => {
    events.push(ev);
    if (ev.type === 'permission') setTimeout(() => ctl.answer(String(ev.requestId), 'allow'), 0);
  });
  await Promise.race([ctl.done, new Promise((_, no) => setTimeout(() => no(new Error(`ACP driver hung (${scenario})`)), 20000))]);
  return { events, end: events.find((e) => e.type === 'done' || e.type === 'error'), tools: events.filter((e) => e.type === 'tool'), asks: events.filter((e) => e.type === 'permission') };
}

console.log('ACP: a call whose arguments come after it');
{
  const r = await driveAcp('kimi');
  eq('Kimi Code: the call is shown at once without arguments, and again when its rawInput comes (after the answer)', r.tools.map((t) => [t.callId, t.name, t.input]), [['t1:call_1', 'shell', {}], ['t1:call_1', 'shell', { command: 'git status', cwd: work }]]);
  eq('…its permission request (no rawInput) gets the command from the streamed arguments', [r.asks.length, r.asks[0]?.name, inputOf(r.asks[0]).command, inputOf(r.asks[0]).cwd], [1, 'shell', 'git status', work]);
  eq('…titled with what Kimi says it asks, and with the folder the command runs in as a place', [r.asks[0]?.title, r.asks[0]?.paths], ['Running: git status', [work]]);
  expect('…and, the command known, it is not marked mustAsk', r.asks[0]?.mustAsk === undefined && r.asks[0]?.reason === undefined);
  eq('…Kimi was answered with its allow-once option', acpChoices(), ['approve_once']);
  eq('…the call ends well and the turn is done', [r.events.find((e) => e.type === 'tool-end')?.ok, r.end?.type], [true, 'done']);
}
{
  const long = 'git log --oneline --decorate --graph --all --date-order -n 20';
  const r = await driveAcp('kimi', { FAKE_CMD: long });
  eq('a command over 50 characters (Kimi\'s sentence cuts it, with …) still comes whole from the stream', [inputOf(r.asks[0]).command, r.asks[0]?.title, r.asks[0]?.mustAsk], [long, `Running: ${long.slice(0, 50)}…`, undefined]);
}
{
  const r = await driveAcp('mismatch');
  expect('streamed arguments that Kimi\'s sentence does not name are not believed: no command, mustAsk', !inputOf(r.asks[0]).command && r.asks[0]?.mustAsk === true);
  eq('…the card is titled with what Kimi says it will run', r.asks[0]?.title, 'Running: rm -rf .');
}
{
  const r = await driveAcp('blind');
  expect('a stream that never became whole JSON gives no command: mustAsk', r.asks[0]?.mustAsk === true && !inputOf(r.asks[0]).command);
  expect('…with the reason: no command text, so it cannot be told from a Git 操作', /^Kimi Code 没有发来这条命令的原文，看不出它是不是 Git 操作/.test(String(r.asks[0]?.reason)), String(r.asks[0]?.reason));
  eq('…the arguments that come after the answer still reach the page', inputOf(r.tools.at(-1)).command, 'git status');
}
{
  const r = await driveAcp('unnamed');
  eq('a call created before its tool name was known is shown again once it is', r.tools.map((t) => t.name), ['tool', 'shell']);
  eq('…asked about as a command named by its title, with the streamed command', [r.asks[0]?.name, inputOf(r.asks[0]).command, r.asks[0]?.mustAsk], ['Bash', 'git status', undefined]);
}
{
  const r = await driveAcp('noise');
  eq('an agent\'s rawInput before the question: a progress title and an empty rawInput after it do not wipe it', [inputOf(r.asks[0]).command, r.asks[0]?.name, r.asks[0]?.title], ['git status', 'shell', 'Bash']);
  eq('…and are not shown as the call again', r.tools.length, 2);
}
{
  const file = path.join(dir, 'elsewhere', 'a.txt');
  const r = await driveAcp('write', { FAKE_PATH: file });
  eq('a Kimi write is asked about with the streamed path, as input and as a place', [r.asks[0]?.name, inputOf(r.asks[0]).path, r.asks[0]?.paths], ['write_file', file, [file]]);
  expect('…not mustAsk: its arguments are known', r.asks[0]?.mustAsk === undefined);
}
{
  const file = path.join(dir, 'elsewhere', 'a.md');
  const r = await driveAcp('edit', { FAKE_PATH: file });
  eq('a Kimi edit with no whole arguments still names its file: the diff\'s full path and the one in its sentence', r.asks[0]?.paths, [file, 'a.md']);
  expect('…and it is mustAsk (no arguments)', r.asks[0]?.mustAsk === true && /没有发来这次调用的参数/.test(String(r.asks[0]?.reason)));
}
{
  const r = await driveAcp('qwen');
  eq('Qwen Code: the preparing call (rawInput {}) is shown, then again with the arguments', r.tools.map((t) => [t.name, t.input]), [['shell', {}], ['shell', { command: 'git status' }]]);
  eq('…its permission request uses its own rawInput', [r.asks[0]?.name, inputOf(r.asks[0]).command, r.asks[0]?.mustAsk], ['shell', 'git status', undefined]);
}
{
  const r = await driveAcp('minimax');
  eq('MiniMax Code: rawInput in an update without kind or title fills the call in', r.tools.map((t) => [t.callId, t.name, t.input]), [['toolu_7', 'shell', {}], ['toolu_7', 'shell', { command: 'git status' }]]);
  eq('…its permission request (under its own id) carries the command', [r.asks[0]?.callId, r.asks[0]?.name, inputOf(r.asks[0]).command, r.asks[0]?.mustAsk], ['permission-1', 'shell', 'git status', undefined]);
}

/* ───────────────────────── the system prompt stays put ───────────────────────── */

// The fake bridge runs the real driver behind a fake CLI, and records what live.ts asked for.
const started: StartSpec[] = [];
let mode = 'ok';
let loseOn = '';
let streamSeq = 0;
// An ACP stream (Kimi Code…) runs the real ACP driver against the fake agent; the page's answers go back to that driver.
let acpCmd = 'git status';
let acpPath = '';
let acpCwd = '';
const acpStreams = new Map<string, AcpCtl>();
hooks.onAnswer = (id, requestId, decision) => acpStreams.get(id)?.answer(requestId, decision);
hooks.start = async (spec: StartSpec) => {
  const id = `st${++streamSeq}`;
  started.push(spec);
  const acp = spec.driver === 'acp';
  const env: Record<string, string> = { ...spec.env, FAKE_MODE: mode, FAKE_LOG: logFile, FAKE_BLOCKED: path.join(work, '.claude', 'settings.local.json') };
  if (loseOn) env.FAKE_LOSE = loseOn;
  if (acp) Object.assign(env, { FAKE_CMD: acpCmd, FAKE_PATH: acpPath, FAKE_CWD: acpCwd });
  setTimeout(() => {
    const emit = (ev: Ev) => hooks.handlers.forEach((h) => h({ id, ...ev }));
    const base = { ...spec, cwd: work, env, access: spec.access ?? 'work' } as unknown as Record<string, unknown>;
    if (acp) acpStreams.set(id, runAcp({ ...base, exe: fakeAcpExe, args: ['acp'], label: 'Kimi Code' }, emit));
    else (spec.driver === 'codex' ? runCodex : runClaude)({ ...base, exe: fakeExe }, emit);
  }, 5);
  return id;
};

store.init(emptyState(Date.now()));

console.log('The system prompt');
{
  const ctx = { mode: 'firefly' as const, persona: true, callName: '开拓者', cwd: work, mood: '整理星图' };
  const a = live.steadySystem(systemPrompt('chat', ctx, new Date(2026, 9, 1, 3, 5)));
  const b = live.steadySystem(systemPrompt('chat', { ...ctx, mood: '看星星' }, new Date(2026, 9, 30, 21, 40)));
  eq('a command-line model\'s system prompt is the same at any time and in any mood', a, b);
  expect('…and does not carry the clock', !a.includes(whenText(new Date(2026, 9, 1, 3, 5))) && /此刻是 …/.test(a));
  const raw = systemPrompt('chat', ctx, new Date(2026, 9, 1, 3, 5));
  expect('an API model\'s system prompt still has the clock', raw.includes(whenText(new Date(2026, 9, 1, 3, 5))));
  eq('a prompt with no clock line passes through', live.steadySystem('你好'), '你好');
  const line = live.turnContext(true, '整理星图', new Date(2026, 9, 1, 3, 5));
  expect('the per-turn line carries the time and the mood, and says it is not the user\'s', line.includes(whenText(new Date(2026, 9, 1, 3, 5))) && line.includes('整理星图') && line.includes('不是对方说的'));
  expect('…without a persona there is no mood', !live.turnContext(false, '整理星图').includes('整理星图'));
}

/* ───────────────────────── permission check ───────────────────────── */

console.log('Paths outside the task folder');
{
  const roots = ['C:\\Users\\me\\task', 'C:/Users/me/skills'];
  eq('a path inside the folder is not outside', live.outsidePath(roots, ['C:\\Users\\me\\task\\out.txt']), '');
  eq('…whatever the case and slashes', live.outsidePath(roots, ['c:/users/ME/task/sub/a.txt']), '');
  eq('a path in the skills folder is not outside', live.outsidePath(roots, ['C:/Users/me/skills/x/SKILL.md']), '');
  eq('a path elsewhere is outside', live.outsidePath(roots, ['C:\\Users\\me\\other\\a.txt']), 'C:\\Users\\me\\other\\a.txt');
  eq('a folder that only shares a prefix is outside', live.outsidePath(roots, ['C:/Users/me/task-old/a.txt']), 'C:/Users/me/task-old/a.txt');
  eq('a relative path that climbs out is outside', live.outsidePath(roots, ['..\\secret.txt']), '..\\secret.txt');
  eq('a plain relative path is inside', live.outsidePath(roots, ['out.txt']), '');
  eq('the first outside path is the one named', live.outsidePath(roots, ['C:/Users/me/task/a', 'D:/x', 'E:/y']), 'D:/x');
}

/* ───────────────────────── chat history ───────────────────────── */

console.log('What an API model is shown');
{
  const msg = (role: Message['role'], text: string, kind?: Message['kind']): Message => ({ id: text, role, text, at: 1, kind });
  const task = { messages: [msg('user', '问题一'), msg('agent', '没能回复。网络错误：ENOTFOUND', 'error'), msg('user', '问题二'), msg('agent', '回答二')] } as unknown as Task;
  eq('the notice of a failed reply is not an assistant turn', live.chatHistory(task), [{ role: 'user', content: '问题一\n\n问题二' }, { role: 'assistant', content: '回答二' }]);
}

/* ───────────────────────── which program a task runs ───────────────────────── */

console.log('Program path of a task');
{
  store.update((d) => { d.models.providers.deepseek.cliPath = 'X:/tools/claude.cmd'; d.models.providers.deepseek.driver = 'claude-compat'; d.models.providers.deepseek.keyHint = '••••1234'; });
  const eng = (driver: TaskEngine['driver']): TaskEngine => ({ kind: 'live', provider: 'deepseek', auth: 'cli', driver, model: 'deepseek-flash', label: 'DeepSeek', cwd: work });
  const same = live.baseSpec(eng('claude-compat'));
  const other = live.baseSpec(eng('dsh'));
  const none = live.baseSpec(eng(undefined));
  eq('the card\'s path goes to a task on the card\'s current program', same.ok && same.value.path, 'X:/tools/claude.cmd');
  eq('…also to a task that follows the card', none.ok && none.value.path, 'X:/tools/claude.cmd');
  eq('a task on the card\'s other program does not get it, and finds its own on PATH', other.ok && [other.value.driver, other.value.path], ['dsh', undefined]);
}

/* ───────────────────────── a lost session, through live.ts ───────────────────────── */

const claudeEngine: TaskEngine = { kind: 'live', provider: 'claude', auth: 'cli', driver: 'claude-code', model: 'sonnet', label: 'Claude · Claude Code', cwd: work };
const until = async (what: string, cond: () => boolean, ms = 20000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) { expect(`(waiting for ${what})`, false); return false; }
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
};
const task = (id: string) => store.get().tasks[id];

console.log('A chat whose session the CLI lost');
{
  resetCalls();
  mode = 'ok';
  const id = actions.createTask({ title: '闲聊', goal: '第一句话 FIRSTMSG', kind: 'chat', engine: claudeEngine, agentIds: ['orchestrator'], start: true });
  await until('the first reply', () => !live.isReplying(id) && task(id).messages.some((m) => m.role === 'agent'));
  eq('the first turn starts a session', [task(id).session, started.at(-1)?.sessionId], ['sess-1', undefined]);
  const first = started.at(-1)!;
  expect('its message starts with the clock line, and the user\'s words follow', first.prompt?.startsWith('（此刻是') === true && first.prompt.includes('第一句话 FIRSTMSG'));
  expect('the clock line is not in what the chat shows', !task(id).messages.some((m) => m.text.includes('此刻是')));
  expect('its system prompt has no clock', !/^此刻是 \d/m.test(first.system ?? '') && !!first.system?.includes('此刻是 …'));

  mode = 'lose';
  const before = started.length;
  actions.sendMessage(id, '第二句话 SECONDMSG');
  await until('the second reply', () => !live.isReplying(id) && task(id).messages.filter((m) => m.role === 'agent').length >= 2);
  const turns = started.slice(before);
  eq('the turn is tried with the old session, then once without it', [turns.length, turns[0]?.sessionId, turns[1]?.sessionId], [2, 'sess-1', undefined]);
  expect('the new session is told the conversation so far', !!turns[1]?.prompt?.includes('第一句话 FIRSTMSG') && !!turns[1].prompt.includes('你好，这是第 1 次回复') && turns[1].prompt.includes('第二句话 SECONDMSG'));
  eq('the system prompt did not change between the turns', [turns[0]?.system, first.system].map((x) => x), [first.system, first.system]);
  expect('the lost id was forgotten and the new one kept', task(id).session !== 'sess-1' && task(id).session !== 'junk-id' && !!task(id).session, String(task(id).session));
  expect('the chat shows an answer and no error', task(id).messages.at(-1)?.role === 'agent' && !task(id).messages.some((m) => m.kind === 'error'));
  expect('the answer is the new session\'s', /这是第 \d+ 次回复/.test(task(id).messages.at(-1)?.text ?? ''));

  // And the turn after that resumes the new session, as before.
  mode = 'ok';
  const b2 = started.length;
  actions.sendMessage(id, '第三句话');
  await until('the third reply', () => !live.isReplying(id) && task(id).messages.filter((m) => m.role === 'agent').length >= 3);
  eq('the next turn resumes the new session', started[b2]?.sessionId, task(id).session && started[b2]?.sessionId);
  expect('…which is not the lost one', !!started[b2]?.sessionId && started[b2].sessionId !== 'sess-1');
  expect('…and without the transcript again', !started[b2]?.prompt?.includes('FIRSTMSG'));
}

console.log('A chat whose session cannot be recovered');
{
  mode = 'ok';
  const id = actions.createTask({ title: '闲聊二', goal: '开场', kind: 'chat', engine: claudeEngine, agentIds: ['orchestrator'], start: true });
  await until('the first reply', () => !live.isReplying(id) && task(id).messages.some((m) => m.role === 'agent'));
  mode = 'lose-always';
  const before = started.length;
  actions.sendMessage(id, '再说一句');
  await until('the failure', () => !live.isReplying(id) && task(id).messages.some((m) => m.kind === 'error'));
  await new Promise((r) => setTimeout(r, 300));
  eq('only one retry: two starts, never a loop', started.length - before, 2);
  expect('the user is told, with the CLI\'s words', /No conversation found/.test(task(id).messages.find((m) => m.kind === 'error')?.text ?? ''));
}

console.log('A work run whose session the CLI lost');
{
  mode = 'ok';
  const id = actions.createTask({ title: '工作', goal: '做一件事 GOALTEXT', kind: 'work', engine: claudeEngine, agentIds: ['orchestrator'], start: false });
  const before = started.length;
  loseOn = '现在执行第'; // the plan turn is fine; the step turn finds its session gone
  mode = 'lose';
  const started1 = live.startLiveRun(id);
  expect('the run starts', started1.ok);
  const runId = started1.ok ? started1.value : '';
  const finished = await until('the run to end', () => { const r: Run | undefined = store.get().runs[runId]; return !!r && !['running', 'awaiting', 'queued', 'paused'].includes(r.status); });
  const run = store.get().runs[runId];
  eq('the run completes', finished && run?.status, 'completed');
  const turns = started.slice(before);
  // plan, step (lost), step again, summary
  eq('the step is run again without the lost session', [turns.length, /^sess-[0-9]+$/.test(turns[1]?.sessionId ?? ''), turns[2]?.sessionId], [4, true, undefined]);
  expect('…and briefed on the goal and the plan, then the step', !!turns[2]?.prompt?.includes('GOALTEXT') && !!turns[2].prompt.includes('计划：') && turns[2].prompt.includes('现在执行第 1/1 步'));
  expect('every turn starts with the clock line', turns.every((t) => t.prompt?.startsWith('（此刻是')));
  eq('the plan and step turns share one system prompt', turns[0]?.system, turns[1]?.system);
  expect('the run notes what happened', store.get().events.some((e) => e.runId === runId && /找不到之前的会话/.test(e.text)));
  expect('the step finished with its own result', run?.plan[0]?.status === 'done' && /做好了/.test(run.plan[0].result ?? ''));
  expect('the task now holds a session that is not the lost one', !!task(id).session && task(id).session !== turns[1]?.sessionId);
  loseOn = '';
}

console.log("A command policy of 自动 and Claude Code's own safety check");
{
  const shell = store.get().tools.find((t) => t.id === 'shell')!;
  const was = shell.permission;
  store.update((d) => { d.tools.find((t) => t.id === 'shell')!.permission = 'auto'; });
  const ask = async (m: string) => {
    mode = m;
    const id = actions.createTask({ title: '权限', goal: '改一个文件', kind: 'work', engine: claudeEngine, agentIds: ['orchestrator'], start: false });
    const r = live.startLiveRun(id);
    const runId = r.ok ? r.value : '';
    // The fake asks while the step runs: a flagged request waits for the user, an ordinary one is answered at once and the run goes on.
    if (m === 'perm') await until('the approval', () => (store.get().runs[runId]?.approvals.length ?? 0) > 0);
    else await until('the run to end', () => !['running', 'awaiting', 'queued', 'paused'].includes(store.get().runs[runId]?.status ?? 'running'));
    const found = store.get().runs[runId]?.approvals ?? [];
    actions.cancelRun(runId);
    return found;
  };
  const flagged = await ask('perm');
  eq('with 执行命令 = 自动, a request carrying a blockedPath inside the folder still becomes an approval', flagged.length, 1);
  expect('…which says what Claude Code said, not 「工作文件夹以外」', /Claude requested permissions/.test(flagged[0]?.reason ?? '') && !/工作文件夹以外/.test(flagged[0]?.reason ?? ''), String(flagged[0]?.reason));
  const plain = await ask('perm-plain');
  eq('…while the same command with no blockedPath is allowed without asking', plain.length, 0);
  store.update((d) => { d.tools.find((t) => t.id === 'shell')!.permission = was; });
}

console.log('Kimi Code through the page: its commands under 执行命令 and Git 操作');
{
  const kimiEngine: TaskEngine = { kind: 'live', provider: 'kimi', auth: 'cli', driver: 'kimi', model: '', label: 'Kimi · Kimi Code', cwd: work };
  const original = store.get().tools.map((t) => [t.id, t.permission] as const);
  const restore = () => store.update((d) => { for (const [tid, p] of original) { const t = d.tools.find((x) => x.id === tid); if (t) t.permission = p; } });
  /** One work run on Kimi Code with these policies; the first approval (if any) is decided as `decide`. */
  const runKimi = async (scenario: string, policies: Record<string, ToolPermission>, opts: { cmd?: string; path?: string; cwd?: string; decide?: 'approve' | 'reject' } = {}) => {
    mode = scenario;
    acpCmd = opts.cmd ?? 'git status';
    acpPath = opts.path ?? '';
    acpCwd = opts.cwd ?? '';
    restore();
    store.update((d) => { for (const t of d.tools) if (policies[t.id]) t.permission = policies[t.id]; });
    resetCalls();
    const id = actions.createTask({ title: 'Kimi', goal: '跑一条命令', kind: 'work', engine: kimiEngine, agentIds: ['orchestrator'], start: false });
    const r = live.startLiveRun(id);
    const runId = r.ok ? r.value : '';
    const ended = () => !['running', 'awaiting', 'queued', 'paused'].includes(store.get().runs[runId]?.status ?? 'running');
    await until('an approval or the end of the run', () => (store.get().runs[runId]?.approvals.length ?? 0) > 0 || ended());
    const approval = store.get().runs[runId]?.approvals[0];
    if (approval) actions.decideApproval(approval.id, opts.decide ?? 'approve');
    await until('the run to end', ended);
    const run = store.get().runs[runId];
    return { run, approval, call: run?.toolCalls[0], choices: acpChoices(), cmdLines: run?.terminal.filter((l) => l.stream === 'cmd').map((l) => l.text) };
  };

  const a = await runKimi('kimi', { shell: 'auto', git: 'confirm' });
  eq('执行命令 自动 + Git 操作 先问: Kimi\'s `git status` waits as a Git 操作 approval', [a.approval?.tool, a.approval?.status], ['git', 'pending']);
  eq('…the card shows the command, and is titled with what Kimi says', [a.approval?.preview, a.approval?.title], ['$ git status', 'Git 操作：Running: git status']);
  eq('…Kimi heard yes only after the person approved', a.choices, ['approve_once']);
  eq('…the tool call is filed under Git 操作, with the command', [a.call?.id === a.approval?.toolCallId, a.call?.tool, a.call?.input.command, a.call?.status], [true, 'git', 'git status', 'ok']);
  eq('…the terminal shows the command once, not the tool name', a.cmdLines, ['$ git status']);
  eq('…and the run completes', a.run?.status, 'completed');

  const b = await runKimi('kimi', { shell: 'confirm', git: 'auto' });
  eq('执行命令 先问 + Git 操作 自动: the same command runs without a question', [b.approval, b.choices, b.call?.tool], [undefined, ['approve_once'], 'git']);

  const c = await runKimi('kimi', { shell: 'confirm', git: 'auto' }, { cmd: 'git log (Start-Process calc)', decide: 'reject' });
  eq('a git command with a PowerShell sub-expression is a 执行命令 approval, not Git 操作', [c.approval?.tool, c.approval?.preview], ['shell', '$ git log (Start-Process calc)']);
  eq('…rejected, Kimi heard no', c.choices, ['reject']);

  const e = await runKimi('blind', { shell: 'auto', git: 'auto' });
  eq('a request whose command could not be read waits for the person, even with both policies on 自动', [e.approval?.tool, e.approval?.status], ['shell', 'pending']);
  expect('…the card says why', /没有发来这条命令的原文/.test(e.approval?.reason ?? ''), e.approval?.reason);
  eq('…shows what Kimi says it will run, and that there is no command text', [e.approval?.title, e.approval?.preview], ['执行命令：Running: git status', '$ （没有收到命令原文）']);
  eq('…the command that came after the answer still reaches the record and the terminal', [e.call?.tool, e.call?.input.command, e.cmdLines], ['git', 'git status', ['$ git status']]);

  const m = await runKimi('mismatch', { shell: 'auto', git: 'auto' }, { decide: 'reject' });
  eq('streamed arguments Kimi\'s words disagree with: no 自动, the card carries Kimi\'s words', [m.approval?.status, m.approval?.title], ['pending', '执行命令：Running: rm -rf .']);

  const away = await runKimi('kimi', { shell: 'auto', git: 'auto' }, { cwd: path.join(dir, 'other-repo'), decide: 'reject' });
  eq('Git 操作 自动 does not cover a git command Kimi runs in another folder (its cwd)', [away.approval?.tool, away.approval?.status], ['git', 'pending']);
  expect('…the card names that folder', (away.approval?.reason ?? '').includes(`工作文件夹以外的位置：${path.join(dir, 'other-repo')}`), away.approval?.reason);
  eq('…rejected, Kimi heard no', away.choices, ['reject']);

  const inside = await runKimi('write', { write_file: 'auto' }, { path: path.join(work, 'notes.txt') });
  eq('写入文件 自动: a Kimi write inside the folder goes ahead without a question', [inside.approval, inside.choices], [undefined, ['approve_once']]);
  const outside = await runKimi('write', { write_file: 'auto' }, { path: path.join(dir, 'elsewhere.txt'), decide: 'reject' });
  eq('…one outside the folder waits: the streamed path is checked', [outside.approval?.tool, outside.approval?.status], ['write_file', 'pending']);
  expect('…the card names the place', (outside.approval?.reason ?? '').includes(`工作文件夹以外的位置：${path.join(dir, 'elsewhere.txt')}`), outside.approval?.reason);
  expect('…and shows what would be written', (outside.approval?.preview ?? '').includes(`+++ ${path.join(dir, 'elsewhere.txt')}`), outside.approval?.preview);
  restore();
}

console.log('Stopping a chat while its stream id is pending');
{
  const originalStart = hooks.start;
  const pending: Array<{ id: string; resolve: (id: string) => void }> = [];
  hooks.start = async () => new Promise<string>((resolve) => { pending.push({ id: `cancel-start-${pending.length}`, resolve }); });
  const emit = (id: string, event: Record<string, unknown>) => hooks.handlers.forEach((h) => h({ id, type: String(event.type), ...event }));
  const engine: TaskEngine = { kind: 'live', provider: 'deepseek', auth: 'api', model: 'deepseek-flash', label: 'test' };
  const id = actions.createTask({ title: '取消启动', goal: 'first', kind: 'chat', engine, agentIds: ['orchestrator'], start: true });
  live.stopReply(id);
  expect('stop clears the busy state and typing bubble immediately', !live.isReplying(id) && !task(id).messages.some((m) => m.streaming));
  actions.sendMessage(id, 'new request');
  eq('a new message can start while the cancelled IPC reply is pending', pending.length, 2);
  emit(pending[0].id, { type: 'session', sessionId: 'old-session' });
  emit(pending[0].id, { type: 'text', text: 'OLD RESPONSE' });
  pending[0].resolve(pending[0].id);
  await new Promise((r) => setTimeout(r, 10));
  expect('the cancelled late stream id is stopped', hooks.stops.some((x) => x.id === pending[0].id && x.how === 'kill'));
  expect('old events cannot replace the new reply or restore its session', live.isReplying(id) && !task(id).session && !task(id).messages.some((m) => m.text.includes('OLD RESPONSE')));
  emit(pending[0].id, { type: 'error', message: 'OLD ERROR', code: 'SESSION_LOST' });
  pending[1].resolve(pending[1].id);
  await new Promise((r) => setTimeout(r, 10));
  emit(pending[1].id, { type: 'text', text: 'new response' });
  emit(pending[1].id, { type: 'done', text: '', stopReason: 'stop' });
  await until('the new reply', () => !live.isReplying(id));
  expect('the new reply completes and old errors stay ignored', task(id).messages.some((m) => m.text === 'new response') && !task(id).messages.some((m) => m.kind === 'error') && pending.length === 2);

  const deleted = actions.createTask({ title: '删除启动', goal: 'delete me', kind: 'chat', engine, agentIds: ['orchestrator'], start: true });
  actions.deleteTask(deleted);
  pending[2].resolve(pending[2].id);
  await new Promise((r) => setTimeout(r, 10));
  emit(pending[2].id, { type: 'text', text: 'deleted response' });
  emit(pending[2].id, { type: 'done', text: '', stopReason: 'stop' });
  expect('deleting a starting chat stops its late stream and keeps it forgotten', !task(deleted) && !live.isReplying(deleted) && hooks.stops.some((x) => x.id === pending[2].id));

  const partial = actions.createTask({ title: '停止部分回复', goal: 'partial', kind: 'chat', engine, agentIds: ['orchestrator'], start: true });
  pending[3].resolve(pending[3].id);
  await new Promise((r) => setTimeout(r, 10));
  emit(pending[3].id, { type: 'text', text: 'kept partial' });
  live.stopReply(partial);
  emit(pending[3].id, { type: 'text', text: ' discarded tail' });
  emit(pending[3].id, { type: 'done', text: '', stopReason: 'interrupted' });
  await new Promise((r) => setTimeout(r, 10));
  expect('stop preserves the received partial text and rejects late text', !live.isReplying(partial) && task(partial).messages.at(-1)?.text === 'kept partial' && !task(partial).messages.some((m) => m.streaming));
  hooks.start = originalStart;
}

console.log('Connection tests belong to the configuration that started them');
{
  const originalTest = hooks.test;
  let finish: (result: unknown) => void = () => {};
  hooks.test = async () => new Promise((resolve) => { finish = resolve; });
  const original = { ...store.get().models.providers.deepseek };
  for (const change of ['endpoint', 'model', 'empty-model', 'cli-model', 'key', 'clear-key'] as const) {
    store.update((d) => { d.models.providers.deepseek = { ...original, keyHint: '••••1234' }; d.toasts = []; });
    const waiting = modelActions.test('deepseek', 'api');
    if (change === 'endpoint') modelActions.set('deepseek', { baseUrl: 'https://new.invalid/v1' });
    if (change === 'model') modelActions.set('deepseek', { model: 'new-model' });
    if (change === 'empty-model') modelActions.set('deepseek', { model: '' });
    if (change === 'cli-model') modelActions.set('deepseek', { cliModel: 'new-cli-model' });
    if (change === 'key') await modelActions.saveKey('deepseek', 'TEST-ONLY');
    if (change === 'clear-key') await modelActions.clearKey('deepseek');
    finish({ ok: true, text: 'STALE', ms: 1 });
    await waiting;
    expect(`${change}: stale success cannot mark the edited configuration connected`, !store.get().models.providers.deepseek.test && !store.get().toasts.some((t) => t.title.includes('连接正常')));
  }
  store.update((d) => { d.models.providers.deepseek = original; });
  const first = modelActions.test('deepseek', 'api');
  const finishFirst = finish;
  const second = modelActions.test('deepseek', 'api');
  finish({ ok: true, text: 'LATEST', ms: 1 });
  await second;
  finishFirst({ ok: false, error: 'OLD FAILURE', ms: 2 });
  await first;
  expect('an older failure cannot replace a newer success', store.get().models.providers.deepseek.test?.message.includes('LATEST') === true);
  hooks.test = originalTest;
}

failures += await acpPermissionChecks();
try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a child may still hold the folder */ }
console.log(failures ? `\n${failures} check(s) failed` : '\nAll driver checks passed');
process.exit(failures ? 1 : 0);
