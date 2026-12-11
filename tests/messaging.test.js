// Delivery truth: only a confirmed send is 'sent'; opened/tap-to-send/
// ambiguous stay pending, never fall back automatically, and never send twice.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { Notifier, statusForRoute, classifyError } = require('../electron/notifier');
const { Remote, validatePhoneCall } = require('../electron/remote');
const { pickChatTitle, sameChat, isConfirmed, messageSnippet } = require('../electron/whatsapp');

const memStore = () => {
  let saved = [];
  return { load: () => JSON.parse(JSON.stringify(saved)), save: (d) => { saved = JSON.parse(JSON.stringify(d)); }, get raw() { return saved; } };
};
const fakePhone = (route) => ({
  available: () => true, calls: [],
  async sendViaPhone(to, text, subject, opts) { this.calls.push({ to, text, opts }); return typeof route === 'function' ? route() : { route }; },
});
const waOk = () => ({ status: 'ready', calls: [], async send(chat, text, opts) { this.calls.push({ chat, text, opts }); return { status: 'sent', quoted: '' }; } });
const to = { channel: 'whatsapp', name: 'Ravi Patel', chat: 'Ravi Patel' };
const job = (notify) => ({ id: 'job1', name: 'Garba', status: 'done', count: 3, done: 3, failed: 0, bytesTotal: 10, dest: 'E:\\Out', notify });

test('phone routes: only a notification reply proves sending', async () => {
  assert.equal(statusForRoute('phone-reply'), 'sent');
  assert.equal(statusForRoute('phone-opened'), 'opened-unconfirmed');
  assert.equal(statusForRoute('phone-tap-to-send'), 'tap-to-send-pending');
  assert.equal(statusForRoute('something-new'), 'opened-unconfirmed', 'unknown routes prove nothing');

  for (const [route, status] of [['phone-opened', 'opened-unconfirmed'], ['phone-tap-to-send', 'tap-to-send-pending']]) {
    const phone = fakePhone(route);
    const n = new Notifier({ whatsapp: { status: 'off' }, phone });
    const r = await n.send(to, 'ready');
    assert.equal(r.status, status);
    assert.equal(r.sent, false, 'not delivered');
    assert.equal(r.ok, false);
    assert.equal(r.pending, true);
    assert.deepEqual(r.actions, ['mark-sent', 'mark-failed', 'retry-force']);
    assert.equal(n.pendingSends().length, 1, 'stays visible until a person resolves it');
    // Trying again blindly could duplicate a tap the user already made.
    await assert.rejects(n.retrySend(r.id), /may already have been sent/);
    assert.equal(phone.calls.length, 1);
    // The person taps Send on the phone, then marks it sent: now it counts.
    const marked = n.markSent(r.id);
    assert.equal(marked.status, 'sent');
    assert.equal(marked.manual, true);
    assert.equal(n.pendingSends().length, 0);
    assert.equal((await n.retrySend(r.id)).duplicate, true, 'a sent message is never resent');
    assert.equal(phone.calls.length, 1);
  }
});

test('mark not sent, then retry, sends exactly one more copy', async () => {
  let route = 'phone-opened';
  const phone = fakePhone(() => ({ route }));
  const n = new Notifier({ whatsapp: { status: 'off' }, phone });
  const r = await n.send(to, 'ready');
  n.markFailed(r.id);
  route = 'phone-reply';
  const again = await n.retrySend(r.id);
  assert.equal(again.status, 'sent');
  assert.equal(phone.calls.length, 2);
  assert.equal(phone.calls[0].opts.id, phone.calls[1].opts.id, 'same outbox id end to end');
  assert.ok(again.attemptHistory.length >= 3, 'attempts and manual decisions are recorded');
});

