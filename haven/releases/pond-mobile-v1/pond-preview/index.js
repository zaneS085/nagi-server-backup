'use strict';

// Derived bytes live only in this bounded process cache. The caller must
// authorize and stat the original on every request, including cache hits.
const fs = require('node:fs/promises');
const { buffer } = require('node:stream/consumers');
let sharp;
try {
  sharp = require('sharp');
  sharp.concurrency(1);
  sharp.cache(false);
} catch {
  // An incomplete native-dependency restore must not stop chat or Ferry.
  sharp = null;
  console.warn('[pond-preview] WebP encoder unavailable, serving originals');
}
const MAX_SOURCE = 16 * 1024 * 1024;
const MAX_CACHE = 32 * 1024 * 1024;
const cache = new Map(), pending = new Map();
let bytes = 0, tail = Promise.resolve();

function requested(req) {
  const width = req.query?.nagi_preview;
  return sharp && typeof width === 'string' && /^(160|480|960)$/.test(width) ? Number(width) : 0;
}

function drop(key) {
  bytes -= cache.get(key)?.length || 0;
  cache.delete(key);
}

function invalidate(rel) {
  const prefix = 'upload:' + rel + '\n';
  for (const key of cache.keys()) if (key.startsWith(prefix)) drop(key);
  for (const key of pending.keys()) if (key.startsWith(prefix)) pending.delete(key);
}

async function encode(input, width) {
  if (!input || input.length > MAX_SOURCE) return null;
  // Never send SVG / arbitrary files to a decoder. Keep animated images
  // intact, including APNG (some libvips builds report just one PNG page).
  const png = input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpg = input[0] === 255 && input[1] === 216 && input[2] === 255;
  const webp = input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP';
  if (!(png || jpg || webp) || (png && input.includes('acTL'))) return null;
  const img = sharp(input, { limitInputPixels: 48000000, failOn: 'error' });
  const meta = await img.metadata();
  if (meta.pages > 1 || !['jpeg', 'png', 'webp'].includes(meta.format)) return null;
  const output = await img.rotate().resize({
    width, height: width * 2, fit: 'inside', withoutEnlargement: true
  }).webp({ quality: 79, effort: 3 }).timeout({ seconds: 4 }).toBuffer();
  return output.length < input.length ? output : null;
}

// Limit concurrent native work on the two-core host. Only the active job
// reads bytes. Failed conversions and overload fall back to normal delivery.
function preview(key, size, width, read) {
  if (!width || !Number.isSafeInteger(size) || size < 12 * 1024 || size > MAX_SOURCE) return null;
  if (cache.has(key)) {
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  }
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 16) return null;
  const job = tail.then(async () => {
    if (pending.get(key) !== job) return null;
    const output = await encode(await read(), width);
    if (pending.get(key) !== job) return null;
    cache.set(key, output);
    bytes += output?.length || 0;
    while (cache.size > 512 || bytes > MAX_CACHE) drop(cache.keys().next().value);
    return output;
  }).catch(() => null).finally(() => {
    if (pending.get(key) === job) pending.delete(key);
  });
  tail = job;
  pending.set(key, job);
  return job;
}

function upload(storage, rel, meta, width) {
  if (!/^[\w.-]+\.(?:png|jpe?g|webp)$/i.test(rel)) return null;
  return preview('upload:' + rel + '\n' + meta.etag + ':' + width, meta.size, width, async () => {
    const source = await storage.getStream(rel, {});
    if (!source || source.size !== meta.size || source.etag !== meta.etag) {
      source?.stream.destroy();
      return null;
    }
    return buffer(source.stream);
  });
}

async function proxy(item, width) {
  if (!/^image\/(?:png|jpeg|webp)$/.test(item.type)) return null;
  const stat = await fs.stat(item.path);
  return preview('proxy:' + item.path + '\n' + stat.mtimeMs + ':' + width, stat.size, width,
    () => fs.readFile(item.path));
}

module.exports = { requested, invalidate, upload, proxy };
