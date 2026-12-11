// The renderer's only bridge to main. Hardening as far as preload allows:
// - an explicit method allowlist (a compromised renderer cannot invent calls
//   like phoneCatalog or future main-only methods);
// - deep argument validation: plain JSON-shaped data only, bounded depth,
//   node count and total string size, no prototype-polluting keys;
// - light per-method schemas for the sensitive calls (secrets, catalogue
//   import, paths, search);
// - event channels allowlisted, listeners capped, unsubscribe returned.
// Sender/frame validation belongs in main (its ipcMain handler checks
// event.senderFrame is the app window and re-checks this allowlist) —
// preload cannot see the sender.
let electron = {};
try { electron = require('electron') || {}; } catch { electron = {}; }
const { contextBridge, ipcRenderer, webUtils } = electron;

const METHODS = new Set([
  // Current renderer calls.
  'addChecklistItem', 'addDriveRoot', 'addFiles', 'addJob', 'addManualRequest',
  'approveChecklist', 'attachToRequest', 'cancelJob', 'checkChat', 'checkGmail',
  'checklistItem', 'checklistMessage', 'clearFinished', 'completeRequest',
  'deleteRequest', 'dismissRequests', 'draftChecklist', 'exists', 'findOnDrives',
  'forgetTape', 'forgetVerified', 'googleLoadClient', 'googleSignIn',
  'googleSignOut', 'holdJob', 'ignoreSenders', 'importCatalog',
  'importWhatsAppChat', 'installSendTo', 'itemFromRow', 'locatedMessage',
  'moveJob', 'notFoundMessage', 'notifyJob', 'openData', 'openPath', 'pick',
  'reanalyse', 'recipientFor', 'remoteInfo', 'removeDriveRoot', 'removeFile',
  'removeJob', 'replyToRequest', 'rescanDrives', 'retryJob', 'reveal',
  'revokePhone', 'saveChecklist', 'saveDiagnostics', 'scanTape', 'search',
  'setRequest', 'setSecret', 'setSettings', 'showWhatsApp', 'skip',
  'startPairing', 'state', 'syncInfo', 'syncNow', 'testClaude', 'testEmail',
  'testWhatsApp', 'unignoreSender', 'whatsappChats',
  // Catalogue preview/rollback, intake recovery, sync ambiguity/backfill,
  // pending-send actions and job preflight (all implemented in main.js).
  // This list mirrors electron/methods.js; a test pins them together.
  'previewCatalogImport', 'commitCatalogImport', 'discardCatalogPreview',
  'rollbackCatalog', 'rollbackCatalogImport', 'catalogRollbackInfo',
  'listIntakeRecovery', 'restoreIntake', 'splitIntake', 'mergeIntake', 'dismissIntake',
  'resolveSyncAmbiguity', 'syncBackfill', 'publishSyncSnapshot',
  'pendingSends', 'markSendSent', 'markSendFailed', 'retrySend', 'cancelSend',
  'preflightJob', 'previewJobMessage', 'pause', 'resume',
]);
const CHANNELS = new Set(['queue', 'requests', 'activity', 'status', 'add-files', 'open-request', 'go', 'sends', 'intakeRecovery']);
const LIMITS = Object.freeze({
  maxArgs: 8,
  maxDepth: 10,
  maxNodes: 20000,
  maxArray: 10000,
  maxString: 20 * 1024 * 1024,       // one pasted/dropped image, base64
  maxTotalString: 40 * 1024 * 1024, // a manual request with several images
  maxListenersPerChannel: 20,
});

function validateValue(v, depth, budget) {
  if (depth > LIMITS.maxDepth) throw new Error('Call argument is nested too deeply');
  if (++budget.nodes > LIMITS.maxNodes) throw new Error('Call argument is too large');
  if (v === null || v === undefined) return;
  const t = typeof v;
  if (t === 'string') {
    if (v.length > LIMITS.maxString) throw new Error('Call argument string is too large');
    budget.chars += v.length;
    if (budget.chars > LIMITS.maxTotalString) throw new Error('Call arguments are too large in total');
    return;
  }
  if (t === 'number') { if (!Number.isFinite(v)) throw new Error('Call argument number is not finite'); return; }
  if (t === 'boolean') return;
  if (Array.isArray(v)) {
    if (v.length > LIMITS.maxArray) throw new Error('Call argument array is too large');
    for (const item of v) validateValue(item, depth + 1, budget);
    return;
  }
  if (t === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error('Call arguments must be plain data');
    for (const [k, val] of Object.entries(v)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error(`Call argument key “${k}” is not allowed`);
      if (k.length > 200) throw new Error('Call argument key is too long');
      validateValue(val, depth + 1, budget);
    }
    return;
  }
  throw new Error(`Call argument of type ${t} is not allowed`);
}

