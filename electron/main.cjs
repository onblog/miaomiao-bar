'use strict';

/**
 * miaomiao-bar — macOS menu bar shell.
 *
 * The app has no dock icon and no main window: a tray icon owns a single
 * frameless panel that is positioned right below it. This file owns window
 * lifecycle, tray, shortcuts and the IPC surface; clipboard reading lives in
 * clipboard.cjs, the tools in actions/, and history/settings in their own
 * Electron-free modules.
 */

const {
  app,
  BrowserWindow,
  net,
  Menu,
  dialog,
  Notification,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  safeStorage,
  systemPreferences,
  screen,
  shell,
} = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const clipboardBridge = require('./clipboard.cjs');
const actions = require('./actions/index.cjs');
const { downloadInstaller } = require('./download.cjs');
const { HistoryStore } = require('./history.cjs');
const { SettingsStore } = require('./settings.cjs');
const { ClipboardWatcher } = require('./watcher.cjs');
const { BucketStore } = require('./storage.cjs');
const sigv4 = require('./sigv4.cjs');

// 官网地址在打包时写进 electron/site.json（见 tools/write-site-origin.cjs），
// 仓库里不写死线上域名；SITE_URL 环境变量仍然优先，方便本地指向别的站点。
const { siteOrigin, contactEmail } = require('./site-origin.cjs');

const SITE_ORIGIN = siteOrigin();
const CONTACT_EMAIL = contactEmail();
const STATS_URL = `${SITE_ORIGIN}/api/ping`;

/**
 * The manifest request is this app's only outbound call besides the launch ping, and it had no
 * timeout and no retry: on a slow dual-stack network one stalled connection looked exactly like
 * "no update server". net.fetch goes through Chromium (so system proxy and Happy Eyeballs are
 * already handled); give it real time and one retry on top.
 */
const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_ATTEMPTS = 2;
const RETRY_DELAY_MS = 1200;

/** The error code worth showing a human; Chromium and Node hide it in different places. */
function networkCode(error) {
  const cause = error && error.cause;
  const nested = cause && Array.isArray(cause.errors) ? cause.errors[0] : null;
  return String(
    (nested && nested.code) ||
      (cause && cause.code) ||
      (error && error.code) ||
      (error && error.name) ||
      'network',
  );
}

async function requestWithRetry(url, init) {
  let lastError;
  for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt += 1) {
    try {
      return await net.fetch(url, { ...(init || {}), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      lastError = error;
      if (attempt < REQUEST_ATTEMPTS) await new Promise((done) => setTimeout(done, RETRY_DELAY_MS));
    }
  }
  throw lastError;
}

const PANEL_WIDTH = 420;
const PANEL_HEIGHT = 700;
const PANEL_MARGIN = 6;
const PANEL_EDGE = 8;
const THUMB_WIDTH = 96;

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const projectRoot = path.join(__dirname, '..');

/** @type {Tray | null} */
let tray = null;
/** @type {BrowserWindow | null} */
let panel = null;
let quitting = false;
/** Clipboard contents from before the last action, so it can be undone. */
let undoSource = null;

/** @type {HistoryStore | null} */
let history = null;
/** @type {SettingsStore | null} */
let settings = null;
/** @type {ClipboardWatcher | null} */
let watcher = null;
/** @type {BucketStore | null} */
let buckets = null;

function trayImage() {
  const image = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  // Template images are recoloured by macOS, so one monochrome file works in
  // both light and dark menu bars.
  image.setTemplateImage(true);
  return image;
}

function createPanel() {
  panel = new BrowserWindow({
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: true,
    hasShadow: true,
    roundedCorners: true,
    // The sticker look paints its own paper; no window material behind it.
    vibrancy: undefined,
    visualEffectState: 'active',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  if (isDev) {
    panel.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    panel.loadFile(path.join(projectRoot, 'dist', 'index.html'));
  }

  // The renderer polls the clipboard only while it is on screen.
  panel.on('show', () => panel?.webContents.send('panel:visibility', true));
  panel.on('hide', () => panel?.webContents.send('panel:visibility', false));

  // Clicking anywhere else on the desktop dismisses the panel, like every
  // other menu bar popover on macOS.
  panel.on('blur', () => {
    if (!panel.webContents.isDevToolsOpened()) hidePanel();
  });

  panel.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      hidePanel();
    }
  });
}

