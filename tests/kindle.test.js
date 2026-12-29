// Send to Kindle, end to end: a real mail conversation with a small SMTP
// server on localhost, and the routes on the real core server. Nothing here
// reaches the internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { epubBuffer } from './fixtures.js';
import {
  KINDLE_DEFAULTS, KindleError, bookFilename, kindleAddress, largestBook, mailReady, makeSendQueue, sendBook, sendTestMail, senderOf,
} from '../kindle.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ebooks-kindle-'));

/** Speaks just enough SMTP to take a message. `replies` overrides the answer
 *  to a command, or to the finished message ('DATA-END'). */
async function mailServer(replies = {}) {
  const mails = [];
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = ''; let data = null; let mail = { to: [] };
    const say = (s) => sock.write(`${s}\r\n`);
    say('220 test');
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        if (data !== null) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mail.body = buf.slice(0, end); buf = buf.slice(end + 5); data = null;
          if (!replies['DATA-END']) mails.push(mail);
          mail = { to: [] };
          say(replies['DATA-END'] || '250 taken');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
        const cmd = line.split(' ')[0].toUpperCase();
        if (replies[cmd]) say(replies[cmd]);
        else if (cmd === 'EHLO') { sock.write('250-test\r\n250 AUTH PLAIN\r\n'); }
        else if (cmd === 'AUTH') { mail.auth = Buffer.from(line.split(' ')[2], 'base64').toString(); say('235 ok'); }
        else if (cmd === 'MAIL') { mail.from = line.match(/<(.*?)>/)[1]; say('250 ok'); }
        else if (cmd === 'RCPT') { mail.to.push(line.match(/<(.*?)>/)[1]); say('250 ok'); }
        else if (cmd === 'DATA') { data = ''; say('354 go'); }
        else if (cmd === 'QUIT') { say('221 bye'); sock.end(); } else say('250 ok');
      }
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const cfg = { ...KINDLE_DEFAULTS, ebooksSmtpHost: '127.0.0.1', ebooksSmtpPort: server.address().port, ebooksSmtpSecurity: 'none', ebooksSmtpUser: 'books@home.test', ebooksSmtpPass: 'pw' };
  return { cfg, mails, close: () => new Promise((ok) => server.close(ok)) };
}
const attachmentOf = (mail) => {
  const part = mail.body.split(/\r\n--/).find((p) => /Content-Disposition: attachment/i.test(p));
  return { head: part.split('\r\n\r\n')[0], bytes: Buffer.from(part.split('\r\n\r\n')[1], 'base64') };
};
const until = async (fn) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };

test('only a single Kindle address is accepted', () => {
  assert.equal(kindleAddress('  Reader_1@Kindle.com '), 'reader_1@kindle.com');
  assert.equal(kindleAddress('reader@free.kindle.com'), 'reader@free.kindle.com');
  for (const bad of ['', null, 'reader', 'me@gmail.com', 'me@kindle.com.evil.test', 'me@evilkindle.com', 'a@kindle.com,b@x.test', 'a@kindle.com\r\nBcc: b@x.test', '<a@kindle.com>', 'x@y.test a@kindle.com']) {
    assert.equal(kindleAddress(bad), null, String(bad));
  }
});

test('the sender is the address set, else the login; without one mail is not ready', () => {
  assert.equal(senderOf({ ebooksSmtpFrom: 'a@b.test', ebooksSmtpUser: 'c@d.test' }), 'a@b.test');
  assert.equal(senderOf({ ebooksSmtpFrom: '', ebooksSmtpUser: 'c@d.test' }), 'c@d.test');
  assert.equal(mailReady({ ebooksSmtpHost: 'mail.test', ebooksSmtpUser: 'apikey' }), false);
  assert.equal(mailReady({ ebooksSmtpHost: '', ebooksSmtpFrom: 'a@b.test' }), false);
});

test('book names keep their letters and lose what a filename cannot hold', () => {
  assert.equal(bookFilename('Émile: ou/de l’éducation?', '/x/a.EPUB'), 'Émile ou de l’éducation.epub');
  assert.equal(bookFilename('', '/x/some-file.pdf'), 'some-file.pdf');
});

