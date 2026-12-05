import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server.js';

// A valid empty ZIP central directory. No archive contents are ever extracted.
const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-drop-test-'));
  const servers = [];
  const start = async () => {
    const app = await createApp({ dataDir: root, ...options });
    const server = app.listen(0, '127.0.0.1'); servers.push(server); await once(server, 'listening');
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  };
  t.after(async () => {
    for (const server of servers) { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
    assert.ok(path.resolve(root).startsWith(path.join(os.tmpdir(), 'zip-drop-test-')));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, start, ...(await start()) };
}
function form(filename = 'архив.zip', comment = 'Описание архива', bytes = zip) {
  const body = new FormData(); body.append('comment', comment); body.append('archive', new Blob([bytes]), filename); return body;
}
test('anonymous upload, Russian filename, comment, download, range, restart and share page', async t => {
  const f = await fixture(t);
  const comment = '<img src=x onerror=alert(1)>\nДанные для скачивания';
  const response = await fetch(`${f.base}/api/files`, { method: 'POST', body: form('Мой архив.zip', comment) });
  assert.equal(response.status, 201); const record = await response.json();
  assert.equal(record.name, 'Мой архив.zip'); assert.equal(record.comment, comment); assert.equal(record.size, zip.length);
  const download = await fetch(`${f.base}/api/files/${record.id}/download`);
  assert.equal(download.status, 200); assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), zip);
  const range = await fetch(`${f.base}/api/files/${record.id}/download`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), zip.subarray(0, 4));
  const listing = await (await fetch(`${f.base}/api/files?q=${encodeURIComponent('Мой архив')}`)).json(); assert.equal(listing.matches, 1);
  f.server.closeAllConnections(); await new Promise(resolve => f.server.close(resolve));
  const restarted = await f.start();
  const restored = await (await fetch(`${restarted.base}/api/files/${record.id}`)).json(); assert.deepEqual(restored, record);
  const page = await fetch(`${restarted.base}/f/${record.id}`); assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await page.text()).includes(comment), false);
});
test('invalid archive, wrong extension, missing file, overlong comment leave no records or temporary uploads', async t => {
  const f = await fixture(t);
  const attempts = [form('fake.zip', '', Buffer.from('not a zip')), form('script.html'), form('ok.zip', 'x'.repeat(2001)), new FormData()];
  for (const body of attempts) assert.equal((await fetch(`${f.base}/api/files`, { method: 'POST', body })).status, 400);
  const data = await (await fetch(`${f.base}/api/files`)).json(); assert.equal(data.total, 0);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'incoming')), []);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'archives')), []);
});
test('size limit and storage quota are enforced with cleanup', async t => {
  const f = await fixture(t, { maxUploadBytes: 30, maxStorageBytes: 100000 });
  assert.equal((await fetch(`${f.base}/api/files`, { method: 'POST', body: form('large.zip', '', Buffer.alloc(40)) })).status, 413);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'incoming')), []);
  const small = await fixture(t, { maxUploadBytes: 30, maxStorageBytes: 10 });
  assert.equal((await fetch(`${small.base}/api/files`, { method: 'POST', body: form() })).status, 507);
});
test('same filenames create independent archives; untrusted origin and unknown IDs are rejected', async t => {
  const f = await fixture(t);
  const ids = [];
  for (const comment of ['Первый', 'Второй']) {
    const response = await fetch(`${f.base}/api/files`, { method: 'POST', body: form('same.zip', comment) }); assert.equal(response.status, 201); ids.push((await response.json()).id);
  }
  assert.notEqual(ids[0], ids[1]);
  assert.equal((await fetch(`${f.base}/api/files`, { method: 'POST', headers: { Origin: 'https://another.example' }, body: form() })).status, 403);
  assert.equal((await fetch(`${f.base}/api/files/not-an-id/download`)).status, 404);
  const listing = await (await fetch(`${f.base}/api/files`)).json(); assert.equal(listing.total, 2);
});