function positionPanel() {
  if (!tray || !panel) return;

  const bounds = tray.getBounds();
  const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
  const area = display.workArea;

  const centered = Math.round(bounds.x + bounds.width / 2 - PANEL_WIDTH / 2);
  const x = Math.max(
    area.x + PANEL_EDGE,
    Math.min(centered, area.x + area.width - PANEL_WIDTH - PANEL_EDGE),
  );
  const y = Math.round(bounds.y + bounds.height + PANEL_MARGIN);

  panel.setPosition(x, y, false);
}

function showPanel() {
  if (!panel) return;
  positionPanel();
  panel.show();
  panel.focus();
}

function hidePanel() {
  if (panel?.isVisible()) panel.hide();
}

function togglePanel() {
  if (panel?.isVisible()) hidePanel();
  else showPanel();
}

function contextMenu() {
  return Menu.buildFromTemplate([
    { label: '打开喵喵剪贴板', click: showPanel },
    { label: '设置…', click: () => openSettings() },
    { type: 'separator' },
    {
      label: '官网',
      click: () => shell.openExternal(SITE_ORIGIN || 'https://github.com/onblog/miaomiao-bar'),
    },
    {
      label: 'GitHub',
      click: () => shell.openExternal('https://github.com/onblog/miaomiao-bar'),
    },
    { type: 'separator' },
    { label: `版本 ${app.getVersion()}`, enabled: false },
    { label: '退出', accelerator: 'Command+Q', click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip('喵喵剪贴板 · Miaomiao Bar');
  tray.on('click', togglePanel);
  tray.on('right-click', () => tray.popUpContextMenu(contextMenu()));
}

/** Ask the renderer to switch to a named view (used by the tray menu). */
function openSettings() {
  showPanel();
  panel?.webContents.send('panel:view', 'settings');
}

/* ---------- history ---------- */

async function thumbOf(buffer) {
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) return { thumb: null, width: null, height: null };

  const { width, height } = image.getSize();
  return {
    thumb: image.resize({ width: Math.min(THUMB_WIDTH, width) }).toPNG(),
    width,
    height,
  };
}

async function recordItem(entry) {
  if (!history || !settings?.get().historyEnabled) return null;

  if (entry.kind === 'text') return history.addText(entry.text);

  const { thumb, width, height } = await thumbOf(entry.buffer);
  return history.addImage({ buffer: entry.buffer, thumb, width, height, mime: entry.mime });
}

async function historyList() {
  if (!history) return [];
  const items = history.list();

  // Thumbnails are only shipped to the renderer when the full list is opened.
  const out = [];
  for (const item of items) {
    if (!item.thumbFile) {
      out.push({ ...item, thumb: null });
      continue;
    }
    const buffer = await history.readThumb(item.id);
    out.push({
      ...item,
      thumb: buffer ? `data:image/png;base64,${buffer.toString('base64')}` : null,
    });
  }
  return out;
}

async function restoreHistory(id) {
  if (!history) return { ok: false, error: 'not_found' };

  const payload = await history.read(id);
  if (!payload) return { ok: false, error: 'not_found' };

  if (payload.kind === 'text') {
    await clipboardBridge.writeText(payload.text);
    watcher?.expectText(payload.text);
  } else {
    await clipboardBridge.writeImage(payload);
    watcher?.skipNextImage();
  }

  return { ok: true };
}

/* ---------- open in Preview ---------- */

/**
 * No editor window any more: Preview already annotates, crops and rotates, and
 * whatever the user copies there comes straight back to the clipboard. We only
 * need to drop the pixels in a temp file and ask macOS to open it.
 */
async function openInPreview(image) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(app.getPath('temp'), `miaomiao-bar-open-${stamp}.png`);
    await fs.writeFile(file, image.buffer);
    const error = await shell.openPath(file);
    return error ? { ok: false, error } : { ok: true, file };
  } catch (error) {
    console.error('opening the image failed', error);
    return { ok: false, error: 'open_failed' };
  }
}

/* ---------- uploads ---------- */

