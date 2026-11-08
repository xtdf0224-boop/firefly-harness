// Agent Client Protocol driver (JSON-RPC 2.0 over stdio) for CLIs that speak it: Kimi Code
// (`kimi acp`), Qwen Code (`qwen --acp`) and MiniMax Code (`mcode acp`). One process per turn; a later turn
// reloads the session when the agent supports session/load. Permission requests come back to the workbench.
const { spawnCli, killTree, parseJson, flattenOutput } = require('./proc.cjs');

const KIND_TO_TOOL = { read: 'read_file', edit: 'write_file', delete: 'write_file', move: 'write_file', search: 'code_search', execute: 'shell', fetch: 'web_fetch', think: 'think' };
/** ACP reports MCP tools as kind "other" with the real name in the title (mcp__firefly-browser__browser_click). */
const toolName = (kind, title) => KIND_TO_TOOL[kind] || (title && /^[\w.-]+$/.test(title) ? title : kind || 'other');
/** Kinds whose calls name a file: without arguments or locations, nobody can tell whether they stay in the folder. */
const FILE_KINDS = new Set(['read', 'edit', 'delete', 'move']);
/** Tool names the page counts as commands (toolCategory in src/lib/providers.ts), plus Kimi's Terminal: such a call runs a command
    even when its kind did not say execute (Kimi reports a call whose name it did not have yet as kind other). */
const COMMAND_NAMES = /^(bash|powershell|shell|execute|run_shell_command|exec_command|local_shell|terminal)$/i;

const NAME = /^[\w.-]{1,200}$/;
/** The agent's own name for the tool, when the message has a field for it: Qwen Code's _meta.toolName, MiniMax Code's name. */
function ownName(x) {
  const n = (x._meta && typeof x._meta === 'object' && x._meta.toolName) || x.name;
  return typeof n === 'string' && NAME.test(n) ? n : undefined;
}
/** A title that is a bare tool name (Kimi Code titles a new call and its permission requests with the tool's name). */
const bareTitle = (t) => (typeof t === 'string' && NAME.test(t) ? t : undefined);
/** rawInput as the workbench uses it: a plain object, else nothing (not sent, or a string the agent could not parse). */
const argsOf = (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined);
const hasKeys = (o) => !!o && Object.keys(o).length > 0;
const pathsOf = (locations) => (Array.isArray(locations) ? locations : []).map((l) => l && l.path).filter((x) => typeof x === 'string');
const isText = (c) => !!c && c.type === 'content' && !!c.content && c.content.type === 'text' && typeof c.content.text === 'string';
/** The texts of a tool call's content. */
const textsOf = (content) => (Array.isArray(content) ? content : []).filter(isText).map((c) => c.content.text);
/** The text of a content that is one text and nothing else (where Kimi Code streams a call's arguments as the model writes them). */
const soleText = (content) => (Array.isArray(content) && content.length === 1 && isText(content[0]) ? content[0].content.text : undefined);
/** Files a content shows as diffs (Kimi Code's edit requests: the full path). */
const diffPaths = (content) => (Array.isArray(content) ? content : []).filter((c) => c && c.type === 'diff' && typeof c.path === 'string').map((c) => c.path);
/** Arguments that name the folder a command runs in (Kimi Code's Bash takes `cwd`); the page checks these places like paths. */
const PLACE_KEYS = ['cwd', 'workdir', 'working_directory'];
/** A JSON object, or nothing. Kimi Code reads a call's arguments with plain JSON.parse (parseToolCallArguments), so a streamed text that
    parses here is what it will run with. */
function objectOf(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  try { return argsOf(JSON.parse(text)); } catch { return undefined; }
}
/** What Kimi Code's permission request says it asks about: "Requesting approval to Running: git status" → "Running: git status". */
const actionOf = (content) => textsOf(content).map((x) => /^Requesting approval to ([\s\S]+)$/.exec(x)).find(Boolean)?.[1];
/** Whether Kimi's words name this command: "Running: <command>", cut to its first 50 characters and … when longer (Bash's resolveExecution). */
function namesCommand(action, command) {
  const m = typeof action === 'string' && /^(?:Running|Starting background): ([\s\S]*)$/.exec(action);
  if (!m || typeof command !== 'string' || !command) return false;
  return command.length > 50 ? m[1] === `${command.slice(0, 50)}…` : m[1] === command;
}