const isStr = (v, max = 4096) => typeof v === 'string' && v.length <= max;
const isStrArray = (v, maxItems, maxLen = 4096) => Array.isArray(v) && v.length <= maxItems && v.every((x) => isStr(x, maxLen));

// Light schemas for sensitive methods; everything else gets generic validation.
const SCHEMAS = {
  setSecret: ([k, v]) => ['gmail', 'anthropic', 'googleClient'].includes(k) && isStr(v, 8192),
  importCatalog: ([files]) => isStrArray(files, 20),
  previewCatalogImport: ([files]) => isStrArray(files, 20),
  commitCatalogImport: ([id, overrides]) => isStr(id, 100) && (overrides == null || typeof overrides === 'object'),
  discardCatalogPreview: ([id]) => id == null || isStr(id, 100),
  search: ([q]) => isStr(q, 2000) || (q && typeof q === 'object'),
  pick: ([kind]) => kind == null || ['dest', 'folder', 'excel', 'sheet', 'files'].includes(kind),
  openPath: ([p]) => isStr(p),
  reveal: ([p]) => isStr(p),
  exists: ([p]) => isStr(p),
  resolveSyncAmbiguity: ([eventId, requestId]) => isStr(eventId, 100) && isStr(requestId, 100),
  restoreIntake: ([id]) => isStr(id, 100),
  splitIntake: ([id]) => isStr(id, 100),
  dismissIntake: ([id]) => isStr(id, 100),
  mergeIntake: ([id, requestId]) => isStr(id, 100) && (requestId == null || isStr(requestId, 100)),
  markSendSent: ([id]) => isStr(id, 100),
  markSendFailed: ([id]) => isStr(id, 100),
  cancelSend: ([id]) => isStr(id, 100),
  retrySend: ([id, opts]) => isStr(id, 100) && (opts == null || typeof opts === 'object'),
  preflightJob: ([o]) => isStr(o, 100) || (o != null && typeof o === 'object' && !Array.isArray(o)),
};

function validateCall(method, args) {
  if (typeof method !== 'string' || !METHODS.has(method)) throw new Error(`Unknown call ${String(method).slice(0, 80)}`);
  if (!Array.isArray(args) || args.length > LIMITS.maxArgs) throw new Error('Too many call arguments');
  const budget = { nodes: 0, chars: 0 };
  for (const arg of args) validateValue(arg, 0, budget);
  const schema = SCHEMAS[method];
  if (schema && !schema(args)) throw new Error(`Bad arguments for ${method}`);
  return true;
}

const listeners = new Map(); // channel -> Set<handler>
const api = Object.freeze({
  call: (method, ...args) => {
    validateCall(method, args);
    return ipcRenderer.invoke('call', method, ...args);
  },
  on: (channel, fn) => {
    if (!CHANNELS.has(channel) || typeof fn !== 'function') return () => {};
    const set = listeners.get(channel) || new Set();
    if (set.size >= LIMITS.maxListenersPerChannel) return () => {};
    const handler = (_e, data) => fn(data);
    set.add(handler);
    listeners.set(channel, set);
    ipcRenderer.on(channel, handler);
    return () => { set.delete(handler); ipcRenderer.removeListener?.(channel, handler); };
  },
  // Dropped files: Electron 32+ no longer exposes File.path.
  pathFor: (f) => {
    if (!f || typeof f !== 'object') return '';
    try { return webUtils.getPathForFile(f) || ''; } catch { return ''; }
  },
});

if (contextBridge && ipcRenderer) contextBridge.exposeInMainWorld('api', api);

// Exported for tests (inert in the preload context).
if (typeof module !== 'undefined') {
  module.exports = { validateCall, METHODS: [...METHODS], CHANNELS: [...CHANNELS], PRELOAD_LIMITS: LIMITS };
}
