// Store: books become REAL catalog rows — series/issues/library_files in the
// core schema — with only ebook specifics (path map, covers, match state,
// reading progress) in plugin tables. Exercised against the real core schema
// (openDb) and read back through core's own collection views.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openDb, collectionSeries, seriesCollectionDetail, seriesMatchesFilter,
  SERIES_TYPES, SELF_DESCRIBED_TYPES,
} from '../../../src/db.js';
import { openEbooksStore, isbnForms } from '../store.js';

// What registerLibraryType({ id: 'ebook', selfDescribed: true }) does at load.
if (!SERIES_TYPES.includes('ebook')) SERIES_TYPES.push('ebook');
SELF_DESCRIBED_TYPES.add('ebook');

function setup() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'ebooks-store-'));
  const dbPath = path.join(p, 'cat.db');
  const core = openDb(dbPath); // the real core schema + migrations
  core.prepare("INSERT INTO libraries (name, type, root_folder, sort_order) VALUES ('Books', 'ebook', ?, 0)")
    .run(path.join(p, 'shelf'));
  core.close();
  const store = openEbooksStore(dbPath);
  // Windows can hold the db file briefly after close — temp dirs the OS reaps.
  const rm = () => { store.close(); try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* reaped later */ } };
  return { p, store, libId: 1, rm };
}

const DUNE = {
  title: 'Dune', title_source: 'embedded', authors: ['Frank Herbert'],
  series: null, series_index: null, isbn: '9780441172719',
  description: 'Spice.', language: 'en', cover: Buffer.from('IMG'), cover_type: 'image/jpeg',
};
const ME = (title, index) => ({
  title, title_source: 'embedded', authors: ['J. R. R. Tolkien'],
  series: 'Middle Earth', series_index: index, isbn: null,
  description: null, language: 'en', cover: null, cover_type: null,
});
const file = (p, name) => path.join(p, 'shelf', name);

