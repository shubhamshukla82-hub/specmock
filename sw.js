/*
 * Specmock service worker: answers every request under ./mock/ from the
 * current spec, so the mock behaves like a real HTTP server in this browser.
 */
importScripts('js/vendor/js-yaml.min.js', 'js/engine.js');

var STATE_CACHE = 'specmock-state-v1';
var STATE_KEY = new URL('__specmock/state', self.registration.scope).href;
var MOCK_PREFIX = new URL('mock', self.registration.scope).pathname;
var current = null; // { model, seed }

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

function compile(text, seed) {
  var parsed = self.Specmock.parseSpecText(text);
  if (parsed.error) return null;
  if (self.Specmock.checkSpec(parsed.spec).errors.length) return null;
  return { model: self.Specmock.buildModel(parsed.spec), seed: seed || 'specmock' };
}

self.addEventListener('message', function (event) {
  var d = event.data || {};
  if (d.type !== 'spec' || typeof d.text !== 'string') return;
  var next = compile(d.text, d.seed);
  if (!next) return;
  current = next;
  event.waitUntil(caches.open(STATE_CACHE).then(function (cache) {
    return cache.put(STATE_KEY, new Response(JSON.stringify({ text: d.text, seed: d.seed }), { headers: { 'content-type': 'application/json' } }));
  }));
});

function loadState() {
  if (current) return Promise.resolve(current);
  return caches.open(STATE_CACHE).then(function (cache) { return cache.match(STATE_KEY); }).then(function (hit) {
    if (hit) return hit.json().then(function (s) { return compile(s.text, s.seed); });
    return fetch(new URL('samples/acme-tasks.yaml', self.registration.scope)).then(function (r) { return r.text(); }).then(function (t) { return compile(t); });
  }).then(function (s) { current = s; return s; });
}

function broadcast(entry) {
  self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (list) {
    list.forEach(function (c) { c.postMessage({ type: 'log', entry: entry }); });
  });
}

function handle(request) {
  var url = new URL(request.url);
  var path = url.pathname.slice(MOCK_PREFIX.length) || '/';
  var reqHeaders = {};
  request.headers.forEach(function (v, k) { reqHeaders[k] = v; });
  var bodyPromise = request.method === 'GET' || request.method === 'HEAD' ? Promise.resolve('') : request.text();
  return Promise.all([loadState(), bodyPromise]).then(function (all) {
    var st = all[0], body = all[1];
    if (!st) {
      return new Response(JSON.stringify({ title: 'No spec loaded', detail: 'Open Specmock and load a valid OpenAPI 3 spec first.' }, null, 2),
        { status: 503, headers: { 'content-type': 'application/problem+json' } });
    }
    var out = self.Specmock.handleRequest(st.model, { method: request.method, path: path, query: url.search, headers: reqHeaders, body: body }, { seed: st.seed });
    broadcast({
      time: Date.now(), method: request.method, path: path + url.search, status: out.status, via: 'sw',
      request: { headers: reqHeaders, body: body }, response: { headers: out.headers, body: out.body }
    });
    var noBody = out.status === 204 || out.status === 304 || request.method === 'HEAD';
    return new Response(noBody ? null : out.body, { status: out.status, statusText: out.statusText, headers: out.headers });
  });
}

self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname !== MOCK_PREFIX && url.pathname.indexOf(MOCK_PREFIX + '/') !== 0) return;
  event.respondWith(handle(event.request));
});
