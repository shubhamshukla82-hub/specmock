// Run with: node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

globalThis.jsyaml = require('../js/vendor/js-yaml.min.js');
const S = require('../js/engine.js');

const sampleText = fs.readFileSync(path.join(__dirname, '..', 'samples', 'acme-tasks.yaml'), 'utf8');
const parsed = S.parseSpecText(sampleText);
const spec = parsed.spec;
const model = S.buildModel(spec);
const AUTH = { authorization: 'Bearer test-token' };

function call(method, p, extra = {}) {
  return S.handleRequest(model, Object.assign({ method, path: p, headers: AUTH }, extra), { seed: 'test' });
}

test('parses the YAML sample and reports no errors', () => {
  assert.equal(parsed.format, 'yaml');
  const check = S.checkSpec(spec);
  assert.deepEqual(check.errors, []);
  assert.deepEqual(check.warnings, []);
  assert.equal(model.ops.length, 11);
});

test('parse errors carry a line number', () => {
  const bad = S.parseSpecText('openapi: 3.0.0\ninfo:\n  title: [oops\n');
  assert.ok(bad.error);
  assert.ok(bad.error.line >= 3);
  const badJson = S.parseSpecText('{\n "openapi": "3.0.0",\n}');
  assert.ok(badJson.error);
});

test('rejects Swagger 2.0 and missing paths', () => {
  assert.match(S.checkSpec({ swagger: '2.0', paths: {} }).errors[0], /Swagger 2\.0/);
  assert.match(S.checkSpec({ openapi: '3.1.0', info: { title: 'x' } }).errors[0], /paths/);
});

test('flags unresolved and external refs', () => {
  const w = S.checkSpec({ openapi: '3.0.0', info: { title: 'x' }, paths: { '/a': { get: { responses: { 200: { $ref: '#/nope' } } } }, '/b': { get: { responses: { 200: { $ref: 'other.yaml#/x' } } } } } }).warnings;
  assert.ok(w.some((m) => /Unresolved/.test(m)));
  assert.ok(w.some((m) => /External/.test(m)));
});

test('routes prefer literal segments and strip the server base path', () => {
  const s = { openapi: '3.0.0', info: { title: 't' }, servers: [{ url: 'https://x.dev/v2' }], paths: {
    '/items/{id}': { get: { responses: { 200: { description: 'one' } } } },
    '/items/search': { get: { responses: { 200: { description: 'search' } } } }
  } };
  const m = S.buildModel(s);
  assert.equal(S.matchRoute(m, 'GET', '/items/search').entry.path, '/items/search');
  assert.equal(S.matchRoute(m, 'GET', '/items/42').params.id, '42');
  assert.equal(S.matchRoute(m, 'GET', '/v2/items/42').entry.path, '/items/{id}');
  assert.deepEqual(S.matchRoute(m, 'POST', '/items/42').allowed, ['GET']);
  assert.equal(S.matchRoute(m, 'GET', '/nothing'), null);
});

test('public endpoint returns its example without a token', () => {
  const r = S.handleRequest(model, { method: 'GET', path: '/health' });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { status: 'ok', version: '1.2.0' });
  assert.equal(r.headers['x-specmock-source'], 'example');
});

test('missing token gives 401 with a helpful message', () => {
  const r = S.handleRequest(model, { method: 'GET', path: '/projects' });
  assert.equal(r.status, 401);
  assert.match(JSON.parse(r.body).detail, /Authorization/);
  assert.match(r.headers['www-authenticate'], /^Bearer/);
});

test('either of two security options is accepted', () => {
  const body = JSON.stringify({ url: 'https://hooks.example.com/acme', events: ['task.created'], secret: 'a-very-long-secret-value' });
  const viaKey = S.handleRequest(model, { method: 'POST', path: '/webhooks', headers: { 'x-api-key': 'k', 'content-type': 'application/json' }, body });
  assert.equal(viaKey.status, 201);
  const json = JSON.parse(viaKey.body);
  assert.equal(json.secret, undefined, 'writeOnly field must not appear in responses');
  assert.ok(json.id);
});

