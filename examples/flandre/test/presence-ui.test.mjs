/**
 * 网页端本地状态/互动气泡 · 离线行为测试
 * ─────────────────────────────────────────────────────────────
 * 不联网、不读真实用户数据、不启停服务。
 * 用合成 DOM + 假时钟 + loopback fetch stub 运行 index.html 里的实际脚本：
 *   - 状态条显示、首次 cursor、去重、重连/禁用再开；
 *   - 开关失败/网络错误恢复、失败退避、单次在途；
 *   - 本地气泡安全文本、不产生假用户消息、不抢滚动；
 *   - 隐藏/销毁暂停清理。
 * 只断言行为与 DOM 结果，不用字符串匹配冒充行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const HTML = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const SCRIPT_MATCH = HTML.match(/<script>([\s\S]*?)<\/script>/i);
assert.ok(SCRIPT_MATCH, 'index.html 应包含内联脚本');
const SCRIPT = SCRIPT_MATCH[1];

const T0 = '2026-10-30T02:00:00.000Z';

function defaultStatus() {
  return {
    persona: { enabled: true, sections: ['identity', 'invariants', 'relationship', 'rhythm'] },
    memory: { layoutVersion: 2, retrieval: 'lexical', state: 'ready', ok: true },
    presence: { enabled: true, state: 'present', sensorConnected: true },
  };
}

function response(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function defaultHandler(call) {
  const url = new URL(call.url, 'http://127.0.0.1');
  if (url.pathname === '/api/config') {
    return response({ ready: true, model: 'stub-model', baseUrl: 'http://127.0.0.1' });
  }
  if (url.pathname === '/api/companion/status') return response(defaultStatus());
  if (url.pathname === '/api/presence/messages') return response({ cursor: 'cursor-0', messages: [] });
  if (url.pathname === '/api/presence/settings') {
    let body = {};
    try { body = JSON.parse(call.body || '{}'); } catch { body = {}; }
    return response({ enabled: body.enabled === true });
  }
  if (url.pathname === '/api/presence') return response({ ok: true, state: 'present', events: [] });
  return response({ error: 'not found' }, { ok: false, status: 404 });
}

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this._text = String(text);
    this.parentNode = null;
  }

  get textContent() { return this._text; }

  set textContent(value) { this._text = String(value); }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this._text = '';
    this._className = '';
    this._listeners = new Map();
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.title = '';
    this.type = '';
    this.placeholder = '';
    this.maxLength = 0;
    this.rows = 0;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
  }

  get className() { return this._className; }

  set className(value) { this._className = String(value || ''); }

  get classList() {
    const element = this;
    return {
      add(...names) {
        const set = new Set(element._className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        element._className = [...set].join(' ');
      },
      remove(...names) {
        const removeSet = new Set(names);
        element._className = element._className.split(/\s+/).filter((name) => name && !removeSet.has(name)).join(' ');
      },
      contains(name) {
        return element._className.split(/\s+/).includes(name);
      },
      toggle(name, force) {
        const has = element._className.split(/\s+/).includes(name);
        const next = force === undefined ? !has : force === true;
        if (next && !has) this.add(name);
        if (!next && has) this.remove(name);
        return next;
      },
    };
  }

  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  get innerHTML() { return ''; }

  set innerHTML(_value) {
    throw new Error('innerHTML is not allowed in this page');
  }

  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }

  appendChild(node) {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter((item) => item !== handler));
  }

  dispatchEvent(event) {
    const actual = event || { type: '' };
    if (!actual.target) actual.target = this;
    actual.currentTarget = this;
    if (typeof actual.preventDefault !== 'function') actual.preventDefault = () => {};
    if (typeof actual.stopPropagation !== 'function') actual.stopPropagation = () => {};
    for (const handler of this._listeners.get(actual.type) || []) handler(actual);
    return true;
  }

  querySelector(selector) { return findFirst(this, selector); }

  querySelectorAll(selector) { return findAll(this, selector); }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const text = String(value);
    if (key === 'class') this.className = text;
    else if (key === 'id') this.id = text;
    else if (key.startsWith('data-')) this.dataset[key.slice(5)] = text;
    else this.attributes[key] = text;
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this.className;
    if (key === 'id') return this.id;
    return this.attributes[key];
  }

  focus() {}

  setSelectionRange() {}
}

class FakeDocument {
  constructor() {
    this.body = new FakeElement('body', this);
    this.documentElement = this.body;
    this.defaultView = null;
    this.visibilityState = 'visible';
    this.hidden = false;
    this._listeners = new Map();
  }

  createElement(tag) { return new FakeElement(tag, this); }

  createTextNode(text) { return new FakeText(text); }

  querySelector(selector) { return findFirst(this.body, selector); }

  querySelectorAll(selector) { return findAll(this.body, selector); }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter((item) => item !== handler));
  }

  dispatchEvent(event) {
    const actual = event || { type: '' };
    if (!actual.target) actual.target = this;
    actual.currentTarget = this;
    if (typeof actual.preventDefault !== 'function') actual.preventDefault = () => {};
    if (typeof actual.stopPropagation !== 'function') actual.stopPropagation = () => {};
    for (const handler of this._listeners.get(actual.type) || []) handler(actual);
    return true;
  }
}

class FakeWindow {
  constructor(document) {
    this.document = document;
    this.location = { href: 'http://127.0.0.1:8787/' };
    this._listeners = new Map();
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners.get(type) || [];
    this._listeners.set(type, list.filter((item) => item !== handler));
  }

  dispatchEvent(event) {
    const actual = event || { type: '' };
    if (!actual.target) actual.target = this;
    actual.currentTarget = this;
    if (typeof actual.preventDefault !== 'function') actual.preventDefault = () => {};
    if (typeof actual.stopPropagation !== 'function') actual.stopPropagation = () => {};
    for (const handler of this._listeners.get(actual.type) || []) handler(actual);
    return true;
  }
}

class FakeStorage {
  constructor() { this.map = new Map(); }

  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }

  setItem(key, value) { this.map.set(String(key), String(value)); }

  removeItem(key) { this.map.delete(String(key)); }

  clear() { this.map.clear(); }
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_match, name) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ',
  }[name]));
}

function matches(element, selector) {
  if (!(element instanceof FakeElement)) return false;
  if (selector.startsWith('#')) return element.id === selector.slice(1);
  if (selector.startsWith('.')) return element.classList.contains(selector.slice(1));
  const parts = selector.split('.');
  if (parts[0] && element.tagName.toLowerCase() !== parts[0].toLowerCase()) return false;
  return parts.slice(1).every((name) => element.classList.contains(name));
}

function findAll(root, selector) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children || []) {
      if (!(child instanceof FakeElement)) continue;
      if (matches(child, selector)) found.push(child);
      visit(child);
    }
  };
  if (root instanceof FakeElement && matches(root, selector)) found.push(root);
  visit(root);
  return found;
}

function findFirst(root, selector) {
  if (root instanceof FakeElement && matches(root, selector)) return root;
  for (const child of root.children || []) {
    if (!(child instanceof FakeElement)) continue;
    const match = findFirst(child, selector);
    if (match) return match;
  }
  return null;
}

function applyAttributes(element, attrs) {
  if (!attrs) return;
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = re.exec(attrs))) {
    const name = match[1].toLowerCase();
    const value = match[2] !== undefined ? match[2] : match[3] !== undefined ? match[3] : match[4] !== undefined ? match[4] : '';
    if (name === 'class') element.className = decodeEntities(value);
    else if (name === 'id') element.id = decodeEntities(value);
    else if (name === 'disabled') element.disabled = true;
    else if (name === 'checked') element.checked = true;
    else if (name === 'hidden') element.hidden = true;
    else if (name === 'value') element.value = decodeEntities(value);
    else if (name === 'maxlength') element.maxLength = Number(value) || 0;
    else if (name === 'rows') element.rows = Number(value) || 0;
    else if (name === 'type') element.type = decodeEntities(value);
    else if (name === 'placeholder') element.placeholder = decodeEntities(value);
    else if (name === 'title') element.title = decodeEntities(value);
    else if (name.startsWith('data-')) element.dataset[name.slice(5)] = decodeEntities(value);
    else element.attributes[name] = decodeEntities(value);
  }
}

function parseHtml(html) {
  const document = new FakeDocument();
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const source = bodyMatch ? bodyMatch[1] : html;
  const stack = [document.body];
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w-]*)((?:\s+[^>]*?)?)\/?>|([^<]+)/g;
  let match;
  while ((match = tagRe.exec(source))) {
    const raw = match[0];
    const tagName = match[1];
    const attrs = match[2];
    const text = match[3];
    if (text !== undefined) {
      if (text) stack[stack.length - 1].appendChild(document.createTextNode(decodeEntities(text)));
      continue;
    }
    if (!tagName) continue;
    if (raw.startsWith('</')) {
      const tag = tagName.toLowerCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tagName.toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const tag = tagName.toLowerCase();
    if (tag === 'script' || tag === 'style') {
      const close = new RegExp('</' + tag + '\\s*>', 'i');
      const rest = source.slice(tagRe.lastIndex);
      const closeMatch = rest.match(close);
      if (closeMatch) tagRe.lastIndex += closeMatch.index + closeMatch[0].length;
      continue;
    }
    const element = document.createElement(tag);
    applyAttributes(element, attrs);
    stack[stack.length - 1].appendChild(element);
    if (!VOID_TAGS.has(tag) && !raw.endsWith('/>')) stack.push(element);
  }
  return document;
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

class FakeClock {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.timers = new Map();
    this.errors = [];
  }

  setTimeout(fn, delay = 0) {
    const id = this.nextId++;
    const wait = Math.max(0, Number(delay) || 0);
    this.timers.set(id, { fn, due: this.now + wait, delay: wait, interval: false });
    return id;
  }

  clearTimeout(id) { this.timers.delete(id); }

  setInterval(fn, delay = 0) {
    const id = this.nextId++;
    const wait = Math.max(1, Number(delay) || 1);
    this.timers.set(id, { fn, due: this.now + wait, delay: wait, interval: true });
    return id;
  }

  clearInterval(id) { this.timers.delete(id); }

  clearAll() { this.timers.clear(); }

  async advance(ms) {
    const target = this.now + Math.max(0, Number(ms) || 0);
    const runDue = async () => {
      let guard = 0;
      while (true) {
        await flushMicrotasks();
        guard += 1;
        if (guard > 10000) throw new Error('fake clock timer loop');
        let nextId = null;
        let next = null;
        for (const [id, timer] of this.timers) {
          if (timer.due > target) continue;
          if (!next || timer.due < next.due || (timer.due === next.due && id < nextId)) {
            nextId = id;
            next = timer;
          }
        }
        if (!next) break;
        this.now = Math.max(this.now, next.due);
        if (next.interval) next.due += next.delay;
        else this.timers.delete(nextId);
        try { next.fn(); } catch (error) { this.errors.push(error); }
      }
    };
    await runDue();
    this.now = target;
    await runDue();
    await flushMicrotasks();
    if (this.errors.length) {
      const error = this.errors.shift();
      throw error;
    }
  }
}

class FakeFetch {
  constructor(handler) {
    this.calls = [];
    this.handler = handler || defaultHandler;
  }

  async fetch(url, init = {}) {
    const call = {
      url: String(url),
      method: init.method || 'GET',
      init,
      body: init.body,
    };
    this.calls.push(call);
    if (init.signal && init.signal.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return await this.handler(call, this.calls.length);
  }

  callsFor(path) {
    return this.calls.filter((call) => call.url.split('?')[0] === path);
  }
}

function createPage({ handler = defaultHandler, html = HTML, visibilityState = 'visible' } = {}) {
  const document = parseHtml(html);
  document.visibilityState = visibilityState;
  const window = new FakeWindow(document);
  document.defaultView = window;
  const clock = new FakeClock();
  const fetch = new FakeFetch(handler);
  const localStorage = new FakeStorage();
  const fetchWrapper = (url, init) => fetch.fetch(url, init);
  const CustomEvent = class {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  const context = vm.createContext({
    console,
    document,
    window,
    localStorage,
    fetch: fetchWrapper,
    AbortController,
    CustomEvent,
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    clearTimeout: (id) => clock.clearTimeout(id),
    setInterval: (fn, delay) => clock.setInterval(fn, delay),
    clearInterval: (id) => clock.clearInterval(id),
    Date,
    JSON,
    Math,
    Promise,
    Set,
    Map,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    TypeError,
    Symbol,
  });
  context.globalThis = context;
  window.window = window;
  window.document = document;
  window.localStorage = localStorage;
  window.fetch = fetchWrapper;
  window.setTimeout = context.setTimeout;
  window.clearTimeout = context.clearTimeout;
  window.setInterval = context.setInterval;
  window.clearInterval = context.clearInterval;
  window.CustomEvent = CustomEvent;
  window.AbortController = AbortController;
  vm.runInContext(SCRIPT, context, { filename: 'examples/flandre/index.html#script' });
  return {
    document,
    window,
    clock,
    fetch,
    localStorage,
    qs: (selector) => document.querySelector(selector),
    qsa: (selector) => document.querySelectorAll(selector),
    text: (selector) => {
      const element = document.querySelector(selector);
      return element ? element.textContent.trim() : '';
    },
    async open() { await clock.advance(0); return this; },
    destroy() {
      window.dispatchEvent({ type: 'pagehide' });
      clock.clearAll();
    },
  };
}

function msg(id, text, kind = 'welcome-back') {
  return { id, kind, text, at: T0 };
}

function localRows(page) {
  return page.qs('#messages').children.filter((child) => child instanceof FakeElement && child.classList.contains('local'));
}

function localTexts(page) {
  return localRows(page).map((row) => row.querySelector('.local-text')?.textContent ?? '');
}

function toggle(page) {
  return page.qs('#interaction-toggle');
}

async function setToggle(page, checked) {
  const element = toggle(page);
  element.checked = checked;
  element.dispatchEvent({ type: 'change', target: element });
  await page.clock.advance(0);
}

async function setVisibility(page, state) {
  page.document.visibilityState = state;
  page.document.dispatchEvent({ type: 'visibilitychange' });
  await page.clock.advance(0);
}

test('status unavailable shows pending and never fakes enabled state', async () => {
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/companion/status') throw new TypeError('network down');
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(page.text('#persona-value'), '待连接');
    assert.equal(page.text('#memory-value'), '待连接');
    assert.equal(page.text('#presence-value'), '待连接');
    assert.equal(toggle(page).disabled, true);
    assert.equal(toggle(page).checked, false);
    assert.equal(page.qs('#companion-note').hidden, false);
    assert.match(page.text('#companion-note'), /待连接/);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, 0);
    assert.equal(localRows(page).length, 0);

    await page.clock.advance(15000);
    assert.ok(page.fetch.callsFor('/api/companion/status').length >= 2, '失败后应重试');
    assert.equal(toggle(page).disabled, true);
  } finally {
    page.destroy();
  }
});

test('status renders compact persona/memory/presence and enables interaction', async () => {
  const page = createPage();
  await page.open();
  try {
    assert.equal(page.text('#persona-value'), '已启用 · 4 段');
    assert.equal(page.text('#memory-value'), 'v2 · lexical · 正常');
    assert.equal(page.text('#presence-value'), '在场 · 传感器 已连接');
    assert.equal(toggle(page).disabled, false);
    assert.equal(toggle(page).checked, true);
    assert.equal(page.text('#interaction-label'), '本地互动 · 已开启');
    assert.equal(page.qs('#companion-note').hidden, true);

    const messageCalls = page.fetch.callsFor('/api/presence/messages');
    assert.equal(messageCalls.length, 1);
    assert.equal(messageCalls[0].url, '/api/presence/messages', '首次不带 after');
  } finally {
    page.destroy();
  }
});

test('first message poll only seeds the cursor; later polls use after and dedupe', async () => {
  let messageCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'c1', messages: [msg('m1', '第一条')] });
        if (messageCalls === 2) return response({ cursor: 'c2', messages: [msg('m1', '第一条'), msg('m2', '第二条')] });
        return response({ cursor: 'c2', messages: [msg('m2', '第二条')] });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(localRows(page).length, 0, '首次无 after 的返回不得渲染');
    assert.equal(page.fetch.callsFor('/api/presence/messages')[0].url, '/api/presence/messages');

    await page.clock.advance(3000);
    assert.equal(page.fetch.callsFor('/api/presence/messages')[1].url, '/api/presence/messages?after=c1');
    assert.deepEqual(localTexts(page), ['第二条'], '首包 m1 已记为已见，不重放');

    await page.clock.advance(3000);
    assert.deepEqual(localTexts(page), ['第二条'], '重复 id 不重复渲染');
  } finally {
    page.destroy();
  }
});

test('message failure backs off and reconnect does not replay', async () => {
  let messageCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'c1', messages: [] });
        if (messageCalls === 2) throw new TypeError('network down');
        if (messageCalls === 3) return response({ cursor: 'c2', messages: [msg('m1', '一'), msg('m2', '二')] });
        return response({ cursor: 'c2', messages: [msg('m1', '一'), msg('m2', '二')] });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    await page.clock.advance(3000);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, 2);
    assert.equal(localRows(page).length, 0);

    await page.clock.advance(6000);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, 3);
    assert.deepEqual(localTexts(page), ['一', '二']);

    await page.clock.advance(3000);
    assert.deepEqual(localTexts(page), ['一', '二'], '重连后不重放');
  } finally {
    page.destroy();
  }
});

test('disabling clears pending messages and re-enabling starts from the latest cursor', async () => {
  let messageCalls = 0;
  let settingsCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'c1', messages: [] });
        if (messageCalls === 2) return response({ cursor: 'c2', messages: [msg('m1', '旧消息')] });
        if (messageCalls === 3) return response({ cursor: 'c9', messages: [msg('m2', '重开前消息')] });
        return response({ cursor: 'c10', messages: [msg('m2', '重开前消息'), msg('m3', '重开后消息')] });
      }
      if (url.pathname === '/api/presence/settings') {
        settingsCalls += 1;
        let body = {};
        try { body = JSON.parse(call.body || '{}'); } catch { body = {}; }
        return response({ enabled: body.enabled === true });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    await page.clock.advance(3000);
    assert.deepEqual(localTexts(page), ['旧消息']);

    await setToggle(page, false);
    assert.equal(settingsCalls, 1);
    assert.equal(toggle(page).checked, false);
    assert.equal(toggle(page).disabled, false);
    assert.equal(page.text('#interaction-label'), '本地互动 · 已关闭');

    const afterDisable = page.fetch.callsFor('/api/presence/messages').length;
    await page.clock.advance(10000);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, afterDisable, '关闭后停止消息轮询');

    await setToggle(page, true);
    assert.equal(settingsCalls, 2);
    assert.equal(toggle(page).checked, true);
    assert.equal(toggle(page).disabled, false);
    const calls = page.fetch.callsFor('/api/presence/messages');
    assert.equal(calls.at(-1).url, '/api/presence/messages', '重新开启从最新 cursor 开始');
    assert.deepEqual(localTexts(page), ['旧消息'], '重开首包不渲染旧消息');

    await page.clock.advance(3000);
    assert.equal(page.fetch.callsFor('/api/presence/messages').at(-1).url, '/api/presence/messages?after=c9');
    assert.deepEqual(localTexts(page), ['旧消息', '重开后消息']);
  } finally {
    page.destroy();
  }
});

test('turning off pauses immediately and ignores an in-flight message', async () => {
  let messageCalls = 0;
  let resolveMessage;
  let resolveSettings;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'c1', messages: [] });
        if (messageCalls === 2) {
          return new Promise((resolve) => {
            resolveMessage = () => resolve(response({ cursor: 'c2', messages: [msg('m1', '不该出现')] }));
          });
        }
        return response({ cursor: 'c2', messages: [] });
      }
      if (url.pathname === '/api/presence/settings') {
        return new Promise((resolve) => {
          resolveSettings = () => resolve(response({ enabled: false }));
        });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    await page.clock.advance(3000);
    assert.equal(messageCalls, 2);

    await setToggle(page, false);
    assert.equal(toggle(page).disabled, true);
    assert.equal(page.text('#interaction-label'), '本地互动 · 保存中');

    resolveMessage();
    await page.clock.advance(0);
    assert.equal(localRows(page).length, 0, '关闭等待期间到达的消息不得渲染');

    resolveSettings();
    await page.clock.advance(0);
    assert.equal(toggle(page).checked, false);
    assert.equal(toggle(page).disabled, false);
    assert.equal(page.text('#interaction-label'), '本地互动 · 已关闭');
    assert.equal(localRows(page).length, 0);
  } finally {
    page.destroy();
  }
});

test('settings failure restores the toggle and keeps polling alive', async () => {
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/settings') return response({ error: 'nope' }, { ok: false, status: 500 });
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(toggle(page).checked, true);
    await setToggle(page, false);
    assert.equal(toggle(page).checked, true, '失败必须恢复原勾选状态');
    assert.equal(toggle(page).disabled, false);
    assert.equal(page.text('#interaction-label'), '本地互动 · 已开启');
    assert.match(page.text('#companion-note'), /保存失败/);

    const before = page.fetch.callsFor('/api/presence/messages').length;
    await page.clock.advance(3000);
    assert.ok(page.fetch.callsFor('/api/presence/messages').length > before, '开关失败不能停掉消息轮询');
  } finally {
    page.destroy();
  }
});

test('settings network error also restores the toggle', async () => {
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/settings') throw new TypeError('network down');
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    await setToggle(page, false);
    assert.equal(toggle(page).checked, true);
    assert.equal(toggle(page).disabled, false);
    assert.match(page.text('#companion-note'), /保存失败/);
  } finally {
    page.destroy();
  }
});

test('polls never overlap while a message request is pending', async () => {
  let resolveMessages;
  let messageCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) {
          return new Promise((resolve) => {
            resolveMessages = () => resolve(response({ cursor: 'c1', messages: [] }));
          });
        }
        return response({ cursor: 'c1', messages: [] });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(messageCalls, 1);
    await page.clock.advance(9000);
    assert.equal(messageCalls, 1, '在途请求期间不得再发一条');
    resolveMessages();
    await page.clock.advance(0);
    await page.clock.advance(3000);
    assert.equal(messageCalls, 2);
  } finally {
    page.destroy();
  }
});

test('local bubbles are safe text, never fake user messages, and preserve scroll', async () => {
  let messageCalls = 0;
  const dangerous = '<img src=x onerror="window.PRIVATE=1"> 欢迎';
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'c1', messages: [] });
        if (messageCalls === 2) return response({ cursor: 'c2', messages: [msg('m1', dangerous, 'welcome-back')] });
        return response({ cursor: 'c3', messages: [msg('m2', '休息一下', 'break-reminder')] });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    const container = page.qs('#messages');
    container.scrollHeight = 1000;
    container.clientHeight = 400;
    container.scrollTop = 0;

    await page.clock.advance(3000);
    assert.equal(container.scrollTop, 0, '用户在看上面时不得抢滚动');
    const row = localRows(page)[0];
    assert.equal(row.classList.contains('user'), false);
    assert.equal(row.classList.contains('assistant'), true);
    assert.equal(row.classList.contains('local'), true);
    assert.equal(row.querySelector('.local-text').textContent, dangerous, '必须按纯文本渲染');
    assert.equal(row.querySelector('img'), null, '不得把消息解析成 HTML');
    assert.match(row.textContent, /本地互动 · 欢迎回来/);

    const stored = page.localStorage.getItem('flandre-mvp-chat-v1');
    assert.equal(stored === null || stored.includes(dangerous) === false, true, '本地气泡不得写进聊天历史');
    assert.equal(stored === null || stored.includes('PRIVATE') === false, true);

    container.scrollTop = 600;
    await page.clock.advance(3000);
    assert.equal(container.scrollTop, container.scrollHeight, '接近底部时跟随新气泡');
    assert.equal(localRows(page).length, 2);
    assert.match(localRows(page)[1].textContent, /本地互动 · 休息提醒/);
  } finally {
    page.destroy();
  }
});

test('hidden page pauses polling and pagehide stops it', async () => {
  const page = createPage();
  await page.open();
  try {
    const statusBefore = page.fetch.callsFor('/api/companion/status').length;
    const messagesBefore = page.fetch.callsFor('/api/presence/messages').length;

    await setVisibility(page, 'hidden');
    await page.clock.advance(30000);
    assert.equal(page.fetch.callsFor('/api/companion/status').length, statusBefore);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, messagesBefore);

    await setVisibility(page, 'visible');
    assert.ok(page.fetch.callsFor('/api/companion/status').length > statusBefore, '可见后立即恢复状态轮询');
    const messagesAfterVisible = page.fetch.callsFor('/api/presence/messages').length;
    assert.ok(messagesAfterVisible > messagesBefore, '可见后立即恢复消息轮询');

    page.window.dispatchEvent({ type: 'pagehide' });
    await page.clock.advance(30000);
    assert.equal(page.fetch.callsFor('/api/companion/status').length, statusBefore + 1);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, messagesAfterVisible);
  } finally {
    page.destroy();
  }
});

test('unknown or restarted cursor returns empty and advances without replay', async () => {
  let messageCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/presence/messages') {
        messageCalls += 1;
        if (messageCalls === 1) return response({ cursor: 'old', messages: [] });
        if (messageCalls === 2) return response({ cursor: 'fresh', messages: [] });
        return response({ cursor: 'fresh2', messages: [] });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    await page.clock.advance(3000);
    assert.equal(page.fetch.callsFor('/api/presence/messages')[1].url, '/api/presence/messages?after=old');
    assert.equal(localRows(page).length, 0);

    await page.clock.advance(3000);
    assert.equal(page.fetch.callsFor('/api/presence/messages').at(-1).url, '/api/presence/messages?after=fresh');
    assert.equal(localRows(page).length, 0);
  } finally {
    page.destroy();
  }
});

test('partial status does not claim presence success', async () => {
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/companion/status') {
        return response({
          persona: { enabled: true, sections: ['identity'] },
          memory: { layoutVersion: 1, retrieval: 'off', state: 'ready', ok: true },
        });
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(page.text('#persona-value'), '已启用 · 1 段');
    assert.equal(page.text('#memory-value'), 'v1 · off · 正常');
    assert.equal(page.text('#presence-value'), '待连接');
    assert.equal(toggle(page).disabled, true);
    assert.match(page.text('#companion-note'), /待连接/);
    assert.equal(page.fetch.callsFor('/api/presence/messages').length, 0);
  } finally {
    page.destroy();
  }
});

test('status failure backs off before retrying', async () => {  let statusCalls = 0;
  const page = createPage({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/companion/status') {
        statusCalls += 1;
        throw new TypeError('down');
      }
      return defaultHandler(call);
    },
  });
  await page.open();
  try {
    assert.equal(statusCalls, 1);
    await page.clock.advance(14999);
    assert.equal(statusCalls, 1);
    await page.clock.advance(1);
    assert.equal(statusCalls, 2);
    await page.clock.advance(29999);
    assert.equal(statusCalls, 2);
    await page.clock.advance(1);
    assert.equal(statusCalls, 3);
  } finally {
    page.destroy();
  }
});

test('page script never uses innerHTML for local messages', () => {
  assert.equal(SCRIPT.includes('.innerHTML'), false);
  assert.equal(SCRIPT.includes('innerHTML ='), false);
});

test('sensor disconnected or unknown never renders presence as present', async () => {
  const withPresence = (presence) => ({
    handler: (call) => {
      const url = new URL(call.url, 'http://127.0.0.1');
      if (url.pathname === '/api/companion/status') {
        return response({
          persona: { enabled: true, sections: ['identity'] },
          memory: { layoutVersion: 1, retrieval: 'off', state: 'ready', ok: true },
          presence: { enabled: true, sensorConnected: false, state: 'present', ...presence },
        });
      }
      return defaultHandler(call);
    },
  });

  // 后端新字段 sensor=disconnected：即使状态机里残留 present，也只显示未知。
  const disconnected = createPage(withPresence({ sensor: 'disconnected' }));
  await disconnected.open();
  try {
    assert.equal(disconnected.text('#presence-value'), '未知 · 传感器 未连接');
    assert.equal(disconnected.qs('#presence-chip').classList.contains('warn'), true);
    assert.equal(disconnected.qs('#presence-chip').classList.contains('ok'), false);
    assert.equal(toggle(disconnected).disabled, false, '互动开关仍可用');
  } finally {
    disconnected.destroy();
  }

  // 旧后端只有 sensorConnected=false：同样不得冒充在场。
  const legacy = createPage(withPresence({}));
  await legacy.open();
  try {
    assert.equal(legacy.text('#presence-value'), '未知 · 传感器 未连接');
  } finally {
    legacy.destroy();
  }

  // 明确 unknown（从未收到过传感器信号）与「未连接」区分开。
  const unknown = createPage(withPresence({ sensor: 'unknown', state: 'idle' }));
  await unknown.open();
  try {
    assert.equal(unknown.text('#presence-value'), '未知 · 传感器 未知');
    assert.equal(unknown.qs('#presence-chip').classList.contains('warn'), true);
  } finally {
    unknown.destroy();
  }

  // 传感器已连接时才显示真实状态。
  const connected = createPage(withPresence({ sensor: 'connected', sensorConnected: true, state: 'idle' }));
  await connected.open();
  try {
    assert.equal(connected.text('#presence-value'), '空闲 · 传感器 已连接');
    assert.equal(connected.qs('#presence-chip').classList.contains('ok'), true);
  } finally {
    connected.destroy();
  }
});
