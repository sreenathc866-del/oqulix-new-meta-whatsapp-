/**
 * Centralized Dynamic Environment Manager (.env Hot-Reload & Key Removal Support)
 *
 * - Watches the local .env file for edits, key changes, key removals, file deletion, or creation.
 * - Immediately updates process.env when values change AND deletes keys from process.env when removed from .env.
 * - Never touches host/platform-injected environment variables (e.g., Render) when no .env file exists on disk.
 * - Notifies subscribed services (Firebase, Gemini, Meta Ads, WhatsApp, Alerts, Admin Auth) so live connections
 *   automatically switch or disconnect without restarting the server.
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

let envFilePath = process.env.ENV_FILE_PATH
  ? path.resolve(process.cwd(), process.env.ENV_FILE_PATH)
  : path.resolve(process.cwd(), '.env');

// Snapshot of host/platform environment variables that existed BEFORE .env was ever loaded
// (e.g., Render env vars, OS env vars like PATH, NODE_ENV, etc.)
const initialHostEnv = { ...process.env };

let initialized = false;
let managedKeys = new Set();
let lastFileContent = null;
let lastMtimeMs = -1;
let lastStatCheckAt = 0;
let lastLoadedAt = null;
let envFileExists = false;

let dirWatcher = null;
let watchFileActive = false;
let debounceTimer = null;

const listeners = new Set();

function getEnvFilePath() {
  return envFilePath;
}

function hasEnvFile() {
  return envFileExists;
}

function getLastLoadedAt() {
  return lastLoadedAt;
}

/**
 * Safely read and parse the .env file.
 * Returns { exists: boolean, content: string | null, mtimeMs: number, parsed: Object }
 */
function readEnvFileRaw() {
  try {
    if (!fs.existsSync(envFilePath)) {
      return { exists: false, content: null, mtimeMs: -1, parsed: {} };
    }
    const stat = fs.statSync(envFilePath);
    const content = fs.readFileSync(envFilePath, 'utf8');
    const parsed = dotenv.parse(content);
    return {
      exists: true,
      content,
      mtimeMs: stat.mtimeMs,
      parsed
    };
  } catch (err) {
    console.warn('[EnvManager] Failed reading .env file:', err.message);
    return null;
  }
}

/**
 * Apply parsed .env entries to process.env, deleting any previously managed key that was removed.
 * Returns { changed: string[], added: string[], removed: string[] }
 */
function applyEnvReload({ silent = false, force = false } = {}) {
  const snapshot = readEnvFileRaw();
  if (!snapshot) return { changed: [], added: [], removed: [] };

  if (!force && initialized && snapshot.exists === envFileExists && snapshot.content === lastFileContent) {
    lastMtimeMs = snapshot.mtimeMs;
    return { changed: [], added: [], removed: [] };
  }

  const prevExists = envFileExists;
  envFileExists = snapshot.exists;
  lastFileContent = snapshot.content;
  lastMtimeMs = snapshot.mtimeMs;
  lastLoadedAt = new Date().toISOString();

  const added = [];
  const changed = [];
  const removed = [];

  if (!snapshot.exists) {
    // .env does not exist (e.g., on Render, or user deleted local .env)
    // Remove only keys that were previously loaded from .env (and restore host value if one existed)
    for (const key of managedKeys) {
      if (Object.prototype.hasOwnProperty.call(initialHostEnv, key)) {
        if (process.env[key] !== initialHostEnv[key]) {
          process.env[key] = initialHostEnv[key];
          changed.push(key);
        }
      } else if (Object.prototype.hasOwnProperty.call(process.env, key)) {
        delete process.env[key];
        removed.push(key);
      }
    }
    managedKeys = new Set();

    if (prevExists && (changed.length > 0 || removed.length > 0)) {
      if (!silent) {
        console.log(
          `[EnvManager] .env removed -> cleared keys: ${removed.join(', ') || '(none)'}`
        );
      }
      emitChange({ added, changed, removed, fileExists: false });
    }
    return { added, changed, removed };
  }

  const parsed = snapshot.parsed;
  const nextManagedKeys = new Set(Object.keys(parsed));

  // 1. Delete keys that were previously in .env but have now been removed/commented out
  for (const oldKey of managedKeys) {
    if (!nextManagedKeys.has(oldKey)) {
      if (Object.prototype.hasOwnProperty.call(initialHostEnv, oldKey)) {
        if (process.env[oldKey] !== initialHostEnv[oldKey]) {
          process.env[oldKey] = initialHostEnv[oldKey];
          changed.push(oldKey);
        }
      } else if (Object.prototype.hasOwnProperty.call(process.env, oldKey)) {
        delete process.env[oldKey];
        removed.push(oldKey);
      }
    }
  }

  // 2. Add or update keys currently present in .env
  for (const [key, rawValue] of Object.entries(parsed)) {
    const value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    const hadKey = Object.prototype.hasOwnProperty.call(process.env, key);
    const prevValue = process.env[key];

    if (!hadKey) {
      process.env[key] = value;
      if (initialized) added.push(key);
    } else if (prevValue !== value) {
      process.env[key] = value;
      if (initialized) changed.push(key);
    }
  }

  managedKeys = nextManagedKeys;

  if (initialized && (added.length > 0 || changed.length > 0 || removed.length > 0)) {
    if (!silent) {
      const parts = [];
      if (added.length) parts.push(`added=[${added.join(', ')}]`);
      if (changed.length) parts.push(`changed=[${changed.join(', ')}]`);
      if (removed.length) parts.push(`removed=[${removed.join(', ')}]`);
      console.log(`[EnvManager] .env updated -> ${parts.join(' | ')}`);
    }
    emitChange({ added, changed, removed, fileExists: true });
  }

  return { added, changed, removed };
}