async function uploadImage(image) {
  const bucket = buckets?.active();
  if (!bucket) return { ok: false, error: 'no_bucket' };

  const key = sigv4.objectKey({ buffer: image.buffer, mime: image.mime });
  const result = await sigv4.putObject({
    endpoint: bucket.endpoint,
    region: bucket.region,
    bucket: bucket.bucketName,
    key,
    body: image.buffer,
    contentType: image.mime || 'image/png',
    accessKey: bucket.accessKey,
    secretKey: bucket.secret,
    pathStyle: bucket.pathStyle,
    publicBase: bucket.publicBase || undefined,
  });

  if (!result.ok) {
    console.error('upload failed', result.status, result.error);
    return { ok: false, error: 'upload_failed' };
  }

  return { ok: true, url: result.url };
}

async function saveImageToDownloads(image) {
  const pad = (value) => String(value).padStart(2, '0');
  const now = new Date();
  const name = [
    'miaomiao-bar',
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  ].join('-');

  const file = path.join(app.getPath('downloads'), `${name}.png`);
  await fs.writeFile(file, image.buffer);
  return file;
}

/** Everything an action needs from the outside world. */
/* ---------- anonymous launch signal ---------- */

/**
 * A random id, generated here and stored next to the settings.
 *
 * Nothing links it to a person: no IP is stored, no user agent, no hardware.
 * Deleting the app (or this file) removes the identity with it.
 */
function deviceId() {
  const file = path.join(app.getPath('userData'), 'device.json');
  try {
    const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    if (typeof parsed?.id === 'string' && parsed.id.length === 36) return parsed.id;
  } catch {
    /* first launch */
  }

  const id = randomUUID();
  try {
    fsSync.writeFileSync(file, JSON.stringify({ id }), 'utf8');
  } catch (error) {
    console.error('[stats] could not persist the device id:', error);
  }
  return id;
}

/** One ping per launch, silently skipped when the user turned reporting off. */
async function reportLaunch() {
  if (!SITE_ORIGIN) return;
  if (settings?.get().telemetry === false) return;

  try {
    await net.fetch(STATS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device: deviceId() }),
    });
  } catch {
    // Offline is normal and never worth surfacing.
  }
}

function actionContext() {
  return {
    hasBucket: Boolean(buckets?.hasActive()),
    linkFormat: settings?.get().linkFormat ?? 'url',
    upload: uploadImage,
    saveFile: saveImageToDownloads,
    openInPreview: (image) => openInPreview(image),
  };
}

/* ---------- IPC surface ---------- */

/**
 * Everything the panel needs in one round trip: what is on the clipboard, what
 * it can become, whether the last action can still be undone, and a cheap
 * summary of the history (no thumbnails — those wait for the full view).
 */
async function buildState() {
  const source = await clipboardBridge.readSource();
  const context = actionContext();
  const stats = history ? history.stats() : { count: 0, bytes: 0 };
  const recent = history ? history.list(3) : [];

  return {
    version: app.getVersion(),
    preview: clipboardBridge.toPreview(source),
    actions: actions.listFor(source, context),
    groups: actions.GROUP_ORDER,
    canUndo: Boolean(undoSource),
    history: {
      enabled: settings?.get().historyEnabled ?? false,
      count: stats.count,
      bytes: stats.bytes,
      recent: recent.map((item) => ({
        id: item.id,
        kind: item.kind,
        at: item.at,
        snippet: item.snippet,
      })),
    },
    settings: settings?.get() ?? {},
    buckets: buckets?.list() ?? [],
  };
}

async function runAction(id) {
  const action = actions.get(id);
  if (!action) return { ok: false, error: 'unknown_action' };

  const source = await clipboardBridge.readSource();
  if (!action.accepts.includes(source.kind)) return { ok: false, error: 'not_applicable' };

  const result = await action.run(source, actionContext());
  if (result.error) return { ok: false, error: result.error };
  if (result.ui) return { ok: true, ui: result.ui };
  if (result.handled) return { ok: true, toast: result.toast };

  if (typeof result.text === 'string') {
    if (result.html) await clipboardBridge.writeRich(result.text, result.html);
    else await clipboardBridge.writeText(result.text);
    watcher?.expectText(result.text);
  } else if (result.image) {
    await clipboardBridge.writeImage(result.image);
    watcher?.skipNextImage();
  } else {
    return { ok: false, error: 'empty_result' };
  }

  undoSource = source;
  return { ok: true, toast: result.toast };
}