test('ambiguous WhatsApp Web outcome never falls back to the phone', async () => {
  const phone = fakePhone('phone-reply');
  const wa = { status: 'ready', async send() { const e = new Error('Message typed but not confirmed as sent: check the WhatsApp window'); e.outcome = 'ambiguous'; e.safeToFallback = false; throw e; } };
  const n = new Notifier({ whatsapp: wa, phone });
  const r = await n.send(to, 'ready');
  assert.equal(r.status, 'ambiguous');
  assert.equal(r.sent, false);
  assert.equal(phone.calls.length, 0, 'no second copy from the phone');
  assert.equal(n.pendingSends()[0].status, 'ambiguous');
});

test('unknown WhatsApp failure is ambiguous; definite failure falls back', async () => {
  const phone = fakePhone('phone-reply');
  let wa = { status: 'ready', async send() { throw new Error('page crashed mysteriously'); } };
  let n = new Notifier({ whatsapp: wa, phone });
  assert.equal((await n.send(to, 'x')).status, 'ambiguous');
  assert.equal(phone.calls.length, 0);

  wa = { status: 'ready', async send() { throw new Error('WhatsApp chat not found: Ravi Patel'); } };
  n = new Notifier({ whatsapp: wa, phone });
  const r = await n.send(to, 'x');
  assert.equal(r.status, 'sent', 'chat-not-found definitely did not send: phone fallback is safe');
  assert.equal(phone.calls.length, 1);
  assert.deepEqual(r.attemptHistory.map((a) => [a.route, a.status]), [['whatsapp-web', 'failed'], ['phone-reply', 'sent']]);
});

test('jobFinished is idempotent per recipient; force tells again', async () => {
  const wa = waOk();
  const n = new Notifier({ whatsapp: wa });
  const first = await n.jobFinished(job([to, to]));
  assert.equal(first.length, 2);
  assert.equal(first[0].status, 'sent');
  assert.equal(first[1].duplicate, true, 'same recipient listed twice is told once');
  assert.equal(wa.calls.length, 1);

  const replay = await n.jobFinished(job([to])); // job-finished again / Notify now
  assert.equal(replay[0].status, 'sent');
  assert.equal(replay[0].duplicate, true);
  assert.equal(wa.calls.length, 1, 'no duplicate completion message');

  const forced = await n.jobFinished(job([to]), { force: true });
  assert.equal(forced[0].status, 'sent');
  assert.equal(wa.calls.length, 2, 'explicit tell-again does send');

  // New files added to the finished job: a new generation tells again.
  const regen = await n.jobFinished({ ...job([to]), notifyGeneration: 1, count: 4, done: 4 });
  assert.equal(regen[0].duplicate, false);
  assert.equal(wa.calls.length, 3);
});