test('the book arrives whole, under its title', async () => {
  const dir = tmp(); const m = await mailServer();
  try {
    const file = path.join(dir, 'x.epub');
    const bytes = await epubBuffer('Les Misérables', { author: 'V. Hugo' });
    fs.writeFileSync(file, bytes);
    await sendBook(m.cfg, { to: 'reader@kindle.com', file, title: 'Dune' });
    const [mail] = m.mails;
    assert.deepEqual(mail.to, ['reader@kindle.com']);
    assert.equal(mail.from, 'books@home.test');
    assert.equal(mail.auth, '\0books@home.test\0pw');
    const a = attachmentOf(mail);
    assert.match(a.head, /application\/epub\+zip/);
    assert.match(a.head, /filename="?Dune\.epub/);
    assert.ok(a.bytes.equals(bytes), 'byte for byte');
  } finally { await m.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the size limit counts the email, not the file, and is checked before connecting', async () => {
  const dir = tmp(); const m = await mailServer();
  try {
    const cfg = { ...m.cfg, ebooksSmtpMaxMb: 1 };
    const max = largestBook(cfg);
    const file = path.join(dir, 'x.pdf');
    fs.writeFileSync(file, Buffer.alloc(max, 7));
    await sendBook(cfg, { to: 'reader@kindle.com', file, title: 'Fits' });
    assert.ok(m.mails[0].body.length <= 1024 * 1024, 'the largest allowed book stays within the limit');
    assert.ok(m.mails[0].body.length > 1024 * 1024 * 0.98, 'without wasting much of it');
    fs.appendFileSync(file, 'x');
    await assert.rejects(sendBook(cfg, { to: 'reader@kindle.com', file, title: 'Not' }), (e) => e.code === 'tooBig' && e.params.max === (max / 1048576).toFixed(1));
    assert.equal(m.mails.length, 1);
    assert.equal(largestBook({ ebooksSmtpMaxMb: 500 }), largestBook({ ebooksSmtpMaxMb: 50 }), 'never past what Amazon takes');
  } finally { await m.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('mail server trouble comes back as a reason; the password never does', async () => {
  const code = async (replies, change = {}) => {
    const m = await mailServer(replies);
    try { await sendTestMail({ ...m.cfg, ebooksSmtpPass: 'hunter2', ...change }); return 'ok'; }
    catch (e) { assert.ok(e instanceof KindleError); assert.ok(!e.message.includes('hunter2')); return e.code; } finally { await m.close(); }
  };
  assert.deepEqual(await Promise.all([
    code({}), code({ AUTH: '535 no' }), code({ 'DATA-END': '552 too big' }), code({ RCPT: '550 no' }),
    code({}, { ebooksSmtpSecurity: 'starttls' }), // the server offers no encryption
    code({}, { ebooksSmtpHost: '' }),
  ]), ['ok', 'login', 'tooBigForServer', 'refused', 'connect', 'notSetUp']);
  assert.equal(await code({}, { ebooksSmtpPort: 1 }), 'connect');
});

test('pressing twice sends once; one user\'s books go one after another', async () => {
  const q = makeSendQueue({ log: () => {} });
  const seen = []; let release;
  const gate = new Promise((ok) => { release = ok; });
  const run = (n) => async () => { seen.push(n); if (n === 'a') await gate; if (n === 'b') throw new Error('x'); };
  q.add(1, 10, run('a')); q.add(1, 10, run('again')); q.add(1, 11, run('b')); q.add(2, 10, run('other user'));
  await until(() => seen.length === 2);
  assert.deepEqual(seen, ['a', 'other user']);
  release();
  await until(() => q.status(1, 11).status === 'failed');
  assert.equal(q.status(1, 10).status, 'sent');
  assert.equal(q.status(3, 10).status, 'none');
  q.add(1, 11, async () => {});
  await until(() => q.status(1, 11).status === 'sent'); // a failure can be tried again
});

test('routes: own address per user, own permission, admin-only test', async () => {
  process.env.PLUGINS_DIR = 'nonexistent-' + Date.now();
  process.env.METADATA_BASE_OVERRIDE = 'http://127.0.0.1:9/api';
  const { openDb } = await import('../../../src/db.js');
  const { createApp } = await import('../../../src/server.js');
  const { pluginApi, registeredRoutes } = await import('../../../src/plugins.js');
  const config = (await import('../../../src/config.js')).default;
  const dir = tmp(); const m = await mailServer(); const before = { ...config };
  let s;
  try {
    config.dbPath = path.join(dir, 'cat.db'); config.metadataInstanceKey = '';
    const db = openDb(config.dbPath);
    const books = path.join(dir, 'books'); fs.mkdirSync(books);
    fs.writeFileSync(path.join(books, 'k.epub'), await epubBuffer('Kindle Book', { author: 'A B' }));
    db.prepare("INSERT INTO libraries (name, type, root_folder, sort_order) VALUES ('Books', 'ebook', ?, 0)").run(books);
    (await import('../index.js')).default(pluginApi);
    const app = createApp({ openApiBeforeSetup: true, db, state: { queue: {} }, getSettings: () => ({}), saveSettings: (b) => b, prepareRedownload: async () => {}, runDownloads: async () => {}, pluginRoutes: registeredRoutes() });
    s = await new Promise((ok) => { const x = app.listen(0, () => ok(x)); });
    const base = `http://localhost:${s.address().port}/api`;
    const call = async (cookie, method, url, body) => {
      const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], ...(await r.json().catch(() => ({}))), http: r.status };
    };
    const admin = (await call('', 'POST', '/auth/register', { username: 'admin', password: 'adminpass1' })).cookie;
    const user = async (role) => {
      await call(admin, 'POST', '/users', { username: role, password: 'somepass11', role });
      return (await call('', 'POST', '/auth/login', { username: role, password: 'somepass11' })).cookie;
    };
    const trusted = await user('trusted'); const viewer = await user('viewer');
    await call(admin, 'POST', '/ebooks/scan', {});
    const id = await until(() => db.prepare('SELECT issue_id FROM ebooks_files').get()?.issue_id);
    const send = `/ebooks/issue/${id}/kindle`;

    assert.equal((await call(viewer, 'GET', '/ebooks/kindle')).http, 403);
    assert.equal((await call(viewer, 'POST', send)).http, 403);
    assert.equal((await call(trusted, 'POST', '/ebooks/kindle/test', {})).http, 403);

    assert.equal((await call(trusted, 'GET', '/ebooks/kindle')).ready, false);
    assert.equal((await call(trusted, 'POST', send)).code, 'notSetUp');
    // The test uses the form's values, before anything is saved.
    const t = await call(admin, 'POST', '/ebooks/kindle/test', m.cfg);
    assert.deepEqual([t.ok, t.to, m.mails.length], [true, 'books@home.test', 1]);
    assert.equal(config.ebooksSmtpHost, '');

    Object.assign(config, m.cfg);
    assert.equal((await call(trusted, 'POST', send)).code, 'noAddress');
    assert.equal((await call(trusted, 'POST', '/ebooks/kindle', { address: 'me@gmail.com' })).code, 'badAddress');
    assert.equal((await call(trusted, 'POST', '/ebooks/kindle', { address: 'Me@kindle.com' })).address, 'me@kindle.com');
    const mine = await call(trusted, 'GET', '/ebooks/kindle');
    assert.deepEqual([mine.ready, mine.from, mine.address], [true, 'books@home.test', 'me@kindle.com']);
    assert.ok(!JSON.stringify(mine).includes('pw'));
    assert.equal((await call(admin, 'GET', '/ebooks/kindle')).address, null, 'an address is its owner\'s alone');

    assert.equal((await call(trusted, 'POST', send)).http, 202);
    await until(async () => (await call(trusted, 'GET', send)).status === 'sent');
    assert.deepEqual(m.mails[1].to, ['me@kindle.com']);
    assert.match(attachmentOf(m.mails[1]).head, /Kindle Book\.epub/);

    fs.rmSync(path.join(books, 'k.epub'));
    await call(trusted, 'POST', send);
    const failed = await until(async () => { const r = await call(trusted, 'GET', send); return r.status === 'failed' && r; });
    assert.equal(failed.code, 'unavailable');
    assert.equal((await call(trusted, 'POST', '/ebooks/issue/999999/kindle')).http, 404);
    assert.equal((await call(trusted, 'POST', '/ebooks/kindle', { address: '' })).address, null);
  } finally {
    s?.close(); await m.close(); Object.assign(config, before);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows holds the db */ }
  }
});
