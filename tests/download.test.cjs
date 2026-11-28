'use strict';

/**
 * The update download must never hand a truncated or mis-assembled dmg to the user.
 * These tests drive the range assembly with a fake fetch, so the failure modes are the
 * same as the real one: wrong status, wrong Content-Range, wrong digest, abort.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { downloadInstaller, planRanges } = require('../electron/download.cjs');

const SIZE = 9000;
const PAYLOAD = new Uint8Array(SIZE).map((_, index) => (index * 31 + 7) % 256);
const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

/** A tiny ranged server: returns exactly the bytes the Range header asks for. */
function rangeServer(data, options = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const header = String(init.headers.Range || '');
    calls.push(header);

    const match = /^bytes=(\d+)-(\d+)$/.exec(header);
    if (!match) return new Response(null, { status: 206 });

    const start = Number(match[1]);
    const end = Number(match[2]);
    if (options.ignoreRange) return new Response(null, { status: 200 });

    const slice = data.slice(start, end + 1);
    if (options.corrupt && slice.length > 0) slice[0] ^= 0xff;
    return new Response(slice, {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${data.length}` },
    });
  };
  return { fetchImpl, calls };
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'miaomiao-update-'));
}

async function cleanup(dir) {
  await fs.rm(dir, { recursive: true, force: true });
}

function request(overrides = {}) {
  return {
    url: 'https://example.test/api/download?arch=arm64&v=1.0.0',
    name: 'miaomiao.dmg',
    size: SIZE,
    sha256: SHA,
    ...overrides,
  };
}

test('planRanges covers a large installer with four contiguous ranges', () => {
  const bytes = 10 * 1024 * 1024;
  const ranges = planRanges(bytes);
  assert.equal(ranges.length, 4);
  assert.equal(ranges[0].start, 0);
  assert.equal(ranges.at(-1).end, bytes - 1);
  for (let index = 1; index < ranges.length; index += 1) {
    assert.equal(ranges[index].start, ranges[index - 1].end + 1);
  }
});

test('planRanges keeps two ranges for a small installer', () => {
  assert.equal(planRanges(SIZE).length, 2);
  assert.deepEqual(planRanges(0), []);
});

test('downloadInstaller assembles ranges, verifies the digest and renames the part file', async () => {
  const dir = await tempDir();
  const { fetchImpl, calls } = rangeServer(PAYLOAD);
  const progress = [];

  try {
    const result = await downloadInstaller({
      ...request(),
      dir,
      fetchImpl,
      onProgress: (received) => progress.push(received),
    });

    assert.equal(result.path, path.join(dir, 'miaomiao.dmg'));
    assert.equal(result.reused, false);
    assert.equal(calls.length, 2);

    const saved = await fs.readFile(result.path);
    assert.equal(saved.length, SIZE);
    assert.equal(createHash('sha256').update(saved).digest('hex'), SHA);
    assert.equal(progress.at(-1), SIZE);
    await assert.rejects(fs.stat(`${result.path}.part`), /ENOENT/);

    // A second run reuses the verified file instead of downloading 120 MB again.
    const again = await downloadInstaller({ ...request(), dir, fetchImpl });
    assert.equal(again.reused, true);
    assert.equal(calls.length, 2);
  } finally {
    await cleanup(dir);
  }
});

test('a digest mismatch rejects and leaves no installer behind', async () => {
  const dir = await tempDir();
  const { fetchImpl } = rangeServer(PAYLOAD, { corrupt: true });

  try {
    await assert.rejects(
      downloadInstaller({ ...request(), dir, fetchImpl }),
      /sha256/,
    );
    await assert.rejects(fs.stat(path.join(dir, 'miaomiao.dmg')), /ENOENT/);
    await assert.rejects(fs.stat(path.join(dir, 'miaomiao.dmg.part')), /ENOENT/);
  } finally {
    await cleanup(dir);
  }
});

test('a server that ignores Range is rejected instead of assembled wrongly', async () => {
  const dir = await tempDir();
  const { fetchImpl } = rangeServer(PAYLOAD, { ignoreRange: true });

  try {
    await assert.rejects(
      downloadInstaller({ ...request(), dir, fetchImpl }),
      /分片/,
    );
  } finally {
    await cleanup(dir);
  }
});

test('an already-aborted signal writes nothing', async () => {
  const dir = await tempDir();
  const { fetchImpl, calls } = rangeServer(PAYLOAD);
  const controller = new AbortController();
  controller.abort();

  try {
    await assert.rejects(
      downloadInstaller({ ...request(), dir, fetchImpl, signal: controller.signal }),
      /取消/,
    );
    assert.equal(calls.length, 0);
  } finally {
    await cleanup(dir);
  }
});

test('a manifest without a digest is refused before any network call', async () => {
  const dir = await tempDir();
  const { fetchImpl, calls } = rangeServer(PAYLOAD);

  try {
    await assert.rejects(
      downloadInstaller({ ...request({ sha256: '' }), dir, fetchImpl }),
      /缺少安装包信息/,
    );
    assert.equal(calls.length, 0);
  } finally {
    await cleanup(dir);
  }
});
