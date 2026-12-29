// Books client — injected by core via window.BackIssue. Books live in the
// normal Library/series flow, so this file adds NO pages of its own: it
// registers per-issue actions (Read / Download file) and a cover provider for
// ebook issues, owns the series page's shelf (grid of covers or a list, via
// core's registerSeriesView) plus the book detail sheet the shelf opens, and
// owns the EPUB reading shell — the vendored foliate-js engine in an overlay
// styled like the comic reader (same chrome vocabulary: full-screen flex
// column, translucent top/bottom bars, chrome-hidden translate, tap zones /
// arrow keys), with font/theme/spacing settings and per-user progress +
// resume. PDFs stream inline to the browser's own viewer.
(function () {
  'use strict';

  const VENDOR = '/plugins/ebooks/client/vendor/foliate-js/view.js';
  const THEMES = {
    light: { bg: '#ffffff', fg: '#1b1b1f', link: '#1a5fb4' },
    sepia: { bg: '#f3ead3', fg: '#4f402a', link: '#8a5a2b' },
    dark:  { bg: '#14141a', fg: '#c8c8d0', link: '#7aa2ff' },
  };
  const SETTINGS_KEY = 'ebooksReaderSettings';
  const FINISHED = 0.98; // an EPUB read this far counts as finished

  window.BackIssue.registerClient((api) => {
    const esc = api.escapeHtml;
    const icon = (n, o) => (api.icon && api.icon(n, o)) || '';
    // Translations: api.t when the host has it (BackIssue > 0.9.0), the inline
    // English otherwise. Catalog keys live under locales/<lang>.json.
    const NS = 'ebooks.';
    const fill = (str, p) => (p ? String(str).replace(/\{(\w+)\}/g, (m, k) => (p[k] === undefined || p[k] === null ? m : String(p[k]))) : String(str));
    const tr = (key, en, params) => { if (typeof api.t !== 'function') return fill(en, params); const v = api.t(NS + key, params); return v === NS + key ? fill(en, params) : v; };
    const te = (key, en, params) => esc(tr(key, en, params));
    const lang = () => (typeof api.lang === 'function' ? api.lang() : undefined);
    const canUse = () => typeof api.can !== 'function' || api.can('ebooks.use');

    // ---------- Wanted tab ----------
    // Titles asked for from the catalog that no source has delivered yet, as
    // a tab on core's Wanted page (registerWantedTab; older cores lack it).
    // Searched for again on the schedule, or now; cancel drops one.
    (function wantedTab() {
      if (typeof api.registerWantedTab !== 'function') return;
      const BASE = '/api/ebooks/wanted';
      const hasLibrary = () => (api.libraries ? api.libraries() : []).some((l) => l.type === 'ebook');
      let tries = 0;
      (function register() {
        if (!hasLibrary()) { if (++tries < 40) setTimeout(register, 250); return; }
        api.registerWantedTab({ id: 'ebooks', label: () => tr('wanted.tab', 'Books'), render: load });
      })();
      const day = (iso) => { try { return new Date(iso).toLocaleDateString(typeof api.lang === 'function' ? api.lang() : undefined, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return String(iso || '').slice(0, 10); } };
      // What a search attempt (or the last one) came to, in words.
      const outcome = (status, title, error) => {
        switch (status) {
          case 'imported': case 'on-shelf': return tr('wanted.inLibrary', '{title} is in the library.', { title });
          case 'grabbed': case 'downloading': return tr('wanted.downloading', '{title} is downloading.', { title });
          case 'active': return tr('wanted.alreadyDownloading', '{title} is already downloading.', { title });
          case 'no-match': return tr('wanted.noMatch', 'No source has {title} yet. It stays wanted.', { title });
          case 'no-sources': return tr('wanted.noSources', 'No download source that carries books is turned on (Settings → Downloading).');
          case 'no-library': return tr('wanted.noLibrary', 'There is no Books library to file it in. Create one under Settings → Library.');
          case 'unsupported': return tr('wanted.unsupported', 'This server is too old to download books.');
          default: return tr('wanted.failed', 'The search failed: {error}', { error: error || status || '?' });
        }
      };
      const KNOWN = ['no-match', 'no-sources', 'no-library', 'unsupported'];
      async function load(box, ctx) {
        box.innerHTML = '<div class="pw-wanted__note">' + te('wanted.loading', 'Loading…') + '</div>';
        let rows;
        try { rows = (await ctx.get(BASE)).wanted; } catch { rows = null; }
        if (!Array.isArray(rows)) { box.innerHTML = '<div class="pw-wanted__note pw-wanted__note--bad">' + te('wanted.loadFailed', 'Couldn’t load the wanted list.') + '</div>'; return; }
        paint(box, ctx, rows);
      }
      function paint(box, ctx, rows) {
        const manage = ctx.can('library.manage');
        if (!rows.length) {
          box.innerHTML = '<div class="pw-wanted__empty"><b>' + te('wanted.emptyTitle', 'Nothing wanted') + '</b><p>' + te('wanted.empty', 'Titles you add from the catalog with + Add show here until a source delivers them.') + '</p></div>';
          return;
        }
        const n = rows.length;
        box.innerHTML = '<p class="pw-wanted__sum">' + esc(tr('wanted.count', n === 1 ? '{n} book wanted.' : '{n} books wanted.', { count: n, n })) + ' ' + te('wanted.schedule', 'Each one is searched for again on the Fill wanted books schedule.') + '</p><div class="pw-wanted__list"></div>';
        const list = box.querySelector('.pw-wanted__list');
        for (const w of rows) {
          const row = document.createElement('div');
          row.className = 'pw-wanted__row';
          const cover = w.cover ? api.safeUrl(w.cover) : '';
          const by = [w.author, w.year].filter(Boolean).join(' · ');
          const tried = w.tried_at
            ? (w.last_error
              ? tr('wanted.triedFailed', 'Last searched {date}: {outcome}', { date: day(w.tried_at), outcome: KNOWN.includes(w.last_error) ? outcome(w.last_error, w.title) : w.last_error })
              : tr('wanted.tried', 'Last searched {date}', { date: day(w.tried_at) }))
            : tr('wanted.notTried', 'Not searched yet');
          row.innerHTML =
            '<span class="pw-wanted__cover">' + (cover ? '<img loading="lazy" alt="" referrerpolicy="no-referrer" src="' + esc(cover) + '">' : '') + '</span>' +
            '<span class="pw-wanted__main"><span class="pw-wanted__title">' + esc(w.title) + '</span>' +
              (by ? '<span class="pw-wanted__by">' + esc(by) + '</span>' : '') +
              '<span class="pw-wanted__meta">' + te('wanted.added', 'Added {date}', { date: day(w.added_at) }) + ' · ' + esc(tried) + '</span></span>' +
            (manage ? '<span class="pw-wanted__actions">' +
              '<button type="button" class="btn btn--ghost pw-wanted__retry">' + te('wanted.searchNow', 'Search now') + '</button>' +
              '<button type="button" class="btn btn--ghost pw-wanted__cancel">' + te('wanted.cancel', 'Cancel') + '</button></span>' : '');
          const img = row.querySelector('img');
          if (img) img.onerror = () => img.remove();
          const retry = row.querySelector('.pw-wanted__retry');
          if (retry) retry.onclick = async () => {
            retry.disabled = true; retry.textContent = tr('wanted.searching', 'Searching…');
            let r;
            try { r = await ctx.post(BASE + '/' + w.id + '/retry'); } catch (e) { r = { status: 'error', error: String(e && e.message || e) }; }
            const good = ['imported', 'on-shelf', 'grabbed', 'downloading', 'active'].includes(r && r.status);
            ctx.toast(outcome(r && r.status, w.title, r && r.error), good ? 'ok' : (r && r.status === 'no-match' ? 'info' : 'warn'));
            load(box, ctx);
          };
          const cancel = row.querySelector('.pw-wanted__cancel');
          if (cancel) cancel.onclick = async () => {
            cancel.disabled = true;
            let r;
            try { r = await ctx.del(BASE + '/' + w.id); } catch (e) { r = { error: String(e && e.message || e) }; }
            if (r && r.error) { cancel.disabled = false; ctx.toast(tr('wanted.cancelFailed', 'Couldn’t cancel: {error}', { error: r.error }), 'error'); return; }
            ctx.toast(tr('wanted.cancelled', '{title} is no longer wanted.', { title: w.title }), 'ok');
            paint(box, ctx, rows.filter((x) => x.id !== w.id));
          };
          list.appendChild(row);
        }
      }
    })();

    // The series page hands ebook series' whole issue area to this view
    // (core's registerSeriesView) — registered before the permission gate so
    // the page always has a view (it explains itself to roles without the
    // permission). On cores without the hook this is a no-op and the old
    // generic issue list renders instead.
    // ---------- home rails ----------
    // Two book rails in core's #home-plugin-rail slot, alongside the reader's
    // comic shelves and the audiobook rails (each side owns a display:contents
    // wrapper so they coexist). Visibility is per user and saved server-side,
    // so it follows the account rather than the browser.
    const EB_SHELVES = [
      { key: 'eb-continue', pref: 'showContinue', title: ['rails.continueReading', 'Continue reading'], facet: '{"status":"reading"}' },
      { key: 'eb-new',      pref: 'showNew',      title: ['rails.newBooks', 'New books'],               facet: null },
    ];
    const shelfTitle = (sh) => tr(sh.title[0], sh.title[1]);
    let ebLibId;          // undefined = unresolved, null = none
    let ebPrefs = null;
    const ebShelfOn = (sh) => ((ebPrefs && sh.pref in ebPrefs) ? ebPrefs[sh.pref] !== false : true);

    async function ebookLibId() {
      if (ebLibId !== undefined) return ebLibId;
      // Reuse the library list the SPA already fetched at boot; only a core too
      // old to share it falls back to its own /api/status request.
      if (api.libraries) {
        for (let i = 0; i < 40; i++) {
          const libs = api.libraries();
          if (libs.length) { ebLibId = libs.find((l) => l.type === 'ebook')?.id ?? null; return ebLibId; }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      try {
        const st = await api.get('/api/status');
        ebLibId = (st.libraries || []).find((l) => l.type === 'ebook')?.id ?? null;
      } catch { ebLibId = null; }
      return ebLibId;
    }

    async function renderEbookRails() {
      const slot = api.slot && api.slot('home-plugin-rail');
      if (!slot) return;
      const libId = await ebookLibId();
      if (!libId) return;
      try { ebPrefs = await api.get('/api/ebooks/home-prefs'); } catch { /* keep last/defaults */ }
      syncEbookPrefs();
      const shown = EB_SHELVES.filter(ebShelfOn);
      const results = await Promise.all(shown.map((sh) => {
        // counts=0: rails never show the filter chips' counts, so skip that
        // pass server-side (it is the expensive half of a page request).
        const q = '/api/collection?library=' + libId + '&limit=15&offset=0&sort=added&counts=0'
          + (sh.facet ? '&facet=' + encodeURIComponent(sh.facet) : '');
        return api.get(q)
          .then((r) => ({ sh, items: Array.isArray(r) ? r : (r.rows || r.items || []) }))
          .catch(() => ({ sh, items: [] }));
      }));
      const desired = [];
      for (const { sh, items } of results) if (items.length) desired.push(buildEbRail(sh, items));
      let wrap = slot.querySelector('#ebooks-home-rails');
      if (!desired.length) { if (wrap) wrap.remove(); return; }
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'ebooks-home-rails';
        wrap.style.display = 'contents';
        slot.appendChild(wrap);
      }
      // Reuse an unchanged rail node so the browser keeps scroll position and
      // doesn't re-fetch covers on every poll.
      const existing = new Map([...wrap.children].map((el) => [el.dataset.shelf, el]));
      const finalNodes = desired.map((next) => {
        const old = existing.get(next.dataset.shelf);
        return old && old.innerHTML === next.innerHTML ? old : next;
      });
      const unchanged = finalNodes.length === wrap.children.length
        && finalNodes.every((n, i) => n === wrap.children[i]);
      if (!unchanged) wrap.replaceChildren(...finalNodes);
    }

    function buildEbRail(shelf, items) {
      const sec = document.createElement('section');
      sec.className = 'ab-rail';  // shares the rail styling with the audiobook rails
      sec.dataset.shelf = shelf.key;
      const head = document.createElement('div');
      head.className = 'ab-rail__head';
      const h = document.createElement('span');
      h.className = 'ab-rail__title';
      h.textContent = shelfTitle(shelf);
      const hide = document.createElement('button');
      hide.className = 'ab-rail__hide';
      hide.title = tr('rails.hideTitle', 'Hide this rail — turn it back on from your Profile');
      hide.setAttribute('aria-label', tr('rails.hideAria', 'Hide {title}', { title: shelfTitle(shelf) }));
      hide.innerHTML = icon('close', { size: 16 }) || '×';
      hide.onclick = async () => {
        try { ebPrefs = await api.post('/api/ebooks/home-prefs', { [shelf.pref]: false }); }
        catch { /* retry on the next render */ }
        renderEbookRails();
      };
      head.append(h, hide);
      const track = document.createElement('div');
      track.className = 'ab-rail__track';
      for (const it of items) track.appendChild(ebCard(it));
      sec.append(head, track);
      return sec;
    }

    function ebCard(it) {
      const el = document.createElement('button');
      el.className = 'ab-rail__card';
      el.title = it.title || '';
      const cover = document.createElement('span');
      cover.className = 'ab-rail__cover';
      if (it.cover_url) {
        const img = document.createElement('img');
        img.src = it.cover_url;
        img.alt = '';
        img.loading = 'lazy';
        img.onerror = () => { img.style.visibility = 'hidden'; };
        cover.appendChild(img);
      }
      const label = document.createElement('span');
      label.className = 'ab-rail__label';
      const b = document.createElement('b');
      b.textContent = it.title || tr('untitled', 'Untitled');
      label.appendChild(b);
      el.append(cover, label);
      if (it.publisher) {
        const sub = document.createElement('small');
        sub.className = 'ab-rail__sub';
        sub.textContent = it.publisher;
        el.appendChild(sub);
      }
      el.onclick = () => { if (api.openSeries) api.openSeries(it.id); };
      return el;
    }

    // Per-user rail toggles on the Profile page (mirrors the audiobook rails).
    function syncEbookPrefs() {
      const slot = api.slot && api.slot('profile-plugin-slot');
      if (!slot) return;
      let card = slot.querySelector('#ebooks-rails-prefs');
      if (!card) {
        card = document.createElement('section');
        card.className = 'settings-section';
        card.id = 'ebooks-rails-prefs';
        card.innerHTML = '<p class="modal__subhead">' + te('prefs.title', 'Book rails') + '</p>'
          + '<p class="modal__note">' + te('prefs.note', 'Which book rails appear on your home screen.') + '</p>'
          + '<div class="ab-rails-prefs">'
          + EB_SHELVES.map((sh) => '<label class="ab-rails-row"><input type="checkbox" data-pref="'
            + sh.pref + '"> ' + esc(shelfTitle(sh)) + '</label>').join('')
          + '</div>';
        slot.appendChild(card);
        card.querySelectorAll('input[data-pref]').forEach((cb) => {
          cb.onchange = async () => {
            try { ebPrefs = await api.post('/api/ebooks/home-prefs', { [cb.dataset.pref]: cb.checked }); }
            catch { /* keep the UI as the user left it */ }
            renderEbookRails();
          };
        });
      }
      for (const cb of card.querySelectorAll('input[data-pref]')) {
        cb.checked = ebPrefs ? ebPrefs[cb.dataset.pref] !== false : true;
      }
    }

    renderEbookRails();

    api.registerSeriesView && api.registerSeriesView({ type: 'ebook', render: renderBooksView });

    // ---------------- Send to Kindle ----------------
    // One mail server for everyone (the settings card below), one Kindle
    // address per user (their Profile page, or asked for on the first send).
    const canKindle = () => canUse() && (typeof api.can !== 'function' || api.can('ebooks.kindle'));
    let kindle = null;               // { ready, from, address }, null until loaded
    const kindleSending = new Set(); // issue ids on their way
    const kindleReady = () => !!(kindle && kindle.ready && canKindle());
    // What a failure code means, in words.
    const kindleReason = (r) => {
      switch (r && r.code) {
        case 'notSetUp': return tr('kindle.err.notSetUp', 'Sending email isn’t set up on this server yet.');
        case 'badAddress': return tr('kindle.err.badAddress', 'That isn’t a Kindle address. It ends in @kindle.com.');
        case 'tooBig': return tr('kindle.err.tooBig', 'This book is {size} MB, and at most {max} MB fits in one email.', r.params);
        case 'tooBigForServer': return tr('kindle.err.tooBigForServer', 'The mail server says this book is too big.');
        case 'login': return tr('kindle.err.login', 'The mail server refused the login. An admin can fix this in Settings.');
        case 'connect': return tr('kindle.err.connect', 'The mail server couldn’t be reached.');
        case 'refused': return tr('kindle.err.refused', 'The mail server didn’t accept the message.');
        case 'unavailable': return tr('kindle.err.unavailable', 'The book’s file isn’t available.');
        default: return tr('kindle.err.failed', 'Something went wrong on the server.');
      }
    };
    const approveHtml = () => '<p class="modal__note">' + te('kindle.approve', 'Amazon only takes books from senders you approve. In your Amazon account, open Manage Your Content and Devices, then Preferences, then Personal Document Settings, and add this address to the approved list:') +
      ' <b class="ebk__sender">' + esc((kindle && kindle.from) || '') + '</b></p>';

    async function loadKindle() {
      if (!canKindle()) return;
      try {
        const r = await api.get('/api/ebooks/kindle');
        if (!r || typeof r.ready !== 'boolean') return;
        kindle = r;
      } catch { return; }
      syncKindleCard();
      api.refreshIssueActions && api.refreshIssueActions();
    }
    // Saves the address; null on success, else what to tell the user.
    async function saveKindle(address) {
      let r;
      try { r = await api.post('/api/ebooks/kindle', { address }); } catch { r = null; }
      if (!r || typeof r.ready !== 'boolean') return kindleReason(r);
      kindle = r;
      syncKindleCard();
      return null;
    }

    // Profile page: the user's own address. Shown once an admin set up mail.
    function syncKindleCard() {
      const slot = api.slot && api.slot('profile-plugin-slot');
      if (!slot) return;
      let card = slot.querySelector('#ebooks-kindle-card');
      if (!kindleReady()) { if (card) card.remove(); return; }
      if (!card) {
        card = document.createElement('section');
        card.className = 'settings-section';
        card.id = 'ebooks-kindle-card';
        slot.appendChild(card);
      }
      card.innerHTML = '<p class="modal__subhead">' + te('kindle.title', 'Send to Kindle') + '</p>' +
        '<label class="field ebk__klabel"><span>' + te('kindle.address', 'Your Kindle email address') + '</span>' +
          '<input class="ebk__kaddr" type="email" spellcheck="false" autocomplete="off" placeholder="name@kindle.com" value="' + esc(kindle.address || '') + '"></label>' +
        '<p class="modal__note">' + te('kindle.where', 'Amazon lists it under Manage Your Content and Devices, Preferences, Personal Document Settings. Leave it blank to remove it.') + '</p>' +
        approveHtml() +
        '<button type="button" class="btn btn--ghost ebk__ksave">' + te('kindle.save', 'Save address') + '</button>';
      const save = card.querySelector('.ebk__ksave');
      save.onclick = async () => {
        save.disabled = true;
        const problem = await saveKindle(card.querySelector('.ebk__kaddr').value.trim());
        save.disabled = false;
        api.toast(problem || tr('kindle.saved', 'Kindle address saved.'), problem ? 'error' : 'success');
      };
    }

    // First send without an address: ask for it here, then carry on.
    function askKindleAddress(then) {
      const dlg = document.createElement('dialog');
      dlg.className = 'ebk__dlg';
      dlg.setAttribute('aria-label', tr('kindle.title', 'Send to Kindle'));
      dlg.innerHTML = '<form method="dialog"><p class="modal__subhead">' + te('kindle.title', 'Send to Kindle') + '</p>' +
        '<label class="field ebk__klabel"><span>' + te('kindle.address', 'Your Kindle email address') + '</span>' +
          '<input class="ebk__kaddr" type="text" inputmode="email" spellcheck="false" autocomplete="off" placeholder="name@kindle.com"></label>' +
        approveHtml() +
        '<p class="ebk__dlg-err" role="alert" hidden></p>' +
        '<div class="ebk__dlg-acts"><button type="button" class="btn btn--ghost ebk__dlg-no">' + te('kindle.cancel', 'Cancel') + '</button>' +
        '<button type="submit" class="btn btn--primary">' + te('kindle.saveSend', 'Save and send') + '</button></div></form>';
      const err = dlg.querySelector('.ebk__dlg-err');
      const go = dlg.querySelector('[type=submit]');
      // Esc belongs to the dialog, not to the book sheet underneath.
      dlg.addEventListener('keydown', (e) => e.stopPropagation());
      dlg.addEventListener('close', () => dlg.remove());
      dlg.querySelector('.ebk__dlg-no').onclick = () => dlg.close();
      dlg.querySelector('form').onsubmit = async (e) => {
        e.preventDefault();
        const address = dlg.querySelector('.ebk__kaddr').value.trim();
        go.disabled = true;
        const problem = address ? await saveKindle(address) : kindleReason({ code: 'badAddress' });
        go.disabled = false;
        if (problem) { err.textContent = problem; err.hidden = false; return; }
        dlg.close();
        then();
      };
      document.body.appendChild(dlg);
      dlg.showModal();
    }

    // The server sends in the background; ask until it has an outcome.
    async function sendToKindle(issue) {
      if (kindleSending.has(issue.id)) return;
      if (!kindle.address) { askKindleAddress(() => sendToKindle(issue)); return; }
      const url = '/api/ebooks/issue/' + issue.id + '/kindle';
      const title = issue.title || tr('untitled', 'Untitled');
      const mark = (on) => { if (on) kindleSending.add(issue.id); else kindleSending.delete(issue.id); api.refreshIssueActions && api.refreshIssueActions(); };
      const failed = (r) => api.toast(tr('kindle.failed', 'Couldn’t send “{title}”: {reason}', { title, reason: kindleReason(r) }), 'error');
      mark(true);
      try {
        let r = await api.post(url);
        if (r && r.status === 'sending') api.toast(tr('kindle.sending', 'Sending “{title}” to {address}…', { title, address: kindle.address }), 'info');
        let misses = 0;
        while (r && r.status === 'sending') {
          await new Promise((ok) => setTimeout(ok, 2000));
          // A dropped connection says nothing about the email: ask again.
          let next = null;
          try { next = await api.get(url); } catch { /* counted below */ }
          if (next && next.status) { r = next; misses = 0; } else if (++misses >= 15) r = null;
        }
        if (r && r.status === 'sent') api.toast(tr('kindle.sent', '“{title}” was emailed to {address}. Amazon usually takes a few minutes to deliver it.', { title, address: kindle.address }), 'success');
        else failed(r);
      } catch { failed(null); } finally { mark(false); }
    }

    // Settings → Plugins: the mail server. Core loads and saves the set-* fields.
    (function kindleSettings() {
      const slot = api.slot && (api.slot('settings-plugin-panels') || api.slot('settings-plugin-sources'));
      if (!slot || document.getElementById('set-ebooksSmtpHost')) return;
      const block = document.createElement('div');
      block.className = 'src-block';
      block.id = 'ebooks-kindle-settings';
      block.innerHTML = '<div class="src-toggle"><div class="src-toggle__text"><b>' + te('kindle.title', 'Send to Kindle') + '</b>' +
          '<span class="modal__note src-toggle__note">' + te('kindle.set.intro', 'Email books to a Kindle. Needs a mail server that books can be sent from.') + '</span></div></div>' +
        '<div class="src-config open">' +
          '<div class="fields-row">' +
            '<label class="field"><span>' + te('kindle.set.host', 'Mail server (SMTP)') + '</span><input id="set-ebooksSmtpHost" type="text" spellcheck="false" placeholder="smtp.gmail.com"></label>' +
            '<label class="field"><span>' + te('kindle.set.port', 'Port') + '</span><input id="set-ebooksSmtpPort" type="number" min="1" max="65535"></label>' +
          '</div>' +
          '<label class="field"><span>' + te('kindle.set.security', 'Encryption') + '</span><select id="set-ebooksSmtpSecurity">' +
            '<option value="starttls">' + te('kindle.set.starttls', 'STARTTLS (usually port 587)') + '</option>' +
            '<option value="tls">' + te('kindle.set.tls', 'TLS (usually port 465)') + '</option>' +
            '<option value="none">' + te('kindle.set.none', 'None (only for a mail server on your own network)') + '</option></select></label>' +
          '<div class="fields-row">' +
            '<label class="field"><span>' + te('kindle.set.user', 'Username') + '</span><input id="set-ebooksSmtpUser" type="text" spellcheck="false" autocomplete="off"></label>' +
            '<label class="field"><span>' + te('kindle.set.pass', 'Password') + '</span><input id="set-ebooksSmtpPass" type="password" spellcheck="false" autocomplete="new-password"></label>' +
          '</div>' +
          '<label class="field"><span>' + te('kindle.set.from', 'Sender address') + '</span><input id="set-ebooksSmtpFrom" type="text" spellcheck="false" placeholder="books@example.com"></label>' +
          '<p class="modal__note">' + te('kindle.set.fromNote', 'Leave it blank to use the username. Everyone who sends books sees this address, because each of them has to approve it in their Amazon account.') + '</p>' +
          '<label class="field"><span>' + te('kindle.set.max', 'Largest email your mail server accepts (MB)') + '</span><input id="set-ebooksSmtpMaxMb" type="number" min="1" max="50"></label>' +
          '<p class="modal__note">' + te('kindle.set.maxNote', 'Books grow by about a third in an email: with 25 MB, books up to about 18 MB fit. Amazon takes at most 50 MB.') + '</p>' +
          '<p class="modal__note">' + te('kindle.set.gmail', 'Gmail needs an app password, not your normal one.') + '</p>' +
          '<div class="client-test"><button type="button" class="btn btn--ghost ebk__ktest">' + te('kindle.set.test', 'Send test email') + '</button><span class="client-status" hidden></span></div>' +
          '<p class="modal__note">' + te('kindle.set.who', 'Save, then choose who can send with the “Send books to Kindle” permission. Everyone adds their own Kindle address on their Profile page.') + '</p>' +
        '</div>';
      slot.appendChild(block);
      const field = (k) => document.getElementById('set-ebooksSmtp' + k);
      // The usual port follows the encryption, unless a custom one is set.
      field('Security').addEventListener('change', () => {
        const usual = { starttls: '587', tls: '465' }[field('Security').value];
        if (usual && ['', '587', '465'].includes(field('Port').value)) field('Port').value = usual;
      });
      const btn = block.querySelector('.ebk__ktest');
      const out = block.querySelector('.client-status');
      btn.onclick = async () => {
        btn.disabled = true;
        out.hidden = false; out.className = 'client-status is-testing'; out.textContent = tr('kindle.set.testing', 'Sending…');
        const body = {};
        for (const k of ['Host', 'Port', 'Security', 'User', 'Pass', 'From', 'MaxMb']) body['ebooksSmtp' + k] = field(k).value;
        let r;
        try { r = await api.post('/api/ebooks/kindle/test', body); } catch { r = null; }
        const ok = !!(r && r.ok);
        // Whoever set this up is helped most by the mail server's own words.
        out.innerHTML = ok ? icon('check') + ' ' + te('kindle.set.testOk', 'Sent to {address}. Check that it arrived.', { address: r.to })
          : icon('close') + ' ' + esc(r && r.code === 'notSetUp' ? tr('kindle.set.testMissing', 'Fill in the mail server and a sender address first.') : (r && r.error) || kindleReason(null));
        out.className = 'client-status ' + (ok ? 'is-ok' : 'is-bad');
        btn.disabled = false;
      };
      // Also runs after a save: the button and Profile card follow at once.
      api.onSettingsLoad && api.onSettingsLoad(() => { block.classList.add('is-open'); loadKindle(); });
    })();
    loadKindle();

    // Row actions, covers and the reading shell are pointless without the
    // permission — the server would 403 every route they touch.
    if (!canUse()) return;

    // ---------------- issue-row integration ----------------
    // An ebook issue: a local (non-ComicVine) issue the ebooks store knows as a
    // book. Detection comes from the store's book-info map (`books`, loaded
    // below), NOT core's on-disk `files` — so a FILE-LESS remote (on-demand)
    // book is recognized as readable too (opening it downloads on demand).
    // `books` may not have loaded yet on the very first render; fall back to the
    // on-disk file so owned books still show before the map arrives.
    const bookInfoOf = (i) => (i && i.id != null ? bookInfo[i.id] : null);
    const diskFile = (i) => (i.files || []).find((f) => /\.(epub|pdf)$/i.test(f.name || '')) || null;
    const bookFormat = (i) => {
      const bi = bookInfoOf(i);
      if (bi && bi.format) return bi.format;
      const f = diskFile(i); return f ? (/\.epub$/i.test(f.name) ? 'epub' : 'pdf') : null;
    };
    const isRemote = (i) => { const bi = bookInfoOf(i); return !!(bi && bi.remote); };
    const isDead = (i) => { const bi = bookInfoOf(i); return !!(bi && bi.unavailable); };
    // The shelf last rendered — so a failed open can offer another copy of
    // the same title from it.
    let shelfIssues = [];
    const sameTitle = (a, b) => String(a.title || '').trim().toLowerCase() === String(b.title || '').trim().toLowerCase();
    const alternativeFor = (issue) => shelfIssues.find((o) => o && o.id !== issue.id && isBook(o) && !isDead(o) && sameTitle(o, issue)) || null;
    const isBook = (i) => !!i && i.id != null && !i.cv_issue_id && !i.corrupt
      && (!!bookInfoOf(i) || (!!i.owned && !!diskFile(i)));

    // One open path for every trigger (issue-row action, series-view Read
    // button): EPUB opens the shell; PDF streams inline to the browser's own
    // viewer.
    function openBook(issue) {
      if (bookFormat(issue) === 'epub') openReader(issue);
      else window.open('/api/ebooks/issue/' + issue.id + '/file', '_blank');
    }

    // The caller's reading positions (issue id → { fraction }) — drives the
    // Read action's icon/label, same pattern as the comic reader's states.
    let states = {};
    const bookInfo = {}; // issue id → { format, remote } — filled per series (scoped)
    const stateOf = (i) => states[i.id] || null;
    async function loadStates() {
      try {
        states = (await api.get('/api/ebooks/state')).states || {};
        api.refreshIssueActions && api.refreshIssueActions();
      } catch { /* icons just stay at "unread" */ }
    }
    loadStates();

    // Fill bookInfo for a SET of issues (a series' issues) — scoped, so we never
    // pull the whole catalog. Returns once the info is in `bookInfo`.
    async function ensureBookInfo(issues) {
      const need = (issues || []).map((i) => i && i.id).filter((id) => id != null && !(id in bookInfo));
      if (!need.length) return;
      try {
        const r = await api.get('/api/ebooks/books?issues=' + need.join(','));
        Object.assign(bookInfo, r.books || {});
      } catch { /* undetected → diskFile fallback */ }
      // Ids with no ebook row: mark resolved (null) so we don't refetch them.
      for (const id of need) if (!(id in bookInfo)) bookInfo[id] = null;
    }

    // Covers: embedded EPUB art (or the metadata match thumbnail) via the
    // plugin's cover route. First non-null provider wins in core.
    api.registerIssueCover && api.registerIssueCover((i) =>
      (i && i.id != null && !i.cv_issue_id && isBook(i) ? '/api/ebooks/issue/' + i.id + '/cover' : null));

    // Read: EPUB opens the shell; PDF streams inline to the browser's viewer.
    api.registerIssueAction && api.registerIssueAction({
      id: 'ebooks-read',
      icon: (i) => {
        const st = stateOf(i);
        if (st && st.fraction >= FINISHED) return icon('check');
        if (st && st.fraction > 0) return icon('circle-half');
        return icon('play');
      },
      title: (i) => {
        const st = stateOf(i);
        if (bookFormat(i) === 'pdf') return tr('actions.openPdf', 'Open (browser PDF viewer)');
        if (st && st.fraction >= FINISHED) return tr('actions.readAgain', 'Read again');
        if (st && st.fraction > 0) return tr('actions.continuePct', 'Continue ({pct}%)', { pct: Math.round(st.fraction * 100) });
        return tr('actions.read', 'Read');
      },
      when: isBook,
      run: (i) => openBook(i),
    });

    // Download the book file itself (books have no source downloads).
    api.registerIssueAction && api.registerIssueAction({
      id: 'ebooks-download',
      icon: icon('download'),
      title: () => tr('actions.downloadFile', 'Download book file'),
      when: isBook,
      run: (i) => {
        const a = document.createElement('a');
        a.href = '/api/ebooks/issue/' + i.id + '/file?dl=1';
        document.body.appendChild(a); a.click(); a.remove();
      },
    });

    api.registerIssueAction && api.registerIssueAction({
      id: 'ebooks-kindle',
      icon: icon('mail'),
      title: (i) => (kindleSending.has(i.id) ? tr('kindle.busy', 'Sending to Kindle…') : tr('kindle.send', 'Send to Kindle')),
      when: (i) => kindleReady() && isBook(i),
      run: (i) => sendToKindle(i),
    });

    // ---------------- EPUB reading shell ----------------
    let reader = null; // { el, view, issue, saveTimer, pending }
    const defaults = { theme: 'dark', fontPct: 100, spacing: 1.5 };
    let prefs = { ...defaults };
    try { prefs = { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { /* defaults */ }
    const savePrefs = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(prefs));

    function buildReader() {
      const el = document.createElement('div');
      el.className = 'ebr';
      el.setAttribute('role', 'dialog');
      el.innerHTML =
        '<div class="ebr__stage"><div class="ebr__loading">' + te('reader.opening', 'Opening…') + '</div></div>' +
        '<div class="ebr__zone ebr__zone--left" title="' + te('reader.prevPage', 'Previous page') + '"></div>' +
        '<div class="ebr__zone ebr__zone--right" title="' + te('reader.nextPage', 'Next page') + '"></div>' +
        '<div class="ebr__top">' +
          '<button class="ebr__btn ebr-back" title="' + te('reader.closeEsc', 'Close (Esc)') + '" aria-label="' + te('reader.closeReader', 'Close reader') + '">' + icon('close') + '</button>' +
          '<div class="ebr__title"></div>' +
          '<div class="ebr__count"></div>' +
          '<span class="ebr__spacer"></span>' +
          '<button class="ebr__btn ebr-mark" title="' + te('reader.bookmarkHere', 'Bookmark this place') + '" aria-label="' + te('reader.bookmarkHere', 'Bookmark this place') + '">' + icon('plus') + '</button>' +
          '<button class="ebr__btn ebr-marks" title="' + te('reader.bookmarks', 'Bookmarks') + '" aria-label="' + te('reader.bookmarks', 'Bookmarks') + '">' + icon('bookmark') + '</button>' +
          '<button class="ebr__btn ebr-toc" title="' + te('reader.contents', 'Contents') + '" aria-label="' + te('reader.contents', 'Contents') + '">' + icon('list') + '</button>' +
          '<button class="ebr__btn ebr-set" title="' + te('reader.displaySettings', 'Display settings') + '" aria-label="' + te('reader.displaySettings', 'Display settings') + '">' + icon('settings') + '</button>' +
        '</div>' +
        '<div class="ebr__bottom">' +
          '<button class="ebr__btn ebr-prev" title="' + te('reader.prevPage', 'Previous page') + '" aria-label="' + te('reader.prevPage', 'Previous page') + '">' + icon('chevron-left') + '</button>' +
          '<div class="ebr__sliderwrap">' +
            '<input class="ebr__slider" type="range" min="0" max="1" step="0.001" value="0" aria-label="' + te('reader.position', 'Position') + '">' +
          '</div>' +
          '<button class="ebr__btn ebr-next" title="' + te('reader.nextPage', 'Next page') + '" aria-label="' + te('reader.nextPage', 'Next page') + '">' + icon('chevron-right') + '</button>' +
          '<div class="ebr__loc"></div>' +
        '</div>' +
        '<div class="ebr__settings">' +
          '<label>' + te('reader.fontSize', 'Font size') + ' <span class="ebr__step">' +
            '<button class="ebr__btn ebr-font-dn" aria-label="' + te('reader.smallerText', 'Smaller text') + '">' + icon('minus') + '</button><b class="ebr-font-val"></b>' +
            '<button class="ebr__btn ebr-font-up" aria-label="' + te('reader.largerText', 'Larger text') + '">' + icon('plus') + '</button></span></label>' +
          '<label>' + te('reader.lineSpacing', 'Line spacing') + ' <span class="ebr__step">' +
            '<button class="ebr__btn ebr-sp-dn" aria-label="' + te('reader.tighterLines', 'Tighter lines') + '">' + icon('minus') + '</button><b class="ebr-sp-val"></b>' +
            '<button class="ebr__btn ebr-sp-up" aria-label="' + te('reader.looserLines', 'Looser lines') + '">' + icon('plus') + '</button></span></label>' +
          '<div class="ebr__themes" role="group" aria-label="' + te('reader.bookTheme', 'Book theme') + '">' +
            [['light', 'Light'], ['sepia', 'Sepia'], ['dark', 'Dark']].map(([t, en]) => '<button class="ebr__themebtn" data-theme="' + t + '" title="' + te('reader.theme.' + t, en) + '" aria-label="' + te('reader.themeAria', '{theme} theme', { theme: tr('reader.theme.' + t, en) }) + '"></button>').join('') +
          '</div>' +
        '</div>' +
        '<div class="ebr__toc">' +
          '<div class="ebr__tochead"><span>' + te('reader.contents', 'Contents') + '</span> <button class="ebr__btn ebr-toc-close" aria-label="' + te('reader.closeContents', 'Close contents') + '">' + icon('close') + '</button></div>' +
          '<div class="ebr__toc-list"></div>' +
        '</div>' +
        // Bookmarks reuse the contents panel's styling — same drawer, own list.
        '<div class="ebr__toc ebr__toc--marks">' +
          '<div class="ebr__tochead"><span>' + te('reader.bookmarks', 'Bookmarks') + '</span> <button class="ebr__btn ebr-marks-close" aria-label="' + te('reader.closeBookmarks', 'Close bookmarks') + '">' + icon('close') + '</button></div>' +
          '<div class="ebr__marks-list"></div>' +
        '</div>';
      document.body.appendChild(el);
      return el;
    }

    async function openReader(issue) {
      const el = (reader && reader.el) || buildReader();
      reader = { el, view: null, issue, saveTimer: null, pending: null };
      el.classList.add('is-open');
      // A previous session may have ended with the bars hidden — a reopened
      // book must always start with visible chrome or it can't be controlled.
      el.classList.remove('chrome-hidden');
      el.dataset.theme = prefs.theme;
      document.body.classList.add('ebr-open');
      el.querySelector('.ebr__title').textContent = issue.title || tr('untitled', 'Untitled');
      el.querySelector('.ebr__count').textContent = '';
      el.querySelector('.ebr__loc').textContent = '';
      el.querySelector('.ebr__settings').classList.remove('is-open');
      el.querySelector('.ebr__toc').classList.remove('is-open');
      const stage = el.querySelector('.ebr__stage');
      stage.innerHTML = '<div class="ebr__loading">' + te('reader.opening', 'Opening…') + '</div>';

      try {
        // The engine: vendored foliate-js, loaded on first read (an ES module —
        // this also defines the <foliate-view> element). The whole file is
        // fetched and handed over as a File; foliate-js does the rest.
        const [prog] = await Promise.all([
          api.get('/api/ebooks/issue/' + issue.id + '/progress').then((r) => r.progress).catch(() => null),
          import(VENDOR),
        ]);
        const resp = await fetch('/api/ebooks/issue/' + issue.id + '/file');
        if (!resp.ok) {
          let reason = '';
          try { reason = (await resp.json()).error || ''; } catch { /* not json */ }
          throw new Error(reason || tr('reader.serverAnswered', 'the server answered {status}', { status: resp.status }));
        }
        const name = (diskFile(issue) || {}).name || 'book.epub';
        const file = new File([await resp.blob()], name, { type: 'application/epub+zip' });

        const view = document.createElement('foliate-view');
        stage.innerHTML = '';
        stage.appendChild(view);
        reader.view = view;
        // Subscribe BEFORE open(): the engine fires 'load' for the first
        // section during open, and a late listener misses it — leaving the
        // landing page without tap/keyboard wiring (dead center-tap).
        view.addEventListener('relocate', (e) => onRelocate(e.detail));
        view.addEventListener('load', (e) => wireDoc(e.detail.doc));
        await view.open(file);
        applyEngineStyles();
        buildToc(view.book?.toc);
        // Resume at the saved locator (a CFI). A position another reader
        // left (KOReader on an e-reader) has only a fraction: land there,
        // within a page or so. A book never opened starts at the beginning.
        if (prog && prog.locator) await view.init({ lastLocation: prog.locator });
        else if (prog && prog.fraction > 0 && prog.fraction < 1) {
          await view.goToFraction(prog.fraction).catch(() => view.renderer.next());
          if (prog.device) api.toast(tr('reader.resumedFrom', 'Resumed at {pct}% from {device}', { pct: Math.round(prog.fraction * 100), device: prog.device }), 'info');
        } else view.renderer.next();
      } catch (e) {
        // Say why — and when another copy of the same title on this shelf
        // still opens, offer it right there.
        const alt = alternativeFor(issue);
        stage.innerHTML = '<div class="ebr__loading ebr__fail">' +
          '<div>' + te('reader.openFailed', 'Couldn’t open this book: {reason}.', { reason: String(e?.message || e) }) + '</div>' +
          (alt ? '<button type="button" class="ebr__alt">' + te('reader.openOtherCopy', 'Open the {format} copy instead', { format: (bookFormat(alt) || 'other').toUpperCase() }) + '</button>' : '') +
          '</div>';
        const altBtn = stage.querySelector('.ebr__alt');
        if (altBtn) altBtn.onclick = () => openBook(alt);
        try { bookInfo[issue.id] = { ...(bookInfo[issue.id] || {}), unavailable: /no longer has/i.test(String(e?.message || '')) || (bookInfo[issue.id] || {}).unavailable }; } catch { /* fine */ }
      }
      wireReaderChrome();
    }

    function wireReaderChrome() {
      const el = reader.el;
      const view = () => reader.view;
      el.querySelector('.ebr-back').onclick = closeReader;
      el.querySelector('.ebr-prev').onclick = () => view()?.goLeft();
      el.querySelector('.ebr-next').onclick = () => view()?.goRight();
      el.querySelector('.ebr__zone--left').onclick = () => view()?.goLeft();
      el.querySelector('.ebr__zone--right').onclick = () => view()?.goRight();
      el.querySelector('.ebr-toc').onclick = () => el.querySelector('.ebr__toc:not(.ebr__toc--marks)').classList.toggle('is-open');
      el.querySelector('.ebr-toc-close').onclick = () => el.querySelector('.ebr__toc:not(.ebr__toc--marks)').classList.remove('is-open');
      el.querySelector('.ebr-mark').onclick = addBookmarkHere;
      el.querySelector('.ebr-marks').onclick = () => {
        const panel = el.querySelector('.ebr__toc--marks');
        const opening = !panel.classList.contains('is-open');
        panel.classList.toggle('is-open');
        if (opening) renderBookmarks();
      };
      el.querySelector('.ebr-marks-close').onclick = () => el.querySelector('.ebr__toc--marks').classList.remove('is-open');
      el.querySelector('.ebr-set').onclick = () => el.querySelector('.ebr__settings').classList.toggle('is-open');
      el.querySelector('.ebr__slider').oninput = (e) => view()?.goToFraction(parseFloat(e.target.value));

      const setFont = (d) => { prefs.fontPct = Math.min(200, Math.max(60, prefs.fontPct + d)); savePrefs(); syncSettingsUI(); applyEngineStyles(); };
      const setSp = (d) => { prefs.spacing = Math.round(Math.min(2.4, Math.max(1.0, prefs.spacing + d)) * 10) / 10; savePrefs(); syncSettingsUI(); applyEngineStyles(); };
      el.querySelector('.ebr-font-dn').onclick = () => setFont(-10);
      el.querySelector('.ebr-font-up').onclick = () => setFont(10);
      el.querySelector('.ebr-sp-dn').onclick = () => setSp(-0.1);
      el.querySelector('.ebr-sp-up').onclick = () => setSp(0.1);
      for (const b of el.querySelectorAll('.ebr__themebtn')) {
        b.onclick = () => { prefs.theme = b.dataset.theme; savePrefs(); el.dataset.theme = prefs.theme; syncSettingsUI(); applyEngineStyles(); };
      }
      syncSettingsUI();
      document.addEventListener('keydown', shellKeydown);
    }

    function syncSettingsUI() {
      const el = reader.el;
      el.querySelector('.ebr-font-val').textContent = prefs.fontPct + '%';
      el.querySelector('.ebr-sp-val').textContent = prefs.spacing.toFixed(1);
      for (const b of el.querySelectorAll('.ebr__themebtn')) b.classList.toggle('is-on', b.dataset.theme === prefs.theme);
    }

    // Styles injected into the book iframe: theme colors, font scale, spacing.
    function applyEngineStyles() {
      const t = THEMES[prefs.theme] || THEMES.dark;
      reader.view?.renderer?.setStyles?.(
        'html { color-scheme: ' + (prefs.theme === 'dark' ? 'dark' : 'light') + '; font-size: ' + prefs.fontPct + '%; }' +
        'html, body { background: ' + t.bg + ' !important; color: ' + t.fg + '; }' +
        'a:link, a:visited { color: ' + t.link + '; }' +
        'p, li, blockquote, dd { line-height: ' + prefs.spacing + '; }' +
        'pre { white-space: pre-wrap !important; }' +
        // Reading surface, not a web page: selectable text makes mobile
        // browsers hijack taps (Chrome's Touch to Search opens a Google
        // sheet on word taps). Re-enable deliberately if highlights or a
        // dictionary feature ever land.
        'html, body { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }');
    }

    // Keyboard + tap zones INSIDE the book iframe (each loaded section doc).
    function wireDoc(doc) {
      doc.addEventListener('keydown', shellKeydown);
      doc.addEventListener('click', (e) => {
        if (e.target?.closest?.('a')) return; // links navigate, not chrome-toggle
        // No zone math in here: the engine paginates sections as a wide
        // multi-column strip, so click coordinates inside the iframe don't
        // correspond to what's visually on screen. Page turns belong to the
        // shell's edge zones (screen space) and the keyboard; a tap on the
        // book itself only shows/hides the chrome.
        reader.el.classList.toggle('chrome-hidden');
      });
    }
    function shellKeydown(e) {
      if (!reader || !reader.el.classList.contains('is-open')) return;
      if (e.key === 'ArrowLeft') reader.view?.goLeft();
      else if (e.key === 'ArrowRight') reader.view?.goRight();
      else if (e.key === 'Escape') closeReader();
    }

    function buildToc(toc) {
      const wrap = reader.el.querySelector('.ebr__toc-list');
      wrap.innerHTML = '';
      if (!Array.isArray(toc) || !toc.length) { wrap.innerHTML = '<div class="ebr__note">' + te('reader.noContents', 'No contents listing.') + '</div>'; return; }
      const render = (items) => {
        const ul = document.createElement('ul');
        for (const it of items) {
          const li = document.createElement('li');
          const a = document.createElement('a');
          a.textContent = it.label || '—';
          a.onclick = () => {
            reader.view?.goTo(it.href).catch(() => {});
            reader.el.querySelector('.ebr__toc').classList.remove('is-open');
          };
          li.appendChild(a);
          if (Array.isArray(it.subitems) && it.subitems.length) li.appendChild(render(it.subitems));
          ul.appendChild(li);
        }
        return ul;
      };
      wrap.appendChild(render(toc));
    }

    // Progress: the relocate event fires on every page turn; saves are
    // debounced so a fast flipper doesn't spray the server. The local state
    // map updates too, so the row icon is honest the moment the shell closes.
    function onRelocate(detail) {
      const el = reader.el;
      const frac = detail?.fraction ?? 0;
      el.querySelector('.ebr__slider').value = String(frac);
      // Top-bar count + bottom-bar position, same split as the comic reader's
      // page count (top) and pageno (bottom); the count hides on phones.
      el.querySelector('.ebr__count').textContent = Math.round(frac * 100) + '%';
      el.querySelector('.ebr__loc').textContent =
        Math.round(frac * 100) + '%' + (detail?.tocItem?.label ? ' · ' + detail.tocItem.label : '');
      reader.pending = { locator: detail?.cfi || null, fraction: frac };
      // `pending` is cleared once saved; `here` is the live position a
      // bookmark is taken from.
      reader.here = { locator: detail?.cfi || null, fraction: frac };
      states[reader.issue.id] = { fraction: frac };
      clearTimeout(reader.saveTimer);
      reader.saveTimer = setTimeout(flushProgress, 1200);
    }
    // ---------- bookmarks ----------
    // A bookmark is the foliate CFI of the current position, so reopening it
    // lands on the same words regardless of font size or window width.
    async function addBookmarkHere() {
      if (!reader?.issue) return;
      const at = reader.here || reader.pending;
      if (!at?.locator) return api.toast(tr('bookmarks.nothingYet', 'Nothing to bookmark yet — turn a page first.'), 'info');
      try {
        await api.post('/api/ebooks/issue/' + reader.issue.id + '/bookmarks', {
          locator: at.locator, fraction: at.fraction || 0,
        });
        api.toast(tr('bookmarks.savedAt', 'Bookmarked at {pct}%', { pct: Math.round((at.fraction || 0) * 100) }), 'ok');
        const panel = reader.el.querySelector('.ebr__toc--marks');
        if (panel.classList.contains('is-open')) renderBookmarks();
      } catch { api.toast(tr('bookmarks.saveFailed', 'Could not save the bookmark.'), 'error'); }
    }

    async function renderBookmarks() {
      const wrap = reader?.el?.querySelector('.ebr__marks-list');
      if (!wrap || !reader?.issue) return;
      wrap.textContent = tr('loading', 'Loading…');
      let marks = [];
      try { marks = (await api.get('/api/ebooks/issue/' + reader.issue.id + '/bookmarks')).bookmarks || []; }
      catch { wrap.textContent = tr('bookmarks.loadFailed', 'Could not load bookmarks.'); return; }
      if (!marks.length) {
        wrap.innerHTML = '<div class="ebr__marks-empty">'
          + te('bookmarks.empty', 'No bookmarks in this book yet. Use the bookmark button to save your place.') + '</div>';
        return;
      }
      wrap.replaceChildren(...marks.map((m) => {
        const row = document.createElement('div');
        row.className = 'ebr__mark';
        const go = document.createElement('button');
        go.className = 'ebr__mark-go';
        // A highlight carries its passage; a plain bookmark only its place.
        const snippet = m.text ? ' · “' + (m.text.length > 90 ? m.text.slice(0, 90).trim() + '…' : m.text) + '”' : '';
        go.textContent = Math.round((m.fraction || 0) * 100) + '%' + snippet + (m.note ? ' · ' + m.note : '');
        go.title = tr('bookmarks.jump', 'Jump to this bookmark');
        go.onclick = () => {
          // A mark made on an e-reader has no CFI; its percentage still gets
          // within a page or so.
          const failed = () => api.toast(tr('bookmarks.openFailed', 'That bookmark could not be opened.'), 'error');
          const byFraction = () => (m.fraction > 0 ? reader.view?.goToFraction(m.fraction).catch(failed) : failed());
          if (/^koreader:/.test(m.locator || '')) byFraction();
          else reader.view?.goTo(m.locator).catch(byFraction);
          reader.el.querySelector('.ebr__toc--marks').classList.remove('is-open');
        };
        const del = document.createElement('button');
        del.className = 'ebr__btn ebr__mark-del';
        del.title = tr('bookmarks.removeTitle', 'Remove this bookmark');
        del.setAttribute('aria-label', tr('bookmarks.removeAria', 'Remove bookmark'));
        del.innerHTML = icon('trash', { size: 15 });
        del.onclick = async () => {
          try {
            await fetch('/api/ebooks/bookmarks/' + m.id, { method: 'DELETE', headers: { 'content-type': 'application/json' } });
            renderBookmarks();
          } catch { api.toast(tr('bookmarks.removeFailed', 'Could not remove the bookmark.'), 'error'); }
        };
        row.append(go, del);
        return row;
      }));
    }

    function flushProgress() {
      if (!reader || !reader.pending) return;
      const body = reader.pending;
      reader.pending = null;
      api.post('/api/ebooks/issue/' + reader.issue.id + '/progress', body).catch(() => {});
    }

    function closeReader() {
      if (!reader) return;
      clearTimeout(reader.saveTimer);
      flushProgress();
      document.removeEventListener('keydown', shellKeydown);
      reader.view?.close?.();
      reader.el.querySelector('.ebr__stage').innerHTML = '';
      reader.el.classList.remove('is-open');
      document.body.classList.remove('ebr-open');
      reader.view = null;
      // Row icons reflect this session immediately — and if the detail sheet
      // is waiting under the shell, its progress/labels repaint right away
      // too (the tick-driven shelf re-render also re-syncs it, later).
      api.refreshIssueActions && api.refreshIssueActions();
      if (sheet) renderSheet();
    }

    // ---------------- series view: the book shelf ----------------
    // Owns the issue area of ebook series pages (core keeps the hero/menu and
    // hands this a container). Comic vocabulary — filter chips, issue-number
    // rows, download states — means nothing for a shelf of one to a few
    // books, so instead: a shelf header (title, mono stat line, series
    // read-through bar, shelf/list toggle) over either a cover grid or a list,
    // one entry per BOOK — multiple files of the same book (an EPUB + PDF of
    // one title) group into a single entry carrying per-format download
    // badges. Cards open the detail sheet (one click for everything — its
    // primary button reads); list rows keep a direct Read button. A series
    // of exactly ONE book (standalone books — the common case) skips the
    // shelf entirely and renders the book detail inline (renderSingleBook):
    // one click on the book, everything's there. Core re-renders on series
    // refresh and on refreshIssueActions() (progress saved when the shell
    // closes), so read states stay honest.
    const VIEW_KEY = 'ebooksShelfView';
    let shelfView = localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'shelf';

    // Deterministic per-title hue for placeholder covers: the same book keeps
    // the same gradient tile across renders, views, and the detail sheet.
    const hueOf = (t) => {
      let h = 0;
      const s = String(t || '');
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
      return h % 360;
    };
    const coverBg = (title, lift) => {
      const h = hueOf(title);
      const l = lift ? [40, 24] : [38, 22]; // hero tiles sit a touch lighter
      return 'linear-gradient(150deg,hsl(' + h + ' 55% ' + l[0] + '%),hsl(' + (h + 25) + ' 50% ' + l[1] + '%))';
    };

    const bookFrac = (b) => { const st = stateOf(b.primary); return st ? st.fraction : 0; };

    // Group issue rows into books: same number + title = one book in several
    // formats. EPUB leads (it's what the shell reads); the rest ride along as
    // download badges.
    function groupBooks(issues) {
      const groups = new Map();
      for (const i of issues) {
        if (!isBook(i)) continue; // no readable file on disk (vanished/corrupt)
        const key = String(i.number ?? '') + '\x00' + String(i.title || '').trim().toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(i);
      }
      return [...groups.values()].map((entries) => {
        entries.sort((a, b) => (bookFormat(a) === 'pdf' ? 1 : 0) - (bookFormat(b) === 'pdf' ? 1 : 0));
        return { primary: entries[0], entries };
      });
    }

    // A standalone book is a single-book series named after itself (that's
    // how the scanner files series-less books) — it hides sequence chips and
    // swaps "Series · Book N of M" for its library's name.
    const isStandalone = (books, series) => books.length === 1 &&
      String((series && series.title) || '').trim().toLowerCase() ===
      String(books[0].primary.title || '').trim().toLowerCase();

    // One re-match path for the list row and the sheet's Manage block.
    async function rematchBook(issue, ctx) {
      try {
        const r = await ctx.post('/api/ebooks/issue/' + issue.id + '/rematch', {});
        if (r && r.error) api.toast(r.error, 'error');
        else if (r && r.matched) { api.toast(tr('rematch.matched', 'Matched — metadata updated.'), 'ok'); ctx.refresh(); }
        else api.toast(tr('rematch.noMatch', 'No confident match found.'), 'info');
      } catch (e) { api.toast(tr('rematch.failed', 'Re-match failed: {error}', { error: String((e && e.message) || e) }), 'error'); }
    }

    function renderBooksView(container, ctx) {
      container.innerHTML = '';
      if (!canUse()) {
        container.innerHTML = '<div class="ebk__empty">' + te('shelf.needPermission', 'Reading books requires the “Books library” permission.') + '</div>';
        return;
      }

      // Book detection needs this series' book-info (local vs file-less remote).
      // Fetch it scoped to THIS series' issues if we don't have it yet, show a
      // brief loading state, and re-render when it arrives — otherwise a
      // file-less on-demand series would flash the empty message.
      const unknown = (ctx.issues || []).some((i) => i && i.id != null && !(i.id in bookInfo));
      if (unknown) {
        container.innerHTML = '<div class="ebk__empty">' + te('loading', 'Loading…') + '</div>';
        ensureBookInfo(ctx.issues).then(() => { if (container.isConnected) renderBooksView(container, ctx); });
        return;
      }
      shelfIssues = ctx.issues || [];
      const books = groupBooks(ctx.issues);
      if (!books.length) {
        container.innerHTML = '<div class="ebk__empty">' + te('shelf.empty', 'No readable books in this series yet. If files were moved or deleted, a library scan will tidy this up.') + '</div>';
        return;
      }

      // One book: the detail renders right here — a one-card shelf that
      // needs another click is pure friction, and the shelf header (stat
      // line, read-through bar, view toggle) says nothing the detail's own
      // Files section doesn't.
      if (books.length === 1) {
        if (sheet) closeSheet(); // the inline view IS the detail
        renderSingleBook(container, ctx, books);
        return;
      }

      const readCount = books.filter((b) => bookFrac(b) >= FINISHED).length;

      // Mono stat line: "3 books · 1 read · 2 EPUB · 1 PDF".
      const fmtCounts = {};
      for (const b of books) {
        for (const e of b.entries) {
          const f = (bookFormat(e) || '').toUpperCase();
          fmtCounts[f] = (fmtCounts[f] || 0) + 1;
        }
      }
      const bits = [tr('shelf.nBooks', books.length === 1 ? '{count} book' : '{count} books', { count: books.length })];
      if (readCount) bits.push(tr('shelf.nRead', '{count} read', { count: readCount }));
      for (const [f, n] of Object.entries(fmtCounts)) bits.push(n + ' ' + f);

      const manage = ctx.can('library.manage');
      const thruPct = Math.round((readCount / books.length) * 100);

      const fmtLinks = (b) => b.entries.map((e) => {
        const f = (bookFormat(e) || '').toUpperCase();
        return '<a class="ebk__fmt" href="/api/ebooks/issue/' + e.id + '/file?dl=1" title="' + te('shelf.downloadFormat', 'Download the {format} file', { format: f }) + '">' + f + '</a>';
      }).join('');

      // Read-state vocabulary matches the issue rows: check = finished,
      // half-circle + percent = in progress, quiet "Unread" otherwise.
      const cardHtml = (b, idx) => {
        const frac = bookFrac(b);
        const done = frac >= FINISHED;
        const part = !done && frac > 0;
        const p = Math.round(frac * 100);
        const pdfOnly = bookFormat(b.primary) !== 'epub';
        const chip = done
          ? '<span class="ebk__chip ebk__chip--done">' + icon('check', { size: 12 }) + te('shelf.readDone', 'Read') + '</span>'
          : part ? '<span class="ebk__chip ebk__chip--part">' + icon('circle-half', { size: 12 }) + p + '%</span>' : '';
        const stateCls = done ? ' ebk__st--done' : part ? ' ebk__st--part' : '';
        const stateText = done ? te('shelf.finished', 'Finished') : part ? te('shelf.pctRead', '{pct}% read', { pct: p }) : (pdfOnly ? 'PDF' : te('shelf.unread', 'Unread'));
        return '<div class="ebk__card" data-book="' + idx + '" role="button" tabindex="0">' +
          '<div class="ebk__cover" style="background:' + coverBg(b.primary.title) + '">' +
            icon('library', { size: 46 }) +
            '<img loading="lazy" alt="" src="/api/ebooks/issue/' + b.primary.id + '/cover">' +
            '<span class="ebk__seq">' + esc(String(b.primary.number ?? '')) + '</span>' +
            chip +
            (part ? '<div class="ebk__bar"><div class="ebk__bar-fill" style="width:' + p + '%"></div></div>' : '') +
          '</div>' +
          '<div class="ebk__card-title">' + esc(b.primary.title || tr('untitled', 'Untitled')) + '</div>' +
          '<div class="ebk__card-meta"><span class="ebk__st' + stateCls + '">' + stateText + '</span>' +
            '<span class="ebk__fmts">' + fmtLinks(b) + '</span></div>' +
        '</div>';
      };

      const rowHtml = (b, idx) => {
        const frac = bookFrac(b);
        const done = frac >= FINISHED;
        const part = !done && frac > 0;
        const p = Math.round(frac * 100);
        const pdfOnly = bookFormat(b.primary) !== 'epub';
        const stateCls = done ? ' ebk__st--done' : part ? ' ebk__st--part' : '';
        const stateIcon = done ? icon('check', { size: 13 }) : part ? icon('circle-half', { size: 13 }) : '';
        const stateText = done ? te('shelf.finished', 'Finished') : part ? te('shelf.pctRead', '{pct}% read', { pct: p }) : (pdfOnly ? 'PDF' : te('shelf.unread', 'Unread'));
        const readLabel = pdfOnly ? te('shelf.open', 'Open') : done ? te('actions.readAgain', 'Read again') : part ? te('shelf.continue', 'Continue') : te('actions.read', 'Read');
        const readIcon = done ? icon('check', { size: 15 }) : icon('play', { size: 15 });
        return '<div class="ebk__row">' +
          '<span class="ebk__rowseq">' + esc(String(b.primary.number ?? '')) + '</span>' +
          '<div class="ebk__art" style="background:' + coverBg(b.primary.title) + '">' + icon('library', { size: 18 }) +
            '<img loading="lazy" alt="" src="/api/ebooks/issue/' + b.primary.id + '/cover"></div>' +
          '<div class="ebk__main">' +
            '<div class="ebk__title">' + esc(b.primary.title || tr('untitled', 'Untitled')) + '</div>' +
            '<div class="ebk__meta"><span class="ebk__st' + stateCls + '">' + stateIcon + stateText + '</span>' +
              (part ? '<div class="ebk__bar ebk__bar--row"><div class="ebk__bar-fill" style="width:' + p + '%"></div></div>' : '') +
            '</div>' +
          '</div>' +
          '<span class="ebk__fmts">' + fmtLinks(b) + '</span>' +
          '<button class="ebk__read' + (done || part ? '' : ' ebk__read--primary') + '" data-read="' + idx + '" title="' +
            (pdfOnly ? te('actions.openPdf', 'Open (browser PDF viewer)') : part ? te('actions.continuePct', 'Continue ({pct}%)', { pct: p }) : readLabel) + '">' +
            readIcon + ' ' + readLabel + '</button>' +
          (manage ? '<button class="ebk__rematch" data-rematch="' + idx +
            '" title="' + te('shelf.rematchTitle', 'Re-match this book against the metadata service') + '">' + icon('diamond', { size: 15 }) + '</button>' : '') +
        '</div>';
      };

      container.innerHTML =
        '<div class="ebk">' +
          '<div class="ebk__head">' +
            '<div class="ebk__headline"><span class="ebk__h">' + te('shelf.heading', 'Shelf') + '</span>' +
              '<span class="ebk__stats">' + esc(bits.join(' · ')) + '</span></div>' +
            '<div class="ebk__thru"><div class="ebk__thru-track"><div class="ebk__thru-fill" style="width:' + thruPct + '%"></div></div>' +
              '<span class="ebk__thru-txt">' + te('shelf.readThrough', '{read}/{total} read', { read: readCount, total: books.length }) + '</span></div>' +
            '<div class="viewtoggle ebk__toggle" role="group" aria-label="' + te('shelf.viewAria', 'Shelf view') + '">' +
              '<button class="viewtoggle__btn' + (shelfView === 'shelf' ? ' is-active' : '') + '" data-view="shelf" title="' + te('shelf.viewShelf', 'Shelf') + '">' + icon('grid', { size: 15 }) + '</button>' +
              '<button class="viewtoggle__btn' + (shelfView === 'list' ? ' is-active' : '') + '" data-view="list" title="' + te('shelf.viewList', 'List') + '">' + icon('menu', { size: 15 }) + '</button>' +
            '</div>' +
          '</div>' +
          (shelfView === 'shelf'
            ? '<div class="ebk__grid">' + books.map(cardHtml).join('') + '</div>'
            : '<div class="ebk__list">' + books.map(rowHtml).join('') + '</div>') +
        '</div>';

      // Wiring: no inline handlers — everything hangs off nodes inside the
      // container, so core's clear-on-rerender tears it all down cleanly.
      for (const img of container.querySelectorAll('.ebk__art img, .ebk__cover img')) {
        img.addEventListener('error', () => img.remove()); // the book glyph shows through
      }
      // Format badges are downloads, not card opens.
      for (const a of container.querySelectorAll('.ebk__fmt')) {
        a.addEventListener('click', (e) => e.stopPropagation());
      }
      for (const card of container.querySelectorAll('[data-book]')) {
        const open = () => openSheet(books, +card.dataset.book, ctx);
        card.addEventListener('click', open);
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        });
      }
      for (const btn of container.querySelectorAll('[data-view]')) {
        btn.addEventListener('click', () => {
          shelfView = btn.dataset.view === 'list' ? 'list' : 'shelf';
          localStorage.setItem(VIEW_KEY, shelfView);
          renderBooksView(container, ctx);
        });
      }
      for (const btn of container.querySelectorAll('[data-read]')) {
        btn.addEventListener('click', () => openBook(books[+btn.dataset.read].primary));
      }
      for (const btn of container.querySelectorAll('[data-rematch]')) {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          await rematchBook(books[+btn.dataset.rematch].primary, ctx);
          btn.disabled = false;
        });
      }

      // An open detail sheet rides every shelf re-render (series refresh,
      // reader close, mark-read): re-point it at the fresh book objects so
      // its progress/labels never go stale — or close it if its book is gone.
      if (sheet) {
        const at = books.findIndex((b) => b.entries.some((e) => e.id === sheet.bookId));
        if (at < 0) closeSheet();
        else { sheet.books = books; sheet.idx = at; sheet.ctx = ctx; renderSheet(); }
      }
    }

    // ---------------- shared book-detail builders ----------------
    // One source of truth for both detail surfaces: the full-page sheet a
    // multi-book shelf card opens (renderSheet), and the inline detail a
    // single-book series renders directly (renderSingleBook). Builders return
    // the same `.ebs__*` markup and wireBookDetail hangs the same handlers
    // off whatever root it was rendered into, so the two views can't drift.
    const detailCache = {};   // issue id → plugin details (language/ISBN/added), null = fetch failed/ran

    // Derived read-state for one grouped book — every builder starts here.
    function bookState(b) {
      const frac = bookFrac(b);
      const done = frac >= FINISHED;
      const part = !done && frac > 0;
      return {
        done, part,
        p: Math.round(frac * 100),
        pdfOnly: bookFormat(b.primary) !== 'epub',
        hasEpub: b.entries.some((e) => bookFormat(e) === 'epub'),
      };
    }

    // Language/ISBN/added live on the plugin's file rows, not the core issue
    // payload — fetched once per book (even if it fails); `rerender` runs
    // when they land so the Details grid fills in.
    function ensureDetails(b, rerender) {
      if (detailCache[b.primary.id] !== undefined) return;
      detailCache[b.primary.id] = null;
      api.get('/api/ebooks/issue/' + b.primary.id + '/details')
        .then((r) => { detailCache[b.primary.id] = (r && r.details) || null; rerender(); })
        .catch(() => {});
    }

    // The progress strip + action row: bar, colored state text, the primary
    // Read/Continue/Read again/Open button and the Mark finished toggle.
    function progressActionsHtml(b) {
      const { done, part, p, pdfOnly, hasEpub } = bookState(b);
      const progCls = done ? ' ebs__prog--done' : part ? ' ebs__prog--part' : '';
      const progText = done ? te('shelf.finished', 'Finished') : part ? te('shelf.pctRead', '{pct}% read', { pct: p }) : te('shelf.unread', 'Unread');
      const readLabel = pdfOnly ? te('detail.openPdf', 'Open (PDF viewer)') : done ? te('actions.readAgain', 'Read again') : part ? te('detail.continueReading', 'Continue reading') : te('actions.read', 'Read');
      const readIcon = done ? icon('check', { size: 15 }) : icon('play', { size: 15 });
      return '<div class="ebs__prog' + progCls + '"><div class="ebs__prog-track"><div class="ebs__prog-fill" style="width:' + (done ? 100 : p) + '%"></div></div>' +
          '<span class="ebs__prog-txt">' + progText + '</span></div>' +
        '<div class="ebs__actions">' +
          '<button class="btn btn--primary ebs__readbtn ebs-read">' + readIcon + ' ' + readLabel + '</button>' +
          (hasEpub ? '<button class="btn btn--ghost ebs__markbtn ebs-mark">' + (done ? te('detail.markUnread', 'Mark unread') : te('detail.markFinished', 'Mark finished')) + '</button>' : '') +
        '</div>';
    }

    // Files rows, Details grid, resume card (while in progress) and the
    // Manage block (library.manage) — everything below the blurb.
    function detailSectionsHtml(b, books, ctx, busy) {
      const { done, part, p, hasEpub } = bookState(b);
      const standalone = isStandalone(books, ctx.series);
      const seriesTitle = String((ctx.series && ctx.series.title) || '');
      const num = String(b.primary.number ?? '');
      const by = (ctx.series && ctx.series.publisher) || '';
      const det = detailCache[b.primary.id];
      const manage = ctx.can('library.manage');

      const fileRows = b.entries.map((e, i) => {
        const fmtU = (bookFormat(e) || '').toUpperCase();
        const epub = fmtU === 'EPUB';
        const f = diskFile(e) || {};
        const size = Number(f.size);
        const meta = [
          Number.isFinite(size) && size > 0 ? (size / 1048576).toFixed(1) + ' MB' : null,
          epub ? tr('detail.readsInBrowser', 'reads in-browser') : tr('detail.opensInPdf', 'opens in PDF viewer'),
        ].filter(Boolean).join(' · ');
        const bi = bookInfoOf(e);
        const dead = !!(bi && bi.unavailable);
        return '<div class="ebs__file' + (dead ? ' is-dead' : '') + '">' +
          '<span class="ebs__file-ext ebs__file-ext--' + (epub ? 'epub' : 'pdf') + '">' + fmtU + '</span>' +
          '<div class="ebs__file-main">' +
            '<div class="ebs__file-name">' + esc(f.name || '') + (dead ? ' <span class="ebs__file-flag">' + te('detail.unavailable', 'Unavailable') + '</span>' : '') + '</div>' +
            '<div class="ebs__file-meta">' + esc(meta) + '</div>' +
            (dead ? '<div class="ebs__file-dead">' + te('detail.deadNote', 'Not available from its source right now{reason}. Opening it tries again.', { reason: bi.unavailableReason ? ': ' + bi.unavailableReason : '' }) + '</div>' : '') +
          '</div>' +
          '<button class="ebs__file-read" data-file-read="' + i + '">' +
            (epub ? (done ? te('actions.readAgain', 'Read again') : part ? te('shelf.continue', 'Continue') : te('actions.read', 'Read')) : te('shelf.open', 'Open')) + '</button>' +
          '<a class="ebs__file-dl" href="/api/ebooks/issue/' + e.id + '/file?dl=1" title="' + te('detail.downloadFormat', 'Download {format}', { format: fmtU }) + '">' +
            icon('download', { size: 15 }) + '</a>' +
          (kindleReady() ? '<button class="ebs__file-dl ebs__file-kindle" data-file-kindle="' + i + '"' + (kindleSending.has(e.id) ? ' disabled' : '') +
            ' title="' + te('kindle.send', 'Send to Kindle') + '" aria-label="' + te('kindle.send', 'Send to Kindle') + '">' + icon('mail', { size: 15 }) + '</button>' : '') +
        '</div>';
      }).join('');

      // Details grid — only fields the catalog actually has (no pages/words).
      const added = det && det.added ? new Date(det.added) : null;
      const cells = [];
      if (!standalone) cells.push([tr('detail.series', 'Series'), seriesTitle + ' #' + num]);
      if (standalone && ctx.series && ctx.series.year) cells.push([tr('detail.published', 'Published'), String(ctx.series.year)]);
      if (by) cells.push([String(by).includes(',') ? tr('detail.authors', 'Authors') : tr('detail.author', 'Author'), String(by)]);
      if (det && det.language) cells.push([tr('detail.language', 'Language'), String(det.language)]);
      if (det && det.isbn) cells.push(['ISBN', String(det.isbn)]);
      if (added && !isNaN(added)) {
        cells.push([tr('detail.added', 'Added'), added.toLocaleDateString(lang(), { month: 'short', year: 'numeric' })]);
      }
      const cellsHtml = cells.map(([label, value]) =>
        '<div class="ebs__cell"><div class="ebs__cell-label">' + esc(label) + '</div>' +
        '<div class="ebs__cell-value">' + esc(value) + '</div></div>').join('');

      return '<div class="ebs__sect">' + te('detail.files', 'Files') + '</div>' +
        '<div class="ebs__files">' + fileRows + '</div>' +
        (cellsHtml ? '<div class="ebs__sect">' + te('detail.details', 'Details') + '</div><div class="ebs__details">' + cellsHtml + '</div>' : '') +
        (part && hasEpub
          ? '<div class="ebs__resume">' + icon('bookmark', { size: 17 }) +
              '<div class="ebs__resume-txt">' + te('detail.through', 'You’re {pct}% through', { pct: p }) + '</div>' +
              '<button class="ebs__resume-btn ebs-resume">' + te('detail.resume', 'Resume') + '</button></div>'
          : '') +
        (manage
          ? '<div class="ebs__sect">' + te('detail.manage', 'Manage') + '</div><div class="ebs__manage">' +
              '<button class="ebs__managebtn ebs-rematch"' + (busy ? ' disabled' : '') + '>' +
                icon('diamond', { size: 15 }) + ' ' + (busy ? te('detail.matching', 'Matching…') : te('detail.rematch', 'Re-match metadata')) + '</button></div>'
          : '');
    }

    // Handlers for everything the shared markup renders. hooks.rerender
    // repaints the owning surface after a state flip; getBusy/setBusy carry
    // the re-match in-flight flag (the sheet keeps it on the sheet object,
    // the inline view in a module flag that survives its re-renders).
    function wireBookDetail(root, b, ctx, hooks) {
      const readBtn = root.querySelector('.ebs-read');
      if (readBtn) readBtn.onclick = () => openBook(b.primary);
      for (const btn of root.querySelectorAll('[data-file-read]')) {
        btn.onclick = () => openBook(b.entries[+btn.dataset.fileRead]);
      }
      for (const btn of root.querySelectorAll('[data-file-kindle]')) {
        btn.onclick = () => { sendToKindle(b.entries[+btn.dataset.fileKindle]); hooks.rerender(); };
      }
      const res = root.querySelector('.ebs-resume');
      if (res) res.onclick = () => openBook(b.primary);
      const mark = root.querySelector('.ebs-mark');
      if (mark) {
        // Mark finished/unread: a fraction-only progress write (locator null
        // — "read again" starts from the beginning, which is what a manual
        // finish means). Local state flips immediately; refresh() keeps the
        // server-derived bits (shelf, row icons) honest.
        mark.onclick = async () => {
          const { done } = bookState(b);
          mark.disabled = true;
          try {
            await api.post('/api/ebooks/issue/' + b.primary.id + '/progress', { locator: null, fraction: done ? 0 : 1 });
            states[b.primary.id] = { fraction: done ? 0 : 1 };
            hooks.rerender();
            api.refreshIssueActions && api.refreshIssueActions();
            ctx.refresh();
          } catch (e) {
            api.toast(tr('detail.updateFailed', 'Could not update read state: {error}', { error: String((e && e.message) || e) }), 'error');
            mark.disabled = false;
          }
        };
      }
      const rem = root.querySelector('.ebs-rematch');
      if (rem) {
        rem.onclick = async () => {
          if (hooks.getBusy()) return;
          hooks.setBusy(true); // the button flips to "Matching…"
          await rematchBook(b.primary, ctx); // a hit refreshes the series → the surface re-syncs
          delete detailCache[b.primary.id]; // ISBN/language may have upgraded
          hooks.setBusy(false);
        };
      }
    }

    // ---------------- inline single-book detail ----------------
    // A one-book series IS its book, so the plugin area renders the detail
    // content directly — no shelf card, no second click. Core's hero above
    // already shows the cover, title, author byline and description, so this
    // starts at the progress strip and skips the hero and blurb; there's no
    // breadcrumb/prev/next/close either — this IS the page, and core's back
    // button leaves it. Re-renders on the same ticks as the shelf (core calls
    // renderBooksView again on series refresh and refreshIssueActions).
    let singleBusyId = null; // issue id with a re-match in flight; survives tick re-renders
    function renderSingleBook(container, ctx, books) {
      const b = books[0];
      const busy = singleBusyId === b.primary.id;
      const rerender = () => { if (container.isConnected) renderBooksView(container, ctx); };
      ensureDetails(b, rerender);
      container.innerHTML =
        '<div class="ebk ebk__single">' +
          progressActionsHtml(b) +
          detailSectionsHtml(b, books, ctx, busy) +
        '</div>';
      wireBookDetail(container, b, ctx, {
        rerender,
        getBusy: () => singleBusyId === b.primary.id,
        setBusy: (v) => { singleBusyId = v ? b.primary.id : null; rerender(); },
      });
    }

    // ---------------- book detail sheet ----------------
    // The overlay a shelf card opens: same fixed-overlay pattern as the
    // reading shell but a page-level dialog — a dimmed backdrop over the real
    // page and a centered sheet, stacked BELOW the reader so its Read button
    // opens the shell on top and closing the shell lands back here.
    let sheet = null;         // { el, books, idx, ctx, bookId, busy }
    let libNames = null;      // library id → name, fetched once for standalone books

    function openSheet(books, idx, ctx) {
      if (!sheet) {
        const el = document.createElement('div');
        el.className = 'ebs';
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
        el.innerHTML = '<div class="ebs__panel"></div>';
        el.addEventListener('click', (e) => { if (e.target === el) closeSheet(); });
        document.body.appendChild(el);
        sheet = { el };
        document.addEventListener('keydown', sheetKeydown);
      }
      Object.assign(sheet, { books, idx, ctx, bookId: books[idx].primary.id, busy: false });
      renderSheet();
    }

    function closeSheet() {
      if (!sheet) return;
      document.removeEventListener('keydown', sheetKeydown);
      sheet.el.remove();
      sheet = null;
    }

    function sheetKeydown(e) {
      // The reading shell stacks above the sheet and owns the keyboard while
      // open — Esc there closes the reader, never the sheet under it.
      if (!sheet || (reader && reader.el.classList.contains('is-open'))) return;
      if (e.key === 'Escape') closeSheet();
      else if (e.key === 'ArrowLeft') stepSheet(-1);
      else if (e.key === 'ArrowRight') stepSheet(1);
    }

    // Prev/next book in the shelf's order; no wrap-around (the head buttons
    // disable at the ends, so the keyboard matches them).
    function stepSheet(d) {
      if (!sheet) return;
      const at = sheet.idx + d;
      if (at < 0 || at >= sheet.books.length) return;
      sheet.idx = at;
      sheet.bookId = sheet.books[at].primary.id;
      sheet.busy = false;
      renderSheet();
      const sc = sheet.el.querySelector('.ebs__scroll');
      if (sc) sc.scrollTop = 0;
    }

    function renderSheet() {
      if (!sheet) return;
      const { books, idx, ctx } = sheet;
      const b = books[idx];
      const standalone = isStandalone(books, ctx.series);
      const seriesTitle = String((ctx.series && ctx.series.title) || '');
      const num = String(b.primary.number ?? '');

      ensureDetails(b, () => { if (sheet && sheet.bookId === b.primary.id) renderSheet(); });
      // Standalone books breadcrumb under their library's name.
      if (standalone && !libNames) {
        libNames = {};
        api.get('/api/libraries').then((r) => {
          for (const l of (r && r.libraries) || []) libNames[l.id] = l.name;
          if (sheet) renderSheet();
        }).catch(() => {});
      }
      const libName = (libNames && ctx.series && libNames[ctx.series.library_id]) || tr('sheet.booksLibrary', 'Books');

      const crumb = standalone
        ? libName + ' / ' + (b.primary.title || tr('untitled', 'Untitled'))
        : seriesTitle + ' / ' + tr('sheet.bookN', 'Book {n}', { n: num });
      const pos = standalone ? libName : seriesTitle + ' · ' + tr('sheet.bookNofM', 'Book {n} of {total}', { n: num, total: books.length });
      const by = (ctx.series && ctx.series.publisher) || '';

      // Standalone series carry the book's own description; calibre-series
      // books have no per-book blurb in the catalog, so nothing shows.
      const blurb = standalone
        ? String((ctx.series && ctx.series.description) || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
        : '';

      sheet.el.querySelector('.ebs__panel').innerHTML =
        '<div class="ebs__head"><div class="ebs__head-in">' +
          '<button class="ebs__hbtn ebs-back" title="' + te('sheet.backToShelf', 'Back to shelf') + '" aria-label="' + te('sheet.backToShelf', 'Back to shelf') + '">' + icon('arrow-left', { size: 16 }) + '</button>' +
          '<div class="ebs__crumb">' + esc(crumb) + '</div>' +
          '<button class="ebs__hbtn ebs-prev" title="' + te('sheet.prevBook', 'Previous book') + '" aria-label="' + te('sheet.prevBook', 'Previous book') + '"' + (idx <= 0 ? ' disabled' : '') + '>' + icon('chevron-left', { size: 15 }) + '</button>' +
          '<button class="ebs__hbtn ebs-next" title="' + te('sheet.nextBook', 'Next book') + '" aria-label="' + te('sheet.nextBook', 'Next book') + '"' + (idx >= books.length - 1 ? ' disabled' : '') + '>' + icon('chevron-right', { size: 15 }) + '</button>' +
          '<button class="ebs__hbtn ebs__hbtn--bare ebs-close" title="' + te('reader.closeEsc', 'Close (Esc)') + '" aria-label="' + te('sheet.close', 'Close') + '">' + icon('close', { size: 16 }) + '</button>' +
        '</div></div>' +
        '<div class="ebs__scroll">' +
          '<div class="ebs__hero"><div class="ebs__hero-in">' +
            '<div class="ebs__cover" style="background:' + coverBg(b.primary.title, true) + '">' + icon('library', { size: 42 }) +
              '<img alt="" src="/api/ebooks/issue/' + b.primary.id + '/cover"></div>' +
            '<div class="ebs__herobody">' +
              '<div class="ebs__tagrow"><span class="ebs__tag">' + te('sheet.bookTag', 'Book') + '</span><span class="ebs__pos">' + esc(pos) + '</span></div>' +
              '<h2 class="ebs__title">' + esc(b.primary.title || tr('untitled', 'Untitled')) + '</h2>' +
              (by ? '<div class="ebs__author">' + te('sheet.by', 'by') + ' <b>' + esc(String(by)) + '</b></div>' : '') +
              progressActionsHtml(b) +
            '</div>' +
          '</div></div>' +
          '<div class="ebs__body"><div class="ebs__body-in">' +
            (blurb ? '<p class="ebs__blurb">' + esc(blurb) + '</p>' : '') +
            detailSectionsHtml(b, books, ctx, sheet.busy) +
          '</div></div>' +
        '</div>';

      const q = (sel) => sheet.el.querySelector(sel);
      const img = q('.ebs__cover img');
      img.addEventListener('error', () => img.remove());
      q('.ebs-back').onclick = closeSheet;
      q('.ebs-close').onclick = closeSheet;
      q('.ebs-prev').onclick = () => stepSheet(-1);
      q('.ebs-next').onclick = () => stepSheet(1);
      wireBookDetail(sheet.el, b, ctx, {
        rerender: renderSheet,
        getBusy: () => !!(sheet && sheet.busy),
        setBusy: (v) => { if (sheet) { sheet.busy = v; renderSheet(); } },
      });
    }
  });
})();
