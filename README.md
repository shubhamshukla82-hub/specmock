# Specmock

Paste an OpenAPI 3 spec and get readable API docs plus a working mock server with request validation. Everything runs in the browser, so there is nothing to install and your spec never leaves your machine unless you share a link.

## Why

Frontend, partner and integration teams usually wait on a backend before they can build against an API. A spec already describes every endpoint, so it should be enough to start. Specmock turns that spec into something you can read, click and call in under a minute.

## Features

- **Readable docs**: endpoints grouped by tag, parameter tables, nested request and response schemas (with `$ref`, `allOf`, `oneOf`, read-only and write-only fields, circular references), and an example for every response.
- **Realistic mock data**: uses `example` and named `examples` from the spec first, otherwise generates data from the schema that respects types, formats (`date-time`, `email`, `uuid`, `uri` and more), enums, ranges, lengths and array sizes. Field names guide the values, so `email` looks like an email and `created_at` looks like a timestamp. Data is seeded, so the same request returns the same data.
- **Request validation like a real server**: missing or wrong parameters return `400`, body schema errors return `400` or `422` with a list of exactly what failed, unsupported content types return `415`, missing credentials return `401` based on the spec's security schemes (bearer, basic, API key in header, query or cookie, OAuth2), unknown paths return `404` and wrong methods return `405` with an `Allow` header. Errors use RFC 9457 problem JSON.
- **Real HTTP in the browser**: a service worker serves everything under `/mock/`, so you can open a mock URL in a new tab or call it with `fetch()` from your own frontend running on the same origin.
- **Try it console**: fill parameters, auth and body, force any declared status, pick a named example, and copy the request as `curl`.
- **Steer responses with `Prefer`**: `Prefer: code=404`, `Prefer: example=archived` or `Prefer: dynamic=true` (ignore examples and generate).
- **Request log** of every call, with headers and bodies.
- **Share links** that carry the whole spec, compressed into the URL fragment (never sent to a server).
- YAML or JSON input, OpenAPI 3.0 and 3.1, paste, upload, drag and drop or load from a URL, convert between YAML and JSON, light and dark themes, works on phones.

## Try it

1. Open the app. A sample "Acme Tasks API" is loaded.
2. Pick `POST /projects` and press **Send request**. You get `201` with a generated project.
3. Press **Clear to test 401** and send again to see the auth check.
4. Open `GET /projects/{projectId}`, choose the `archived` example, then force `404`.
5. Open `/mock/health` in a new tab.
6. Go to **Spec** and paste your own OpenAPI file.

## Run locally

No build step and no dependencies.

```bash
npm start          # or: node scripts/serve.js 8080
npm test           # engine tests (Node 18+)
```

Then open http://localhost:8080.

## How it works

| File | Role |
| --- | --- |
| `js/engine.js` | Parsing, `$ref` resolution, routing, validation and mock generation. Plain JavaScript that runs in the page, the service worker and Node. |
| `sw.js` | Service worker that answers `/mock/*` requests with the engine and reports each call to the page log. |
| `js/app.js` | The UI: docs, spec editor, try it console, log and share links. |
| `mock.html` | Served for `/mock/*` before the service worker is installed; it installs the worker and reloads. |
| `_headers`, `_redirects` | Netlify headers (including a strict Content Security Policy) and the `/mock/*` rewrite. |

## Limits

- The mock lives in your browser. Other machines, `curl` and server-side code cannot reach it. For a shared mock, host the engine behind a small function.
- Local `$ref`s only (`#/components/...`). External file references are reported as warnings.
- `oneOf` and `anyOf` use the first option when generating data. Patterns are checked during validation but not used to generate strings.
- Swagger 2.0 files need converting to OpenAPI 3 first.

## Deploy

It is a static site. On Netlify, drag the folder into a new site or connect the repository with no build command and the repository root as the publish directory.

## License

MIT. YAML parsing by [js-yaml](https://github.com/nodeca/js-yaml) (MIT), vendored in `js/vendor/`.
