// Service-worker behavior test: runs public/sw.js in a vm sandbox with fake
// Cache Storage / fetch and drives install + fetch events through it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ORIGIN = 'https://hashwick.org';
const INDEX_HTML = '<html><head><script src="/assets/index-abc123.js"></script><link href="/assets/index-xyz.css" rel="stylesheet"></head><body></body></html>';

class FakeResponse {
  constructor(body, opts = {}) {
    this._text = body ?? '';
    this.status = opts.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
  }
  clone() {
    return new FakeResponse(this._text, { status: this.status });
  }
  async text() {
    return this._text;
  }
}

function normalizeKey(key) {
  const raw = typeof key === 'string' ? key : key.url;
  return new URL(raw, ORIGIN).href;
}

function makeCaches() {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      match: async (req) => store.get(normalizeKey(req)) ?? undefined,
      put: async (req, res) => {
        store.set(normalizeKey(req), res.clone ? res.clone() : res);
      },
      add: async (url) => {
        const res = await fetchImpl(url);
        if (!res.ok) throw new Error(`add failed ${url}`);
        store.set(normalizeKey(url), res);
      },
    };
  };
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

let fetchCalls;
let fetchImpl;
function makeFetch() {
  fetchCalls = [];
  fetchImpl = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url, ORIGIN).href;
    fetchCalls.push(url);
    if (fetchImpl.offline) throw new Error('network offline');
    if (url === `${ORIGIN}/`) return new FakeResponse(INDEX_HTML);
    if (url === `${ORIGIN}/assets/index-abc123.js`) return new FakeResponse('console.log("app")');
    if (url === `${ORIGIN}/assets/index-xyz.css`) return new FakeResponse('body{}');
    return new FakeResponse('not found', { status: 404 });
  };
  fetchImpl.offline = false;
  return fetchImpl;
}

async function loadSw() {
  const handlers = {};
  const caches = makeCaches();
  const self = {
    location: { origin: ORIGIN },
    skipWaiting() {},
    clients: { claim: async () => {} },
    addEventListener(type, fn) {
      handlers[type] = fn;
    },
  };
  const fetch = makeFetch();
  const context = vm.createContext({ self, caches, fetch, URL, Response: FakeResponse, console });
  vm.runInContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);
  return { handlers, caches, self };
}

function fireFetch(handlers, request) {
  const event = {
    request,
    response: undefined,
    respondWith(p) {
      this.response = p;
    },
  };
  handlers.fetch(event);
  return event;
}

test('sw precaches shell assets, serves them cache-first, and falls back offline', async () => {
  const { handlers, caches } = await loadSw();

  // install -> precache index + assets
  let installDone;
  handlers.install({ waitUntil: (p) => { installDone = p; } });
  await installDone;
  const cacheNames = await caches.keys();
  assert.equal(cacheNames.length, 1);
  assert.match(cacheNames[0], /^hashwick-shell-/);
  const store = caches.stores.get(cacheNames[0]);
  assert.ok(store.has(`${ORIGIN}/`), 'index.html precached');
  assert.ok(store.has(`${ORIGIN}/assets/index-abc123.js`), 'js precached');
  assert.ok(store.has(`${ORIGIN}/assets/index-xyz.css`), 'css precached');

  // activate drops foreign shell caches
  caches.stores.set('hashwick-shell-stale', new Map());
  let activateDone;
  handlers.activate({ waitUntil: (p) => { activateDone = p; } });
  await activateDone;
  assert.equal(caches.stores.has('hashwick-shell-stale'), false);

  // asset request hits cache without network
  fetchImpl.offline = false;
  const before = fetchCalls.length;
  const assetEvent = fireFetch(handlers, {
    method: 'GET',
    url: `${ORIGIN}/assets/index-abc123.js`,
    mode: 'cors',
  });
  const assetRes = await assetEvent.response;
  assert.equal(await assetRes.text(), 'console.log("app")');
  assert.equal(fetchCalls.length, before, 'no network fetch for cached asset');

  // navigation offline falls back to cached shell
  fetchImpl.offline = true;
  const navEvent = fireFetch(handlers, { method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' });
  const navRes = await navEvent.response;
  assert.equal(await navRes.text(), INDEX_HTML);

  // API traffic is never intercepted
  const apiEvent = fireFetch(handlers, {
    method: 'GET',
    url: `${ORIGIN}/api/listings?summary=true`,
    mode: 'cors',
  });
  assert.equal(apiEvent.response, undefined);

  // non-GET is never intercepted
  const postEvent = fireFetch(handlers, {
    method: 'POST',
    url: `${ORIGIN}/api/requests`,
    mode: 'cors',
  });
  assert.equal(postEvent.response, undefined);
});
