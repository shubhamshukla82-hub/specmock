/* Specmock UI. Depends on js/engine.js (window.Specmock) and js-yaml. */
(function () {
  'use strict';

  var S = window.Specmock;
  var STORE_KEY = 'specmock.spec';
  var LOG_MAX = 200;

  var state = {
    text: '',
    spec: null,
    model: null,
    format: 'yaml',
    parseError: null,
    check: { errors: [], warnings: [] },
    selected: null,       // operation id
    filter: '',
    seed: 'specmock',
    log: [],
    swReady: false,
    swState: 'starting',
    tryState: {}          // per-operation form values
  };

  var $ = function (sel, el) { return (el || document).querySelector(sel); };
  var $$ = function (sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); };

  /* ---------- tiny utilities ---------- */

  function esc(v) {
    return String(v === undefined || v === null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Minimal, safe Markdown: paragraphs, lists, **bold**, *em*, `code`, [links](https://...).
  function md(text) {
    if (!text) return '';
    var blocks = String(text).trim().split(/\n\s*\n/);
    return blocks.map(function (block) {
      var lines = block.split('\n');
      if (lines.every(function (l) { return /^\s*[-*]\s+/.test(l); })) {
        return '<ul>' + lines.map(function (l) { return '<li>' + inline(l.replace(/^\s*[-*]\s+/, '')) + '</li>'; }).join('') + '</ul>';
      }
      return '<p>' + inline(lines.join(' ')) + '</p>';
    }).join('');
  }
  function inline(t) {
    var out = esc(t);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return out;
  }

  function highlightJson(text) {
    return esc(text).replace(
      /(&quot;(?:\\.|[^&\\]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g,
      function (m, str, colon, lit, num) {
        if (str) return colon ? '<span class="tok-key">' + str + '</span>' + colon : '<span class="tok-str">' + str + '</span>';
        if (lit) return '<span class="tok-lit">' + lit + '</span>';
        return '<span class="tok-num">' + num + '</span>';
      });
  }

  function codeBlock(text, isJson) {
    if (text === '' || text === undefined || text === null) return '<pre class="code"><span class="muted">(empty body)</span></pre>';
    return '<pre class="code">' + (isJson ? highlightJson(text) : esc(text)) + '</pre>';
  }

  var toastTimer;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function copy(text, msg) {
    var done = function () { toast(msg || 'Copied'); };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else { fallbackCopy(text); done(); }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  function debounce(fn, ms) {
    var t;
    return function () { var args = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, args); }, ms); };
  }

  function statusClass(code) { return 's' + String(code)[0]; }
  function methodClass(m) { return String(m).toLowerCase(); }

  function mockBase() { return new URL('mock', location.href.split('#')[0].replace(/[^/]*$/, '')).href; }

  /* ---------- share links (spec compressed into the URL hash) ---------- */

  function toB64Url(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64Url(s) {
    var bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function streamBytes(bytes, transform) {
    return new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  function encodeShare(text) {
    var bytes = new TextEncoder().encode(text);
    if (typeof CompressionStream === 'function') {
      return streamBytes(bytes, new CompressionStream('deflate-raw')).then(function (z) { return 'z.' + toB64Url(z); });
    }
    return Promise.resolve('b.' + toB64Url(bytes));
  }
  function decodeShare(token) {
    var kind = token.slice(0, 2), data = fromB64Url(token.slice(2));
    if (kind === 'z.') {
      if (typeof DecompressionStream !== 'function') return Promise.reject(new Error('This browser cannot open compressed links.'));
      return streamBytes(data, new DecompressionStream('deflate-raw')).then(function (b) { return new TextDecoder().decode(b); });
    }
    return Promise.resolve(new TextDecoder().decode(data));
  }

  function hashParams() { return new URLSearchParams(location.hash.slice(1)); }
  function setHashOp(id) {
    var url = location.pathname + location.search + (id ? '#op=' + encodeURIComponent(id) : '');
    history.replaceState(null, '', url);
  }

  /* ---------- spec loading ---------- */

  function applySpec(text, opts) {
    opts = opts || {};
    state.text = text;
    var parsed = S.parseSpecText(text);
    state.parseError = parsed.error || null;
    if (parsed.error) {
      state.check = { errors: [], warnings: [] };
    } else {
      state.format = parsed.format;
      state.check = S.checkSpec(parsed.spec);
      if (!state.check.errors.length) {
        state.spec = parsed.spec;
        state.model = S.buildModel(parsed.spec);
        state.tryState = {};
        if (state.selected && !state.model.ops.some(function (o) { return o.id === state.selected; })) state.selected = null;
        pushSpecToWorker();
      }
    }
    if (!opts.skipStore && !state.parseError && !state.check.errors.length) {
      try { localStorage.setItem(STORE_KEY, text); } catch (e) { /* quota or blocked */ }
    }
    if (opts.setEditor) {
      $('#specInput').value = text;
    }
    renderGutter();
    renderDiagnostics();
    renderMeta();
    renderSidebar();
    renderMain();
  }

  function loadSample() {
    return fetch('samples/acme-tasks.yaml', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then(function (t) {
      state.selected = null;
      applySpec(t, { setEditor: true });
    });
  }

  function loadFromUrl(url) {
    toast('Loading spec…');
    return fetch(url, { mode: 'cors' }).then(function (r) {
      if (!r.ok) throw new Error('The server answered ' + r.status + '.');
      return r.text();
    }).then(function (t) {
      state.selected = null;
      applySpec(t, { setEditor: true });
      toast('Loaded spec from URL');
      $('#urlRow').hidden = true;
      $('#urlBtn').setAttribute('aria-expanded', 'false');
    }).catch(function (e) {
      toast('Could not load that URL. ' + (e.message === 'Failed to fetch' ? 'The server may block cross-site requests (CORS). Download the file and upload it instead.' : e.message));
    });
  }

  function loadFile(file) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast('That file is over 5 MB. Try a smaller spec.'); return; }
    file.text().then(function (t) {
      state.selected = null;
      applySpec(t, { setEditor: true });
      toast('Loaded ' + file.name);
    });
  }

  /* ---------- service worker ---------- */

  function pushSpecToWorker() {
    if (!('serviceWorker' in navigator)) return;
    var msg = { type: 'spec', text: state.text, seed: state.seed };
    navigator.serviceWorker.ready.then(function (reg) {
      if (reg.active) reg.active.postMessage(msg);
    });
  }

  function setupWorker() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') {
      state.swState = 'off';
      return;
    }
    navigator.serviceWorker.register('sw.js').then(function () {
      return navigator.serviceWorker.ready;
    }).then(function (reg) {
      if (reg.active) reg.active.postMessage({ type: 'spec', text: state.text, seed: state.seed });
      if (navigator.serviceWorker.controller) {
        state.swReady = true; state.swState = 'on'; renderSwState();
      }
    }).catch(function () {
      state.swState = 'off'; renderSwState();
    });
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      state.swReady = true; state.swState = 'on';
      pushSpecToWorker();
      renderSwState();
    });
    navigator.serviceWorker.addEventListener('message', function (ev) {
      var d = ev.data || {};
      if (d.type === 'log' && d.entry) addLog(d.entry);
    });
  }

  function renderSwState() {
    $$('.sw-state').forEach(function (el) {
      el.className = 'sw-state ' + state.swState;
      el.textContent = state.swState === 'on'
        ? 'Live in this browser. Open the URL in a new tab or call it with fetch().'
        : state.swState === 'off'
          ? 'Not available here (private window or blocked service workers). The console still works.'
          : 'Starting the in-browser server…';
    });
  }

  /* ---------- header and spec view ---------- */

  function renderMeta() {
    var el = $('#specMeta');
    if (!state.spec) { el.textContent = 'No spec loaded'; return; }
    var info = state.spec.info || {};
    el.innerHTML = '<strong>' + esc(info.title || 'Untitled API') + '</strong>' +
      (info.version ? ' · v' + esc(info.version) : '') +
      ' · ' + state.model.ops.length + ' endpoint' + (state.model.ops.length === 1 ? '' : 's') +
      (state.parseError || state.check.errors.length ? ' · <span style="color:var(--err)">editor has errors, showing last good version</span>' : '');
    $('#specDot').hidden = !(state.parseError || state.check.errors.length);
  }

  function renderGutter() {
    var lines = (state.text.match(/\n/g) || []).length + 1;
    var bad = state.parseError && state.parseError.line;
    var out = [];
    for (var i = 1; i <= lines; i++) out.push(i === bad ? '<span class="bad-line">' + i + '</span>' : String(i));
    $('#gutter').innerHTML = out.join('\n');
    $('#gutter').scrollTop = $('#specInput').scrollTop;
  }

  function renderDiagnostics() {
    var box = $('#diagnostics'), status = $('#parseStatus'), convert = $('#convertBtn');
    var html = '';
    if (state.parseError) {
      html += '<div class="diag error"><span>' + (state.parseError.line ? 'Line ' + state.parseError.line + ': ' : '') + esc(state.parseError.message) + '</span>' +
        (state.parseError.line ? '<button class="btn small" data-goto="' + state.parseError.line + '">Go to line</button>' : '') + '</div>';
      status.textContent = 'Cannot read the spec'; status.className = 'parse-status bad';
    } else if (state.check.errors.length) {
      state.check.errors.forEach(function (e) { html += '<div class="diag error"><span>' + esc(e) + '</span></div>'; });
      status.textContent = 'Not a usable OpenAPI 3 spec'; status.className = 'parse-status bad';
    } else {
      status.textContent = (state.format === 'json' ? 'JSON' : 'YAML') + ' · OpenAPI ' + esc(state.spec.openapi) + ' · ' + state.model.ops.length + ' endpoints' +
        (state.check.warnings.length ? ' · ' + state.check.warnings.length + ' warning' + (state.check.warnings.length > 1 ? 's' : '') : '');
      status.className = 'parse-status ' + (state.check.warnings.length ? 'warn' : 'ok');
    }
    if (!state.parseError) state.check.warnings.forEach(function (w) { html += '<div class="diag warning"><span>' + esc(w) + '</span></div>'; });
    box.innerHTML = html;
    var usable = !state.parseError && !state.check.errors.length;
    convert.disabled = !usable;
    convert.textContent = state.format === 'json' ? 'Convert to YAML' : 'Convert to JSON';
  }

  function gotoLine(line) {
    var ta = $('#specInput');
    var lines = ta.value.split('\n');
    var start = 0;
    for (var i = 0; i < line - 1 && i < lines.length; i++) start += lines[i].length + 1;
    ta.focus();
    ta.setSelectionRange(start, start + (lines[line - 1] || '').length);
    ta.scrollTop = Math.max(0, (line - 5) * 20);
    renderGutter();
  }

  /* ---------- sidebar ---------- */

  function groupedOps() {
    var order = (state.spec.tags || []).map(function (t) { return t.name; });
    var groups = {};
    state.model.ops.forEach(function (op) {
      var tag = op.tags[0];
      (groups[tag] = groups[tag] || []).push(op);
      if (order.indexOf(tag) === -1) order.push(tag);
    });
    return order.filter(function (t) { return groups[t]; }).map(function (t) { return { tag: t, ops: groups[t] }; });
  }

  function renderSidebar() {
    var nav = $('#opList');
    if (!state.model) { nav.innerHTML = ''; return; }
    var f = state.filter.trim().toLowerCase();
    var html = '';
    var shown = 0;
    groupedOps().forEach(function (g) {
      var ops = g.ops.filter(function (op) {
        return !f || (op.method + ' ' + op.path + ' ' + op.summary + ' ' + op.operationId + ' ' + g.tag).toLowerCase().indexOf(f) !== -1;
      });
      if (!ops.length) return;
      shown += ops.length;
      html += '<div class="group-title">' + esc(g.tag) + '</div>';
      ops.forEach(function (op) {
        html += '<button class="op-link' + (op.id === state.selected ? ' active' : '') + (op.deprecated ? ' deprecated' : '') + '" data-op="' + esc(op.id) + '">' +
          '<span class="method ' + methodClass(op.method) + '">' + op.method + '</span>' +
          '<span class="p">' + esc(op.path) + '</span>' +
          (op.summary ? '<span class="s">' + esc(op.summary) + '</span>' : '') + '</button>';
      });
    });
    if (!shown) html = '<div class="empty-filter">No endpoints match "' + esc(state.filter) + '".</div>';
    nav.innerHTML = html;
    $('#overviewLink').classList.toggle('active', !state.selected);
  }

  /* ---------- schema rendering ---------- */

  function typeLabel(schemaIn) {
    var spec = state.spec;
    if (!schemaIn || typeof schemaIn !== 'object') return 'any';
    if (schemaIn.$ref) {
      var t = S.deref(schemaIn, spec);
      var name = S.refName(schemaIn.$ref);
      if (t && (t.type === 'object' || t.properties || t.allOf)) return name;
      return typeLabel(t) + (name ? ' (' + name + ')' : '');
    }
    var s = schemaIn;
    if (s.allOf) return 'object';
    if (s.oneOf) return 'one of ' + s.oneOf.length;
    if (s.anyOf) return 'any of ' + s.anyOf.length;
    var type = Array.isArray(s.type) ? s.type.join(' | ') : s.type;
    if (!type) type = s.properties ? 'object' : s.items ? 'array' : 'any';
    if (type === 'array') return 'array<' + typeLabel(s.items) + '>';
    if (s.format) type += ' (' + s.format + ')';
    return type;
  }

  function constraints(s) {
    var out = [];
    if (!s || typeof s !== 'object') return out;
    if (s['default'] !== undefined) out.push('default: ' + JSON.stringify(s['default']));
    if (s.minimum !== undefined) out.push((s.exclusiveMinimum === true ? '> ' : '≥ ') + s.minimum);
    if (typeof s.exclusiveMinimum === 'number') out.push('> ' + s.exclusiveMinimum);
    if (s.maximum !== undefined) out.push((s.exclusiveMaximum === true ? '< ' : '≤ ') + s.maximum);
    if (typeof s.exclusiveMaximum === 'number') out.push('< ' + s.exclusiveMaximum);
    if (s.minLength !== undefined) out.push('min length ' + s.minLength);
    if (s.maxLength !== undefined) out.push('max length ' + s.maxLength);
    if (s.minItems !== undefined) out.push('min items ' + s.minItems);
    if (s.maxItems !== undefined) out.push('max items ' + s.maxItems);
    if (s.uniqueItems) out.push('unique');
    if (s.pattern) out.push('pattern ' + s.pattern);
    if (s.multipleOf !== undefined) out.push('multiple of ' + s.multipleOf);
    return out;
  }

  function enumHtml(s) {
    if (!s || !Array.isArray(s['enum'])) return '';
    return '<span class="enum-vals">' + s['enum'].map(function (v) { return '<code>' + esc(JSON.stringify(v)) + '</code>'; }).join('') + '</span>';
  }

  function resolveForDisplay(schemaIn, seen) {
    var s = schemaIn, ref = null;
    if (s && s.$ref) {
      ref = s.$ref;
      if (seen.indexOf(ref) !== -1) return { circular: true, ref: ref };
      s = S.deref(s, state.spec);
    }
    if (s && s.allOf) s = S.mergeAllOf(s, state.spec);
    return { schema: s || {}, ref: ref };
  }

  function schemaBody(schemaIn, seen, depth) {
    var r = resolveForDisplay(schemaIn, seen);
    if (r.circular) return '<div class="schema-note">' + esc(S.refName(r.ref)) + ' repeats here (circular reference).</div>';
    var s = r.schema;
    var nextSeen = r.ref ? seen.concat([r.ref]) : seen;
    if (depth > 8) return '<div class="schema-note">…</div>';
    var alts = s.oneOf || s.anyOf;
    if (alts) {
      return '<div class="schema-note">' + (s.oneOf ? 'One of' : 'Any of') + ' these shapes:</div>' + alts.map(function (alt, i) {
        return '<div class="prop"><div class="prop-line"><span class="prop-name">Option ' + (i + 1) + '</span><span class="type">' + esc(typeLabel(alt)) + '</span></div>' +
          '<div class="children">' + schemaBody(alt, nextSeen, depth + 1) + '</div></div>';
      }).join('');
    }
    var type = Array.isArray(s.type) ? s.type.filter(function (t) { return t !== 'null'; })[0] : s.type;
    if (type === 'array' || (!type && s.items)) {
      var item = resolveForDisplay(s.items, nextSeen);
      if (!item.circular && (item.schema.properties || item.schema.oneOf || item.schema.anyOf)) {
        return '<div class="schema-note">Array of ' + esc(typeLabel(s.items)) + ' items</div>' + schemaBody(s.items, nextSeen, depth + 1);
      }
      return '<div class="schema-note">Array of ' + esc(typeLabel(s.items)) + '</div>';
    }
    if (s.properties || type === 'object') {
      var props = s.properties || {};
      var req = s.required || [];
      var keys = Object.keys(props);
      if (!keys.length) return '<div class="schema-note">Object' + (s.additionalProperties ? ' with free-form keys' : '') + '</div>';
      return keys.map(function (k) { return propRow(k, props[k], req.indexOf(k) !== -1, nextSeen, depth); }).join('');
    }
    var c = constraints(s);
    return '<div class="prop"><div class="prop-line"><span class="type">' + esc(typeLabel(schemaIn)) + '</span>' + enumHtml(s) +
      (c.length ? '<span class="constraint">' + esc(c.join(' · ')) + '</span>' : '') + '</div>' +
      (s.description ? '<div class="prop-desc">' + md(s.description) + '</div>' : '') + '</div>';
  }

  function propRow(name, schemaIn, required, seen, depth) {
    var r = resolveForDisplay(schemaIn, seen);
    var s = r.circular ? {} : r.schema;
    var ro = (schemaIn && schemaIn.readOnly) || s.readOnly;
    var wo = (schemaIn && schemaIn.writeOnly) || s.writeOnly;
    var c = constraints(s);
    var desc = (schemaIn && schemaIn.description) || s.description;
    var html = '<div class="prop"><div class="prop-line"><span class="prop-name">' + esc(name) + (required ? '<span class="req" title="required">*</span>' : '') + '</span>' +
      '<span class="type">' + esc(typeLabel(schemaIn)) + '</span>' +
      (s.nullable || (Array.isArray(s.type) && s.type.indexOf('null') !== -1) ? '<span class="tag-pill">nullable</span>' : '') +
      (ro ? '<span class="tag-pill ro">read-only</span>' : '') +
      (wo ? '<span class="tag-pill wo">write-only</span>' : '') +
      (s.deprecated ? '<span class="tag-pill dep">deprecated</span>' : '') +
      enumHtml(s) +
      (c.length ? '<span class="constraint">' + esc(c.join(' · ')) + '</span>' : '') + '</div>' +
      (desc ? '<div class="prop-desc">' + md(desc) + '</div>' : '');
    if (r.circular) {
      html += '<div class="prop-desc">Same shape as ' + esc(S.refName(r.ref)) + ' above (circular reference).</div>';
    } else {
      var nested = s.properties || s.oneOf || s.anyOf ||
        (s.items && (function () { var it = resolveForDisplay(s.items, seen.concat(r.ref ? [r.ref] : [])); return !it.circular && (it.schema.properties || it.schema.oneOf); })());
      var itemsCircular = s.items && resolveForDisplay(s.items, seen.concat(r.ref ? [r.ref] : [])).circular;
      if (itemsCircular) {
        html += '<div class="prop-desc">Each item has the same shape as ' + esc(S.refName(s.items.$ref)) + ' (circular reference).</div>';
      } else if (nested) {
        html += '<details class="nest"' + (depth < 1 ? ' open' : '') + '><summary>' + (s.items ? 'item fields' : 'fields') + '</summary><div class="children">' +
          schemaBody(s.items && !s.properties ? s.items : (r.ref ? { $ref: r.ref } : s), seen, depth + 1) + '</div></details>';
      }
    }
    return html + '</div>';
  }

  function schemaBlock(schema) {
    return '<div class="schema">' + schemaBody(schema, [], 0) + '</div>';
  }

  /* ---------- overview ---------- */

  function renderOverview() {
    var spec = state.spec, info = spec.info || {};
    var schemes = (spec.components && spec.components.securitySchemes) || {};
    var servers = Array.isArray(spec.servers) ? spec.servers : [];
    var html = '<div class="overview">';
    html += '<div class="hero"><h1>' + esc(info.title || 'Untitled API') + '</h1>' +
      (info.version ? '<span class="badge accent">v' + esc(info.version) + '</span>' : '') +
      '<span class="badge">OpenAPI ' + esc(spec.openapi) + '</span></div>';
    if (info.description) html += '<div class="prose">' + md(info.description) + '</div>';

    html += '<div class="card" style="margin-top:20px"><h2>Your mock API</h2>' +
      '<p class="muted">Requests to this base URL are answered from the spec: examples first, otherwise realistic data generated from the schemas. Requests are checked against parameters, body schemas and auth.</p>' +
      '<div class="base-url"><code>' + esc(mockBase()) + '</code><button class="btn small" data-copy="' + esc(mockBase()) + '">Copy</button></div>' +
      '<div class="sw-state ' + state.swState + '"></div>' +
      '<p class="hint">The server runs inside this browser, so the URL works in this browser only, not from curl on another machine. Send <code>Prefer: code=404</code>, <code>Prefer: example=name</code> or <code>Prefer: dynamic=true</code> to steer responses.</p></div>';

    html += '<div class="grid-2">';
    html += '<div class="card"><h2>Quick start</h2><ol class="steps">' +
      '<li>Open <strong>Spec</strong> and paste, upload or link your OpenAPI 3 file (YAML or JSON).</li>' +
      '<li>Pick an endpoint on the left to read its docs.</li>' +
      '<li>Use <strong>Try it</strong> to send a request and see the mock response, or copy it as curl.</li>' +
      '<li>Press <strong>Share</strong> to copy a link that carries the whole spec.</li></ol></div>';
    html += '<div class="card"><h2>At a glance</h2><div class="tag-stats">' +
      groupedOps().map(function (g) { return '<span class="badge">' + esc(g.tag) + ' · ' + g.ops.length + '</span>'; }).join('') + '</div>';
    if (servers.length) {
      html += '<h3 style="margin-top:14px">Servers in the spec</h3>' + servers.map(function (s) {
        return '<div class="mono" style="font-size:13px;word-break:break-all">' + esc(s.url) + (s.description ? ' <span class="muted">' + esc(s.description) + '</span>' : '') + '</div>';
      }).join('') + '<p class="hint">Paths work with or without the server base path, so both <code>/mock/projects</code> and <code>/mock/v1/projects</code> style calls match.</p>';
    }
    html += '</div>';
    var schemeNames = Object.keys(schemes);
    if (schemeNames.length) {
      html += '<div class="card"><h2>Authentication</h2>' + schemeNames.map(function (n) {
        var s = S.deref(schemes[n], spec) || {};
        var how = s.type === 'http' ? (s.scheme === 'basic' ? 'Authorization: Basic …' : 'Authorization: Bearer …')
          : s.type === 'apiKey' ? s['in'] + ' "' + s.name + '"'
            : s.type === 'oauth2' || s.type === 'openIdConnect' ? 'Authorization: Bearer … (' + s.type + ')' : s.type;
        return '<div class="prop"><div class="prop-line"><span class="prop-name">' + esc(n) + '</span><span class="type">' + esc(how) + '</span></div>' +
          (s.description ? '<div class="prop-desc">' + md(s.description) + '</div>' : '') + '</div>';
      }).join('') + '<p class="hint">The mock accepts any value, but returns 401 when a required credential is missing.</p></div>';
    }
    html += '</div>';
    if (state.check.warnings.length) {
      html += '<div class="card" style="margin-top:16px"><h2>Spec warnings</h2><ul class="warn-list">' +
        state.check.warnings.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul></div>';
    }
    html += '<p class="footer-note">Specmock runs fully in your browser. Your spec stays on this device unless you share a link.</p>';
    return html + '</div>';
  }

  /* ---------- operation page ---------- */

  function paramTable(params) {
    var rows = params.map(function (p) {
      var s = p.schema || {};
      var rs = S.deref(s, state.spec) || {};
      var c = constraints(rs);
      return '<tr><td>' + esc(p.name) + (p.required || p['in'] === 'path' ? '<span class="req">*</span>' : '') + '</td>' +
        '<td><span class="badge">' + esc(p['in']) + '</span></td>' +
        '<td><span class="type">' + esc(typeLabel(s)) + '</span> ' + enumHtml(rs) + (c.length ? '<div class="constraint">' + esc(c.join(' · ')) + '</div>' : '') + '</td>' +
        '<td>' + (p.description ? md(p.description) : '<span class="muted">-</span>') + (p.deprecated ? ' <span class="tag-pill dep">deprecated</span>' : '') + '</td></tr>';
    }).join('');
    return '<div class="table-wrap"><table class="params"><thead><tr><th>Name</th><th>In</th><th>Type</th><th>Description</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function responseSection(op) {
    var codes = Object.keys(op.responses);
    if (!codes.length) return '<p class="muted">No responses declared. The mock returns an empty 200.</p>';
    var active = op._respTab && codes.indexOf(op._respTab) !== -1 ? op._respTab : S.defaultCode(op.responses) || codes[0];
    var tabs = '<div class="resp-tabs" role="tablist">' + codes.map(function (c) {
      return '<button class="resp-tab ' + statusClass(c) + '" role="tab" aria-selected="' + (c === active) + '" data-resp="' + esc(c) + '">' + esc(c) + '</button>';
    }).join('') + '</div>';
    var resp = S.deref(op.responses[active], state.spec) || {};
    var html = '<div class="resp-body">' + (resp.description ? '<div class="prose">' + md(resp.description) + '</div>' : '');
    if (resp.headers && Object.keys(resp.headers).length) {
      html += '<h4>Headers</h4><div class="schema">' + Object.keys(resp.headers).map(function (h) {
        var hd = S.deref(resp.headers[h], state.spec) || {};
        var hs = Object.assign({}, hd.schema || {});
        if (hd.description && !hs.description) hs.description = hd.description;
        return propRow(h, hs, !!hd.required, [], 1);
      }).join('') + '</div>';
    }
    var picked = S.pickContent(resp.content);
    if (picked) {
      html += '<h4>Body <span class="muted">' + esc(picked.type) + '</span></h4>';
      if (picked.media.schema) html += schemaBlock(picked.media.schema);
      var built = S.buildMockResponse(op, state.spec, { code: active === 'default' ? 'default' : active, seed: state.seed });
      if (!built.error && built.body) {
        html += '<h4>Example <span class="muted">' + esc(built.source) + '</span></h4>' + codeBlock(built.body, /json/i.test(picked.type));
      }
    } else {
      html += '<p class="muted" style="margin-top:8px">No body.</p>';
    }
    return tabs + html + '</div>';
  }

  function renderOperation(op) {
    var spec = state.spec;
    var html = '<button class="btn small back-link" data-back>← All endpoints</button><div class="op-page"><div class="op-docs">';
    html += '<div class="op-head"><span class="method ' + methodClass(op.method) + '">' + op.method + '</span><span class="path">' + esc(op.path) + '</span>' +
      '<button class="btn small ghost" data-copy="' + esc(op.path) + '" title="Copy path">Copy</button></div>';
    html += '<h1 class="op-title">' + esc(op.summary || op.operationId || op.id) + '</h1>';
    var sub = [];
    if (op.operationId) sub.push('<span class="mono">' + esc(op.operationId) + '</span>');
    if (op.deprecated) sub.push('<span class="tag-pill dep">deprecated</span>');
    var hints = S.authHints(op, spec);
    sub.push(hints.length ? '<span class="badge">Auth: ' + esc(hints.map(function (h) { return h.name; }).join(' + ')) + '</span>'
      : '<span class="badge ok">No auth needed</span>');
    if (Array.isArray(op.security) && op.security.length > 1) sub.push('<span class="muted">' + op.security.length + ' auth options accepted</span>');
    html += '<div class="op-sub">' + sub.join('') + '</div>';
    if (op.description) html += '<div class="prose">' + md(op.description) + '</div>';

    if (op.parameters.length) html += '<div class="section"><h3>Parameters</h3>' + paramTable(op.parameters) + '</div>';
    if (op.requestBody) {
      var picked = S.pickContent(op.requestBody.content);
      html += '<div class="section"><h3>Request body' + (op.requestBody.required ? ' <span class="req">required</span>' : '') + '</h3>';
      if (op.requestBody.description) html += '<div class="prose">' + md(op.requestBody.description) + '</div>';
      if (picked) {
        var types = Object.keys(op.requestBody.content);
        html += '<p class="muted" style="font-size:13px">' + esc(types.join(', ')) + '</p>';
        if (picked.media.schema) html += schemaBlock(picked.media.schema);
      }
      html += '</div>';
    }
    html += '<div class="section"><h3>Responses</h3><div id="respSection">' + responseSection(op) + '</div></div>';
    html += '</div>' + renderTry(op) + '</div>';
    return html;
  }

  /* ---------- try it ---------- */

  function tryDefaults(op) {
    if (state.tryState[op.id]) return state.tryState[op.id];
    var spec = state.spec;
    var t = { params: {}, auth: {}, body: '', code: '', example: '', dynamic: false, result: null, resultTab: 'body' };
    op.parameters.forEach(function (p) {
      var key = p['in'] + ':' + p.name;
      t.params[key] = p['in'] === 'path' || p.required ? S.paramExample(p, spec, op.id + p.name) : '';
    });
    S.authHints(op, spec).forEach(function (h) { t.auth[h.name] = h.sample; });
    var ex = S.requestExample(op, spec);
    if (ex) { t.body = ex.text; t.contentType = ex.contentType; }
    state.tryState[op.id] = t;
    return t;
  }

  function buildRequest(op) {
    var t = tryDefaults(op);
    var path = op.path.replace(/\{([^}]+)\}/g, function (m, name) {
      var v = t.params['path:' + name];
      return v ? encodeURIComponent(v) : m;
    });
    var query = new URLSearchParams();
    var headers = {};
    op.parameters.forEach(function (p) {
      var v = t.params[p['in'] + ':' + p.name];
      if (v === undefined || v === '') return;
      if (p['in'] === 'query') query.append(p.name, v);
      else if (p['in'] === 'header') headers[p.name] = v;
      else if (p['in'] === 'cookie') headers['Cookie'] = (headers['Cookie'] ? headers['Cookie'] + '; ' : '') + p.name + '=' + encodeURIComponent(v);
    });
    S.authHints(op, state.spec).forEach(function (h) {
      var v = t.auth[h.name];
      if (!v) return;
      if (h.location === 'header') headers[h.key] = (h.prefix || '') + v;
      else if (h.location === 'query') query.append(h.key, v);
      else if (h.location === 'cookie') headers['Cookie'] = (headers['Cookie'] ? headers['Cookie'] + '; ' : '') + h.key + '=' + encodeURIComponent(v);
    });
    var prefer = [];
    if (t.code) prefer.push('code=' + t.code);
    if (t.example) prefer.push('example=' + t.example);
    if (t.dynamic) prefer.push('dynamic=true');
    if (prefer.length) headers['Prefer'] = prefer.join(', ');
    var body = '';
    if (op.requestBody && t.body.trim() && op.method !== 'GET' && op.method !== 'HEAD') {
      body = t.body;
      headers['Content-Type'] = t.contentType || 'application/json';
    }
    var qs = query.toString();
    return { method: op.method, path: path, query: qs ? '?' + qs : '', headers: headers, body: body };
  }

  function fieldRow(label, key, value, placeholder, extra) {
    return '<div class="field-row"><label for="f-' + esc(key) + '">' + label + '</label>' +
      '<input type="text" id="f-' + esc(key) + '" data-field="' + esc(key) + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || '') + '"' + (extra || '') + '></div>';
  }

  function renderTry(op) {
    var t = tryDefaults(op);
    var spec = state.spec;
    var html = '<aside class="card try" id="tryCard"><h2>Try it <span class="method ' + methodClass(op.method) + '">' + op.method + '</span></h2>';
    html += '<div class="url-preview" id="urlPreview"></div>';
    ['path', 'query', 'header', 'cookie'].forEach(function (loc) {
      var ps = op.parameters.filter(function (p) { return p['in'] === loc; });
      if (!ps.length) return;
      html += '<div class="fieldset"><div class="legend">' + (loc === 'path' ? 'Path' : loc === 'query' ? 'Query' : loc === 'header' ? 'Headers' : 'Cookies') + '</div>';
      ps.forEach(function (p) {
        var key = loc + ':' + p.name;
        html += fieldRow(esc(p.name) + (p.required || loc === 'path' ? '<span class="req">*</span>' : ''), 'p|' + key, t.params[key] || '', S.paramExample(p, spec, 'ph' + p.name));
      });
      html += '</div>';
    });
    var hints = S.authHints(op, spec);
    if (hints.length) {
      html += '<div class="fieldset"><div class="legend">Auth <button class="btn small ghost" data-clear-auth>Clear to test 401</button></div>';
      hints.forEach(function (h) {
        html += fieldRow(esc(h.location === 'header' ? h.key + (h.prefix ? ' (' + h.prefix.trim() + ')' : '') : h.key + ' (' + h.location + ')'), 'a|' + h.name, t.auth[h.name] || '', 'any value');
      });
      html += '</div>';
    }
    if (op.requestBody) {
      html += '<div class="fieldset"><div class="legend">Body <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:500">' + esc(t.contentType || '') + '</span>' +
        '<button class="btn small ghost" data-reset-body>Reset example</button></div>' +
        '<textarea class="field" rows="9" data-field="body" aria-label="Request body">' + esc(t.body) + '</textarea></div>';
    }
    var codes = Object.keys(op.responses);
    var exNames = [];
    var forCode = t.code || S.defaultCode(op.responses);
    if (forCode && op.responses[forCode]) {
      var resp = S.deref(op.responses[forCode], spec);
      var pc = resp && S.pickContent(resp.content);
      if (pc) exNames = S.exampleNames(pc.media, spec);
    }
    html += '<div class="fieldset"><div class="legend">Response</div><div class="options-row">' +
      '<select data-field="code" aria-label="Response status"><option value="">Auto status</option>' +
      codes.filter(function (c) { return /^\d{3}$/.test(c); }).map(function (c) { return '<option value="' + esc(c) + '"' + (t.code === c ? ' selected' : '') + '>Force ' + esc(c) + '</option>'; }).join('') + '</select>' +
      '<select data-field="example" aria-label="Named example"' + (exNames.length ? '' : ' disabled') + '><option value="">' + (exNames.length ? 'First example' : 'No named examples') + '</option>' +
      exNames.map(function (n) { return '<option value="' + esc(n) + '"' + (t.example === n ? ' selected' : '') + '>Example: ' + esc(n) + '</option>'; }).join('') + '</select></div>' +
      '<label class="check"><input type="checkbox" data-field="dynamic"' + (t.dynamic ? ' checked' : '') + '> Ignore examples and generate fresh data</label></div>';
    html += '<div class="send-row"><button class="btn primary" data-send>Send request</button><button class="btn" data-curl title="Copy as curl">curl</button></div>';
    html += '<div id="tryResult">' + resultHtml(t.result, t.resultTab) + '</div>';
    return html + '</aside>';
  }

  function resultHtml(res, tab) {
    if (!res) return '<p class="hint">Responses come from the mock. Force a status or clear the auth field to see error responses.</p>';
    var isJson = /json/i.test(res.headers['content-type'] || '');
    var headerText = Object.keys(res.headers).sort().map(function (k) { return k + ': ' + res.headers[k]; }).join('\n');
    return '<div class="result"><div class="result-head"><span class="status-pill ' + statusClass(res.status) + '">' + res.status + ' ' + esc(res.statusText || S.STATUS_TEXT[res.status] || '') + '</span>' +
      '<span class="muted">' + res.ms + ' ms</span><span class="badge">' + (res.via === 'sw' ? 'real HTTP via service worker' : 'in-page engine') + '</span>' +
      (res.headers['x-specmock-source'] ? '<span class="muted">' + esc(res.headers['x-specmock-source']) + '</span>' : '') + '</div>' +
      '<div class="mini-tabs" role="tablist"><button class="mini-tab" role="tab" data-rtab="body" aria-selected="' + (tab !== 'headers') + '">Body</button>' +
      '<button class="mini-tab" role="tab" data-rtab="headers" aria-selected="' + (tab === 'headers') + '">Headers</button>' +
      (res.body ? '<button class="btn small ghost" data-copy-result style="margin-left:auto">Copy body</button>' : '') + '</div>' +
      (tab === 'headers' ? codeBlock(headerText, false) : codeBlock(prettyMaybe(res.body, isJson), isJson)) + '</div>';
  }

  function prettyMaybe(body, isJson) {
    if (!isJson || !body) return body;
    try { return JSON.stringify(JSON.parse(body), null, 2); } catch (e) { return body; }
  }

  function updatePreview(op) {
    var el = $('#urlPreview');
    if (!el) return;
    var r = buildRequest(op);
    el.textContent = mockBase() + r.path + r.query;
  }

  function sendRequest(op) {
    var r = buildRequest(op);
    var t = tryDefaults(op);
    var url = mockBase() + r.path + r.query;
    var started = performance.now();
    var btn = $('[data-send]');
    if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
    var done = function (res) {
      res.ms = Math.max(1, Math.round(performance.now() - started));
      t.result = res;
      var box = $('#tryResult');
      if (box) box.innerHTML = resultHtml(res, t.resultTab);
      if (btn) { btn.disabled = false; btn.textContent = 'Send request'; }
    };
    if (state.swReady && navigator.serviceWorker.controller) {
      fetch(url, { method: r.method, headers: r.headers, body: r.body || undefined, cache: 'no-store' }).then(function (resp) {
        return resp.text().then(function (text) {
          var h = {};
          resp.headers.forEach(function (v, k) { h[k] = v; });
          done({ status: resp.status, statusText: resp.statusText, headers: h, body: text, via: 'sw' });
        });
      }).catch(function () { runLocal(); });
    } else {
      runLocal();
    }
    function runLocal() {
      var out = S.handleRequest(state.model, r, { seed: state.seed });
      addLog({ time: Date.now(), method: r.method, path: r.path + r.query, status: out.status, via: 'page', request: { headers: r.headers, body: r.body }, response: { headers: out.headers, body: out.body } });
      done({ status: out.status, statusText: out.statusText, headers: out.headers, body: out.body, via: 'page' });
    }
  }

  /* ---------- log ---------- */

  function addLog(entry) {
    state.log.unshift(entry);
    if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
    var c = $('#logCount');
    c.hidden = false;
    c.textContent = state.log.length;
    if (!$('#view-log').hidden) renderLog();
  }

  function renderLog() {
    var list = $('#logList');
    if (!state.log.length) {
      list.innerHTML = '<div class="empty">No requests yet. Send one from <strong>Try it</strong>, or open <code>' + esc(mockBase()) + '/health</code> in a new tab.</div>';
      return;
    }
    list.innerHTML = state.log.map(function (e) {
      var d = new Date(e.time);
      var rh = e.request && e.request.headers ? Object.keys(e.request.headers).map(function (k) { return k + ': ' + e.request.headers[k]; }).join('\n') : '';
      var sh = e.response && e.response.headers ? Object.keys(e.response.headers).map(function (k) { return k + ': ' + e.response.headers[k]; }).join('\n') : '';
      var isJson = e.response && /json/i.test((e.response.headers || {})['content-type'] || '');
      return '<details class="log-item"><summary><span class="lt muted mono">' + d.toLocaleTimeString() + '</span>' +
        '<span class="method ' + methodClass(e.method) + '">' + esc(e.method) + '</span><span class="lp">' + esc(e.path) + '</span>' +
        '<span class="status-pill ' + statusClass(e.status) + '">' + esc(e.status) + '</span><span class="via">' + (e.via === 'sw' ? 'browser' : 'page') + '</span></summary>' +
        '<div class="log-detail"><div><h4>Request headers</h4>' + codeBlock(rh, false) + (e.request && e.request.body ? '<h4>Request body</h4>' + codeBlock(e.request.body, false) : '') + '</div>' +
        '<div><h4>Response headers</h4>' + codeBlock(sh, false) + '<h4>Response body</h4>' + codeBlock(e.response ? prettyMaybe(e.response.body, isJson) : '', isJson) + '</div></div></details>';
    }).join('');
  }

  /* ---------- main render and views ---------- */

  function currentOp() {
    if (!state.model || !state.selected) return null;
    return state.model.ops.filter(function (o) { return o.id === state.selected; })[0] || null;
  }

  function renderMain() {
    var main = $('#docsMain');
    var view = $('#view-docs');
    if (!state.model) {
      main.innerHTML = '<div class="empty">Load a spec in the <strong>Spec</strong> tab to get started.</div>';
      view.classList.remove('has-op');
      return;
    }
    var op = currentOp();
    view.classList.toggle('has-op', !!op);
    main.innerHTML = op ? renderOperation(op) : renderOverview();
    renderSwState();
    if (op) updatePreview(op);
  }

  function selectOp(id) {
    state.selected = id || null;
    setHashOp(state.selected);
    renderSidebar();
    renderMain();
    window.scrollTo(0, 0);
  }

  function showView(name) {
    $$('.view-tab').forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.view === name)); });
    ['docs', 'spec', 'log'].forEach(function (v) { $('#view-' + v).hidden = v !== name; });
    if (name === 'log') renderLog();
    if (name === 'spec') renderGutter();
  }

  /* ---------- events ---------- */

  function bind() {
    $$('.view-tab').forEach(function (b) { b.addEventListener('click', function () { showView(b.dataset.view); }); });

    $('#themeBtn').addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('specmock.theme', next); } catch (e) { /* ignore */ }
    });

    $('#shareBtn').addEventListener('click', function () {
      if (!state.text) return;
      encodeShare(state.text).then(function (token) {
        var url = location.origin + location.pathname + '#spec=' + token;
        copy(url, url.length > 60000 ? 'Link copied. It is very long, so some apps may cut it.' : 'Share link copied. It contains the whole spec.');
      });
    });

    var input = $('#specInput');
    var onEdit = debounce(function () { applySpec(input.value); }, 350);
    input.addEventListener('input', function () { renderGutterFast(); onEdit(); });
    input.addEventListener('scroll', function () { $('#gutter').scrollTop = input.scrollTop; });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        var s = input.selectionStart, en = input.selectionEnd;
        input.setRangeText('  ', s, en, 'end');
        input.dispatchEvent(new Event('input'));
      }
    });

    $('#diagnostics').addEventListener('click', function (e) {
      var b = e.target.closest('[data-goto]');
      if (b) gotoLine(+b.dataset.goto);
    });

    $('#sampleBtn').addEventListener('click', function () { loadSample().then(function () { toast('Sample spec loaded'); }); });
    $('#fileInput').addEventListener('change', function (e) { loadFile(e.target.files[0]); e.target.value = ''; });
    $('#urlBtn').addEventListener('click', function () {
      var row = $('#urlRow');
      row.hidden = !row.hidden;
      $('#urlBtn').setAttribute('aria-expanded', String(!row.hidden));
      if (!row.hidden) $('#urlInput').focus();
    });
    $('#urlRow').addEventListener('submit', function (e) { e.preventDefault(); loadFromUrl($('#urlInput').value.trim()); });
    $('#convertBtn').addEventListener('click', function () {
      if (!state.spec) return;
      var text = state.format === 'json'
        ? window.jsyaml.dump(state.spec, { lineWidth: -1, noRefs: true })
        : JSON.stringify(state.spec, null, 2);
      applySpec(text, { setEditor: true });
      toast('Converted to ' + (state.format === 'json' ? 'JSON' : 'YAML'));
    });

    $('#filter').addEventListener('input', function (e) { state.filter = e.target.value; renderSidebar(); });
    $('#overviewLink').addEventListener('click', function () { selectOp(null); });
    $('#opList').addEventListener('click', function (e) {
      var b = e.target.closest('[data-op]');
      if (b) selectOp(b.dataset.op);
    });

    $('#clearLog').addEventListener('click', function () {
      state.log = [];
      $('#logCount').hidden = true;
      renderLog();
    });

    // Delegated events inside the docs area (content is re-rendered often).
    var main = $('#docsMain');
    main.addEventListener('click', function (e) {
      var op = currentOp();
      var t = e.target;
      var c = t.closest('[data-copy]');
      if (c) { copy(c.dataset.copy); return; }
      if (t.closest('[data-back]')) { selectOp(null); return; }
      if (!op) return;
      var st = tryDefaults(op);
      var rt = t.closest('[data-resp]');
      if (rt) { op._respTab = rt.dataset.resp; $('#respSection').innerHTML = responseSection(op); return; }
      if (t.closest('[data-send]')) { sendRequest(op); return; }
      if (t.closest('[data-curl]')) { copy(S.curlFor(mockBase(), buildRequest(op)), 'curl command copied'); return; }
      if (t.closest('[data-reset-body]')) {
        var ex = S.requestExample(op, state.spec);
        st.body = ex ? ex.text : '';
        var ta = $('[data-field="body"]');
        if (ta) ta.value = st.body;
        return;
      }
      if (t.closest('[data-clear-auth]')) {
        Object.keys(st.auth).forEach(function (k) { st.auth[k] = ''; });
        $$('[data-field^="a|"]').forEach(function (i) { i.value = ''; });
        updatePreview(op);
        toast('Auth cleared. Send to see the 401.');
        return;
      }
      var tab = t.closest('[data-rtab]');
      if (tab) { st.resultTab = tab.dataset.rtab; $('#tryResult').innerHTML = resultHtml(st.result, st.resultTab); return; }
      if (t.closest('[data-copy-result]') && st.result) { copy(st.result.body, 'Response body copied'); }
    });
    main.addEventListener('input', function (e) {
      var op = currentOp();
      var f = e.target.dataset && e.target.dataset.field;
      if (!op || !f) return;
      var st = tryDefaults(op);
      if (f === 'body') st.body = e.target.value;
      else if (f.indexOf('p|') === 0) st.params[f.slice(2)] = e.target.value;
      else if (f.indexOf('a|') === 0) st.auth[f.slice(2)] = e.target.value;
      updatePreview(op);
    });
    main.addEventListener('change', function (e) {
      var op = currentOp();
      var f = e.target.dataset && e.target.dataset.field;
      if (!op || !f) return;
      var st = tryDefaults(op);
      if (f === 'code') {
        st.code = e.target.value; st.example = '';
        var card = $('#tryCard');
        var scroll = card ? card.scrollTop : 0;
        var holder = document.createElement('div');
        holder.innerHTML = renderTry(op);
        card.replaceWith(holder.firstChild);
        $('#tryCard').scrollTop = scroll;
        updatePreview(op);
      } else if (f === 'example') { st.example = e.target.value; updatePreview(op); }
      else if (f === 'dynamic') { st.dynamic = e.target.checked; updatePreview(op); }
    });

    // Drag and drop a file anywhere.
    var overlay = $('#dropOverlay');
    var depth = 0;
    window.addEventListener('dragenter', function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') === -1) return;
      depth++; overlay.hidden = false;
    });
    window.addEventListener('dragleave', function () { depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) {
      e.preventDefault(); depth = 0; overlay.hidden = true;
      if (e.dataTransfer && e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]);
    });

    window.addEventListener('hashchange', function () {
      var p = hashParams();
      if (p.get('spec')) { openShared(p.get('spec')); return; }
      var id = p.get('op');
      if ((id || null) !== state.selected) { state.selected = id; renderSidebar(); renderMain(); }
    });
  }

  function renderGutterFast() {
    var ta = $('#specInput');
    var lines = (ta.value.match(/\n/g) || []).length + 1;
    var g = $('#gutter');
    if (g.childNodes.length && g.textContent.split('\n').length === lines) return;
    var out = [];
    for (var i = 1; i <= lines; i++) out.push(i);
    g.textContent = out.join('\n');
    g.scrollTop = ta.scrollTop;
  }

  function openShared(token) {
    return decodeShare(token).then(function (text) {
      state.selected = null;
      applySpec(text, { setEditor: true });
      setHashOp(null);
      toast('Loaded the spec from the shared link');
    }).catch(function (e) {
      toast('That share link could not be opened. ' + e.message);
      setHashOp(null);
    });
  }

  /* ---------- start ---------- */

  function start() {
    bind();
    setupWorker();
    var p = hashParams();
    var shared = p.get('spec');
    var opId = p.get('op');
    var saved = null;
    try { saved = localStorage.getItem(STORE_KEY); } catch (e) { /* ignore */ }
    var ready;
    if (shared) ready = openShared(shared);
    else if (saved) { applySpec(saved, { setEditor: true, skipStore: true }); ready = Promise.resolve(); }
    else ready = loadSample().catch(function () {
      applySpec('', { setEditor: true });
      toast('Could not load the sample spec. Paste your own in the Spec tab.');
    });
    ready.then(function () {
      if (opId && state.model && state.model.ops.some(function (o) { return o.id === opId; })) {
        state.selected = opId; renderSidebar(); renderMain();
      }
    });
  }

  start();
})();