async function undoLast() {
  if (!undoSource) return { ok: false, error: 'nothing_to_undo' };

  const target = undoSource;
  undoSource = null;

  await clipboardBridge.restore(target);
  if (target.kind === 'text') watcher?.expectText(target.text);
  else if (target.kind === 'image') watcher?.skipNextImage();

  return { ok: true };
}

/* ---------- update ---------- */

/** Numeric compare, so 1.10.0 beats 1.9.0; mirrors src/update.js (the renderer copy). */
function parseVersion(value) {
  return String(value ?? '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function isNewer(current, latest) {
  const left = parseVersion(current);
  const right = parseVersion(latest);
  if (right.every((part) => part === 0)) return false;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (b > a) return true;
    if (b < a) return false;
  }
  return false;
}

/**
 * The dmg for this machine. The manifest now carries size + sha256 for each arch; without
 * both the update card says "no installer" instead of falling back to the browser.
 */
function releaseFileFor(files, version) {
  if (process.platform !== 'darwin') return null;
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const entry = files?.[arch];
  const size = Number(entry?.size) || 0;
  const sha256 = String(entry?.sha256 || '').toLowerCase();
  if (!entry?.name || size <= 0 || !sha256) return null;
  try {
    const fallback = `/api/download?arch=${encodeURIComponent(arch)}&v=${encodeURIComponent(version)}`;
    return {
      arch,
      name: String(entry.name),
      size,
      sha256,
      url: new URL(entry.url || fallback, SITE_ORIGIN).toString(),
    };
  } catch {
    return null;
  }
}

/**
 * Update state machine: `idle` → nothing newer, `downloading` → the main process is
 * assembling the dmg from parallel ranges, `ready` → it sits in Downloads and the digest
 * matched, `failed` → download (not check) failed, `unsupported` → no installer for this
 * machine. The panel only mirrors this; closing the panel never stops the download.
 */
const UPDATE_PROGRESS_INTERVAL_MS = 180;

let updateFlow = {
  status: 'idle',
  current: '',
  version: '',
  file: null,
  path: '',
  size: 0,
  received: 0,
  error: '',
};
let updateController = null;
let updateRunning = false;
let updateProgressAt = 0;

function updatePayload() {
  const total = updateFlow.size || updateFlow.file?.size || 0;
  return {
    status: updateFlow.status,
    current: updateFlow.current,
    version: updateFlow.version,
    size: total,
    received: updateFlow.received,
    percent: total ? Math.min(100, Math.floor((updateFlow.received / total) * 100)) : 0,
    path: updateFlow.path,
    error: updateFlow.error,
    name: updateFlow.file?.name || '',
  };
}

function broadcastUpdate(type) {
  const payload = { type, ...updatePayload() };
  if (panel && !panel.isDestroyed()) panel.webContents.send('update:event', payload);
}

function cancelUpdateDownload() {
  updateController?.abort();
  updateController = null;
  if (updateFlow.status === 'downloading') {
    updateFlow.status = 'idle';
    updateFlow.received = 0;
  }
}

/** Downloads folder, overridable for tests / a sandboxed check. */
function downloadDir() {
  return process.env.MIAOMIAO_BAR_DOWNLOAD_DIR || app.getPath('downloads');
}

/**
 * Fetch the dmg in parallel ranges into the Downloads folder. The panel is usually hidden:
 * progress keeps flowing to it, and the one-time "ready" notification is how a background
 * app tells the user the installer is waiting.
 */