/** ACP tool-call content → text (diffs become a compact unified-looking block). */
function acpContent(content) {
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (!c) return '';
    if (c.type === 'diff') return `--- ${c.path}\n+++ ${c.path}\n${String(c.oldText || '').split('\n').map((l) => `-${l}`).join('\n')}\n${String(c.newText || '').split('\n').map((l) => `+${l}`).join('\n')}`;
    if (c.type === 'content') return flattenOutput([c.content]);
    if (c.type === 'terminal') return `[终端 ${c.terminalId}]`;
    return flattenOutput([c]);
  }).filter(Boolean).join('\n').slice(0, 6000);
}

/**
 * spec: { exe, args, cwd, prompt, system, sessionId?, env, access: 'chat'|'work', label }
 */
function runAcp(spec, emit) {
  const label = spec.label || 'CLI';
  // ACP passes MCP servers as { name, command, args, env: [{ name, value }] }.
  const mcpServers = spec.mcp ? [{ name: 'firefly-browser', command: spec.mcp.command, args: spec.mcp.args, env: Object.entries(spec.mcp.env).map(([name, value]) => ({ name, value })) }] : [];
  let seq = 0;
  const pending = new Map();
  let sessionId = null;
  let stderr = '';
  let text = '';
  let finished = false;
  let stopped = false;
  let replaying = false;
  let fresh = true;
  const calls = new Map();
  const permissions = new Map(); // our requestId → rpc id + options
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const finish = (ev) => {
    if (finished) return;
    finished = true;
    for (const p of pending.values()) p.reject(new Error('closed'));
    pending.clear();
    emit(ev);
    resolveDone();
    setTimeout(() => killTree(child), 300);
  };

  const send = (obj) => { try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...obj })}\n`); } catch { /* closed */ } };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

  /**
   * Fold a tool_call / tool_call_update into what is known about that call. A call can be announced before its arguments exist:
   * Kimi Code creates it as soon as the model starts writing them, streams the arguments' JSON as the call's text, asks for permission
   * with neither, and sends rawInput (with the final kind and title) only once the call runs, after the answer. Qwen Code first sends
   * rawInput {}; MiniMax Code sends rawInput in updates that carry no kind or title. So each field keeps the newest value that says
   * something, and an empty rawInput never replaces arguments already known.
   * A message without a toolCallId is shown but not kept: nothing later could be matched to it safely.
   */
  const learn = (u) => {
    const old = u.toolCallId ? calls.get(u.toolCallId) : undefined;
    const args = argsOf(u.rawInput);
    let input = old && old.input;
    if (args && (hasKeys(args) || !hasKeys(input))) input = args;
    // A bare title names the tool only on a message that describes the call: Kimi's progress updates set the title to a status line.
    const describes = u.sessionUpdate === 'tool_call' || !!u.kind;
    const paths = pathsOf(u.locations);
    const argsSeen = !!args || !!(old && old.argsSeen);
    // The streamed arguments: one text that only ever grows (each Kimi update has all of it so far). Anything else breaks the stream (null).
    let stream = old ? old.stream : undefined;
    const said = soleText(u.content);
    if (argsSeen) stream = undefined;
    else if (said !== undefined && stream !== null) stream = stream === undefined || said.startsWith(stream) ? said : null;
    const rec = {
      kind: u.kind || (old && old.kind),
      title: u.title || (old && old.title),
      name: ownName(u) || (describes && bareTitle(u.title)) || (old && old.name),
      input,
      argsSeen,
      stream,
      paths: paths.length ? paths : (old && old.paths) || [],
    };
    if (u.toolCallId) calls.set(u.toolCallId, rec);
    return { old, rec, fuller: describes };
  };

  const onUpdate = (u) => {
    if (replaying || !u) return;
    const kind = u.sessionUpdate;
    const t = u.content && u.content.type === 'text' ? u.content.text : '';
    if (kind === 'agent_message_chunk' && t) { text += t; emit({ type: 'text', text: t }); }
    else if (kind === 'agent_thought_chunk' && t) emit({ type: 'thinking', text: t });
    else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const { old, rec, fuller } = learn(u);
      const name = toolName(rec.kind, rec.name);
      const tool = { type: 'tool', callId: u.toolCallId, name, input: rec.input || {}, title: rec.title || rec.kind || '工具' };
      if (!old) {
        if (kind === 'tool_call') emit({ type: 'text-break' });
        emit(tool);
      } else if (name !== toolName(old.kind, old.name) || (hasKeys(rec.input) && (!hasKeys(old.input) || (fuller && JSON.stringify(rec.input) !== JSON.stringify(old.input))))) {
        // The same call again, now with what its first message lacked: the page fills in its record (category, command, title).
        emit(tool);
      }
      if (u.status === 'completed' || u.status === 'failed') emit({ type: 'tool-end', callId: u.toolCallId, ok: u.status === 'completed', output: acpContent(u.content) || (u.rawOutput ? flattenOutput(u.rawOutput) : '') });
    } else if (kind === 'plan' && Array.isArray(u.entries)) {
      emit({ type: 'plan', entries: u.entries.map((e) => ({ text: String(e.content || ''), status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending' })) });
    }
  };

  const child = spawnCli(spec.exe, spec.args || [], {
    cwd: spec.cwd,
    env: spec.env,
    onErr: (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); },
    onLine: (line) => {
      const msg = parseJson(line);
      if (!msg) return;
      if (msg.id !== undefined && !msg.method) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'ACP 错误'), { code: msg.error.code }));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'session/update') { onUpdate(msg.params && msg.params.update); return; }
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const p = msg.params || {};
        const options = Array.isArray(p.options) ? p.options : [];
        // The workbench approves or rejects this call only. Never turn that answer into a lasting policy.
        const allow = options.find((o) => o && o.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId);
        const reject = options.find((o) => o && o.kind === 'reject_once' && typeof o.optionId === 'string' && o.optionId);
        const reply = (optionId) => send({ id: msg.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
        if (spec.access === 'chat') { reply(reject && reject.optionId); return; }
        if (!allow) {
          reply(undefined);
          emit({ type: 'notice', level: 'warn', text: `${label} 没有提供“仅本次允许”选项，这次操作已取消。` });
          return;
        }
        const tc = p.toolCall || {};
        const known = (tc.toolCallId && calls.get(tc.toolCallId)) || {};
        const requestId = `acp_${msg.id}`;
        permissions.set(requestId, { reply, allow: allow && allow.optionId, reject: reject && reject.optionId });
        // The request's own arguments first, then rawInput from the call's updates. Kimi Code's requests have neither: its arguments
        // are only in the text it streamed while the model wrote the call (parsed as Kimi parses them), and in its words.
        const own = argsOf(tc.rawInput);
        let input = own && (hasKeys(own) || !hasKeys(known.input)) ? own : known.input || own;
        const kindNow = tc.kind || known.kind;
        const name = toolName(kindNow, ownName(tc) || bareTitle(tc.title) || known.name);
        const runs = kindNow === 'execute' || COMMAND_NAMES.test(name);
        const action = actionOf(tc.content);
        let streamed = false;
        if (!input && !known.argsSeen) {
          const parsed = objectOf(known.stream);
          // A command is taken from the stream only when Kimi's words name that same command.
          if (parsed && (!runs || namesCommand(action, parsed.command))) { input = parsed; streamed = true; }
        }
        input = input || {};
        // Every place the request names is checked against the folder: locations, diffs, the folder a command runs in, Kimi's words.
        const named = action && /^(?:Writing|Editing) (.+)$/.exec(action);
        const places = PLACE_KEYS.map((k) => input[k]).filter((v) => typeof v === 'string' && v.trim());
        const paths = [...new Set([...pathsOf(tc.locations), ...(known.paths || []), ...diffPaths(tc.content), ...places, ...(named ? [named[1]] : [])])];
        const ev = { type: 'permission', requestId, callId: tc.toolCallId, name, input, title: action || tc.title || known.title || '工具', paths };
        // Without the command text nobody can tell a git command from any other, and without arguments nobody can tell what a
        // call touches: such a request is never let through by an 自动 policy (mustAsk), whatever the page's rules would say.
        const command = typeof input.command === 'string' ? input.command.trim() : '';
        const blind = runs && !command ? 'command'
          : (!own && !known.argsSeen && !streamed) || (FILE_KINDS.has(kindNow) && !hasKeys(input) && !paths.length) ? 'args' : '';
        if (blind) {
          ev.mustAsk = true;
          ev.reason = blind === 'command' ? `${label} 没有发来这条命令的原文，看不出它是不是 Git 操作；这类请求一律先问你。`
            : `${label} 没有发来这次调用的参数，看不出它要做什么、访问哪里；这类请求一律先问你。`;
        }
        emit(ev);
        return;
      }
      if (msg.method && msg.id !== undefined) {
        // We advertise no filesystem or terminal capability; the agent uses its own tools.
        send({ id: msg.id, error: { code: -32601, message: `${msg.method} is not supported by this client` } });
      }
    },
  });

  child.on('error', (e) => finish({ type: 'error', message: `无法启动 ${label}：${e.message}`, code: 'SPAWN' }));
  child.on('close', (code) => {
    if (finished) return;
    if (stopped) { finish({ type: 'done', text, stopReason: 'interrupted', sessionId }); return; }
    const tail = stderr.trim().split(/\r?\n/).slice(-6).join('\n');
    finish({ type: 'error', message: tail ? `${label} 退出（${code}）：${tail}` : `${label} 意外退出（${code}）`, code: `EXIT_${code}`, sessionId });
  });

  (async () => {
    try {
      const init = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'FireflyHarness', version: '2.2.1' } });
      const canLoad = !!(init && init.agentCapabilities && init.agentCapabilities.loadSession);
      if (spec.sessionId && canLoad) {
        replaying = true;
        try { await request('session/load', { sessionId: spec.sessionId, cwd: spec.cwd, mcpServers }); sessionId = spec.sessionId; fresh = false; }
        catch { sessionId = null; }
        replaying = false;
      }
      if (!sessionId) {
        const created = await request('session/new', { cwd: spec.cwd, mcpServers });
        sessionId = created && created.sessionId;
        if (!sessionId) throw new Error('没有拿到会话 ID');
        if (spec.sessionId) emit({ type: 'notice', level: 'warn', text: `${label} 不支持恢复上次的会话，已开始新会话。` });
      }
      emit({ type: 'session', sessionId });
      // A fresh session (never loaded, or load failed) needs the system prompt again.
      const prompt = fresh && spec.system ? `${spec.system}\n\n---\n\n${spec.prompt}` : spec.prompt;
      const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
      const reason = result && result.stopReason;
      if (reason === 'refusal') finish({ type: 'error', message: `${label} 拒绝了这次请求。`, code: 'REFUSAL', sessionId });
      else finish({ type: 'done', text, stopReason: stopped ? 'interrupted' : reason, sessionId });
    } catch (e) {
      if (finished) return;
      if (stopped) { finish({ type: 'done', text, stopReason: 'interrupted', sessionId }); return; }
      const tail = stderr.trim().split(/\r?\n/).slice(-4).join('\n');
      finish({ type: 'error', message: `${label}：${e.message}${tail ? `\n${tail}` : ''}`, code: e.code ? `ACP_${e.code}` : 'ACP', sessionId });
    }
  })();

  return {
    done,
    send: null,
    answer(requestId, decision) {
      const p = permissions.get(requestId);
      if (!p) return;
      permissions.delete(requestId);
      p.reply(decision === 'allow' ? p.allow : p.reject);
    },
    interrupt() {
      if (finished) return;
      stopped = true;
      for (const p of permissions.values()) p.reply(undefined);
      permissions.clear();
      if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
      setTimeout(() => { if (!finished) killTree(child); }, 3000);
    },
    stop() { if (!finished) { stopped = true; killTree(child); } },
  };
}

module.exports = { runAcp };