test('failed sends retry only when asked, with backoff recorded', async () => {
  let now = 1_000_000;
  const wa = { status: 'qr', async send() { throw new Error('should not be called'); } };
  const n = new Notifier({ whatsapp: wa, now: () => now });
  const r = await n.send(to, 'ready', 's', { idempotencyKey: 'k1' });
  assert.equal(r.status, 'failed');
  assert.ok(r.nextRetryAt > now, 'safe failure schedules a later retry');
  const dup = await n.send(to, 'ready', 's', { idempotencyKey: 'k1' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.status, 'failed');
  // Backoff elapsed and WhatsApp is linked now: retryDue delivers it.
  wa.status = 'ready';
  wa.send = async () => ({ status: 'sent' });
  now = r.nextRetryAt + 1;
  const retried = await n.retryDue();
  assert.equal(retried.length, 1);
  assert.equal(retried[0].status, 'sent');
  assert.equal(n.pendingSends().length, 0);
});

test('outbox persists; a crash mid-send recovers as ambiguous, never resent', async () => {
  const store = memStore();
  const wa = waOk();
  const n1 = new Notifier({ whatsapp: wa, outboxStore: store });
  const sent = await n1.send(to, 'ready', 's', { idempotencyKey: 'job:x' });
  assert.equal(sent.status, 'sent');
  assert.equal(store.raw.length, 1);
  assert.equal(store.raw[0].status, 'sent');

  // Simulate a crash while dispatching another message.
  store.save([...store.raw, { id: 'crash1', idempotencyKey: 'job:y', status: 'sending', recipient: to,
    text: 'ready', subject: 's', attempts: [{ n: 1, route: 'whatsapp-web', startedAt: 1 }], createdAt: 1, updatedAt: 1 }]);
  const n2 = new Notifier({ whatsapp: wa, outboxStore: store });
  const recovered = n2.getSend('crash1');
  assert.equal(recovered.status, 'ambiguous');
  assert.equal(recovered.attemptHistory[0].status, 'ambiguous');
  const replay = await n2.send(to, 'ready', 's', { idempotencyKey: 'job:y' });
  assert.equal(replay.status, 'ambiguous');
  assert.equal(replay.duplicate, true);
  assert.equal(wa.calls.length, 1, 'nothing was resent after the restart');
  const replaySent = await n2.send(to, 'ready', 's', { idempotencyKey: 'job:x' });
  assert.equal(replaySent.duplicate, true);
  assert.equal(wa.calls.length, 1);
});

test('email: transient failure retries with backoff; ambiguous does not', async () => {
  const sleeps = [];
  let tries = 0;
  const n = new Notifier({
    sleep: async (ms) => sleeps.push(ms), baseRetryMs: 100,
    sendEmail: async () => { if (++tries < 3) { const e = new Error('getaddrinfo ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; } },
  });
  const r = await n.send({ channel: 'email', name: 'Asha', address: 'asha@example.com' }, 'ready');
  assert.equal(r.status, 'sent');
  assert.equal(tries, 3);
  assert.deepEqual(sleeps, [100, 200], 'exponential backoff between safe retries');
  assert.equal(r.attempts, 3);

  const n2 = new Notifier({ sendEmail: async () => { const e = new Error('socket timeout'); e.code = 'ETIMEDOUT'; throw e; } });
  const r2 = await n2.send({ channel: 'email', name: 'Asha', address: 'asha@example.com' }, 'ready');
  assert.equal(r2.status, 'ambiguous', 'Gmail may have accepted it');
  assert.equal(r2.attempts, 1, 'no automatic retry of an ambiguous email');
});

test('invalid recipients fail without dispatch; late phone ack resolves', async () => {
  const wa = waOk();
  const n = new Notifier({ whatsapp: wa });
  assert.equal((await n.send({ channel: 'whatsapp', name: '', chat: '' }, 'x')).status, 'failed');
  assert.equal((await n.send({ channel: 'email', name: 'A', address: 'not-an-address' }, 'x')).status, 'failed');
  assert.equal((await n.send(to, '   ')).status, 'failed');
  assert.equal(wa.calls.length, 0);

  const phone = fakePhone(() => { const e = new Error('The phone did not confirm the message'); e.outcome = 'ambiguous'; throw e; });
  const n2 = new Notifier({ whatsapp: { status: 'off' }, phone });
  const pending = await n2.send(to, 'ready');
  assert.equal(pending.status, 'ambiguous');
  const resolved = n2.applyOutcome(pending.id, { status: 'sent', route: 'phone-reply', device: 'Pixel' });
  assert.equal(resolved.status, 'sent', 'the late ack is the truth');
  assert.equal(n2.applyOutcome(pending.id, { status: 'failed' }).status, 'sent', 'sent is never downgraded');
});

test('classifyError: safe vs ambiguous', () => {
  assert.equal(classifyError(new Error('WhatsApp chat not found: X'), 'whatsapp-web').safeToFallback, true);
  assert.equal(classifyError(new Error('typed but not confirmed'), 'whatsapp-web').status, 'ambiguous');
  assert.equal(classifyError(new Error('whatever'), 'phone').status, 'ambiguous');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'email').retryable, true);
});

// ------------------------------------------------------------ remote / phones
const encrypt = (s) => Buffer.from(s.split('').reverse().join('')).toString('base64');
const decrypt = (b) => Buffer.from(b, 'base64').toString().split('').reverse().join('');
const fakeApi = () => ({ state: () => ({ version: '0', queue: { paused: false, running: false, current: null, jobs: [] }, requests: [], status: {}, templates: {}, settings: {}, catalog: {} }) });

async function startedRemote(opts = {}) {
  const r = new Remote({ api: fakeApi(), store: memStore(), encrypt, decrypt,
    outboxStore: opts.outboxStore, sendTimeoutMs: opts.sendTimeoutMs || 3000, leaseMs: opts.leaseMs || 60000 });
  await r.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${r.port}`;
  const req = (method, p, body, token) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const pair = async (name) => {
    const { code } = r.startPairing();
    const { token, deviceId } = await (await req('POST', '/pair', { code, name })).json();
    return { token, deviceId, name };
  };
  return { r, base, req, pair };
}
function listen(base, token, caps = '') {
  const events = [];
  const waiters = [];
  const req = http.get(`${base}/api/events${caps ? `?caps=${caps}` : ''}`, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (ev && data) { const e = { ev, data: JSON.parse(data) }; events.push(e); waiters.splice(0).forEach((w) => w()); }
      }
    });
  });
  const waitFor = async (pred) => {
    for (let i = 0; i < 200 && !events.some(pred); i++) await new Promise((res) => { waiters.push(res); setTimeout(res, 25); });
    return events.find(pred);
  };
  return { events, waitFor, close: () => req.destroy() };
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test('two phones: a send is claimed by one, never broadcast to both', async (t) => {
  const { r, base, req, pair } = await startedRemote();
  t.after(() => r.stop());
  const a = await pair('Phone A');
  const b = await pair('Phone B');
  const la = listen(base, a.token); const lb = listen(base, b.token);
  t.after(() => { la.close(); lb.close(); });
  await tick();
  assert.equal(r.clients.size, 2);

  const sending = r.sendViaPhone(to, 'ready', 's', { id: 'm1' });
  await tick(120);
  const gotA = la.events.filter((e) => e.ev === 'send');
  const gotB = lb.events.filter((e) => e.ev === 'send');
  assert.equal(gotA.length + gotB.length, 1, 'exactly one phone got the message');
  const holder = gotA.length ? a : b;
  const other = gotA.length ? b : a;
  // The other phone cannot ack (or steal) it.
  const steal = await (await req('POST', '/api/sent', { id: 'm1', ok: true, route: 'phone-reply' }, other.token)).json();
  assert.equal(steal.ok, false);
  assert.match(steal.error, /another phone/);
  // Reconnect replay goes only to the holder, with the same id.
  const replay = listen(base, holder.token);
  t.after(() => replay.close());
  const again = await replay.waitFor((e) => e.ev === 'send' && e.data.id === 'm1');
  assert.equal(again.data.replay, true);
  // Idempotent re-call while claimed: same record, no second dispatch.
  const dupe = r.sendViaPhone(to, 'ready', 's', { id: 'm1' });
  await tick(80);
  assert.equal(la.events.filter((e) => e.ev === 'send' && !e.data.replay).length
    + lb.events.filter((e) => e.ev === 'send' && !e.data.replay).length, 1);
  const ack = await (await req('POST', '/api/sent', { id: 'm1', ok: true, route: 'phone-opened' }, holder.token)).json();
  assert.deepEqual(ack, { ok: true, status: 'opened-unconfirmed', attempt: 1, protocol: 2 });
  assert.equal((await sending).status, 'opened-unconfirmed', 'opened is pending, not sent');
  assert.equal((await dupe).status, 'opened-unconfirmed');
  assert.equal((await r.sendViaPhone(to, 'ready', 's', { id: 'm1' })).status, 'opened-unconfirmed', 'recorded outcome, no resend');
});

test('claim flow: availability carries no text; first claim wins the lease', async (t) => {
  const { r, base, req, pair } = await startedRemote();
  t.after(() => r.stop());
  const a = await pair('Phone A');
  const b = await pair('Phone B');
  const la = listen(base, a.token, 'claim'); const lb = listen(base, b.token, 'claim');
  t.after(() => { la.close(); lb.close(); });
  await tick();

  const sending = r.sendViaPhone(to, 'secret ready text', 's', { id: 'm2' });
  const avail = await la.waitFor((e) => e.ev === 'send-available');
  assert.ok(avail);
  assert.equal(avail.data.text, undefined, 'no message text before claiming');
  assert.equal(avail.data.to, undefined);
  const claimA = await req('POST', '/api/claim', { id: 'm2' }, a.token);
  assert.equal(claimA.status, 200);
  assert.equal((await claimA.json()).text, 'secret ready text');
  const claimB = await req('POST', '/api/claim', { id: 'm2' }, b.token);
  assert.equal(claimB.status, 409, 'second phone cannot take a claimed message');
  // Outbox scoping: B sees neither the text nor the record.
  const outB = await (await req('GET', '/api/outbox', null, b.token)).json();
  assert.equal(outB.length, 0);
  const outA = await (await req('GET', '/api/outbox', null, a.token)).json();
  assert.equal(outA[0].text, 'secret ready text');
  await req('POST', '/api/sent', { id: 'm2', ok: true, route: 'phone-tap-to-send' }, a.token);
  assert.equal((await sending).status, 'tap-to-send-pending');
});

test('phone outbox persists across restarts; claimed becomes ambiguous', async (t) => {
  const outboxStore = memStore();
  const first = await startedRemote({ outboxStore, sendTimeoutMs: 200 });
  const a = await first.pair('Phone A');
  const la = listen(first.base, a.token);
  t.after(() => la.close());
  await tick();
  await assert.rejects(first.r.sendViaPhone(to, 'ready', 's', { id: 'm3' }), /did not confirm/);
  assert.equal(outboxStore.raw.find((x) => x.id === 'm3').status, 'ambiguous');
  await first.r.stop();

  // Restart with the same outbox: still ambiguous, ack still resolves it,
  // and it is not re-dispatched to a newly connected phone as a fresh send.
  const second = await startedRemote({ outboxStore, sendTimeoutMs: 200 });
  t.after(() => second.r.stop());
  assert.equal(second.r.outbox.get('m3').status, 'ambiguous');
  const b = await second.pair('Phone B');
  const lb = listen(second.base, b.token);
  t.after(() => lb.close());
  await tick(120);
  assert.equal(lb.events.filter((e) => e.ev === 'send').length, 0, 'not handed to another phone');
  const outcome = await second.r.sendViaPhone(to, 'ready', 's', { id: 'm3' }).catch((e) => e);
  assert.equal(outcome.ambiguous, true, 'waiting on the same record times out ambiguous, no redispatch');
});

test('queued phone send survives until a phone connects', async (t) => {
  const { r, base, req, pair } = await startedRemote({ sendTimeoutMs: 5000 });
  t.after(() => r.stop());
  const a = await pair('Phone A');
  const sending = r.sendViaPhone(to, 'ready', 's', { id: 'm4' }); // no phone listening yet
  await tick(80);
  assert.equal(r.outbox.get('m4').status, 'queued');
  const la = listen(base, a.token);
  t.after(() => la.close());
  const got = await la.waitFor((e) => e.ev === 'send' && e.data.id === 'm4');
  assert.ok(got, 'dispatched on connect');
  await req('POST', '/api/sent', { id: 'm4', ok: true, route: 'phone-reply' }, a.token);
  assert.equal((await sending).status, 'sent');
});

test('phone argument validation: allowlists, types and caps', () => {
  assert.deepEqual(validatePhoneCall('setRequest', ['r1', { status: 'closed', history: [], from: {} }]),
    ['r1', { status: 'closed' }], 'only the status survives');
  assert.throws(() => validatePhoneCall('setRequest', ['r1', { status: 'hacked' }]), /only a request status/);
  const jobArgs = validatePhoneCall('addJob', [{ sources: ['E:\\a'], dest: 'F:\\b', name: 'x', requestId: 'r1',
    notify: [{ channel: 'whatsapp', name: 'Ravi', chat: 'Ravi', evil: 1 }], options: { verify: false }, held: 'x', autoSend: true }]);
  assert.equal(jobArgs[0].options, undefined, 'copy options stay on the PC');
  assert.equal(jobArgs[0].held, undefined);
  assert.equal(jobArgs[0].notify[0].evil, undefined);
  assert.throws(() => validatePhoneCall('addJob', [{ sources: 'E:\\a', dest: 'F:' }]), /list/);
  assert.throws(() => validatePhoneCall('replyToRequest', ['r1', 'x'.repeat(20001)]), /too long/);
  assert.throws(() => validatePhoneCall('replyToRequest', ['../etc', 'hi']), /valid id/);
  assert.throws(() => validatePhoneCall('checklistItem', ['r1', 'i1', 'delete-everything']), /unknown checklist action/);
  assert.throws(() => validatePhoneCall('dismissRequests', [Array(501).fill('r1')]), /at most 500/);
  assert.throws(() => validatePhoneCall('search', [42]), /must be text/);
  assert.deepEqual(validatePhoneCall('notifyJob', ['j1', { force: true, other: 1 }]), ['j1', { force: true }]);
  assert.deepEqual(validatePhoneCall('pause', ['ignored']), []);
  assert.throws(() => validatePhoneCall('setSecret', ['gmail', 'x']), /not allowed/);
});

// ------------------------------------------------------------ WhatsApp helpers
test('chat resolution: exact, normalised, phone-number, ambiguous', () => {
  assert.equal(pickChatTitle(['Ravi Patel', 'Ravi Sharma'], 'Ravi Patel').title, 'Ravi Patel');
  assert.equal(pickChatTitle(['ravi  patel'], 'Ravi Patel').title, 'ravi  patel');
  assert.equal(pickChatTitle(['‪Ravi Patel‬'], 'Ravi Patel').title, '‪Ravi Patel‬');
  assert.equal(pickChatTitle(['+91 98765 43210'], '9876543210').title, '+91 98765 43210');
  assert.equal(pickChatTitle(['Ravi Patel'], 'Ravi').title, null, 'a first name is not the chat');
  const amb = pickChatTitle(['Ravi Patel', 'RAVI PATEL'], 'ravi patel');
  assert.equal(amb.title, null);
  assert.equal(amb.ambiguous.length, 2, 'never guess between look-alike chats');
  assert.ok(sameChat('Ravi Patel', 'ravi patel'));
  assert.ok(!sameChat('Ravi Patel', 'Ravi Patel (Office)'));
});

test('send confirmation needs a new outgoing message in the same chat', () => {
  const text = 'Hi Ravi, the data you asked for is ready.';
  assert.ok(messageSnippet(text).length > 10);
  assert.equal(isConfirmed({ baseline: 1, outs: ['old message'], composer: '', text, header: 'Ravi', chat: 'Ravi' }), false,
    'an old message does not confirm a new send');
  assert.equal(isConfirmed({ baseline: 1, outs: ['old', text], composer: '', text, header: 'Ravi', chat: 'Ravi' }), true);
  assert.equal(isConfirmed({ baseline: 0, outs: [text], composer: '', text, header: 'Someone Else', chat: 'Ravi' }), false,
    'the wrong chat never confirms');
  assert.equal(isConfirmed({ baseline: 0, outs: ['a link preview bubble'], composer: text, text, header: 'Ravi', chat: 'Ravi' }), false,
    'text still in the composer means Enter did not take');
});
