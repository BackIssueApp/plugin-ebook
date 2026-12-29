// Send to Kindle: Amazon files a book into someone's Kindle library when it is
// emailed to their Kindle address from a sender they approved. One mail server
// is set up for everyone; each user keeps their own Kindle address.
import fsp from 'node:fs/promises';
import path from 'node:path';
import nodemailer from './vendor/nodemailer/nodemailer.js';

const MB = 1024 * 1024;
/** Amazon's own limit for one email. */
export const KINDLE_MAX_MB = 50;
const KEEP_RESULT_MS = 10 * 60 * 1000;

export const KINDLE_SETTINGS = {
  ebooksSmtpHost:     { type: 'string', allowEmpty: true },
  ebooksSmtpPort:     { type: 'int', min: 1, max: 65535 },
  ebooksSmtpSecurity: { type: 'enum', values: ['starttls', 'tls', 'none'] },
  ebooksSmtpUser:     { type: 'string', allowEmpty: true },
  ebooksSmtpPass:     { type: 'string', allowEmpty: true },
  ebooksSmtpFrom:     { type: 'string', allowEmpty: true },
  ebooksSmtpMaxMb:    { type: 'int', min: 1, max: KINDLE_MAX_MB },
};
export const KINDLE_DEFAULTS = {
  ebooksSmtpHost: '', ebooksSmtpPort: 587, ebooksSmtpSecurity: 'starttls',
  ebooksSmtpUser: '', ebooksSmtpPass: '', ebooksSmtpFrom: '',
  ebooksSmtpMaxMb: 25, // what Gmail and many others accept
};

/** A Kindle address in its stored form, or null. Only Amazon's own domain:
 *  the server's mail account must not become a way to mail files to anyone. */
export function kindleAddress(text) {
  const s = String(text || '').trim().toLowerCase();
  return /^[a-z0-9._%+-]{1,64}@(free\.)?kindle\.com$/.test(s) ? s : null;
}

/** The address books are sent from: the one set, else the login if it is one. */
export function senderOf(cfg) {
  for (const v of [cfg.ebooksSmtpFrom, cfg.ebooksSmtpUser]) {
    const s = String(v || '').trim();
    if (/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(s)) return s;
  }
  return null;
}
export const mailReady = (cfg) => !!(String(cfg.ebooksSmtpHost || '').trim() && senderOf(cfg));

const maxMb = (cfg) => Math.min(KINDLE_MAX_MB, Math.max(1, Number(cfg.ebooksSmtpMaxMb) || KINDLE_DEFAULTS.ebooksSmtpMaxMb));
// An attachment travels as base64 in 76-character lines: 78 bytes for every 57.
const ENCODED = 78 / 57;
const OVERHEAD = 4096; // headers and the short text part
/** The largest book file, in bytes, that fits in one email. */
export const largestBook = (cfg) => Math.floor((maxMb(cfg) * MB - OVERHEAD) / ENCODED);

function transportFor(cfg) {
  const security = cfg.ebooksSmtpSecurity || 'starttls';
  const user = String(cfg.ebooksSmtpUser || '').trim();
  return nodemailer.createTransport({
    host: String(cfg.ebooksSmtpHost).trim(),
    port: Number(cfg.ebooksSmtpPort) || (security === 'tls' ? 465 : 587),
    secure: security === 'tls',
    requireTLS: security === 'starttls',
    ignoreTLS: security === 'none',
    ...(user ? { auth: { user, pass: String(cfg.ebooksSmtpPass || '') } } : {}),
    connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 120_000,
  });
}

/** A failure with a code the client has words for. */
export class KindleError extends Error {
  constructor(code, message, params) { super(message); this.code = code; this.params = params; }
}
function mailError(e) {
  const detail = String(e?.message || e).slice(0, 300);
  if (e?.responseCode === 552 || /size (exceeds|larger)|too (large|big)/i.test(detail)) return new KindleError('tooBigForServer', `the mail server says the book is too big: ${detail}`);
  if (['EAUTH', 'ENOAUTH', 'EOAUTH2'].includes(e?.code)) return new KindleError('login', `the mail server refused the login: ${detail}`);
  if (['ECONNECTION', 'ETIMEDOUT', 'EDNS', 'ESOCKET', 'ETLS', 'EREQUIRETLS'].includes(e?.code)) return new KindleError('connect', `could not reach the mail server: ${detail}`);
  return new KindleError('refused', `the mail server did not take the message: ${detail}`);
}
async function deliver(cfg, message) {
  const t = transportFor(cfg);
  try { return await t.sendMail({ from: senderOf(cfg), ...message }); }
  catch (e) { throw mailError(e); }
  finally { t.close(); }
}

/** A short message to the sender's own address, to prove the settings work. */
export async function sendTestMail(cfg) {
  if (!mailReady(cfg)) throw new KindleError('notSetUp', 'fill in the server and the sender address first');
  const to = senderOf(cfg);
  await deliver(cfg, { to: { address: to }, subject: 'BackIssue test email', text: 'Outgoing mail works. Books can now be sent to Kindle from BackIssue.' });
  return to;
}

