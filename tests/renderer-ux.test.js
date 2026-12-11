// Static checks for the renderer UX fixes (review items 5/11 UI, 16-20).
// The renderer is plain browser JS with no DOM in Node, so these pin the
// contracts the UI relies on; visual proof is the screenshot harness.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

function luminance(hex) {
  const c = hex.replace('#', '').match(/../g).map((h) => parseInt(h, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('drive labels are prominent, wrapping and never truncated', () => {
  assert.match(app, /function driveLabelHtml/);
  assert.match(app, /driveInfoFor\(o\.path \|\| o\.where\)/, 'enriches bare roots from connected drives');
  assert.match(css, /\.drive-label \.dl-name \{[^}]*font-size: 16px; font-weight: 750/);
  assert.match(css, /\.drive-label \.dl-name \{[^}]*overflow-wrap: anywhere/);
  assert.doesNotMatch(css, /\.drive-label[^{]*\{[^}]*text-overflow: ellipsis/);
  assert.match(app, /Copy from/, 'checklist names the source drive');
  assert.match(app, /Use this drive/, 'checklist hits are labelled by drive');
  assert.match(css, /\.drive-cards \{/, 'Find shows drive cards, not tiny chips');
  assert.match(app, /backupChipsHtml/, 'catalogue backup devices shown as labelled chips');
});

test('primary button and muted text meet contrast on the panel', () => {
  const strong = css.match(/--accent-strong: (#[0-9a-f]{6})/i)[1];
  const muted = css.match(/--muted: (#[0-9a-f]{6})/i)[1];
  assert.ok(contrast(strong, '#ffffff') >= 4.5, `white on primary ${contrast(strong, '#ffffff')}`);
  assert.ok(contrast(muted, '#1e2128') >= 4.5, `muted on panel ${contrast(muted, '#1e2128')}`);
  assert.ok(contrast('#ffffff', '#101c2b') >= 7, 'drive name on its background');
});

test('re-renders preserve typed input, selections, focus and scroll', () => {
  assert.match(app, /function withPreserved/);
  for (const fn of ['renderQueue', 'renderRequests', 'renderFind', 'render']) {
    assert.match(app, new RegExp(`function ${fn}\\(\\) \\{ return withPreserved`));
  }
  assert.match(app, /dirtyFields/, 'only user-edited fields are restored');
  assert.match(app, /data-row/, 'match selections preserved');
  assert.match(app, /setSelectionRange/, 'caret preserved');
});

test('dialogs preserve fields and validate recipients', () => {
  assert.match(app, /validEmail/);
  assert.match(app, /fieldError\(\$\('#nr-addr'\)/, 'manual request requires a real recipient');
  assert.match(app, /st\.name = \$\('#nr-name'\)\.value/, 'add-request fields survive redraws');
  assert.match(app, /st\.to = \$\('#j-to'\)\.value/, 'new-copy recipient survives redraws');
});

test('search is honest and actionable', () => {
  assert.match(app, /200\+ results/);
  assert.match(app, /Showing the best 200/);
  assert.match(app, /Exact match|Very likely/, 'plain-language confidence');
  assert.match(app, /data-find-act="copy"/);
  assert.match(app, /Catalogue provenance/);
  assert.match(app, /FIND_FILTERS/);
});

test('import preview, pending-send, intake and triage hooks exist', () => {
  assert.match(app, /previewCatalogImport/);
  assert.match(app, /rollbackCatalogImport/);
  assert.match(app, /opened-unconfirmed/);
  assert.match(app, /Mark sent/);
  assert.match(app, /renderIntakeRecovery/);
  assert.match(app, /Next action:/);
  assert.match(app, /Snooze 1h/);
});

test('accessibility basics', () => {
  assert.match(html, /aria-live="polite"/);
  assert.match(css, /:focus-visible/);
  assert.match(app, /tabindex="0" role="button"/, 'request cards keyboard-operable');
  assert.match(app, /aria-label="Remove job from queue"/);
});
