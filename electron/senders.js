// Senders whose messages are never data requests: WhatsApp verified businesses (spotted
// by their badge in WhatsApp Web's chat list) and senders you chose to ignore. The phone
// app (Senders.kt) applies the same lists with the same matching.
//
// Hardening: lists come from settings/phone and are treated as untrusted shape —
// bounded, string-only, deduplicated. ignoredMatch() also reports match strength:
// an email matched only by display name (all a phone notification shows) is weak
// evidence, since display names can be copied; main/UI can surface that instead
// of silently discarding mail. ignoredReason() keeps the old behaviour.
const strip = (s) => String(s || '').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '');
const norm = (s) => strip(s).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 300);
const MAX_SENDERS = 2000;

// "whatsapp:urban company", "email:alerts@bank.in" (by name when the address is unknown).
function senderKey(channel, from = {}) {
  const f = from && typeof from === 'object' ? from : {};
  return channel === 'email' ? `email:${norm(f.address || f.name)}` : `whatsapp:${norm(f.chat || f.name)}`;
}

// Clean a persisted/transmitted sender list into a safe shape.
function validateSenderLists(lists = {}) {
  const verified = [...new Set((Array.isArray(lists?.verified) ? lists.verified : [])
    .filter((v) => typeof v === 'string').map((v) => v.slice(0, 300)).filter((v) => norm(v)))]
    .slice(0, MAX_SENDERS);
  const seen = new Set();
  const ignored = [];
  for (const i of Array.isArray(lists?.ignored) ? lists.ignored : []) {
    if (!i || typeof i !== 'object' || typeof i.key !== 'string') continue;
    const key = i.key.slice(0, 320);
    if (!/^(whatsapp|email):.+/.test(key) || seen.has(key)) continue;
    seen.add(key);
    ignored.push({
      key,
      channel: i.channel === 'email' ? 'email' : 'whatsapp',
      name: String(i.name || '').slice(0, 300),
      display: String(i.display || '').slice(0, 300),
      ...(Number.isFinite(i.at) ? { at: i.at } : {}),
    });
    if (ignored.length >= MAX_SENDERS) break;
  }
  return { verified, ignored };
}

// { reason, strength: 'exact' | 'name-only' | '' } — '' reason means the message
// may be a request. Name-only email matches should be recoverable, not final.
function ignoredMatch(msg, lists = {}) {
  const { verified, ignored } = validateSenderLists(lists);
  const channel = msg?.channel === 'email' ? 'email' : 'whatsapp';
  const key = senderKey(channel, msg?.from);
  if (key.endsWith(':')) return { reason: '', strength: '' };
  if (channel === 'whatsapp' && verified.some((v) => `whatsapp:${norm(v)}` === key)) {
    return { reason: 'verified business', strength: 'exact' };
  }
  if (ignored.some((i) => i.key === key)) return { reason: 'ignored sender', strength: 'exact' };
  // An email caught on the phone has only the sender's name.
  if (channel === 'email' && msg.from?.name) {
    const n = norm(msg.from.name);
    if (n && ignored.some((i) => i.channel === 'email' && (i.key === `email:${n}` || norm(i.name) === n || (i.display && norm(i.display) === n)))) {
      return { reason: 'ignored sender', strength: 'name-only' };
    }
  }
  return { reason: '', strength: '' };
}

// lists: { verified: [chat titles], ignored: [{ key, name, channel }] }. '' when the message may be a request.
function ignoredReason(msg, lists = {}) {
  return ignoredMatch(msg, lists).reason;
}

module.exports = { senderKey, ignoredReason, ignoredMatch, validateSenderLists, norm, MAX_SENDERS };
