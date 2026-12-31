'use strict';
// Run in a staging copy of Haven assembled from the compose mounts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const express = require('express');
const sharp = createRequire(require.resolve('../pond-preview'))('sharp');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pond-preview-test-'));
process.env.HAVEN_DATA_DIR = dir;
process.env.JWT_SECRET = 'test-fixture-secret-only';
const { UPLOADS_DIR } = require('../src/paths');
const storage = require('../src/storage');
const { serveUploads, blockInternalUploads } = require('../src/storage/serve');
const media = require('../src/mediaProxy');
const db = require('../src/database').initDatabase();
const pond = require('../pond-preview');
const userId = db.prepare("INSERT INTO users(username,password_hash) VALUES ('preview-fixture', '')").run().lastInsertRowid;
const token = media.issueToken(userId);
const originalUrl = 'https://cdn.discordapp.com/attachments/1/2/photo.jpg?ex=one&hm=two';
const app = express();
let allow = true, origin, server, original, reads = 0;
const checked = { ...storage, getStream(...args) { reads++; return storage.getStream(...args); } };
app.use('/uploads', blockInternalUploads, serveUploads(checked, () => allow && 'private'));
const intervals = global.setInterval;
try {
  // The full server keeps its background auth sweeps alive indefinitely.
  global.setInterval = (...args) => intervals(...args).unref();
  require('../src/routes/link-preview')({ app });
} finally { global.setInterval = intervals; }
const get = (url, opts) => fetch(origin + url, opts);
const bytes = async res => Buffer.from(await res.arrayBuffer());
const photo = path.join(UPLOADS_DIR, 'photo.jpg');
test.before(async () => {
  const data = Buffer.alloc(1800 * 1200 * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13 + (i >> 7)) % 256;
  original = await sharp(data, { raw: { width: 1800, height: 1200, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  fs.writeFileSync(photo, original);
  media.get = url => url === originalUrl ? { type: 'image/jpeg', size: original.length, path: photo } : null;
  media.fetchAndCache = () => { throw new Error('test must never use upstream'); };
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => {
  server?.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
test('one conversion for concurrent requests, three sizes, original unchanged', async () => {
  const responses = await Promise.all([1, 2, 3].map(() => get('/uploads/photo.jpg?nagi_preview=960')));
  const results = await Promise.all(responses.map(bytes));
  assert.equal(reads, 1);
  assert.deepEqual(results[0], results[2]);
  for (const w of [160, 480, 960]) {
    const res = await get('/uploads/photo.jpg?nagi_preview=' + w);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('content-type'), 'image/webp');
    const output = await bytes(res);
    const info = await sharp(output).metadata();
    assert.equal(info.width, w);
    assert.equal(info.height, Math.round(w * 2 / 3));
    assert.ok(output.length < original.length);
  }
  assert.equal(reads, 3);
  const res = await get('/uploads/photo.jpg');
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(await bytes(res), original);
  assert.deepEqual(await bytes(await get('/uploads/photo.jpg?nagi_preview=3000')), original);
  assert.equal((await get('/uploads/photo.jpg', { headers: { Range: 'bytes=0-5' } })).status, 206);
});
test('authorization also applies on hits, internal and deleted files stay blocked', async () => {
  allow = false;
  try { assert.equal((await get('/uploads/photo.jpg?nagi_preview=960')).status, 404); }
  finally { allow = true; }
  assert.equal((await get('/uploads/deleted-attachments/photo.jpg?nagi_preview=160')).status, 404);
});
test('proxy keeps the signed source intact and checks token and account on cache hits', async () => {
  const url = '/api/media-proxy?url=' + encodeURIComponent(originalUrl);
  const preview = url + '&nagi_preview=480&mt=';
  assert.equal((await get(preview)).status, 401);
  assert.equal((await get(preview + token)).status, 200);
  const output = await bytes(await get(preview + token));
  assert.equal((await sharp(output).metadata()).width, 480);
  assert.deepEqual(await bytes(await get(url + '&mt=' + token)), original);
  db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(userId, userId);
  assert.equal((await get(preview + token)).status, 401);
});
test('skip stickers, GIF, APNG, tiny images, malformed input and oversized sources', async () => {
  for (const rel of ['stickers/s.png', 'movie.gif', 'icon.svg', 'file.bin']) {
    assert.equal(await pond.upload(checked, rel, { size: 333333 }, 160), null);
  }
  for (const [name, data] of [['tiny.jpg', original.subarray(0, 100)], ['bad.jpg', Buffer.alloc(15000)],
    ['moving.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('acTL'), Buffer.alloc(15000)])]]) {
    fs.writeFileSync(path.join(UPLOADS_DIR, name), data);
    assert.deepEqual(await bytes(await get('/uploads/' + name + '?nagi_preview=160')), data);
  }
  assert.equal(await pond.upload(checked, 'huge.jpg', { size: 99 * 1024 * 1024 }, 160), null);
});
test('soft-delete invalidates hot variants, restore reads source again', async () => {
  assert.ok(await storage.softDelete('photo.jpg'));
  assert.equal((await get('/uploads/photo.jpg?nagi_preview=960')).status, 404);
  await storage.restore('photo.jpg');
  const before = reads;
  const res = await get('/uploads/photo.jpg?nagi_preview=960');
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(reads, before + 1);
  await storage.remove('photo.jpg');
  assert.equal((await get('/uploads/photo.jpg?nagi_preview=960')).status, 404);
});