test('generated list follows the schema, including allOf and nested refs', () => {
  const r = call('GET', '/projects');
  assert.equal(r.status, 200);
  const json = JSON.parse(r.body);
  assert.ok(Array.isArray(json.data) && json.data.length === 2);
  const p = json.data[0];
  for (const k of ['id', 'name', 'status', 'created_at', 'owner']) assert.ok(k in p, k);
  assert.ok(['active', 'archived'].includes(p.status));
  assert.match(p.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(p.owner.email, /@example\.com$/);
  assert.equal(r.headers['x-ratelimit-remaining'], '4999');
  const errs = S.validateAgainst(json, spec.paths['/projects'].get.responses['200'].content['application/json'].schema, spec, 'response');
  assert.deepEqual(errs, []);
});

test('same seed gives the same data, a new seed changes it', () => {
  assert.equal(call('GET', '/users/me').body, call('GET', '/users/me').body);
  const other = S.handleRequest(model, { method: 'GET', path: '/users/me', headers: AUTH }, { seed: 'another' });
  assert.notEqual(other.body, call('GET', '/users/me').body);
});

test('circular schemas terminate', () => {
  const r = call('GET', '/projects/proj_1/tasks');
  assert.equal(r.status, 200);
  const t = JSON.parse(r.body).data[0];
  assert.ok(Array.isArray(t.subtasks));
  assert.deepEqual(t.subtasks, []);
});

test('named examples and Prefer header', () => {
  assert.equal(JSON.parse(call('GET', '/projects/p1').body).name, 'Partner portal launch');
  const archived = call('GET', '/projects/p1', { headers: Object.assign({ prefer: 'example=archived' }, AUTH) });
  assert.equal(JSON.parse(archived.body).status, 'archived');
  const nf = call('GET', '/projects/p1', { headers: Object.assign({ prefer: 'code=404' }, AUTH) });
  assert.equal(nf.status, 404);
  assert.equal(JSON.parse(nf.body).code, 'not_found');
  const undeclared = call('GET', '/projects/p1', { headers: Object.assign({ prefer: 'code=418' }, AUTH) });
  assert.equal(undeclared.status, 400);
  const dynamic = call('GET', '/projects/p1', { headers: Object.assign({ prefer: 'dynamic=true' }, AUTH) });
  assert.notEqual(JSON.parse(dynamic.body).name, 'Partner portal launch');
});

test('body validation: required, types, enums and malformed JSON', () => {
  const missing = call('POST', '/projects', { headers: Object.assign({ 'content-type': 'application/json' }, AUTH), body: '{"description":"x"}' });
  assert.equal(missing.status, 422);
  assert.deepEqual(JSON.parse(missing.body).errors, [{ path: 'name', message: 'is required' }]);

  const wrong = call('PATCH', '/tasks/task_abc', { headers: Object.assign({ 'content-type': 'application/json' }, AUTH), body: '{"status":"blocked","priority":9}' });
  assert.equal(wrong.status, 400);
  const msgs = JSON.parse(wrong.body).errors.map((e) => e.path + ' ' + e.message);
  assert.ok(msgs.some((m) => /^status must be one of/.test(m)));
  assert.ok(msgs.some((m) => /^priority must be at most 4/.test(m)));

  const broken = call('POST', '/projects', { headers: Object.assign({ 'content-type': 'application/json' }, AUTH), body: '{name:' });
  assert.equal(broken.status, 400);
  assert.match(JSON.parse(broken.body).detail, /not valid JSON/);

  const empty = call('POST', '/projects', { headers: AUTH });
  assert.equal(empty.status, 400);

  const xml = call('POST', '/projects', { headers: Object.assign({ 'content-type': 'application/xml' }, AUTH), body: '<a/>' });
  assert.equal(xml.status, 415);

  const ok = call('POST', '/projects', { headers: Object.assign({ 'content-type': 'application/json' }, AUTH), body: '{"name":"Docs portal","color":"#123abc"}' });
  assert.equal(ok.status, 201);
});

test('parameter validation: pattern and integer range', () => {
  const badId = call('DELETE', '/tasks/12345');
  assert.equal(badId.status, 400);
  assert.match(JSON.parse(badId.body).errors[0].message, /pattern/);
  const badLimit = call('GET', '/projects', { query: '?limit=500' });
  assert.equal(badLimit.status, 400);
  const notInt = call('GET', '/projects', { query: 'limit=ten' });
  assert.equal(notInt.status, 400);
  assert.equal(call('GET', '/projects', { query: '?limit=5&archived=true' }).status, 200);
});

test('204 has no body, HEAD has no body, unknown paths 404, wrong method 405', () => {
  const del = call('DELETE', '/tasks/task_abc');
  assert.equal(del.status, 204);
  assert.equal(del.body, '');
  const head = call('HEAD', '/users/me');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(call('GET', '/nope').status, 404);
  const m = call('PUT', '/users/me');
  assert.equal(m.status, 405);
  assert.equal(m.headers.allow, 'GET');
  assert.equal(call('OPTIONS', '/users/me').status, 204);
});

test('request example respects readOnly and the media example', () => {
  const create = model.ops.find((o) => o.operationId === 'createTask');
  assert.deepEqual(S.requestExample(create, spec).value.labels, ['launch', 'docs']);
  const proj = model.ops.find((o) => o.operationId === 'createProject');
  const ex = S.requestExample(proj, spec).value;
  assert.ok(ex.name);
  assert.equal(ex.id, undefined);
  const hook = model.ops.find((o) => o.operationId === 'createWebhook');
  const hx = S.requestExample(hook, spec).value;
  assert.ok(hx.secret && hx.secret.length >= 16, 'writeOnly fields belong in requests');
  assert.equal(hx.active, undefined, 'readOnly fields stay out of requests');
});

test('generated values honour formats and limits', () => {
  const s = { type: 'object', properties: {
    a: { type: 'string', format: 'uuid' },
    b: { type: 'integer', minimum: 10, maximum: 12 },
    c: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
    d: { type: 'string', maxLength: 3 },
    e: { type: 'array', minItems: 4, items: { type: 'boolean' } },
    f: { type: ['string', 'null'], format: 'date' },
    g: { type: 'integer', multipleOf: 5, minimum: 1, maximum: 9 },
    h: { type: 'object', additionalProperties: { type: 'integer' } },
    i: { oneOf: [{ type: 'string', const: 'first' }, { type: 'integer' }] }
  } };
  for (const seed of ['x', 'y', 'z', 'w']) {
    const v = S.sampleFromSchema(s, {}, { seed });
    assert.deepEqual(S.validateAgainst(v, s, {}, 'response'), [], seed + ' ' + JSON.stringify(v));
    assert.match(v.a, /^[0-9a-f-]{36}$/);
    assert.equal(v.e.length, 4);
    assert.equal(v.g, 5);
    assert.equal(v.i, 'first');
  }
});

test('OpenAPI 3.1 JSON with examples array and type lists', () => {
  const s = { openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: { '/n': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { tag: { type: ['string', 'null'], examples: ['blue'] } } } } } } } } } } };
  const m = S.buildModel(S.parseSpecText(JSON.stringify(s)).spec);
  assert.deepEqual(JSON.parse(S.handleRequest(m, { method: 'GET', path: '/n' }).body), { tag: 'blue' });
});

test('curl snippet', () => {
  const c = S.curlFor('https://site.test/mock', { method: 'POST', path: '/projects', query: '?a=1', headers: { 'content-type': 'application/json' }, body: "{\"name\":\"it's\"}" });
  assert.match(c, /^curl -i/);
  assert.match(c, /-X POST/);
  assert.match(c, /'https:\/\/site\.test\/mock\/projects\?a=1'/);
  assert.match(c, /it'\\''s/);
});
