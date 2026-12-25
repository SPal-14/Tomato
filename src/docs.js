import { openApiSpec } from './openapi.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function inlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

function anchorFor(method, path) {
  return `${method}-${path}`.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
}

function schemaExample(schema) {
  if (!schema) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.$ref) return null;
  return undefined;
}

export function renderDocsHtml() {
  const spec = openApiSpec;
  const tagOrder = spec.tags.map((t) => t.name);
  const groups = new Map(tagOrder.map((name) => [name, []]));

  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const tag = op.tags?.[0] || 'Other';
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push({ path, method: method.toUpperCase(), op });
    }
  }

  const nav = [];
  const sections = [];
  for (const [tag, operations] of groups) {
    if (operations.length === 0) continue;
    nav.push(`<div class="nav-group"><div class="nav-title">${escapeHtml(tag)}</div>`);
    const blocks = [];
    for (const { path, method, op } of operations) {
      const anchor = anchorFor(method, path);
      const isPublic = Array.isArray(op.security) && op.security.length === 0;
      nav.push(
        `<a class="nav-link" href="#${anchor}"><span class="method ${method.toLowerCase()}">${method}</span><span class="nav-path">${escapeHtml(path)}</span></a>`,
      );

      const params = (op.parameters || []).map((p) => {
        const param = p.$ref ? resolveRef(p.$ref) : p;
        return `<li><code>${escapeHtml(param.name)}</code> <span class="muted">${escapeHtml(param.in)}${param.required ? ', required' : ''}</span> — ${escapeHtml(param.description || '')}</li>`;
      });

      let bodyBlock = '';
      const jsonSchema = op.requestBody?.content?.['application/json']?.schema;
      const example = jsonSchema?.example;
      if (jsonSchema) {
        bodyBlock = `<div class="label">Request body</div><pre class="code">${escapeHtml(JSON.stringify(example ?? { see: 'schema in /openapi.json' }, null, 2))}</pre>`;
      }

      let sseExample = '';
      const sseSchema = op.responses?.[200]?.content?.['text/event-stream']?.schema;
      if (sseSchema?.example) {
        sseExample = `<div class="label">Example event</div><pre class="code">${escapeHtml(sseSchema.example)}</pre>`;
      }

      const responseLines = Object.entries(op.responses || {})
        .map(([code, res]) => {
          const status = String(code).startsWith('2') ? 'ok' : 'err';
          const desc = res.description || (res.$ref ? 'Error response' : '');
          return `<li><span class="status ${status}">${escapeHtml(code)}</span> ${escapeHtml(desc)}</li>`;
        })
        .join('');

      blocks.push(`
        <article class="endpoint" id="${anchor}">
          <div class="endpoint-head">
            <span class="method big ${method.toLowerCase()}">${method}</span>
            <h3>${escapeHtml(op.summary || path)}</h3>
          </div>
          <div class="endpoint-path"><code>${escapeHtml(path)}</code> ${isPublic ? '<span class="pill public">Public</span>' : '<span class="pill auth">Bearer JWT</span>'}${op.security?.[0]?.webhookSignature ? '<span class="pill public">HMAC signature</span>' : ''}</div>
          <p class="desc">${inlineMarkdown(op.description || op.summary || '')}</p>
          ${params.length > 0 ? `<div class="label">Parameters</div><ul class="params">${params.join('')}</ul>` : ''}
          ${bodyBlock}
          ${sseExample}
          <div class="label">Responses</div>
          <ul class="responses">${responseLines}</ul>
        </article>`);
    }
    nav.push('</div>');
    sections.push(`<section class="group"><h2>${escapeHtml(tag)}</h2>${blocks.join('')}</section>`);
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tomato API Docs</title>
<style>
  :root { --bg:#0f1115; --panel:#171a21; --panel2:#1d212a; --text:#e8ebf1; --muted:#8e98aa; --border:#2a303c; --red:#ff5a4f; --red2:#ff7a59; --green:#4fd18b; --amber:#ffbd59; --blue:#6aa7ff; --purple:#b18cff; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); line-height:1.55; }
  a { color: inherit; text-decoration:none; }
  .layout { display:grid; grid-template-columns: 300px minmax(0,1fr); min-height:100vh; }
  aside { border-right:1px solid var(--border); padding:24px 18px 60px; position:sticky; top:0; height:100vh; overflow:auto; background:#12151b; }
  .brand { display:flex; align-items:center; gap:10px; font-weight:800; font-size:21px; margin-bottom:6px; }
  .brand .dot { width:24px; height:24px; border-radius:50%; background: radial-gradient(circle at 35% 30%, #ffb199, var(--red) 65%, #b3261e); box-shadow:0 0 22px rgba(255,90,79,.45); }
  .sub { color:var(--muted); font-size:12.5px; margin-bottom:18px; }
  .nav-group { margin:16px 0 22px; }
  .nav-title { font-size:11px; letter-spacing:.12em; text-transform:uppercase; color:var(--muted); margin-bottom:7px; }
  .nav-link { display:flex; gap:8px; align-items:center; padding:4px 6px; border-radius:7px; font-size:12.5px; color:#c6ccd8; }
  .nav-link:hover { background:var(--panel2); color:#fff; }
  .nav-path { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  main { padding:40px 48px 100px; max-width:1150px; width:100%; }
  .hero { background: linear-gradient(135deg, rgba(255,90,79,.16), rgba(255,122,89,.04) 55%, transparent); border:1px solid var(--border); border-radius:18px; padding:28px 30px; margin-bottom:30px; }
  .hero h1 { margin:0 0 6px; font-size:34px; letter-spacing:-.02em; }
  .hero p { color:#bbc3d1; margin:8px 0 0; }
  .quick { display:flex; gap:10px; flex-wrap:wrap; margin-top:16px; }
  .quick a { background:var(--panel2); border:1px solid var(--border); border-radius:9px; padding:7px 12px; font-size:13px; }
  .quick a:hover { border-color:var(--red); }
  .group { margin:34px 0; }
  .group > h2 { font-size:21px; margin:0 0 12px; letter-spacing:-.01em; }
  .endpoint { background:var(--panel); border:1px solid var(--border); border-radius:14px; padding:18px 20px; margin:14px 0; scroll-margin-top:20px; }
  .endpoint-head { display:flex; gap:11px; align-items:center; }
  .endpoint h3 { margin:0; font-size:16px; font-weight:650; }
  .endpoint-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:13.5px; margin:8px 0 10px; color:#d8deea; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .desc { color:#b8c0cf; font-size:13.5px; margin:8px 0 12px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:.9em; background:#232834; padding:2px 6px; border-radius:5px; color:#ffd7cd; }
  pre.code { background:#0b0d11; border:1px solid var(--border); border-radius:10px; padding:13px 15px; overflow:auto; font-size:12.5px; color:#cfe3ff; margin:6px 0 14px; }
  .label { font-size:11px; text-transform:uppercase; letter-spacing:.1em; color:var(--muted); margin:14px 0 6px; font-weight:700; }
  .method { display:inline-block; min-width:48px; text-align:center; padding:2px 6px; border-radius:6px; font-size:10.5px; font-weight:800; letter-spacing:.04em; color:#101216; flex:none; }
  .method.big { min-width:64px; padding:5px 8px; font-size:12px; }
  .method.get { background:#6aa7ff; } .method.post { background:#4fd18b; } .method.put, .method.patch { background:#ffbd59; } .method.delete { background:#ff7a80; }
  .pill { font-size:10.5px; padding:2px 8px; border-radius:99px; border:1px solid var(--border); }
  .pill.public { color:var(--green); border-color:rgba(79,209,139,.4); } .pill.auth { color:var(--amber); border-color:rgba(255,189,89,.35); }
  .params, .responses { margin:0 0 8px; padding-left:18px; font-size:13px; color:#b8c0cf; }
  .status { font-family:ui-monospace, monospace; font-size:11.5px; font-weight:700; padding:1px 6px; border-radius:5px; }
  .status.ok { background:rgba(79,209,139,.14); color:var(--green); } .status.err { background:rgba(255,90,79,.14); color:#ff8c84; }
  .muted { color:var(--muted); }
  @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } aside { position:static; height:auto; border-right:0; border-bottom:1px solid var(--border); } main { padding:24px 18px 60px; } }
</style>
</head>
<body>
<div class="layout">
  <aside>
    <div class="brand"><span class="dot"></span> Tomato API</div>
    <div class="sub">v${escapeHtml(spec.info.version)} · OpenAPI 3.0 · <a href="/openapi.json" style="text-decoration:underline">openapi.json</a></div>
    <div class="sub">Base URL: this deployment. Auth: <code>Authorization: Bearer &lt;JWT&gt;</code>.</div>
    ${nav.join('\n')}
  </aside>
  <main>
    <div class="hero">
      <h1>Tomato Backend API</h1>
      <p>Orders · async dispatch · rider locations · SSE tracking with live ETA · signed payment webhooks · grounded AI support.</p>
      <div class="quick">
        <a href="/api/health">GET /api/health</a>
        <a href="/openapi.json">OpenAPI JSON</a>
        <a href="#post-api-orders">Create order</a>
        <a href="#get-api-orders-id-track">SSE tracking</a>
        <a href="#post-api-support-ask">Support agent</a>
      </div>
    </div>
    <div class="endpoint">
      <div class="endpoint-head"><span class="method big post">AUTH</span><h3>Quick start</h3></div>
      <div class="label">1 · Get a token</div>
      <pre class="code">curl -s -X POST "$BASE/api/auth/login" -H 'Content-Type: application/json' \\
  -d '{"email":"customer@tomato.local","password":"&lt;see README&gt;"}'</pre>
      <div class="label">2 · Create an order (idempotent)</div>
      <pre class="code">curl -s -X POST "$BASE/api/orders" -H "Authorization: Bearer $TOKEN" \\
  -H 'Idempotency-Key: order-001' -H 'Content-Type: application/json' \\
  -d '{"restaurant_id":"&lt;restaurant id&gt;","items":[{"name":"Pizza","quantity":1,"price":12.5}]}'</pre>
      <div class="label">3 · Subscribe to tracking</div>
      <pre class="code">curl -N "$BASE/api/orders/&lt;order id&gt;/track?token=$TOKEN"</pre>
      <div class="label">4 · Errors</div>
      <pre class="code">{"error":{"code":"PAYMENT_REQUIRED","message":"The order cannot be accepted until payment has succeeded","request_id":"..."}}</pre>
    </div>
    ${sections.join('\n')}
  </main>
</div>
</body>
</html>`;
}

function resolveRef(ref) {
  const parts = ref.replace(/^#\//, '').split('/');
  let current = openApiSpec;
  for (const part of parts) current = current?.[part];
  return current || {};
}

export function renderLandingHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato Backend</title>
<style>
body{margin:0;font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#0f1115;color:#e8ebf1;display:grid;place-items:center;min-height:100vh}
.card{max-width:760px;padding:40px;margin:24px;background:#171a21;border:1px solid #2a303c;border-radius:20px}
h1{font-size:38px;margin:0 0 8px;letter-spacing:-.02em}.dot{display:inline-block;width:28px;height:28px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#ffb199,#ff5a4f 65%,#b3261e);vertical-align:-4px;margin-right:10px}
p{color:#b8c0cf;line-height:1.6}.links{display:flex;gap:10px;flex-wrap:wrap;margin-top:22px}
a{color:#fff;text-decoration:none;background:#1d212a;border:1px solid #2a303c;padding:9px 14px;border-radius:9px;font-size:14px}a:hover{border-color:#ff5a4f}
code{background:#232834;padding:2px 6px;border-radius:5px;color:#ffd7cd;font-size:.9em}
</style></head><body><div class="card">
<h1><span class="dot"></span>Tomato Backend</h1>
<p>Food delivery backend: orders, async dispatch worker, rider location ingestion, live SSE tracking with ETA, signed payment webhooks, and grounded AI support. One deployable, clear modules, PostgreSQL.</p>
<p>Start here: <code>GET /api/health</code> · <code>POST /api/auth/login</code> · <code>GET /docs</code> · <code>GET /openapi.json</code></p>
<div class="links"><a href="/docs">OpenAPI docs</a><a href="/openapi.json">openapi.json</a><a href="/api/health">Health</a></div>
</div></body></html>`;
}
