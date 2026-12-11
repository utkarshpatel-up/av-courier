// Renderer-callable api methods. main.js enforces this allowlist on every IPC
// call (plus sender-frame validation); preload.js carries the same list
// inline because a sandboxed preload cannot require local files. A test pins
// the two lists together so they cannot drift.
const RENDERER_METHODS = new Set([
  'addChecklistItem', 'addDriveRoot', 'addFiles', 'addJob', 'addManualRequest', 'approveChecklist',
  'attachToRequest', 'cancelJob', 'cancelSend', 'catalogRollbackInfo', 'checkChat', 'checkGmail',
  'checklistItem', 'checklistMessage', 'clearFinished', 'commitCatalogImport', 'completeRequest', 'deleteRequest',
  'discardCatalogPreview', 'dismissIntake', 'dismissRequests', 'draftChecklist', 'exists', 'findOnDrives',
  'forgetTape', 'forgetVerified', 'googleLoadClient', 'googleSignIn', 'googleSignOut', 'holdJob',
  'ignoreSenders', 'importCatalog', 'importWhatsAppChat', 'installSendTo', 'itemFromRow', 'listIntakeRecovery',
  'locatedMessage', 'markSendFailed', 'markSendSent', 'mergeIntake', 'moveJob', 'notFoundMessage',
  'notifyJob', 'openData', 'openPath', 'pause', 'pendingSends', 'pick', 'preflightJob',
  'previewCatalogImport', 'previewJobMessage', 'publishSyncSnapshot', 'reanalyse', 'recipientFor', 'remoteInfo',
  'removeDriveRoot', 'removeFile', 'removeJob', 'replyToRequest', 'rescanDrives', 'resolveSyncAmbiguity',
  'restoreIntake', 'resume', 'retryJob', 'retrySend', 'reveal', 'revokePhone', 'rollbackCatalog',
  'rollbackCatalogImport', 'saveChecklist', 'saveDiagnostics', 'scanTape', 'search', 'setRequest',
  'setSecret', 'setSettings', 'showWhatsApp', 'skip', 'splitIntake', 'startPairing',
  'state', 'syncBackfill', 'syncInfo', 'syncNow', 'testClaude', 'testEmail',
  'testWhatsApp', 'unignoreSender', 'whatsappChats',
]);

module.exports = { RENDERER_METHODS };