/** The name the book arrives under; Amazon reads the type from the ending. */
export function bookFilename(title, file) {
  const clean = String(title || '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  return (clean || path.parse(file).name) + path.extname(file).toLowerCase();
}

/** Email one book file to a Kindle address. */
export async function sendBook(cfg, { to, file, title }) {
  if (!mailReady(cfg)) throw new KindleError('notSetUp', 'sending email is not set up');
  const st = await fsp.stat(file).catch(() => null);
  if (!st?.isFile()) throw new KindleError('unavailable', 'the book file is not available');
  const max = largestBook(cfg);
  if (st.size > max) {
    const mb = (n) => (n / MB).toFixed(1);
    throw new KindleError('tooBig', `this book is ${mb(st.size)} MB; at most ${mb(max)} MB fits in one email`, { size: mb(st.size), max: mb(max) });
  }
  const filename = bookFilename(title, file);
  await deliver(cfg, {
    to: { address: to }, subject: filename, text: 'Sent from BackIssue.',
    attachments: [{ filename, path: file, contentType: /\.pdf$/i.test(file) ? 'application/pdf' : 'application/epub+zip' }],
  });
}

/** Sends in the background, one at a time per user: fetching a book and
 *  uploading it can outlast a web request. `run` does the work. */
export function makeSendQueue({ log = console.warn } = {}) {
  const jobs = new Map();  // "user:issue" → { status, code?, params?, error? }
  const tails = new Map(); // user → the end of their queue
  const keyOf = (userId, issueId) => `${userId}:${issueId}`;
  return {
    status: (userId, issueId) => jobs.get(keyOf(userId, issueId)) || { status: 'none' },
    add(userId, issueId, run) {
      const key = keyOf(userId, issueId);
      if (jobs.get(key)?.status === 'sending') return jobs.get(key); // pressed twice: one email
      const job = { status: 'sending' };
      jobs.set(key, job);
      const mine = (tails.get(userId) || Promise.resolve()).then(run).then(
        () => { job.status = 'sent'; },
        (e) => {
          Object.assign(job, { status: 'failed', code: e instanceof KindleError ? e.code : 'failed', params: e?.params, error: String(e?.message || e) });
          log(`ebooks: send to Kindle failed (book ${issueId}): ${job.error}`);
        },
      ).then(() => {
        setTimeout(() => { if (jobs.get(key) === job) jobs.delete(key); }, KEEP_RESULT_MS).unref?.();
        if (tails.get(userId) === mine) tails.delete(userId);
      });
      tails.set(userId, mine);
      return job;
    },
  };
}

/** Routes. `ensureFile(row)` → the book's path on disk, fetched if need be. */
export function registerKindle({ api, config, store, uid, isFormat, ensureFile, permission }) {
  const queue = makeSendQueue();
  const mine = (req) => ({ ready: mailReady(config), from: senderOf(config), address: store.kindleAddress(uid(req)) });

  api.registerRoute('get', '/api/ebooks/kindle', (req, res) => res.json(mine(req)), { access: permission });
  // { address } — blank removes it.
  api.registerRoute('post', '/api/ebooks/kindle', (req, res) => {
    const raw = String(req.body?.address || '').trim();
    const address = kindleAddress(raw);
    if (raw && !address) return res.status(400).json({ code: 'badAddress', error: 'a Kindle address ends in @kindle.com' });
    store.setKindleAddress(uid(req), address);
    res.json(mine(req));
  }, { access: permission });

  // Tests the values in the form, saved or not. The path's ending makes core
  // ask for settings.manage; it is spelled out here as well.
  api.registerRoute('post', '/api/ebooks/kindle/test', async (req, res) => {
    const cfg = { ...KINDLE_DEFAULTS, ...Object.fromEntries(Object.keys(KINDLE_SETTINGS).map((k) => [k, req.body?.[k] ?? config[k]])) };
    try { res.json({ ok: true, to: await sendTestMail(cfg) }); }
    catch (e) { res.json({ ok: false, code: e.code, error: String(e?.message || e) }); }
  }, { access: 'settings.manage' });

  api.registerRoute('get', '/api/ebooks/issue/:id/kindle', (req, res) => {
    const { status, code, params } = queue.status(uid(req), Number(req.params.id));
    res.json({ status, code, params });
  }, { access: permission });
  api.registerRoute('post', '/api/ebooks/issue/:id/kindle', (req, res) => {
    const book = store.fileByIssue(Number(req.params.id));
    if (!book || !isFormat(book.format)) return res.status(404).json({ code: 'unavailable', error: 'not an ebook issue' });
    if (!mailReady(config)) return res.status(409).json({ code: 'notSetUp', error: 'sending email is not set up' });
    const to = store.kindleAddress(uid(req));
    if (!to) return res.status(409).json({ code: 'noAddress', error: 'save your Kindle address first' });
    const { status } = queue.add(uid(req), book.issue_id, async () => {
      let file;
      try { file = await ensureFile(book); }
      catch (e) { throw new KindleError('unavailable', `could not fetch the book: ${e?.message || e}`); }
      await sendBook(config, { to, file, title: book.title });
    });
    res.status(202).json({ status });
  }, { access: permission });
}
