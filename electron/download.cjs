'use strict';

/**
 * Installer download for the update flow.
 *
 * The release manifest already carries the dmg's size and sha256; this module fetches the
 * same site URL the download page serves, in parallel HTTP ranges (four connections for
 * a full-size dmg), writes the pieces into one preallocated `.part` file, verifies the
 * digest and only then renames it into the system Downloads folder. Nothing goes through
 * the browser, so "update" never means "find the dmg in your browser's download shelf".
 *
 * `fetchImpl` is injected (the main process passes Electron's `net.fetch`, which honours
 * the system proxy) so the assembly logic stays testable without Electron.
 */

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, open, rename, stat, unlink } = require('node:fs/promises');
const path = require('node:path');

const RANGE_THREADS = 4;
const SMALL_FILE_THREADS = 2;
const SMALL_FILE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const RETRIES = 2;

/** Byte ranges for one installer: four threads when the file is worth splitting. */
function planRanges(size) {
  const bytes = Number(size) || 0;
  if (bytes <= 0) return [];

  const threads = bytes >= SMALL_FILE_BYTES ? RANGE_THREADS : SMALL_FILE_THREADS;
  const chunk = Math.ceil(bytes / threads);
  const ranges = [];
  for (let index = 0; index < threads; index += 1) {
    const start = index * chunk;
    if (start >= bytes) break;
    ranges.push({ start, end: Math.min(bytes - 1, start + chunk - 1) });
  }
  return ranges;
}

function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Combine the caller's abort signal with a per-request timeout. */
function requestSignal(signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  return signal;
}

/**
 * Fetch one byte range and write it at `offset`; retries transient failures.
 * `onBytes` receives the delta, including a negative delta when a retry starts over.
 */
async function fetchRange({ url, start, end, offset, size, handle, signal, fetchImpl, onBytes }) {
  const expected = end - start + 1;
  let lastError;

  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    if (signal && signal.aborted) throw new Error('已取消下载');
    let written = 0;
    let reader = null;
    try {
      const response = await fetchImpl(url, {
        headers: {
          Range: `bytes=${start}-${end}`,
          'Accept-Encoding': 'identity',
          Accept: 'application/octet-stream',
        },
        signal: requestSignal(signal),
        cache: 'no-store',
      });
      if (response.status === 200) {
        throw new Error('服务器未按分片响应，无法多线程下载');
      }
      if (response.status !== 206) {
        throw new Error(`分片请求失败：HTTP ${response.status}`);
      }

      const contentRange = String(response.headers.get('content-range') || '');
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
      if (!match || Number(match[1]) !== start || Number(match[2]) !== end) {
        throw new Error(`分片范围不匹配：${contentRange || '缺少 Content-Range'}`);
      }
      if (Number(match[3]) !== size) {
        throw new Error(`安装包大小与清单不一致：${match[3]}/${size}`);
      }

      reader = response.body.getReader();
      let position = offset;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await handle.write(value, 0, value.length, position);
        position += value.length;
        written += value.length;
        onBytes(value.length);
      }
      if (written !== expected) throw new Error(`分片长度不足：${written}/${expected}`);
      return;
    } catch (error) {
      lastError = error;
      if (reader) await reader.cancel().catch(() => null);
      // A half-written range must not count towards progress when it starts over.
      if (written > 0) onBytes(-written);
      if (signal && signal.aborted) throw error;
      if (attempt === RETRIES) break;
      await new Promise((done) => setTimeout(done, 700 * attempt));
    }
  }

  throw lastError;
}

/**
 * Download (or reuse) the installer for one release.
 * Resolves `{ path, bytes, reused }`; the digest is always verified before a path is
 * returned, so a truncated or mis-assembled dmg never reaches the Downloads folder.
 */
async function downloadInstaller({
  url,
  name,
  size,
  sha256,
  dir,
  fetchImpl = globalThis.fetch,
  signal,
  onProgress,
}) {
  const bytes = Number(size) || 0;
  const digest = String(sha256 || '').toLowerCase();
  if (!url || !name || bytes <= 0 || !digest) throw new Error('更新清单缺少安装包信息');
  if (!dir) throw new Error('缺少下载目录');
  if (typeof fetchImpl !== 'function') throw new Error('缺少网络请求实现');

  await mkdir(dir, { recursive: true });
  const filename = path.basename(String(name));
  const finalPath = path.join(dir, filename);
  const partPath = `${finalPath}.part`;

  // A previous run may have finished (or the user checked again); hashing is cheaper
  // than downloading a 120 MB dmg twice.
  try {
    const existing = await stat(finalPath);
    if (existing.size === bytes && (await sha256Of(finalPath)) === digest) {
      return { path: finalPath, bytes, reused: true };
    }
  } catch {
    // Missing file: download it.
  }

  if (signal && signal.aborted) throw new Error('已取消下载');

  await unlink(partPath).catch(() => null);
  const handle = await open(partPath, 'w+');
  let closed = false;
  const closeHandle = async () => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => null);
  };

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
  }

  let received = 0;
  const onBytes = (count) => {
    received = Math.max(0, received + count);
    onProgress?.(received, bytes);
  };
  const jobs = [];

  try {
    await handle.truncate(bytes);
    for (const { start, end } of planRanges(bytes)) {
      jobs.push(
        fetchRange({
          url,
          start,
          end,
          offset: start,
          size: bytes,
          handle,
          signal: controller.signal,
          fetchImpl,
          onBytes,
        }),
      );
    }
    await Promise.all(jobs);
    await handle.sync();

    if ((await handle.stat()).size !== bytes) throw new Error('下载文件长度与清单不一致');
    const actual = await sha256Of(partPath);
    if (actual !== digest) throw new Error('下载文件校验失败（sha256 不一致）');

    // Windows cannot rename a file that still has an open handle.
    await closeHandle();
    await unlink(finalPath).catch(() => null);
    await rename(partPath, finalPath);
    return { path: finalPath, bytes, reused: false };
  } catch (error) {
    controller.abort();
    // Let the other ranges settle before the handle is closed, so no write lands on a
    // closed descriptor.
    await Promise.allSettled(jobs).catch(() => null);
    await closeHandle();
    await unlink(partPath).catch(() => null);
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', abort);
    await closeHandle();
  }
}

module.exports = { downloadInstaller, planRanges, sha256Of };