function emitChange(diff) {
  const allAffected = new Set([...diff.added, ...diff.changed, ...diff.removed]);
  const event = {
    ...diff,
    affected: allAffected,
    hasAny: (keys) => keys.some((k) => allAffected.has(k)),
    timestamp: new Date().toISOString()
  };

  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      console.error('[EnvManager] Listener error on .env change:', err.message);
    }
  }
}

/**
 * Initialize environment loading (safe to call multiple times; idempotent).
 */
function initEnv(customPath) {
  if (customPath) {
    const resolved = path.resolve(process.cwd(), customPath);
    if (resolved !== envFilePath) {
      stopEnvWatcher();
      envFilePath = resolved;
      initialized = false;
      lastFileContent = null;
      lastMtimeMs = -1;
    }
  }

  if (!initialized) {
    applyEnvReload({ silent: true, force: true });
    initialized = true;
    if (envFileExists) {
      console.log(`[EnvManager] Loaded ${managedKeys.size} variable(s) from ${path.basename(envFilePath)}`);
    } else {
      console.log('[EnvManager] No local .env file found; using host environment variables.');
    }
  }

  return {
    envFilePath,
    envFileExists,
    keyCount: managedKeys.size
  };
}

/**
 * Fast synchronous check to pick up any .env edits immediately before reading a value,
 * even if the OS watcher debounce hasn't fired yet.
 */
function syncEnvIfChanged({ force = false } = {}) {
  if (!initialized) {
    initEnv();
    return { added: [], changed: [], removed: [] };
  }

  const now = Date.now();
  if (!force && now - lastStatCheckAt < 1000) {
    return { added: [], changed: [], removed: [] };
  }
  lastStatCheckAt = now;

  try {
    const existsNow = fs.existsSync(envFilePath);
    if (existsNow !== envFileExists) {
      return applyEnvReload({ force: true });
    }
    if (existsNow) {
      const stat = fs.statSync(envFilePath);
      if (force || stat.mtimeMs !== lastMtimeMs) {
        return applyEnvReload({ force });
      }
    }
  } catch (err) {
    // Ignore transient EBUSY/ENOENT while editor is writing .env
  }

  return { added: [], changed: [], removed: [] };
}

/**
 * Force an immediate reload of .env and notify all listeners of changes.
 */
function reloadEnv() {
  if (!initialized) initEnv();
  return applyEnvReload({ force: true });
}

/**
 * Read a single env variable dynamically after ensuring .env changes are synced.
 */
function getEnv(key, fallback = '') {
  syncEnvIfChanged();
  const val = process.env[key];
  if (val === undefined || val === null) return fallback;
  const trimmed = String(val).trim();
  return trimmed !== '' ? trimmed : fallback;
}

/**
 * Subscribe to live .env change events.
 * Returns an unsubscribe function.
 */
function onEnvChange(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function scheduleReload() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    applyEnvReload();
  }, 150);
  if (typeof debounceTimer.unref === 'function') {
    debounceTimer.unref();
  }
}

/**
 * Start watching .env on disk for live updates (Windows + Linux + macOS safe).
 * Watches both the parent directory (survives atomic editor saves & file recreate)
 * and fs.watchFile as a reliable polling safety net.
 */
function startEnvWatcher() {
  initEnv();

  const dir = path.dirname(envFilePath);
  const baseName = path.basename(envFilePath);

  if (!dirWatcher) {
    try {
      if (fs.existsSync(dir)) {
        dirWatcher = fs.watch(dir, { persistent: false }, (eventType, filename) => {
          if (!filename || filename.toString() === baseName) {
            scheduleReload();
          }
        });
        dirWatcher.on('error', (err) => {
          console.warn('[EnvManager] Directory watcher warning:', err.message);
        });
      }
    } catch (err) {
      console.warn('[EnvManager] Could not start fs.watch on .env directory:', err.message);
    }
  }

  if (!watchFileActive) {
    try {
      fs.watchFile(envFilePath, { persistent: false, interval: 1500 }, (curr, prev) => {
        if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) {
          scheduleReload();
        }
      });
      watchFileActive = true;
    } catch (err) {
      console.warn('[EnvManager] Could not start fs.watchFile on .env:', err.message);
    }
  }

  console.log(`[EnvManager] Live auto-reload watching ${envFilePath}`);
}

function stopEnvWatcher() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (dirWatcher) {
    try {
      dirWatcher.close();
    } catch (e) {}
    dirWatcher = null;
  }
  if (watchFileActive) {
    try {
      fs.unwatchFile(envFilePath);
    } catch (e) {}
    watchFileActive = false;
  }
}

// Auto-initialize immediately when required so process.env is populated right away
initEnv();

module.exports = {
  initEnv,
  reloadEnv,
  syncEnvIfChanged,
  getEnv,
  onEnvChange,
  startEnvWatcher,
  stopEnvWatcher,
  getEnvFilePath,
  hasEnvFile,
  getLastLoadedAt
};
