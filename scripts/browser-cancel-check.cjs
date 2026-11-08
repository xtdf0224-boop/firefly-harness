// Real browser queue and API tool dispatch with a controlled WebContents. No window or network.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

module.exports = async function browserCancelChecks({ req, tools, fakeBrowser, eq, expect }) {
  class Window extends EventEmitter {
    constructor() { super(); this.contentView = { addChildView() {} }; }
    getContentBounds() { return { width: 800, height: 600 }; }
    removeMenu() {} showInactive() {} focus() {}
    isDestroyed() { return false; } isVisible() { return true; }
  }
  class Contents extends EventEmitter {
    constructor() {
      super();
      this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.inputs = []; this.typed = []; this.nextScript = null; this.onType = null;
    }
    loadFile() { return Promise.resolve(); }
    getURL() { return 'https://fixture.example/'; }
    isLoading() { return false; } isDestroyed() { return false; }
    setWindowOpenHandler() {} send() {}
    executeJavaScript(code) {
      const next = this.nextScript;
      this.nextScript = null;
      if (next) return Promise.resolve(next());
      if (code.includes('getBoundingClientRect')) return Promise.resolve({ x: 10, y: 10 });
      return Promise.resolve('snapshot');
    }
    sendInputEvent(input) { this.inputs.push(input); }
    insertText(text) { this.typed.push(text); this.onType?.(); return Promise.resolve(); }
  }
  class View {
    constructor() { this.webContents = new Contents(); }
    setBackgroundColor() {} setBounds() {}
  }
  const session = { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {} };
  const electron = { BaseWindow: Window, WebContentsView: View, session: { fromPartition: () => session } };
  const filename = req.resolve('./electron/ai/browser.cjs');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod, exports: mod.exports, __dirname: path.dirname(filename),
    require: (name) => name === 'electron' ? electron : req(name),
    setTimeout, clearTimeout, URL, Buffer, console, AbortController,
  }, { filename });
  const browser = mod.exports;
  browser.open();
  const wc = browser.pageContents();
  const savedQueue = fakeBrowser.runQueued;
  fakeBrowser.runQueued = (name, args, signal) => browser.runQueued(name, args, signal);
  const ctx = { tools: ['browser_act'], browser: true };
  try {
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    let release;
    wc.nextScript = () => { entered(); return new Promise((resolve) => { release = resolve; }); };
    const blocker = browser.runQueued('browser_snapshot', {});
    await started;
    const queued = new AbortController();
    const cancelledClick = tools.execute('browser_click', { ref: 1 }, ctx, queued.signal);
    queued.abort();
    release('snapshot');
    await blocker;
    const cancelled = await cancelledClick;
    expect('a cancelled API browser action is skipped when it leaves the shared queue', !cancelled.ok && /已停止/.test(cancelled.output), cancelled);
    eq('the cancelled queued click sends no input', wc.inputs.length, 0);

    const clicking = new AbortController();
    wc.nextScript = () => { clicking.abort(); return { x: 10, y: 10 }; };
    const click = await browser.runQueued('browser_click', { ref: 1 }, clicking.signal);
    expect('cancellation during target lookup prevents the actual click', click.isError && wc.inputs.length === 0, click);

    const typing = new AbortController();
    wc.nextScript = () => { typing.abort(); return 'ok'; };
    const type = await tools.execute('browser_type', { ref: 1, text: 'test' }, ctx, typing.signal);
    expect('cancellation while focusing prevents insertText', !type.ok && wc.typed.length === 0, type);

    const submitting = new AbortController();
    wc.nextScript = () => 'ok';
    wc.onType = () => submitting.abort();
    const submit = await browser.runQueued('browser_type', { ref: 1, text: 'test', submit: true }, submitting.signal);
    expect('cancellation after typing prevents the submission key', submit.isError && wc.typed.length === 1 && wc.inputs.length === 0, submit);
    wc.onType = null;

    const pressing = new AbortController();
    wc.nextScript = () => { pressing.abort(); return false; };
    const key = await tools.execute('browser_press', { key: 'Delete' }, ctx, pressing.signal);
    expect('cancellation during a key safety check prevents the key event', !key.ok && wc.inputs.length === 0, key);

    const legacy = await browser.runQueued('browser_click', { ref: 1 });
    expect('the queue keeps running and CLI calls without a signal still click', !legacy.isError, legacy);
    eq('the later successful click sends exactly one mouse gesture', wc.inputs.map((input) => input.type), ['mouseMove', 'mouseDown', 'mouseUp']);

    // The command-line agents reach the queue through the 127.0.0.1 bridge: when the MCP server goes away with its agent (task
    // stopped) or drops the call, the connection closes, and the action still waiting in the queue must never run.
    const ep = await browser.startBridge();
    const post = (body, signal) => fetch(ep.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ff-token': ep.token }, body: JSON.stringify(body), signal });
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let held;
    const holding = new Promise((resolve) => { held = resolve; });
    let letGo;
    wc.nextScript = () => { held(); return new Promise((resolve) => { letGo = resolve; }); };
    const before = wc.inputs.length;
    const holder = browser.runQueued('browser_snapshot', {});
    await holding;
    const gone = new AbortController();
    const dropped = post({ tool: 'browser_click', args: { ref: 1 } }, gone.signal).catch((e) => e);
    const queuedAt = async (n) => { for (let i = 0; i < 300 && browser._internals.waiting() < n; i++) await pause(10); return browser._internals.waiting() === n; };
    expect('(the bridge call is waiting in the queue behind the snapshot)', await queuedAt(1));
    gone.abort();
    await pause(100); // the bridge has seen the connection close
    letGo('snapshot');
    await holder;
    await dropped;
    await browser.runQueued('browser_wait', { seconds: 0.2 }); // everything queued before this has settled
    eq('a bridge call whose connection closed while it waited is skipped in the queue', wc.inputs.length, before);
    const kept = await (await post({ tool: 'browser_click', args: { ref: 1 } })).json();
    expect('…and a bridge call that stays connected still clicks once', !kept.isError && wc.inputs.length === before + 3, kept);

    // The MCP server itself: an agent's notifications/cancelled for a call still in the queue drops it, with no answer for that id.
    const { spawn } = req('node:child_process');
    const mcp = spawn(process.execPath, [req.resolve('./electron/ai/browser-mcp.cjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FF_BROWSER_URL: ep.url, FF_BROWSER_TOKEN: ep.token }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const answers = [];
    let out = '';
    mcp.stdout.setEncoding('utf8');
    mcp.stdout.on('data', (c) => {
      out += c;
      let i;
      while ((i = out.indexOf('\n')) >= 0) { const line = out.slice(0, i); out = out.slice(i + 1); try { answers.push(JSON.parse(line)); } catch { /* not JSON */ } }
    });
    const rpc = (msg) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    try {
      let held2;
      const holding2 = new Promise((resolve) => { held2 = resolve; });
      let letGo2;
      wc.nextScript = () => { held2(); return new Promise((resolve) => { letGo2 = resolve; }); };
      const at = wc.inputs.length;
      const holder2 = browser.runQueued('browser_snapshot', {});
      await holding2;
      rpc({ id: 7, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 1 } } });
      expect('(the MCP server posted the call, and it waits in the queue)', await queuedAt(1));
      rpc({ method: 'notifications/cancelled', params: { requestId: 7, reason: 'user stopped' } });
      await pause(150);
      letGo2('snapshot');
      await holder2;
      await browser.runQueued('browser_wait', { seconds: 0.2 });
      eq('a call the agent cancelled through MCP is skipped in the queue', wc.inputs.length, at);
      rpc({ id: 8, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 1 } } });
      for (let i = 0; i < 100 && !answers.some((a) => a.id === 8); i++) await pause(30);
      const eight = answers.find((a) => a.id === 8);
      expect('…the next call through the same MCP server still clicks', !!eight && !eight.result?.isError && wc.inputs.length === at + 3, eight);
      expect('…and the cancelled call got no answer', !answers.some((a) => a.id === 7), answers);
    } finally {
      mcp.kill();
    }
    browser._internals.shutdown();
  } finally {
    fakeBrowser.runQueued = savedQueue;
  }
};