test('catalogFile: standalone book and calibre series become core series/issues', () => {
  const { p, store, libId, rm } = setup();
  try {
    const dune = store.catalogFile({ libraryId: libId, path: file(p, 'dune.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    // Out of order on purpose — the issue list must still sort by series_index.
    store.catalogFile({ libraryId: libId, path: file(p, 'me2.epub'), format: 'epub', size: 200, mtime: 1, meta: ME('The Two Towers', 2) });
    store.catalogFile({ libraryId: libId, path: file(p, 'me1.epub'), format: 'epub', size: 150, mtime: 1, meta: ME('The Fellowship', 1) });

    // Standalone: a single-issue series named after the book, author in the
    // byline (publisher) slot, description + cover on the series row.
    const sDune = store.db.prepare('SELECT * FROM series WHERE id=?').get(dune.seriesId);
    assert.equal(sDune.title, 'Dune');
    assert.equal(sDune.publisher, 'Frank Herbert');
    assert.equal(sDune.type, 'ebook');
    assert.equal(sDune.library_id, libId);
    assert.equal(sDune.description, 'Spice.');
    assert.equal(sDune.cover_url, `/api/ebooks/issue/${dune.issueId}/cover`);
    assert.equal(sDune.cv_id, null);

    // The collection view (the Library grid's data) renders it matched+local.
    const rows = collectionSeries(store.db, {});
    const rDune = rows.find((r) => r.id === dune.seriesId);
    assert.equal(rDune.source, 'local');
    assert.equal(rDune.matched, true);
    assert.equal(rDune.title, 'Dune');
    assert.equal(rDune.publisher, 'Frank Herbert');
    assert.deepEqual([rDune.total, rDune.owned, rDune.missing], [1, 1, 0]);
    assert.ok(seriesMatchesFilter(rDune, 'ebook'), 'the type lane picks it up');
    assert.ok(!seriesMatchesFilter(rDune, 'unmatched'), 'self-described is never "unmatched"');

    // Calibre series: ONE series row, books as issues ordered by series_index.
    const rME = rows.find((r) => r.title === 'Middle Earth');
    assert.ok(rME, 'series row named after the calibre series');
    assert.deepEqual([rME.total, rME.owned], [2, 2]);
    const det = seriesCollectionDetail(store.db, rME.id);
    assert.equal(det.source, 'local');
    assert.equal(det.matched, true);
    assert.deepEqual(det.issues.map((i) => [i.number, i.title, i.owned, i.downloadable, i.cv_issue_id]), [
      ['1', 'The Fellowship', true, false, null],
      ['2', 'The Two Towers', true, false, null],
    ]);
    assert.equal(det.issues[0].files.length, 1, 'the file rides the issue');
    assert.equal(det.issues[0].files[0].has_metadata, 1, 'books never read as "untagged"');

    // Cover route: embedded blob for Dune; nothing for the cover-less ME books.
    assert.equal(store.cover(dune.issueId).cover.toString(), 'IMG');
    assert.equal(store.cover(det.issues[0].id), null);
  } finally { rm(); }
});

test('recatalog is idempotent (same rows) and removeMissing prunes catalog + progress', () => {
  const { p, store, libId, rm } = setup();
  try {
    const a = store.catalogFile({ libraryId: libId, path: file(p, 'me1.epub'), format: 'epub', size: 150, mtime: 1, meta: ME('The Fellowship', 1) });
    const b = store.catalogFile({ libraryId: libId, path: file(p, 'me2.epub'), format: 'epub', size: 200, mtime: 1, meta: ME('The Two Towers', 2) });
    assert.equal(a.seriesId, b.seriesId);

    // Re-parse of the same path lands on the same rows (url-keyed upserts).
    const a2 = store.catalogFile({ libraryId: libId, path: file(p, 'me1.epub'), format: 'epub', size: 151, mtime: 2, meta: ME('The Fellowship of the Ring', 1) });
    assert.deepEqual([a2.seriesId, a2.issueId], [a.seriesId, a.issueId]);
    assert.equal(store.db.prepare('SELECT title FROM issues WHERE id=?').get(a.issueId).title, 'The Fellowship of the Ring');

    // One file vanishes: its issue, file rows, and progress go; the series
    // survives with the remaining book. Then the last file goes → series too.
    store.saveProgress(7, a.issueId, { locator: 'x', fraction: 0.5 });
    assert.equal(store.removeMissing(libId, new Set([file(p, 'me2.epub')])), 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM issues WHERE series_id=?').get(a.seriesId).n, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM library_files').get().n, 1);
    assert.equal(store.progress(7, a.issueId).fraction, 0, 'progress went with the book');
    assert.equal(store.removeMissing(libId, new Set()), 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM series').get().n, 0, 'empty book series pruned like a dead catalog row');
  } finally { rm(); }
});

test('progress: per-user upsert with clamped fraction; stateMap feeds the row icons', () => {
  const { p, store, libId, rm } = setup();
  try {
    const { issueId } = store.catalogFile({ libraryId: libId, path: file(p, 'dune.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    assert.deepEqual(store.progress(1, issueId), { locator: null, fraction: 0, updated_at: null, chapter: null, page: null, pages: null, device: null });
    store.saveProgress(1, issueId, { locator: 'epubcfi(/6/4!/4/2)', fraction: 0.25 });
    store.saveProgress(1, issueId, { locator: 'epubcfi(/6/8!/4/2)', fraction: 1.7, chapter: 'Chapter 7', page: 142, pages: 312 });
    assert.equal(store.progress(1, issueId).locator, 'epubcfi(/6/8!/4/2)');
    assert.equal(store.progress(1, issueId).fraction, 1, 'fraction clamped to [0,1]');
    assert.equal(store.progress(1, issueId).chapter, 'Chapter 7');
    assert.equal(store.progress(1, issueId).page, 142);
    assert.equal(store.progress(2, issueId).fraction, 0, 'other users untouched');
    const st = store.stateMap(1)[issueId];
    assert.equal(st.fraction, 1);
    assert.equal(st.page, 142); assert.equal(st.pages, 312); assert.equal(st.chapter, 'Chapter 7');
    assert.equal(st.title, 'Dune', 'the state carries the title for a home card');
    assert.ok(st.series_id, 'and the series it opens to');
    // A locator-only save (an older client) keeps the row but drops the
    // human-readable position it can't vouch for.
    store.saveProgress(1, issueId, { locator: 'epubcfi(/6/9!/4/2)', fraction: 0.5 });
    assert.equal(store.progress(1, issueId).chapter, null);
    // The outline is cached on the file row.
    assert.equal(store.outline(issueId), null);
    store.saveOutline(issueId, { pages: 312, chapters: [{ label: 'One', href: 'c1.xhtml', page: 1 }] });
    assert.equal(store.outline(issueId).pages, 312);
  } finally { rm(); }
});

test('wanted books: added once per catalog id, found on the shelf by id, ISBN or title+author', () => {
  const { p, store, libId, rm } = setup();
  try {
    const w = store.addWanted({ id: 'gb-1', title: 'Dune', author: 'Frank Herbert', year: '1965', isbn: '978-0-441-17271-9', cover: 'https://x/c.jpg' }, 7);
    assert.ok(w.id > 0);
    assert.equal(w.match_id, 'gb-1');
    assert.equal(w.added_by, 7);
    const again = store.addWanted({ id: 'gb-1', title: 'Dune (Deluxe)', author: 'Frank Herbert' }, 8);
    assert.equal(again.id, w.id, 'one row per catalog id');
    assert.equal(again.title, 'Dune (Deluxe)', 'asking again refreshes it');
    assert.equal(store.listWanted().length, 1);
    store.noteWantedTry(w.id, 'no source had it');
    assert.equal(store.wantedById(w.id).last_error, 'no source had it');
    assert.ok(store.wantedById(w.id).tried_at);
    assert.equal(store.wantedByMatch('gb-1').id, w.id);

    assert.equal(store.onShelf({ matchId: 'gb-1', isbn: '9780441172719', title: 'Dune', author: 'Frank Herbert' }), null, 'nothing on the shelf yet');
    const { issueId, seriesId } = store.catalogFile({ libraryId: libId, path: file(p, 'dune.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    assert.deepEqual(store.onShelf({ title: 'Dune', author: 'Frank Herbert' }), { issueId, seriesId }, 'by title and author');
    assert.deepEqual(store.onShelf({ title: 'Dune', author: 'Herbert' }), { issueId, seriesId }, 'a surname is enough');
    assert.deepEqual(store.onShelf({ title: 'Dune: A Novel', author: 'Frank Herbert' }), { issueId, seriesId }, 'a subtitle does not make it another book');
    assert.deepEqual(store.onShelf({ title: 'Dune (English Edition)', author: 'Frank Herbert' }), { issueId, seriesId }, 'nor a bracketed note');
    assert.equal(store.onShelf({ title: 'Dune Messiah', author: 'Frank Herbert' }), null, 'a longer title is another book');
    assert.equal(store.onShelf({ title: 'Dune', author: 'Someone Else' }), null, 'a contradicting author is not it');
    assert.deepEqual(store.onShelf({ isbn: '978-0-441-17271-9' }), { issueId, seriesId }, 'by ISBN');
    store.applyMatch(issueId, { match_id: 'gb-1', match_confidence: 'isbn' });
    assert.deepEqual(store.onShelf({ matchId: 'gb-1' }), { issueId, seriesId }, 'by catalog id once matched');
    assert.equal(store.removeWanted(w.id), 1);
    assert.equal(store.listWanted().length, 0);
  } finally { rm(); }
});

test('applyMatch folds service data into the catalog; misses are marked checked', () => {
  const { p, store, libId, rm } = setup();
  try {
    // A bare PDF: filename title, no author, no cover — the worst case.
    const { seriesId, issueId } = store.catalogFile({
      libraryId: libId, path: file(p, 'dune 1965 retail.pdf'), format: 'pdf', size: 100, mtime: 1,
      meta: { title: 'dune 1965 retail', title_source: 'filename', authors: [], series: null, series_index: null, isbn: null, description: null, language: null, cover: null, cover_type: null },
    });
    const un = store.unmatched();
    assert.equal(un.length, 1);
    assert.deepEqual([un[0].id, un[0].title, un[0].title_source], [issueId, 'dune 1965 retail', 'filename']);

    store.applyMatch(issueId, {
      match_id: 'gb-1', match_confidence: 'isbn',
      title: 'Dune', authors: ['Frank Herbert'], description: 'A very long description.',
      isbn: '9780441172719', published_date: '1965-08-01', page_count: 412,
      thumbnail: 'https://books.example/dune.jpg',
    });
    const s = store.db.prepare('SELECT * FROM series WHERE id=?').get(seriesId);
    assert.equal(s.title, 'Dune', 'filename-derived standalone title upgraded');
    assert.equal(s.publisher, 'Frank Herbert', 'empty byline filled');
    assert.equal(s.description, 'A very long description.');
    assert.equal(s.year, '1965');
    assert.equal(s.cover_url, `/api/ebooks/issue/${issueId}/cover`, 'thumbnail names the series cover');
    assert.equal(store.db.prepare('SELECT title FROM issues WHERE id=?').get(issueId).title, 'Dune');
    assert.equal(store.db.prepare('SELECT page_count FROM library_files').get().page_count, 412);
    assert.deepEqual(store.cover(issueId), { thumbnail: 'https://books.example/dune.jpg' });
    assert.equal(store.fileByIssue(issueId).match_id, 'gb-1');
    assert.equal(store.unmatched().length, 0);

    // A miss elsewhere is recorded so scans don't re-ask the service forever.
    const other = store.catalogFile({ libraryId: libId, path: file(p, 'obscure.epub'), format: 'epub', size: 5, mtime: 1, meta: { ...DUNE, title: 'Obscure', isbn: null } });
    assert.equal(store.unmatched().length, 1);
    store.setMatchChecked(other.issueId);
    assert.equal(store.unmatched().length, 0);
  } finally { rm(); }
});

test('applyMatch: a match-supplied series regroups standalone books into one shelf', () => {
  const { p, store, libId, rm } = setup();
  try {
    // Two books with NO calibre series — today they each become a standalone
    // shelf, which is the gap Hardcover enrichment closes.
    const bare = (title) => ({
      title, title_source: 'embedded', authors: ['Brandon Sanderson'],
      series: null, series_index: null, isbn: null,
      description: null, language: 'en', cover: null, cover_type: null,
    });
    const a = store.catalogFile({ libraryId: libId, path: file(p, 'twok.epub'), format: 'epub', size: 100, mtime: 1, meta: bare('The Way of Kings') });
    const b = store.catalogFile({ libraryId: libId, path: file(p, 'wor.epub'), format: 'epub', size: 100, mtime: 1, meta: bare('Words of Radiance') });
    assert.notEqual(a.seriesId, b.seriesId, 'they start as separate standalone shelves');

    store.applyMatch(a.issueId, { match_id: 'hc-1', match_confidence: 'isbn', series_name: 'The Stormlight Archive', series_index: 1, description: 'Roshar is a world of stone and storms.', published_date: '2010-08-31', thumbnail: 'https://books.example/twok.jpg' });
    store.applyMatch(b.issueId, { match_id: 'hc-2', match_confidence: 'isbn', series_name: 'The Stormlight Archive', series_index: 2, description: 'Six years later.', published_date: '2014-03-04' });

    const rows = store.db.prepare(`SELECT i.issue_number, s.title AS series_title, s.id AS sid, s.description, s.year, s.cover_url
      FROM issues i JOIN series s ON s.id = i.series_id
      WHERE i.id IN (?, ?) ORDER BY i.issue_number`).all(a.issueId, b.issueId);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].series_title, 'The Stormlight Archive');
    assert.equal(rows[1].series_title, 'The Stormlight Archive');
    assert.equal(rows[0].sid, rows[1].sid, 'both books now sit on ONE series shelf');
    assert.deepEqual(rows.map((r) => r.issue_number), ['1', '2'], 'ordered by series position');
    // What the first book's match learned travels with it to the new shelf
    // (the standalone row that held it is pruned); the second book does not
    // overwrite it.
    assert.equal(rows[0].description, 'Roshar is a world of stone and storms.', 'the blurb is carried to the series shelf');
    assert.equal(rows[0].year, '2010', 'and the year');
    assert.equal(rows[0].cover_url, `/api/ebooks/issue/${a.issueId}/cover`, 'and the cover');
    // The file rows follow too — the shelf's owned count reads library_files.
    assert.equal(store.db.prepare('SELECT series_id FROM library_files WHERE issue_id=?').get(a.issueId).series_id, rows[0].sid, 'library_files moved with the book');
    assert.equal(store.db.prepare('SELECT series_id FROM ebooks_files WHERE issue_id=?').get(a.issueId).series_id, rows[0].sid);

    // The standalone rows they left behind are pruned, not orphaned.
    const orphans = store.db.prepare("SELECT COUNT(*) n FROM series WHERE id IN (?, ?)").get(a.seriesId, b.seriesId).n;
    assert.equal(orphans, 0, 'empty standalone shelves are cleaned up');
  } finally { rm(); }
});

test('a match-assigned series survives a rescan (the file still has no series)', () => {
  const { p, store, libId, rm } = setup();
  try {
    const meta = {
      title: 'The Way of Kings', title_source: 'embedded', authors: ['Brandon Sanderson'],
      series: null, series_index: null, isbn: null,
      description: null, language: 'en', cover: null, cover_type: null,
    };
    const a = store.catalogFile({ libraryId: libId, path: file(p, 'twok.epub'), format: 'epub', size: 100, mtime: 1, meta });
    store.applyMatch(a.issueId, { match_id: 'hc-1', match_confidence: 'isbn', series_name: 'The Stormlight Archive', series_index: 1 });

    // Rescan the same file: its EPUB still declares no series, so without the
    // remembered grouping it would scatter back into a standalone shelf.
    const again = store.catalogFile({ libraryId: libId, path: file(p, 'twok.epub'), format: 'epub', size: 100, mtime: 2, meta });
    const s = store.db.prepare('SELECT title FROM series WHERE id=?').get(again.seriesId);
    assert.equal(s.title, 'The Stormlight Archive', 'rescan keeps the learned series');
    const n = store.db.prepare('SELECT issue_number FROM issues WHERE id=?').get(again.issueId).issue_number;
    assert.equal(n, '1', 'and its position');
  } finally { rm(); }
});

test('applyMatch never moves a book that already has its own calibre series', () => {
  const { p, store, libId, rm } = setup();
  try {
    const one = store.catalogFile({ libraryId: libId, path: file(p, 'me1.epub'), format: 'epub', size: 100, mtime: 1, meta: ME('The Fellowship', 1) });
    store.applyMatch(one.issueId, { match_id: 'hc-9', match_confidence: 'isbn', series_name: 'Some Other Series', series_index: 7 });
    const s = store.db.prepare('SELECT s.title FROM issues i JOIN series s ON s.id=i.series_id WHERE i.id=?').get(one.issueId);
    assert.equal(s.title, 'Middle Earth', 'the file\'s own series is authoritative');
  } finally { rm(); }
});

// ---- bookmarks, stats, home rail prefs ---------------------------------------

test('bookmarks: per user, per book, ordered by position', () => {
  const { p, store, libId, rm } = setup();
  try {
    const b = store.catalogFile({ libraryId: libId, path: file(p, 'dune.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    store.addBookmark(1, b.issueId, { locator: 'epubcfi(/6/14!/4/2)', fraction: 0.42, note: 'the spice' });
    store.addBookmark(1, b.issueId, { locator: 'epubcfi(/6/4!/4/2)', fraction: 0.1 });
    store.addBookmark(2, b.issueId, { locator: 'epubcfi(/6/20!/4/2)', fraction: 0.9 });

    const mine = store.listBookmarks(1, b.issueId);
    assert.deepEqual(mine.map((m) => m.fraction), [0.1, 0.42], 'ordered by position in the book');
    assert.equal(mine[1].note, 'the spice');
    assert.equal(mine[1].color, null, 'a plain bookmark has no colour');

    // A highlight is a bookmark that also keeps its passage and a colour.
    store.addBookmark(1, b.issueId, { locator: 'epubcfi(/6/16!/4/2)', fraction: 0.5, color: 'yellow', text: 'He who controls the spice' });
    const hl = store.listBookmarks(1, b.issueId).find((m) => m.color);
    assert.equal(hl.color, 'yellow');
    assert.equal(hl.text, 'He who controls the spice');
    assert.equal(hl.note, null);
    store.deleteBookmark(1, hl.id);
    assert.equal(store.listBookmarks(2, b.issueId).length, 1, 'another user sees only their own');

    // Delete is scoped to the owner: user 2 cannot remove user 1's bookmark.
    store.deleteBookmark(2, mine[0].id);
    assert.equal(store.listBookmarks(1, b.issueId).length, 2, "another user's delete does nothing");
    store.deleteBookmark(1, mine[0].id);
    assert.equal(store.listBookmarks(1, b.issueId).length, 1);
  } finally { rm(); }
});

test('bookmarks: a position is required', () => {
  const { p, store, libId, rm } = setup();
  try {
    const b = store.catalogFile({ libraryId: libId, path: file(p, 'dune.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    assert.throws(() => store.addBookmark(1, b.issueId, { fraction: 0.5 }), /needs a position/);
  } finally { rm(); }
});

test('stats: started/finished agree with the shelf, and page estimate is per user', () => {
  const { p, store, libId, rm } = setup();
  try {
    const a = store.catalogFile({ libraryId: libId, path: file(p, 'a.epub'), format: 'epub', size: 100, mtime: 1, meta: DUNE });
    const b = store.catalogFile({ libraryId: libId, path: file(p, 'b.epub'), format: 'epub', size: 100, mtime: 1, meta: { ...DUNE, title: 'Other' } });
    store.db.prepare('UPDATE library_files SET page_count=300 WHERE path=?').run(file(p, 'a.epub'));
    store.db.prepare('UPDATE library_files SET page_count=100 WHERE path=?').run(file(p, 'b.epub'));

    assert.deepEqual(store.stats(1), { started: 0, finished: 0, pages_estimate: 0 }, 'a fresh user has nothing');

    store.saveProgress(1, a.issueId, { locator: 'x', fraction: 0.5 });   // 150 of 300
    store.saveProgress(1, b.issueId, { locator: 'y', fraction: 0.99 });  // finished, 99 of 100
    const s = store.stats(1);
    assert.equal(s.started, 2);
    assert.equal(s.finished, 1, '0.99 counts as finished (the shelf uses 0.98)');
    assert.equal(s.pages_estimate, 249);
    assert.equal(store.stats(2).started, 0, "another user's reading is not counted");
  } finally { rm(); }
});

test('home rail prefs: default on, merge partially, persist per user', () => {
  const { store, rm } = setup();
  try {
    assert.deepEqual(store.homePrefs(1), { showContinue: true, showNew: true }, 'both rails default on');
    assert.deepEqual(store.setHomePrefs(1, { showNew: false }), { showContinue: true, showNew: false },
      'a partial update leaves the other rail alone');
    assert.deepEqual(store.homePrefs(1), { showContinue: true, showNew: false }, 'and persists');
    assert.deepEqual(store.homePrefs(2), { showContinue: true, showNew: true }, 'per user');
    store.setHomePrefs(1, { showNew: true });
    assert.deepEqual(store.homePrefs(1), { showContinue: true, showNew: true }, 'and can be turned back on');
  } finally { rm(); }
});

test('isbnForms: both lengths of one ISBN, and nothing for ordinary text', () => {
  assert.ok(isbnForms('978-0-441-17271-9').includes('0441172717'), '13 finds a stored 10');
  assert.ok(isbnForms('ISBN: 0 441 17271 7').includes('9780441172719'), '10 finds a stored 13');
  assert.ok(isbnForms('080442957x').includes('9780804429573'), 'X check digit, either case');
  assert.ok(isbnForms('9780804429573').includes('080442957X'));
  for (const t of ['Dune', '1984', '2001', '97804411727', '', null]) assert.deepEqual(isbnForms(t), [], String(t));
});

test('seriesByIsbn: finds the series of a book whichever way its ISBN is stored', () => {
  const { p, store, libId, rm } = setup();
  try {
    const add = (name, meta) => store.catalogFile({ libraryId: libId, path: file(p, name), format: 'epub', size: 1, mtime: 1, meta });
    add('dune.epub', DUNE);
    add('hobbit.epub', { ...ME('The Hobbit', 1), isbn: '0-261-10221-4' });
    const title = (text) => store.seriesByIsbn(text).map((id) => store.db.prepare('SELECT title FROM series WHERE id=?').get(id).title);
    assert.deepEqual(title('0441172717'), ['Dune']);
    assert.deepEqual(title('9780261102217'), ['Middle Earth'], 'the series a book belongs to');
    assert.deepEqual(title('9780000000002'), []);
    assert.deepEqual(title('Dune'), []);
  } finally { rm(); }
});
