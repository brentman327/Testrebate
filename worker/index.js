/**
 * Portal API for the Appliance Rebate Portal.
 *
 *   GET    /api/state          -> { brands: [...] | null }
 *   PUT    /api/state          <- { brands: [...] }
 *   POST   /api/files?name=... <- raw file body, returns { fileId, url }
 *   GET    /api/files/<id>     -> the stored file
 *   DELETE /api/files/<id>     -> deletes the stored file
 *
 * Page metadata lives in D1 so every device sees the same brands, names and
 * page order; the PNG/PDF files themselves live in R2.
 */

const STATE_KEY = 'brands';
const MAX_STATE_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'application/pdf'];

let schemaReady = false;

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  });
}

function cleanId(value) {
  return typeof value === 'string' && value ? value.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) : '';
}

function cleanPath(value) {
  return typeof value === 'string' && value ? value.replace(/[^A-Za-z0-9._\-\/]/g, '').slice(0, 200) : '';
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)'
  ).run();
  schemaReady = true;
}

async function readState(env) {
  await ensureSchema(env);
  const row = await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(STATE_KEY).first();
  if (!row || typeof row.value !== 'string') return null;
  try {
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null;
  }
}

async function writeState(env, brands) {
  await ensureSchema(env);
  await env.DB.prepare(
    'INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind(STATE_KEY, JSON.stringify(brands), new Date().toISOString()).run();
}

/** Keep only fields we use, and drop pages that point at nothing. */
function sanitizeBrands(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 200) return null;
  const brands = [];

  for (const brand of input) {
    if (!brand || typeof brand.id !== 'string' || typeof brand.name !== 'string') return null;
    if (!Array.isArray(brand.pages)) return null;

    const pages = [];
    for (const page of brand.pages) {
      if (!page || typeof page.id !== 'string') return null;
      const entry = {
        id: page.id.slice(0, 80),
        name: typeof page.name === 'string' ? page.name.slice(0, 200) : '',
        kind: page.kind === 'pdf' ? 'pdf' : 'image'
      };
      const fileId = cleanId(page.fileId);
      const path = fileId ? '' : cleanPath(page.path);
      if (fileId) entry.fileId = fileId;
      else if (path) entry.path = path;
      else continue;
      pages.push(entry);
    }

    brands.push({
      id: brand.id.slice(0, 80),
      name: brand.name.slice(0, 120),
      pages: pages
    });
  }

  return brands;
}

async function handleState(request, env) {
  if (request.method === 'GET') {
    return json({ brands: await readState(env) });
  }

  if (request.method === 'PUT' || request.method === 'POST') {
    const text = await request.text();
    if (text.length > MAX_STATE_BYTES) return json({ error: 'The page list is too large.' }, 413);

    let body;
    try {
      body = JSON.parse(text);
    } catch (err) {
      return json({ error: 'Expected JSON.' }, 400);
    }

    const brands = sanitizeBrands(body && body.brands);
    if (!brands) return json({ error: 'The page list is not valid.' }, 400);

    await writeState(env, brands);
    return json({ ok: true, brands: brands });
  }

  return json({ error: 'Method not allowed.' }, 405);
}

async function handleUpload(request, env, url) {
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  const declaredType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const name = (url.searchParams.get('name') || '').slice(0, 200);
  const looksPdf = /\.pdf$/i.test(name);
  const looksImage = /\.(png|jpe?g)$/i.test(name);

  let contentType = ALLOWED_TYPES.indexOf(declaredType) !== -1 ? declaredType : '';
  if (!contentType) {
    if (looksPdf) contentType = 'application/pdf';
    else if (looksImage) contentType = declaredType.indexOf('jpeg') !== -1 ? 'image/jpeg' : 'image/png';
  }
  if (ALLOWED_TYPES.indexOf(contentType) === -1) {
    return json({ error: 'Only PNG, JPEG and PDF files can be uploaded.' }, 415);
  }

  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_FILE_BYTES) return json({ error: 'That file is larger than 25 MB.' }, 413);

  const bytes = await request.arrayBuffer();
  if (!bytes || bytes.byteLength === 0) return json({ error: 'The file was empty.' }, 400);
  if (bytes.byteLength > MAX_FILE_BYTES) return json({ error: 'That file is larger than 25 MB.' }, 413);

  const fileId = crypto.randomUUID();
  await env.FILES.put(fileId, bytes, {
    httpMetadata: { contentType: contentType, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata: { name: name || fileId }
  });

  return json({ fileId: fileId, url: '/api/files/' + fileId, name: name, kind: contentType === 'application/pdf' ? 'pdf' : 'image' });
}

async function handleFile(request, env, fileId) {
  if (!fileId) return json({ error: 'Not found.' }, 404);

  if (request.method === 'DELETE') {
    await env.FILES.delete(fileId);
    return json({ ok: true });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'Method not allowed.' }, 405);
  }

  const object = await env.FILES.get(fileId);
  if (!object) return json({ error: 'Not found.' }, 404);

  const headers = new Headers();
  headers.set('content-type', (object.httpMetadata && object.httpMetadata.contentType) || 'application/octet-stream');
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('etag', object.httpEtag);
  headers.set('x-content-type-options', 'nosniff');
  return new Response(request.method === 'HEAD' ? null : object.body, { headers: headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/api/state') return await handleState(request, env);
      if (path === '/api/files') return await handleUpload(request, env, url);
      if (path.indexOf('/api/files/') === 0) {
        const fileId = cleanId(decodeURIComponent(path.slice('/api/files/'.length)));
        if (!fileId) return json({ error: 'Not found.' }, 404);
        return await handleFile(request, env, fileId);
      }
      if (path.indexOf('/api/') === 0) return json({ error: 'Not found.' }, 404);
    } catch (err) {
      return json({ error: 'The portal could not handle that request.', detail: String((err && err.message) || err) }, 500);
    }

    return env.ASSETS.fetch(request);
  }
};