async function startUpdateDownload() {
  if (updateRunning || quitting || updateFlow.status !== 'downloading' || !updateFlow.file) return;

  updateRunning = true;
  const target = updateFlow;
  const controller = new AbortController();
  updateController = controller;
  updateProgressAt = 0;

  const onProgress = (received, total) => {
    target.received = received;
    if (total) target.size = total;
    const now = Date.now();
    if (now - updateProgressAt < UPDATE_PROGRESS_INTERVAL_MS && received < total) return;
    updateProgressAt = now;
    broadcastUpdate('progress');
  };

  try {
    const result = await downloadInstaller({
      ...target.file,
      dir: downloadDir(),
      // net.fetch runs through Chromium, so the system proxy applies to the download too.
      fetchImpl: (url, init) => net.fetch(url, init),
      signal: controller.signal,
      onProgress,
    });
    if (updateFlow !== target) return;
    target.path = result.path;
    target.size = result.bytes;
    target.received = result.bytes;
    target.status = 'ready';
    broadcastUpdate('ready');
    notifyUpdateReady();
  } catch (error) {
    if (updateFlow !== target) return;
    if (controller.signal.aborted) {
      target.received = 0;
      broadcastUpdate('cancelled');
      return;
    }
    target.status = 'failed';
    target.error = error.message;
    console.error('update download failed:', error);
    broadcastUpdate('failed');
  } finally {
    if (updateController === controller) updateController = null;
    updateRunning = false;
  }
}

/** A menu-bar app has no window to pop; one system notification is the polite signal. */
function notifyUpdateReady() {
  try {
    if (panel?.isVisible() || !Notification.isSupported()) return;
    const note = new Notification({
      title: `喵喵剪贴板 v${updateFlow.version} 已下载`,
      body: '安装包已保存到「下载」文件夹，点击打开设置安装',
    });
    note.on('click', () => openSettings());
    note.show();
  } catch (error) {
    console.error('update notification failed:', error);
  }
}

/** Surface a check result: a newer version starts downloading immediately. */
function publishUpdate(result) {
  if (!result?.ok || !result.hasUpdate) return;

  if (!result.file) {
    cancelUpdateDownload();
    updateFlow = {
      status: 'unsupported',
      current: result.current,
      version: result.latest,
      file: null,
      path: '',
      size: 0,
      received: 0,
      error: '',
    };
    broadcastUpdate('unsupported');
    return;
  }

  // Same release already downloading or finished: only refresh the manifest entry, so a
  // republished digest is picked up without discarding a verified file.
  if (updateFlow.version === result.latest && ['downloading', 'ready'].includes(updateFlow.status)) {
    updateFlow.file = result.file;
    return;
  }

  if (updateFlow.status === 'downloading') cancelUpdateDownload();
  updateFlow = {
    status: 'downloading',
    current: result.current,
    version: result.latest,
    file: result.file,
    path: '',
    size: result.file.size,
    received: 0,
    error: '',
  };
  broadcastUpdate('available');
  void startUpdateDownload();
}

