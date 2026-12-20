/*
 * Specmock engine: parses an OpenAPI 3.x document, builds a route table,
 * validates incoming requests and generates mock responses.
 *
 * Plain script with no dependencies other than js-yaml (for YAML input).
 * It runs in three places: the page, the service worker and Node (tests).
 */
(function (root) {
  'use strict';

  var METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
  var CIRCULAR = { circular: true };
  var BASE_TIME = Date.UTC(2026, 0, 12, 9, 30, 0);

  /* ---------- small helpers ---------- */

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function deepEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  function hashString(str) {
    var h = 2166136261 >>> 0;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // mulberry32: small, fast, seedable. Same seed gives the same mock data.
  function makeRng(seed) {
    var a = typeof seed === 'number' ? seed >>> 0 : hashString(String(seed));
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function pick(rng, list) { return list[Math.floor(rng() * list.length)]; }
  function intBetween(rng, min, max) { return min + Math.floor(rng() * (max - min + 1)); }

  function alnum(rng, n) {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789', s = '';
    for (var i = 0; i < n; i++) s += chars[Math.floor(rng() * chars.length)];
    return s;
  }

  function hex(rng, n) {
    var s = '';
    for (var i = 0; i < n; i++) s += Math.floor(rng() * 16).toString(16);
    return s;
  }

  function capitalize(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

  /* ---------- parsing and checks ---------- */

  function parseSpecText(text) {
    if (typeof text !== 'string' || !text.trim()) {
      return { error: { message: 'The spec is empty. Paste an OpenAPI 3 document, upload a file or load the sample.' } };
    }
    var first = text.trim()[0];
    if (first === '{' || first === '[') {
      try {
        return { spec: JSON.parse(text), format: 'json' };
      } catch (e) {
        var line;
        var lm = /line (\d+)/.exec(e.message);
        var pm = /position (\d+)/.exec(e.message);
        if (lm) line = +lm[1];
        else if (pm) line = text.slice(0, +pm[1]).split('\n').length;
        return { error: { message: 'JSON parse error: ' + e.message, line: line } };
      }
    }
    var yaml = root.jsyaml;
    if (!yaml) return { error: { message: 'YAML support is not loaded.' } };
    try {
      // CORE_SCHEMA keeps unquoted dates as strings instead of Date objects.
      var spec = yaml.load(text, { schema: yaml.CORE_SCHEMA });
      return { spec: spec, format: 'yaml' };
    } catch (e) {
      return {
        error: {
          message: 'YAML parse error: ' + (e.reason || e.message),
          line: e.mark ? e.mark.line + 1 : undefined
        }
      };
    }
  }

  function resolvePointer(spec, ref) {
    if (typeof ref !== 'string' || ref[0] !== '#') return undefined;
    if (ref === '#') return spec;
    var parts = ref.slice(2).split('/');
    var cur = spec;
    for (var i = 0; i < parts.length; i++) {
      var key;
      try { key = decodeURIComponent(parts[i]); } catch (e) { key = parts[i]; }
      key = key.replace(/~1/g, '/').replace(/~0/g, '~');
      if (cur === null || typeof cur !== 'object' || !(key in cur)) return undefined;
      cur = cur[key];
    }
    return cur;
  }

  function refName(ref) {
    if (typeof ref !== 'string') return null;
    var parts = ref.split('/');
    return parts[parts.length - 1] || null;
  }

  // Follow $ref chains (not into nested properties).
  function deref(obj, spec) {
    var hops = 0;
    while (isObj(obj) && typeof obj.$ref === 'string' && hops < 32) {
      obj = resolvePointer(spec, obj.$ref);
      hops++;
    }
    return obj;
  }

  function checkSpec(spec) {
    var errors = [], warnings = [];
    if (!isObj(spec)) {
      errors.push('The document must be an object at the top level.');
      return { errors: errors, warnings: warnings };
    }
    if (spec.swagger) {
      errors.push('This is a Swagger 2.0 document. Specmock reads OpenAPI 3.0 and 3.1, so convert it first (for example with the swagger2openapi tool).');
    } else if (typeof spec.openapi !== 'string' || !/^3\./.test(spec.openapi)) {
      errors.push('The "openapi" field is missing or unsupported. Expected a version such as "3.0.3" or "3.1.0".');
    }
    if (!isObj(spec.info)) warnings.push('The "info" object is missing.');
    else if (!spec.info.title) warnings.push('"info.title" is missing.');
    if (!isObj(spec.paths)) errors.push('No "paths" found, so there is nothing to mock.');

    var seen = new WeakSet();
    var badRefs = {};
    (function walk(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (typeof node.$ref === 'string') {
        if (node.$ref[0] !== '#') badRefs['External $ref is not supported: ' + node.$ref] = 1;
        else if (resolvePointer(spec, node.$ref) === undefined) badRefs['Unresolved $ref: ' + node.$ref] = 1;
      }
      for (var k in node) if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k]);
    })(spec);
    Object.keys(badRefs).slice(0, 10).forEach(function (m) { warnings.push(m); });

    if (isObj(spec.paths)) {
      Object.keys(spec.paths).forEach(function (p) {
        if (p[0] !== '/') warnings.push('Path "' + p + '" should start with "/".');
        var item = deref(spec.paths[p], spec);
        if (!isObj(item)) return;
        METHODS.forEach(function (m) {
          if (isObj(item[m]) && !isObj(item[m].responses)) {
            warnings.push(m.toUpperCase() + ' ' + p + ' has no responses, so it will return an empty 200.');
          }
        });
      });
    }
    return { errors: errors, warnings: warnings };
  }

  /* ---------- operations and routing ---------- */

  function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function compilePath(path) {
    var keys = [];
    var literal = 0;
    var pattern = path.split('/').map(function (seg) {
      var out = '', last = 0, re = /\{([^}]+)\}/g, m;
      while ((m = re.exec(seg))) {
        var lit = seg.slice(last, m.index);
        literal += lit.length;
        out += escapeRegex(lit) + '([^/]+)';
        keys.push(m[1]);
        last = m.index + m[0].length;
      }
      var rest = seg.slice(last);
      literal += rest.length;
      return out + escapeRegex(rest);
    }).join('/');
    return { regex: new RegExp('^' + pattern + '/?$'), keys: keys, literal: literal };
  }

  function mergeParams(shared, own) {
    var map = {};
    shared.concat(own).forEach(function (p) {
      if (isObj(p) && p.name && p.in) map[p.in + ':' + p.name] = p;
    });
    return Object.keys(map).map(function (k) { return map[k]; });
  }

  function serverBasePaths(spec) {
    var out = [];
    (Array.isArray(spec.servers) ? spec.servers : []).forEach(function (s) {
      if (!isObj(s) || typeof s.url !== 'string') return;
      var url = s.url.replace(/\{([^}]+)\}/g, function (_, name) {
        var v = s.variables && s.variables[name];
        return v && v['default'] !== undefined ? String(v['default']) : 'x';
      });
      var pathname;
      try { pathname = new URL(url, 'http://specmock.local').pathname; } catch (e) { return; }
      pathname = pathname.replace(/\/+$/, '');
      if (pathname && out.indexOf(pathname) === -1) out.push(pathname);
    });
    return out;
  }

  function buildModel(spec) {
    var ops = [];
    var paths = isObj(spec.paths) ? spec.paths : {};
    Object.keys(paths).forEach(function (path) {
      var item = deref(paths[path], spec);
      if (!isObj(item)) return;
      var shared = (Array.isArray(item.parameters) ? item.parameters : []).map(function (p) { return deref(p, spec); });
      METHODS.forEach(function (m) {
        var op = item[m];
        if (!isObj(op)) return;
        var own = (Array.isArray(op.parameters) ? op.parameters : []).map(function (p) { return deref(p, spec); });
        var compiled = compilePath(path);
        ops.push({
          id: m.toUpperCase() + ' ' + path,
          method: m.toUpperCase(),
          path: path,
          op: op,
          summary: op.summary || '',
          description: op.description || item.description || '',
          operationId: op.operationId || '',
          tags: Array.isArray(op.tags) && op.tags.length ? op.tags : ['Endpoints'],
          parameters: mergeParams(shared, own),
          requestBody: op.requestBody ? deref(op.requestBody, spec) : null,
          responses: isObj(op.responses) ? op.responses : {},
          security: op.security !== undefined ? op.security : (spec.security || []),
          deprecated: !!op.deprecated,
          regex: compiled.regex,
          keys: compiled.keys,
          literal: compiled.literal
        });
      });
    });
    var routes = ops.slice().sort(function (a, b) { return b.literal - a.literal; });
    return { spec: spec, ops: ops, routes: routes, basePaths: serverBasePaths(spec) };
  }

  function matchIn(model, method, path) {
    var allowed = [];
    for (var i = 0; i < model.routes.length; i++) {
      var r = model.routes[i];
      var m = r.regex.exec(path);
      if (!m) continue;
      if (r.method === method) {
        var params = {};
        r.keys.forEach(function (k, idx) {
          try { params[k] = decodeURIComponent(m[idx + 1]); } catch (e) { params[k] = m[idx + 1]; }
        });
        return { entry: r, params: params };
      }
      if (allowed.indexOf(r.method) === -1) allowed.push(r.method);
    }
    return allowed.length ? { allowed: allowed } : null;
  }

  function matchRoute(model, method, path) {
    if (!path) path = '/';
    var candidates = [path];
    model.basePaths.forEach(function (base) {
      if (path === base || path.indexOf(base + '/') === 0) candidates.push(path.slice(base.length) || '/');
    });
    var fallback = null;
    for (var i = 0; i < candidates.length; i++) {
      var hit = matchIn(model, method, candidates[i]);
      if ((!hit || !hit.entry) && method === 'HEAD') hit = matchIn(model, 'GET', candidates[i]) || hit;
      if (hit && hit.entry) return hit;
      if (hit && !fallback) fallback = hit;
    }
    return fallback;
  }

  /* ---------- mock data generation ---------- */

  var FIRST = ['Aarav', 'Maya', 'Jordan', 'Priya', 'Lena', 'Omar', 'Sofia', 'Kenji', 'Ananya', 'Lucas', 'Zara', 'Diego'];
  var LAST = ['Rao', 'Chen', 'Lee', 'Iyer', 'Novak', 'Haddad', 'Garcia', 'Sato', 'Mehta', 'Silva', 'Khan', 'Brooks'];
  var WORDS = ['platform', 'launch', 'billing', 'onboarding', 'roadmap', 'audit', 'partner', 'workflow', 'insights',
    'migration', 'payments', 'directory', 'sync', 'portal', 'release', 'review', 'pipeline', 'catalog'];
  var SENTENCES = [
    'Tracks the work needed before the next release.',
    'Created automatically from the partner sync.',
    'Needs a quick review from the platform team.',
    'Scoped for the quarterly planning cycle.',
    'Covers the edge cases reported by early customers.',
    'Includes the follow-ups from the design review.'
  ];
  var COMPANIES = ['Northwind Labs', 'Acme Corp', 'Globex', 'Initech', 'Umbrella Health', 'Stark Logistics'];
  var CITIES = ['Hyderabad', 'Berlin', 'Austin', 'Singapore', 'Toronto', 'Lisbon'];
  var COUNTRIES = ['IN', 'DE', 'US', 'SG', 'CA', 'PT'];
  var PERSON_HINTS = /user|person|member|employee|author|owner|assignee|customer|contact|account|profile|people|reporter|manager/;

  function words(rng, n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push(pick(rng, WORDS));
    return out.join(' ');
  }

  function uuid(rng) {
    var h = hex(rng, 32).split('');
    h[12] = '4';
    h[16] = '89ab'[Math.floor(rng() * 4)];
    h = h.join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function isoAt(rng) {
    var secs = Math.floor(rng() * 86400 * 120);
    return new Date(BASE_TIME + secs * 1000).toISOString().replace('.000Z', 'Z');
  }

  function stringFromName(name, ctx) {
    var rng = ctx.rng;
    var n = (name || '').toLowerCase().replace(/[_\-\s]/g, '');
    var obj = (ctx.objName || '').toLowerCase();
    if (!n) return undefined;
    if (/email$/.test(n)) return (pick(rng, FIRST) + '.' + pick(rng, LAST)).toLowerCase() + '@example.com';
    if (n === 'id' || /id$/.test(n)) {
      var stem = n === 'id' ? obj : n.slice(0, -2);
      var prefix = (stem || 'obj').replace(/[^a-z]/g, '').slice(0, 4) || 'obj';
      return prefix + '_' + alnum(rng, 10);
    }
    if (/(created|updated|deleted|modified|completed|expires|published|due|started|ended|last)(at|on|time|date)?$/.test(n) && /at$|time$/.test(n)) return isoAt(rng);
    if (/date$|dueon$/.test(n)) return isoAt(rng).slice(0, 10);
    if (n === 'firstname' || n === 'givenname') return pick(rng, FIRST);
    if (n === 'lastname' || n === 'familyname' || n === 'surname') return pick(rng, LAST);
    if (n === 'fullname' || n === 'displayname' || (n === 'name' && PERSON_HINTS.test(obj))) return pick(rng, FIRST) + ' ' + pick(rng, LAST);
    if (/username|handle|login/.test(n)) return (pick(rng, FIRST) + '.' + pick(rng, LAST)).toLowerCase();
    if (/(company|organization|organisation|org)name$|^company$|^organization$/.test(n)) return pick(rng, COMPANIES);
    if (n === 'name' || n === 'title' || /name$/.test(n)) return capitalize(words(rng, 2));
    if (/description|summary|notes?$|comment|message|body|bio|details/.test(n)) return pick(rng, SENTENCES);
    if (n === 'city') return pick(rng, CITIES);
    if (n === 'country' || n === 'countrycode') return pick(rng, COUNTRIES);
    if (n === 'currency') return pick(rng, ['USD', 'EUR', 'INR', 'SGD']);
    if (n === 'locale' || n === 'language') return pick(rng, ['en-US', 'en-IN', 'de-DE']);
    if (/timezone|tz$/.test(n)) return pick(rng, ['Asia/Kolkata', 'Europe/Berlin', 'America/Chicago']);
    if (/phone|mobile/.test(n)) return '+1-555-01' + intBetween(rng, 10, 99);
    if (/url$|uri$|website|link|href|avatar|image|logo|callback|endpoint/.test(n)) return 'https://example.com/' + words(rng, 1) + '/' + alnum(rng, 6);
    if (/colou?r/.test(n)) return '#' + hex(rng, 6);
    if (n === 'slug') return words(rng, 2).replace(/ /g, '-');
    if (n === 'status' || n === 'state') return pick(rng, ['active', 'pending', 'completed']);
    if (/token|secret|apikey|key$/.test(n)) return 'sk_test_' + alnum(rng, 16);
    if (/cursor/.test(n)) return alnum(rng, 16);
    if (/version/.test(n)) return intBetween(rng, 1, 4) + '.' + intBetween(rng, 0, 9) + '.' + intBetween(rng, 0, 9);
    if (/address|street/.test(n)) return intBetween(rng, 10, 999) + ' Market Street';
    if (/zip|postal/.test(n)) return String(intBetween(rng, 10000, 99999));
    if (/ip$|ipaddress/.test(n)) return '10.' + intBetween(rng, 0, 255) + '.' + intBetween(rng, 0, 255) + '.' + intBetween(rng, 1, 254);
    return undefined;
  }

  function genString(s, ctx, name) {
    var rng = ctx.rng;
    var f = String(s.format || '').toLowerCase();
    var v;
    switch (f) {
      case 'date-time': v = isoAt(rng); break;
      case 'date': v = isoAt(rng).slice(0, 10); break;
      case 'time': v = isoAt(rng).slice(11, 19); break;
      case 'email': case 'idn-email': v = (pick(rng, FIRST) + '.' + pick(rng, LAST)).toLowerCase() + '@example.com'; break;
      case 'uuid': v = uuid(rng); break;
      case 'uri': case 'url': case 'iri': case 'uri-reference': v = 'https://example.com/' + words(rng, 1) + '/' + alnum(rng, 6); break;
      case 'hostname': case 'idn-hostname': v = 'api.example.com'; break;
      case 'ipv4': v = '10.' + intBetween(rng, 0, 255) + '.' + intBetween(rng, 0, 255) + '.' + intBetween(rng, 1, 254); break;
      case 'ipv6': v = '2001:db8::' + hex(rng, 4); break;
      case 'byte': v = 'U3BlY21vY2sgc2FtcGxl'; break;
      case 'binary': v = '<binary>'; break;
      case 'password': v = 'Sup3r-s3cret!'; break;
      case 'duration': v = 'PT' + intBetween(rng, 1, 59) + 'M'; break;
      default:
        v = stringFromName(name, ctx);
        if (v === undefined) v = capitalize(words(rng, 2));
    }
    if (typeof s.minLength === 'number' && v.length < s.minLength) v = v + 'x'.repeat(s.minLength - v.length);
    if (typeof s.maxLength === 'number' && v.length > s.maxLength) v = v.slice(0, s.maxLength);
    return v;
  }

  function genNumber(s, ctx, name, integer) {
    var rng = ctx.rng;
    var step = integer ? 1 : 0.01;
    var min = typeof s.minimum === 'number' ? s.minimum : undefined;
    var max = typeof s.maximum === 'number' ? s.maximum : undefined;
    if (typeof s.exclusiveMinimum === 'number') min = s.exclusiveMinimum + step;
    else if (s.exclusiveMinimum === true && min !== undefined) min += step;
    if (typeof s.exclusiveMaximum === 'number') max = s.exclusiveMaximum - step;
    else if (s.exclusiveMaximum === true && max !== undefined) max -= step;

    if (min === undefined && max === undefined) {
      var n = (name || '').toLowerCase();
      var range = [1, 1000];
      if (/price|amount|cost|total|balance|fee/.test(n)) range = [5, 500];
      else if (/age$/.test(n)) range = [18, 70];
      else if (/count|quantity|qty|size|number/.test(n)) range = [0, 50];
      else if (n === 'page') range = [1, 1];
      else if (/limit|perpage|pagesize/.test(n)) range = [20, 20];
      else if (/percent|progress|rate/.test(n)) range = [0, 100];
      else if (/^lat/.test(n)) range = [-90, 90];
      else if (/^(lng|lon)/.test(n)) range = [-180, 180];
      else if (/year/.test(n)) range = [2020, 2026];
      else if (/rating|score|priority/.test(n)) range = [1, 5];
      min = range[0]; max = range[1];
    } else if (min === undefined) {
      min = max > 0 ? 0 : max - 100;
    } else if (max === undefined) {
      max = min + 100;
    }
    if (max < min) max = min;

    var v;
    if (integer) {
      var lo = Math.ceil(min), hi = Math.floor(max);
      if (hi < lo) hi = lo;
      v = intBetween(rng, lo, hi);
    } else {
      v = Math.round((min + rng() * (max - min)) * 100) / 100;
    }
    if (typeof s.multipleOf === 'number' && s.multipleOf > 0) {
      v = Math.round(v / s.multipleOf) * s.multipleOf;
      if (v < min) v += s.multipleOf;
      if (v > max) v -= s.multipleOf;
      v = Number(v.toFixed(10));
    }
    return v;
  }

  // Combine allOf parts into one schema. Refs inside properties stay lazy.
  function mergeAllOf(schema, spec, guard) {
    guard = guard || 0;
    var out = {};
    Object.keys(schema).forEach(function (k) { if (k !== 'allOf') out[k] = schema[k]; });
    (schema.allOf || []).forEach(function (partIn) {
      var part = deref(partIn, spec);
      if (!isObj(part)) return;
      if (part.allOf && guard < 10) part = mergeAllOf(part, spec, guard + 1);
      Object.keys(part).forEach(function (k) {
        if (k === 'properties') out.properties = Object.assign({}, out.properties || {}, part.properties);
        else if (k === 'required') out.required = (out.required || []).concat(part.required || []);
        else if (out[k] === undefined) out[k] = part[k];
      });
    });
    return out;
  }

  function schemaType(s) {
    var t = s.type;
    if (Array.isArray(t)) t = t.filter(function (x) { return x !== 'null'; })[0] || (t.length ? 'null' : undefined);
    if (!t) {
      if (s.properties || s.additionalProperties) t = 'object';
      else if (s.items) t = 'array';
    }
    return t;
  }

  function singular(name) {
    if (!name) return name;
    if (/ies$/.test(name)) return name.slice(0, -3) + 'y';
    if (/s$/.test(name) && !/ss$/.test(name)) return name.slice(0, -1);
    return name;
  }

  function generate(schemaIn, ctx, name, depth) {
    depth = depth || 0;
    if (depth > 12) return CIRCULAR;
    if (schemaIn === undefined || schemaIn === null || schemaIn === true) {
      var guess = stringFromName(name, ctx);
      return guess !== undefined ? guess : capitalize(words(ctx.rng, 2));
    }
    if (schemaIn === false || !isObj(schemaIn)) return undefined;

    var schema = schemaIn;
    var pushed = null;
    if (typeof schema.$ref === 'string') {
      if (ctx.stack.indexOf(schema.$ref) !== -1) return CIRCULAR;
      pushed = schema.$ref;
      var target = deref(schema, ctx.spec);
      if (!isObj(target)) return null;
      ctx.stack.push(pushed);
      var savedObj = ctx.objName;
      ctx.objName = refName(pushed);
      try {
        return generate(target, ctx, name, depth + 1);
      } finally {
        ctx.stack.pop();
        ctx.objName = savedObj;
      }
    }

    if ('const' in schema) return clone(schema['const']);
    if (!ctx.ignoreExamples) {
      if (schema.example !== undefined) return clone(schema.example);
      if (Array.isArray(schema.examples) && schema.examples.length) return clone(schema.examples[0]);
    }
    if (Array.isArray(schema.allOf)) return generate(mergeAllOf(schema, ctx.spec), ctx, name, depth + 1);
    var alts = schema.oneOf || schema.anyOf;
    if (Array.isArray(alts) && alts.length) {
      var rest = {};
      Object.keys(schema).forEach(function (k) { if (k !== 'oneOf' && k !== 'anyOf') rest[k] = schema[k]; });
      var choice = generate(alts[0], ctx, name, depth + 1);
      if (rest.properties && isObj(choice)) {
        var extra = generate(rest, ctx, name, depth + 1);
        if (isObj(extra)) return Object.assign(extra, choice);
      }
      return choice;
    }
    if (Array.isArray(schema['enum']) && schema['enum'].length) return clone(pick(ctx.rng, schema['enum']));
    if (schema['default'] !== undefined) return clone(schema['default']);

    var type = schemaType(schema);
    switch (type) {
      case 'null': return null;
      case 'boolean': return ctx.rng() > 0.35;
      case 'integer': return genNumber(schema, ctx, name, true);
      case 'number': return genNumber(schema, ctx, name, false);
      case 'array': return genArray(schema, ctx, name, depth);
      case 'object': return genObject(schema, ctx, depth);
      default: return genString(schema, ctx, name);
    }
  }

  function genArray(schema, ctx, name, depth) {
    var count = typeof schema.minItems === 'number' ? Math.max(schema.minItems, 1) : 2;
    if (schema.minItems === 0 && typeof schema.maxItems === 'number' && schema.maxItems === 0) count = 0;
    if (typeof schema.maxItems === 'number') count = Math.min(count, schema.maxItems);
    count = Math.min(count, 20);
    var out = [];
    var seen = {};
    for (var i = 0; i < count; i++) {
      var v = generate(schema.items, ctx, singular(name), depth + 1);
      if (v === CIRCULAR) return [];
      if (v === undefined) continue;
      if (schema.uniqueItems) {
        var key = JSON.stringify(v);
        if (seen[key]) continue;
        seen[key] = 1;
      }
      out.push(v);
    }
    return out;
  }

  function genObject(schema, ctx, depth) {
    var out = {};
    var props = isObj(schema.properties) ? schema.properties : {};
    var required = Array.isArray(schema.required) ? schema.required : [];
    Object.keys(props).forEach(function (key) {
      var ps = props[key];
      var resolved = deref(ps, ctx.spec);
      var ro = (isObj(ps) && ps.readOnly) || (isObj(resolved) && resolved.readOnly);
      var wo = (isObj(ps) && ps.writeOnly) || (isObj(resolved) && resolved.writeOnly);
      if (ctx.mode === 'response' && wo) return;
      if (ctx.mode === 'request' && ro) return;
      var v = generate(ps, ctx, key, depth + 1);
      if (v === CIRCULAR) {
        if (required.indexOf(key) !== -1) out[key] = null;
        return;
      }
      if (v !== undefined) out[key] = v;
    });
    if (!Object.keys(props).length && schema.additionalProperties) {
      var ap = schema.additionalProperties === true ? { type: 'string' } : schema.additionalProperties;
      ['key1', 'key2'].forEach(function (k) {
        var v = generate(ap, ctx, k, depth + 1);
        if (v !== CIRCULAR && v !== undefined) out[k] = v;
      });
    }
    return out;
  }

  function sampleFromSchema(schema, spec, opts) {
    opts = opts || {};
    var ctx = {
      spec: spec,
      rng: makeRng(opts.seed !== undefined ? opts.seed : 'specmock'),
      mode: opts.mode || 'response',
      stack: [],
      objName: opts.objName || '',
      ignoreExamples: !!opts.ignoreExamples
    };
    var v = generate(schema, ctx, opts.name || '', 0);
    return v === CIRCULAR || v === undefined ? null : v;
  }

  /* ---------- responses ---------- */

  function pickContent(content) {
    if (!isObj(content)) return null;
    var types = Object.keys(content);
    if (!types.length) return null;
    var type = types.indexOf('application/json') !== -1 ? 'application/json'
      : types.filter(function (t) { return /json/i.test(t); })[0] || types[0];
    return { type: type, media: content[type] || {} };
  }

  function exampleNames(media, spec) {
    if (!isObj(media) || !isObj(media.examples)) return [];
    return Object.keys(media.examples).filter(function (k) {
      var ex = deref(media.examples[k], spec);
      return isObj(ex) && 'value' in ex;
    });
  }

  function mediaValue(media, spec, opts) {
    opts = opts || {};
    if (!isObj(media)) return { value: undefined, source: 'empty' };
    if (!opts.dynamic) {
      var names = exampleNames(media, spec);
      if (opts.exampleName && names.indexOf(opts.exampleName) !== -1) {
        return { value: clone(deref(media.examples[opts.exampleName], spec).value), source: 'example: ' + opts.exampleName };
      }
      if (media.example !== undefined) return { value: clone(media.example), source: 'example' };
      if (names.length) return { value: clone(deref(media.examples[names[0]], spec).value), source: 'example: ' + names[0] };
    }
    if (media.schema !== undefined) {
      return {
        value: sampleFromSchema(media.schema, spec, {
          seed: opts.seed, mode: opts.mode || 'response', ignoreExamples: !!opts.dynamic
        }),
        source: 'generated from schema'
      };
    }
    return { value: undefined, source: 'empty' };
  }

  function statusNumber(code, fallback) {
    if (/^\d{3}$/.test(code)) return +code;
    if (/^[1-5]XX$/i.test(code)) return +(code[0] + '00');
    return fallback;
  }

  function defaultCode(responses) {
    var codes = Object.keys(responses || {});
    return codes.filter(function (c) { return /^2\d\d$/.test(c); }).sort()[0]
      || codes.filter(function (c) { return /^2XX$/i.test(c); })[0]
      || (codes.indexOf('default') !== -1 ? 'default' : codes.sort()[0])
      || null;
  }

  function stringifyBody(value, contentType) {
    if (value === undefined) return '';
    if (typeof value === 'string' && !/json/i.test(contentType || '')) return value;
    return JSON.stringify(value, null, 2);
  }

  function buildMockResponse(entry, spec, opts) {
    opts = opts || {};
    var responses = entry.responses || {};
    var code = opts.code !== undefined && opts.code !== null && opts.code !== '' ? String(opts.code) : null;
    var key;
    if (code) {
      key = responses[code] ? code : responses[code[0] + 'XX'] ? code[0] + 'XX' : responses[code[0] + 'xx'] ? code[0] + 'xx' : null;
      if (!key && code === 'default' && responses['default']) key = 'default';
      if (!key) return { error: 'The spec declares no ' + code + ' response for ' + entry.id + '.' };
    } else {
      key = defaultCode(responses);
    }
    var status = code && /^\d{3}$/.test(code) ? +code : statusNumber(key || '200', key === 'default' ? 200 : 200);
    var resp = key ? deref(responses[key], spec) : null;
    var headers = {};
    if (isObj(resp) && isObj(resp.headers)) {
      Object.keys(resp.headers).forEach(function (h) {
        var hd = deref(resp.headers[h], spec);
        if (!isObj(hd) || /^content-type$/i.test(h)) return;
        var v = hd.example !== undefined ? hd.example
          : hd.schema ? sampleFromSchema(hd.schema, spec, { seed: (opts.seed || '') + h, name: h }) : '';
        headers[h.toLowerCase()] = typeof v === 'string' ? v : JSON.stringify(v);
      });
    }
    var picked = isObj(resp) ? pickContent(resp.content) : null;
    if (!picked || status === 204 || status === 304) {
      return { status: status, key: key, headers: headers, contentType: '', body: '', value: undefined, source: picked ? 'no body for this status' : 'no content declared', description: isObj(resp) ? resp.description || '' : '' };
    }
    var mv = mediaValue(picked.media, spec, {
      exampleName: opts.exampleName,
      dynamic: opts.dynamic,
      seed: (opts.seed !== undefined ? opts.seed : '') + '|' + entry.id + '|' + key
    });
    return {
      status: status,
      key: key,
      headers: headers,
      contentType: picked.type,
      value: mv.value,
      body: stringifyBody(mv.value, picked.type),
      source: mv.source,
      description: resp.description || ''
    };
  }

  /* ---------- request validation ---------- */

  function typeMatches(t, v) {
    switch (t) {
      case 'integer': return typeof v === 'number' && Number.isInteger(v);
      case 'number': return typeof v === 'number' && isFinite(v);
      case 'string': return typeof v === 'string';
      case 'boolean': return typeof v === 'boolean';
      case 'array': return Array.isArray(v);
      case 'object': return isObj(v);
      case 'null': return v === null;
      default: return true;
    }
  }

  function describe(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
    return typeof v;
  }

  var FORMAT_CHECKS = {
    'email': /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    'uuid': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'date': /^\d{4}-\d{2}-\d{2}$/,
    'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i,
    'uri': /^[a-z][a-z0-9+.-]*:\S+$/i
  };

  function validateValue(v, schemaIn, ctx, path, errors) {
    if (errors.length >= 25 || ctx.depth > 40) return;
    var s = schemaIn;
    if (isObj(s) && typeof s.$ref === 'string') s = deref(s, ctx.spec);
    if (!isObj(s)) return;
    ctx.depth++;
    try {
      if (Array.isArray(s.allOf)) s.allOf.forEach(function (part) { validateValue(v, part, ctx, path, errors); });
      var alts = s.oneOf || s.anyOf;
      if (Array.isArray(alts) && alts.length) {
        var anyOk = alts.some(function (alt) {
          var tmp = [];
          validateValue(v, alt, ctx, path, tmp);
          return tmp.length === 0;
        });
        if (!anyOk) errors.push({ path: path || '(body)', message: 'does not match any of the allowed shapes' });
      }
      var types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
      if (v === null) {
        if (s.nullable || types.indexOf('null') !== -1 || !types.length) return;
        errors.push({ path: path || '(body)', message: 'must not be null' });
        return;
      }
      if (Array.isArray(s['enum']) && !s['enum'].some(function (e) { return deepEqual(e, v); })) {
        errors.push({ path: path || '(body)', message: 'must be one of: ' + s['enum'].map(function (e) { return JSON.stringify(e); }).join(', ') });
      }
      if ('const' in s && !deepEqual(s['const'], v)) {
        errors.push({ path: path || '(body)', message: 'must equal ' + JSON.stringify(s['const']) });
      }
      if (!types.length) {
        if (s.properties) types = ['object'];
        else if (s.items) types = ['array'];
      }
      if (types.length && !types.some(function (t) { return typeMatches(t, v); })) {
        errors.push({ path: path || '(body)', message: 'must be ' + types.join(' or ') + ', got ' + describe(v) });
        return;
      }
      if (typeof v === 'string') {
        if (typeof s.minLength === 'number' && v.length < s.minLength) errors.push({ path: path, message: 'must be at least ' + s.minLength + ' characters' });
        if (typeof s.maxLength === 'number' && v.length > s.maxLength) errors.push({ path: path, message: 'must be at most ' + s.maxLength + ' characters' });
        if (s.pattern) {
          try { if (!new RegExp(s.pattern, 'u').test(v)) errors.push({ path: path, message: 'must match pattern ' + s.pattern }); } catch (e) { /* bad pattern in spec */ }
        }
        var fc = FORMAT_CHECKS[String(s.format || '').toLowerCase()];
        if (fc && !fc.test(v)) errors.push({ path: path, message: 'must be a valid ' + s.format });
      }
      if (typeof v === 'number') {
        if (typeof s.minimum === 'number' && (s.exclusiveMinimum === true ? v <= s.minimum : v < s.minimum)) errors.push({ path: path, message: 'must be ' + (s.exclusiveMinimum === true ? 'greater than ' : 'at least ') + s.minimum });
        if (typeof s.maximum === 'number' && (s.exclusiveMaximum === true ? v >= s.maximum : v > s.maximum)) errors.push({ path: path, message: 'must be ' + (s.exclusiveMaximum === true ? 'less than ' : 'at most ') + s.maximum });
        if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) errors.push({ path: path, message: 'must be greater than ' + s.exclusiveMinimum });
        if (typeof s.exclusiveMaximum === 'number' && v >= s.exclusiveMaximum) errors.push({ path: path, message: 'must be less than ' + s.exclusiveMaximum });
        if (typeof s.multipleOf === 'number' && s.multipleOf > 0 && Math.abs(v / s.multipleOf - Math.round(v / s.multipleOf)) > 1e-9) errors.push({ path: path, message: 'must be a multiple of ' + s.multipleOf });
      }
      if (Array.isArray(v)) {
        if (typeof s.minItems === 'number' && v.length < s.minItems) errors.push({ path: path, message: 'must have at least ' + s.minItems + ' items' });
        if (typeof s.maxItems === 'number' && v.length > s.maxItems) errors.push({ path: path, message: 'must have at most ' + s.maxItems + ' items' });
        if (s.uniqueItems) {
          var keys = v.map(function (x) { return JSON.stringify(x); });
          if (keys.some(function (k, i) { return keys.indexOf(k) !== i; })) errors.push({ path: path, message: 'must not contain duplicates' });
        }
        if (s.items) v.forEach(function (item, i) { validateValue(item, s.items, ctx, path + '[' + i + ']', errors); });
      }
      if (isObj(v)) {
        var props = isObj(s.properties) ? s.properties : {};
        (Array.isArray(s.required) ? s.required : []).forEach(function (key) {
          var ps = deref(props[key], ctx.spec);
          if (ctx.mode === 'request' && isObj(ps) && ps.readOnly) return;
          if (ctx.mode === 'response' && isObj(ps) && ps.writeOnly) return;
          if (!(key in v)) errors.push({ path: path ? path + '.' + key : key, message: 'is required' });
        });
        Object.keys(v).forEach(function (key) {
          var childPath = path ? path + '.' + key : key;
          if (key in props) validateValue(v[key], props[key], ctx, childPath, errors);
          else if (s.additionalProperties === false) errors.push({ path: childPath, message: 'is not allowed here' });
          else if (isObj(s.additionalProperties)) validateValue(v[key], s.additionalProperties, ctx, childPath, errors);
        });
      }
    } finally {
      ctx.depth--;
    }
  }

  function validateAgainst(value, schema, spec, mode) {
    var errors = [];
    validateValue(value, schema, { spec: spec, depth: 0, mode: mode || 'request' }, '', errors);
    return errors;
  }

  function coerceParam(raw, schema, spec) {
    var s = deref(schema, spec) || {};
    var t = schemaType(s);
    function one(x) {
      if (t === 'integer' && /^-?\d+$/.test(x)) return parseInt(x, 10);
      if (t === 'number' && x !== '' && !isNaN(Number(x))) return Number(x);
      if (t === 'boolean' && (x === 'true' || x === 'false')) return x === 'true';
      return x;
    }
    if (t === 'array') {
      var list = Array.isArray(raw) ? raw : String(raw).split(',');
      var items = deref(s.items, spec) || {};
      var it = schemaType(items);
      return list.map(function (x) {
        if (it === 'integer' && /^-?\d+$/.test(x)) return parseInt(x, 10);
        if (it === 'number' && x !== '' && !isNaN(Number(x))) return Number(x);
        if (it === 'boolean' && (x === 'true' || x === 'false')) return x === 'true';
        return x;
      });
    }
    return one(Array.isArray(raw) ? raw[0] : raw);
  }

  function schemeSatisfied(scheme, req) {
    if (!isObj(scheme)) return true;
    var auth = req.headers['authorization'] || '';
    switch (scheme.type) {
      case 'http':
        if (String(scheme.scheme).toLowerCase() === 'bearer') return /^bearer\s+\S+/i.test(auth);
        if (String(scheme.scheme).toLowerCase() === 'basic') return /^basic\s+\S+/i.test(auth);
        return !!auth;
      case 'apiKey':
        var name = String(scheme.name || '');
        if (scheme['in'] === 'header') return !!req.headers[name.toLowerCase()];
        if (scheme['in'] === 'query') return req.query.has(name);
        if (scheme['in'] === 'cookie') return new RegExp('(^|;\\s*)' + escapeRegex(name) + '=').test(req.headers['cookie'] || '');
        return true;
      case 'oauth2':
      case 'openIdConnect':
        return /^bearer\s+\S+/i.test(auth);
      default:
        return true;
    }
  }

  function authHints(entry, spec) {
    var reqs = Array.isArray(entry.security) ? entry.security : [];
    if (!reqs.length || reqs.some(function (r) { return isObj(r) && !Object.keys(r).length; })) return [];
    var schemes = (spec.components && spec.components.securitySchemes) || {};
    var out = [];
    Object.keys(reqs[0] || {}).forEach(function (name) {
      var s = deref(schemes[name], spec);
      if (!isObj(s)) return;
      var hint = { name: name, type: s.type, description: s.description || '' };
      if (s.type === 'http' && String(s.scheme).toLowerCase() === 'basic') {
        hint.location = 'header'; hint.key = 'Authorization'; hint.prefix = 'Basic '; hint.sample = 'dGVzdDp0ZXN0';
      } else if (s.type === 'http' || s.type === 'oauth2' || s.type === 'openIdConnect') {
        hint.location = 'header'; hint.key = 'Authorization'; hint.prefix = 'Bearer '; hint.sample = 'test-token';
      } else if (s.type === 'apiKey') {
        hint.location = s['in']; hint.key = s.name; hint.prefix = ''; hint.sample = 'test-key';
      } else return;
      out.push(hint);
    });
    return out;
  }

  function parseBody(req, entry) {
    var text = req.body || '';
    if (!text.trim()) return { empty: true };
    var ct = String(req.headers['content-type'] || '').toLowerCase();
    var declared = entry.requestBody && isObj(entry.requestBody.content) ? Object.keys(entry.requestBody.content) : [];
    var wantsJson = /json/.test(ct) || (!ct && declared.some(function (t) { return /json/i.test(t); }));
    if (wantsJson) {
      try { return { value: JSON.parse(text), type: 'json' }; } catch (e) { return { error: 'The body is not valid JSON: ' + e.message }; }
    }
    if (/x-www-form-urlencoded/.test(ct)) {
      var obj = {};
      new URLSearchParams(text).forEach(function (v, k) { obj[k] = v; });
      return { value: obj, type: 'form' };
    }
    return { value: text, type: 'text' };
  }

  function validateRequest(entry, spec, req, pathParams) {
    var result = { auth: null, params: [], body: [] };
    var reqs = Array.isArray(entry.security) ? entry.security : [];
    if (reqs.length) {
      var schemes = (spec.components && spec.components.securitySchemes) || {};
      var ok = reqs.some(function (r) {
        if (!isObj(r)) return true;
        return Object.keys(r).every(function (name) { return schemeSatisfied(deref(schemes[name], spec), req); });
      });
      if (!ok) {
        var hints = authHints(entry, spec);
        result.auth = hints.length
          ? 'This endpoint needs credentials: ' + hints.map(function (h) {
            return h.location === 'header' ? 'send the ' + h.key + ' header' + (h.prefix ? ' ("' + h.prefix.trim() + ' ...")' : '')
              : 'send the ' + h.key + ' ' + h.location + ' parameter';
          }).join(' and ') + '. Any value works in the mock.'
          : 'This endpoint needs credentials. Any value works in the mock.';
      }
    }

    entry.parameters.forEach(function (p) {
      var raw;
      if (p['in'] === 'path') raw = pathParams[p.name];
      else if (p['in'] === 'query') { var all = req.query.getAll(p.name); raw = all.length > 1 ? all : all[0]; }
      else if (p['in'] === 'header') raw = req.headers[String(p.name).toLowerCase()];
      else if (p['in'] === 'cookie') {
        var m = new RegExp('(?:^|;\\s*)' + escapeRegex(p.name) + '=([^;]*)').exec(req.headers['cookie'] || '');
        raw = m ? decodeURIComponent(m[1]) : undefined;
      }
      var label = p['in'] + ' parameter "' + p.name + '"';
      if (raw === undefined || raw === '') {
        if (p.required || p['in'] === 'path') result.params.push({ path: label, message: 'is required' });
        return;
      }
      var schema = p.schema || (isObj(p.content) ? (pickContent(p.content) || {}).media.schema : null);
      if (!schema) return;
      var value = coerceParam(raw, schema, spec);
      validateAgainst(value, schema, spec, 'request').forEach(function (e) {
        result.params.push({ path: label + (e.path && e.path !== '(body)' ? ' ' + e.path : ''), message: e.message });
      });
    });

    var rb = entry.requestBody;
    if (isObj(rb)) {
      var parsed = parseBody(req, entry);
      if (parsed.empty) {
        if (rb.required) result.body.push({ path: '(body)', message: 'a request body is required' });
      } else if (parsed.error) {
        result.body.push({ path: '(body)', message: parsed.error, malformed: true });
      } else {
        var ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        var content = isObj(rb.content) ? rb.content : {};
        var media = content[ct] || (pickContent(content) || {}).media;
        if (ct && Object.keys(content).length && !content[ct] && !Object.keys(content).some(function (k) { return k === '*/*' || (k.slice(-2) === '/*' && ct.indexOf(k.slice(0, -1)) === 0); })) {
          result.body.push({ path: '(body)', message: 'content type ' + ct + ' is not accepted; use ' + Object.keys(content).join(' or '), unsupported: true });
        } else if (isObj(media) && media.schema) {
          validateAgainst(parsed.value, media.schema, spec, 'request').forEach(function (e) { result.body.push(e); });
        }
      }
    }
    return result;
  }

  /* ---------- request handling ---------- */

  function parsePrefer(value) {
    var out = {};
    String(value || '').split(/[,;]/).forEach(function (part) {
      var kv = part.trim().split('=');
      if (!kv[0]) return;
      var k = kv[0].trim().toLowerCase();
      var v = (kv.slice(1).join('=') || '').trim().replace(/^"|"$/g, '');
      if (k === 'code' && v) out.code = v;
      if (k === 'example' && v) out.example = v;
      if (k === 'dynamic') out.dynamic = v !== 'false';
    });
    return out;
  }

  var STATUS_TEXT = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
    400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict',
    415: 'Unsupported Media Type', 422: 'Unprocessable Content', 429: 'Too Many Requests', 500: 'Internal Server Error',
    501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable'
  };

  var BASE_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-expose-headers': '*'
  };

  function problem(status, title, detail, extra) {
    var body = { type: 'about:blank', title: title, status: status, detail: detail };
    if (extra) Object.keys(extra).forEach(function (k) { body[k] = extra[k]; });
    return body;
  }

  function finish(status, headers, body, meta) {
    var h = Object.assign({}, BASE_HEADERS, headers || {});
    return { status: status, statusText: STATUS_TEXT[status] || '', headers: h, body: body, meta: meta || {} };
  }

  function problemResponse(status, title, detail, extra, meta, headers) {
    return finish(status, Object.assign({ 'content-type': 'application/problem+json' }, headers || {}),
      JSON.stringify(problem(status, title, detail, extra), null, 2), Object.assign({ source: 'specmock' }, meta || {}));
  }

  function normaliseHeaders(h) {
    var out = {};
    if (!h) return out;
    if (typeof h.forEach === 'function' && !Array.isArray(h) && Object.getPrototypeOf(h) !== Object.prototype) {
      h.forEach(function (v, k) { out[String(k).toLowerCase()] = v; });
      return out;
    }
    Object.keys(h).forEach(function (k) { out[k.toLowerCase()] = h[k]; });
    return out;
  }

  /*
   * req: { method, path, query (string like "?a=1" or URLSearchParams), headers (object or Headers), body (string) }
   * opts: { seed }
   */
  function handleRequest(model, reqIn, opts) {
    opts = opts || {};
    var method = String(reqIn.method || 'GET').toUpperCase();
    var path = reqIn.path || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');
    var req = {
      method: method,
      path: path,
      query: reqIn.query instanceof URLSearchParams ? reqIn.query : new URLSearchParams(reqIn.query || ''),
      headers: normaliseHeaders(reqIn.headers),
      body: reqIn.body || ''
    };
    var prefer = parsePrefer(req.headers['prefer']);

    var match = matchRoute(model, method, path);
    if (method === 'OPTIONS' && (!match || !match.entry)) {
      var allowed = match && match.allowed ? match.allowed : [];
      return finish(204, { 'access-control-allow-methods': allowed.concat(['OPTIONS']).join(', '), allow: allowed.concat(['OPTIONS']).join(', ') }, '', { source: 'specmock' });
    }
    if (!match) {
      return problemResponse(404, 'Not Found', 'No path in the spec matches ' + method + ' ' + path + '.', {
        hint: 'Check the path against the docs. Paths are relative to the mock base URL.'
      });
    }
    if (match.allowed) {
      return problemResponse(405, 'Method Not Allowed', path + ' exists in the spec, but not for ' + method + '.', { allowed: match.allowed }, null, { allow: match.allowed.join(', ') });
    }

    var entry = match.entry;
    var meta = { operation: entry.id, operationId: entry.operationId, pathParams: match.params };

    if (!prefer.code) {
      var v = validateRequest(entry, model.spec, req, match.params);
      meta.validation = v;
      if (v.auth) {
        var wa = authHints(entry, model.spec)[0];
        var challenge = wa && wa.prefix ? wa.prefix.trim() : 'Bearer';
        return problemResponse(401, 'Unauthorized', v.auth, null, meta, { 'www-authenticate': challenge + ' realm="specmock"' });
      }
      if (v.params.length) {
        return problemResponse(400, 'Bad Request', 'Some parameters are missing or invalid.', { errors: v.params }, meta);
      }
      if (v.body.length) {
        if (v.body.some(function (e) { return e.unsupported; })) {
          return problemResponse(415, 'Unsupported Media Type', v.body[0].message + '.', null, meta);
        }
        var malformed = v.body.some(function (e) { return e.malformed || e.path === '(body)'; });
        var status = !malformed && entry.responses['422'] && !entry.responses['400'] ? 422 : 400;
        return problemResponse(status, status === 422 ? 'Unprocessable Content' : 'Bad Request',
          malformed ? v.body[0].message + '.' : 'The request body does not match the schema.', { errors: v.body }, meta);
      }
    }

    var built = buildMockResponse(entry, model.spec, {
      code: prefer.code,
      exampleName: prefer.example,
      dynamic: prefer.dynamic,
      seed: opts.seed
    });
    if (built.error) {
      return problemResponse(400, 'Bad Request', built.error + ' Remove the Prefer header or pick a declared status.', null, meta);
    }
    var headers = Object.assign({}, built.headers);
    if (built.contentType) headers['content-type'] = built.contentType + (/json/i.test(built.contentType) ? '; charset=utf-8' : '');
    headers['x-specmock-operation'] = entry.operationId || entry.id;
    headers['x-specmock-source'] = built.source;
    meta.source = built.source;
    meta.responseKey = built.key;
    return finish(built.status, headers, method === 'HEAD' ? '' : built.body, meta);
  }

  /* ---------- helpers for the UI ---------- */

  function requestExample(entry, spec, opts) {
    var rb = entry.requestBody;
    if (!isObj(rb)) return null;
    var picked = pickContent(rb.content);
    if (!picked) return null;
    var mv = mediaValue(picked.media, spec, { mode: 'request', seed: (opts && opts.seed) || 'request|' + entry.id });
    return { contentType: picked.type, value: mv.value, text: stringifyBody(mv.value, picked.type), required: !!rb.required };
  }

  function paramExample(p, spec, seed) {
    if (p.example !== undefined) return String(p.example);
    if (isObj(p.examples)) {
      var k = Object.keys(p.examples)[0];
      var ex = k && deref(p.examples[k], spec);
      if (isObj(ex) && ex.value !== undefined) return String(ex.value);
    }
    var s = p.schema ? deref(p.schema, spec) : null;
    if (!s) return '';
    if (s.example !== undefined) return String(s.example);
    if (s['default'] !== undefined) return String(s['default']);
    var v = sampleFromSchema(p.schema, spec, { seed: seed || p.name, name: p.name, mode: 'request' });
    if (Array.isArray(v)) return v.join(',');
    return v === null || v === undefined ? '' : String(v);
  }

  function curlFor(baseUrl, req) {
    var q = req.query ? (String(req.query)[0] === '?' ? String(req.query) : '?' + String(req.query)) : '';
    if (q === '?') q = '';
    var parts = ['curl -i'];
    if (req.method && req.method !== 'GET') parts.push('-X ' + req.method);
    parts.push("'" + baseUrl.replace(/\/$/, '') + req.path + q + "'");
    Object.keys(req.headers || {}).forEach(function (k) {
      if (req.headers[k] !== '' && req.headers[k] !== undefined) parts.push("-H '" + k + ': ' + String(req.headers[k]).replace(/'/g, "'\\''") + "'");
    });
    if (req.body) parts.push("--data '" + String(req.body).replace(/'/g, "'\\''") + "'");
    return parts.join(' \\\n  ');
  }

  var api = {
    METHODS: METHODS,
    parseSpecText: parseSpecText,
    checkSpec: checkSpec,
    buildModel: buildModel,
    matchRoute: matchRoute,
    resolvePointer: resolvePointer,
    deref: deref,
    refName: refName,
    mergeAllOf: mergeAllOf,
    sampleFromSchema: sampleFromSchema,
    buildMockResponse: buildMockResponse,
    exampleNames: exampleNames,
    pickContent: pickContent,
    defaultCode: defaultCode,
    validateAgainst: validateAgainst,
    validateRequest: validateRequest,
    handleRequest: handleRequest,
    authHints: authHints,
    requestExample: requestExample,
    paramExample: paramExample,
    curlFor: curlFor,
    parsePrefer: parsePrefer,
    makeRng: makeRng,
    STATUS_TEXT: STATUS_TEXT
  };

  root.Specmock = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this);