/** Ask the site for its release manifest; `reason` drives the panel's failure sentence. */
async function checkLatestRelease() {
  if (!SITE_ORIGIN) return { ok: false, error: 'no_site', reason: 'unconfigured' };

  let response;
  try {
    response = await requestWithRetry(`${SITE_ORIGIN}/api/release`, {
      cache: 'no-store',
      headers: { 'cache-control': 'no-cache' },
    });
  } catch (error) {
    console.error('update check failed:', networkCode(error));
    return { ok: false, error: 'network', reason: 'offline', detail: networkCode(error) };
  }

  if (!response.ok) {
    return { ok: false, error: `http_${response.status}`, reason: 'server', status: response.status };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, error: 'no_manifest', reason: 'server', status: response.status };
  }

  const latest = payload?.data?.version;
  if (!payload?.ok || !latest) {
    return { ok: false, error: 'no_manifest', reason: 'server', status: response.status };
  }

  const current = app.getVersion();
  const hasUpdate = isNewer(current, latest);
  return {
    ok: true,
    current,
    latest,
    hasUpdate,
    file: hasUpdate ? releaseFileFor(payload.data.files, latest) : null,
    releasedAt: payload.data.released_at ?? null,
  };
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    locale: app.getLocale(),
    dev: isDev,
    actionCount: actions.count,
    // 打包时由 CONTACT_EMAIL 注入；空串表示本次构建没有配置，关于面板据此隐藏邮箱。
    contactEmail: CONTACT_EMAIL,
  }));

  ipcMain.handle('panel:state', () => buildState());

  ipcMain.handle('action:run', async (_event, id) => {
    const result = await runAction(id);
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('action:undo', async () => {
    const result = await undoLast();
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('history:all', async () => ({
    items: await historyList(),
    stats: history ? history.stats() : { count: 0, bytes: 0 },
  }));

  ipcMain.handle('history:restore', async (_event, id) => {
    const result = await restoreHistory(id);
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('history:clear', async () => {
    await history?.clear();
    return { ok: true, state: await buildState() };
  });

  // Drop a single entry; the panel offers this on hover in the full list.
  ipcMain.handle('history:delete', async (_event, id) => {
    const removed = (await history?.remove(id)) ?? false;
    if (!removed) {
      return { ok: false, error: 'not_found', state: await buildState() };
    }
    return { ok: true, state: await buildState() };
  });

  ipcMain.handle('settings:update', async (_event, patch) => {
    if (!settings) return { ok: false, error: 'unavailable' };

    const before = settings.get();
    const next = await settings.update(patch ?? {});

    if (next.launchAtLogin !== before.launchAtLogin) {
      app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
    }
    if (next.maxItems !== before.maxItems && history) {
      history.maxItems = next.maxItems;
      await history.trim();
      await history.save();
    }
    if (next.historyEnabled !== before.historyEnabled) {
      if (next.historyEnabled) watcher?.start();
      else watcher?.stop();
    }

    return { ok: true, state: await buildState() };
  });

  ipcMain.handle('appearance:set', (_event, theme) => {
    // The vibrancy material only works behind the dark panel; the light theme
    // paints its own paper, so the material is switched off.
    // Sticker themes are opaque paper in both appearances.
    panel?.setVibrancy(null);
    return true;
  });

  ipcMain.handle('clipboard:fullText', async () => {
    const source = await clipboardBridge.readSource();
    return { kind: source.kind, text: source.kind === 'text' ? source.text : '' };
  });

  ipcMain.handle('clipboard:writeText', async (_event, text) => {
    if (typeof text !== 'string') {
      return { ok: false, error: 'invalid_input', state: await buildState() };
    }

    const before = await clipboardBridge.readSource();
    await clipboardBridge.writeText(text);
    // The write came from us, so history must not record it as a new copy.
    watcher?.expectText(text);
    undoSource = before.kind === 'empty' ? null : before;

    return { ok: true, state: await buildState() };
  });

  ipcMain.handle('buckets:save', async (_event, input) => {
    if (!buckets) return { ok: false, error: 'unavailable' };
    const result = await buckets.save(input ?? {});
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('buckets:remove', async (_event, id) => {
    if (!buckets) return { ok: false, error: 'unavailable' };
    const result = await buckets.remove(id);
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('buckets:activate', async (_event, id) => {
    if (!buckets) return { ok: false, error: 'unavailable' };
    const result = await buckets.setActive(id);
    return { ...result, state: await buildState() };
  });

  ipcMain.handle('panel:hide', () => {
    hidePanel();
  });

  ipcMain.handle('app:quit', () => {
    app.quit();
  });

  ipcMain.handle('update:check', async () => {
    const result = await checkLatestRelease();
    if (result.ok) publishUpdate(result);
    // A manual check is also the way back to the card after it was hidden.
    if (updateFlow.status === 'ready') broadcastUpdate('ready');
    else if (updateFlow.status === 'downloading') broadcastUpdate('progress');
    return result;
  });

  ipcMain.handle('update:state', () => updatePayload());

  ipcMain.handle('update:retry', () => {
    if (updateFlow.status !== 'failed' || !updateFlow.file) return updatePayload();
    updateFlow.status = 'downloading';
    updateFlow.received = 0;
    updateFlow.error = '';
    broadcastUpdate('available');
    void startUpdateDownload();
    return updatePayload();
  });

  ipcMain.handle('update:cancel', () => {
    cancelUpdateDownload();
    broadcastUpdate('cancelled');
    return updatePayload();
  });

  ipcMain.handle('update:install', async () => {
    if (updateFlow.status !== 'ready' || !updateFlow.path) {
      return { ok: false, error: 'not_ready' };
    }
    const error = await shell.openPath(updateFlow.path);
    if (error) return { ok: false, error };
    return { ok: true, path: updateFlow.path };
  });

  ipcMain.handle('update:show-file', () => {
    if (!updateFlow.path) return { ok: false };
    shell.showItemInFolder(updateFlow.path);
    return { ok: true };
  });

  ipcMain.handle('app:open-external', (_event, url) => {
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) return false;
    shell.openExternal(url);
    return true;
  });
}

function registerShortcuts() {
  // Option+Command+V — show/hide the panel.
  globalShortcut.register('Alt+Command+V', togglePanel);

  // Option+Command+Z — undo the last action, even while the panel is hidden.
  globalShortcut.register('Alt+Command+Z', async () => {
    if (!undoSource) return;
    await undoLast();
    panel?.webContents.send('panel:refresh');
  });
}

/* ---------- startup ---------- */

async function initStores() {
  const userData = app.getPath('userData');

  settings = await new SettingsStore({ file: path.join(userData, 'settings.json') }).init();
  buckets = await new BucketStore({
    file: path.join(userData, 'buckets.json'),
    encrypt: (value) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('keychain unavailable');
      return safeStorage.encryptString(value).toString('base64');
    },
    decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
  }).init();

  history = await new HistoryStore({
    dir: path.join(userData, 'history'),
    maxItems: settings.get().maxItems,
  }).init();

  // Blobs without an index entry can only be leftovers from a crash.
  await history.sweep();

  watcher = new ClipboardWatcher({
    readText: () => clipboardBridge.readText(),
    hasImage: () => clipboardBridge.hasImage(),
    readImage: async () => {
      const source = await clipboardBridge.readSource();
      return source.kind === 'image' ? source : null;
    },
    onItem: recordItem,
  });

  if (settings.get().historyEnabled) watcher.start();
}

async function devCapture(target) {
  showPanel();
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const forced = process.env.BAR_TOOL_LANG;
  if (forced === 'zh' || forced === 'en') {
    await panel.webContents.executeJavaScript(
      `localStorage.setItem('miaomiao-bar.lang', ${JSON.stringify(forced)}); location.reload();`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1400));
  }

  if (process.env.BAR_TOOL_THEME) {
    await panel.webContents.executeJavaScript(
      `localStorage.setItem('miaomiao-bar.theme', ${JSON.stringify(process.env.BAR_TOOL_THEME)}); location.reload()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  if (process.env.BAR_TOOL_EVAL) {
    const value = await panel.webContents.executeJavaScript(process.env.BAR_TOOL_EVAL);
    console.log('[eval]', JSON.stringify(value));
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  if (process.env.BAR_TOOL_BUCKET) {
    await panel.webContents.executeJavaScript(
      `window.bar.bucketsSave(${process.env.BAR_TOOL_BUCKET}).then(() => location.reload())`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1600));
  }

  if (process.env.BAR_TOOL_VIEW) {
    const targets = { history: 'history-all', bucket: 'bucket-add' };
    const buttonId = targets[process.env.BAR_TOOL_VIEW] ?? process.env.BAR_TOOL_VIEW;
    await panel.webContents.executeJavaScript(
      `document.getElementById(${JSON.stringify(buttonId)})?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1400));
  }

  if (process.env.BAR_TOOL_CHIP) {
    await panel.webContents.executeJavaScript(
      `document.querySelectorAll('.chip-item')[${Number(process.env.BAR_TOOL_CHIP)}]?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  // Optionally exercise an action before the screenshot: proves the click path.
  if (process.env.BAR_TOOL_CLICK) {
    await panel.webContents.executeJavaScript(
      `document.querySelector('[data-id="${process.env.BAR_TOOL_CLICK}"]')?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1400));
  }

  const image = await panel.webContents.capturePage();
  await fs.writeFile(target, image.toPNG());
  console.log(`[capture] wrote ${target}`);
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showPanel);

  app.whenReady().then(async () => {
    // A menu bar app never shows a dock icon.
    app.dock?.hide();
    app.setName('喵喵剪贴板');

    await initStores();

    createPanel();
    createTray();
    registerIpc();
    registerShortcuts();
    reportLaunch();

    app.on('activate', showPanel);

    if (process.env.BAR_TOOL_CAPTURE) {
      devCapture(process.env.BAR_TOOL_CAPTURE).catch((error) => {
        console.error('[capture] failed', error);
        app.quit();
      });
    }
  });

  app.on('window-all-closed', () => {
    // The tray keeps the app alive even with every window closed.
  });

  app.on('before-quit', () => {
    quitting = true;
    watcher?.stop();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
