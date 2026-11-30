// Run: node --experimental-strip-types supabase/functions/_shared/test/trending.test.ts
import assert from 'node:assert/strict';
import { articleFromUrl, estimateListeners, inCinemas, lastDays, mergeListens, resolveTitles, sumDays, sumWikiViews, topPerCategory, ukRelease, viewLift, blendCharts, chartBookKey, cleanChartTitle, sameBook, surnames } from '../trending.ts';

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name); };
const day = (a: [string, number][]) => ({ items: [{ articles: a.map(([article, views]) => ({ article, views })) }] });

t('Wikipedia views add up across days, skipping non-articles and lists', () => {
  const out = sumWikiViews([
    day([['Main_Page', 9e6], ['Special:Search', 5e6], ['Slow_Horses', 100], ['Ramayana:_Part_1', 50], ['List_of_highest-grossing_films', 999], ['Deaths_in_2026', 999]]),
    day([['Slow_Horses', 30], ['Wikipedia:Featured_pictures', 999], ['The_Body_(TV_series)', 200]]),
  ]);
  assert.deepEqual(out, [
    { title: 'The Body (TV series)', views: 200 },
    { title: 'Slow Horses', views: 130 },
    { title: 'Ramayana: Part 1', views: 50 }, // a colon in a real title is kept
  ]);
});

t('ListenBrainz editions of one album are merged', () => {
  const out = mergeListens([
    { release_group_mbid: 'a', listen_count: 10 },
    { release_group_mbid: 'b', listen_count: 15 },
    { release_group_mbid: 'a', listen_count: 7 },
    { release_group_mbid: null, listen_count: 99 },
  ]);
  assert.deepEqual(out, [{ mbid: 'a', listens: 17 }, { mbid: 'b', listens: 15 }]);
});

t('top N per category keeps the order', () => {
  const rows = ['M1', 'B1', 'M2', 'M3', 'B2'].map((x) => ({ category: x[0], x }));
  assert.deepEqual(topPerCategory(rows, 2).map((r) => r.x), ['M1', 'B1', 'M2', 'B2']);
});

t('last complete days, newest first, across a month end', () => {
  assert.deepEqual(lastDays(3, new Date('2026-12-02T10:00:00Z')), ['2026/12/01', '2026/11/30', '2026/11/29']);
});

t('albums are ranked by estimated listeners, not raw plays', () => {
  const out = estimateListeners(
    [{ mbid: 'superfans', listens: 258125 }, { mbid: 'broad', listens: 8876 }, { mbid: 'brand-new', listens: 3549 }, { mbid: 'unknown', listens: 99999 }],
    [
      { release_group_mbid: 'superfans', total_listen_count: 48000760, total_user_count: 4798 }, // ~10,000 plays each
      { release_group_mbid: 'broad', total_listen_count: 1376000, total_user_count: 28712 }, // ~48 plays each
      { release_group_mbid: 'brand-new', total_listen_count: 900, total_user_count: 37 }, // totals lag: capped at 37
    ],
  );
  assert.deepEqual(out, [{ mbid: 'broad', listeners: 185 }, { mbid: 'brand-new', listeners: 37 }, { mbid: 'superfans', listeners: 26 }]);
});

t('UK release date: UK first, then US, ignoring festivals and other countries', () => {
  assert.equal(ukRelease([
    { date: '+2026-09-06T00:00:00Z', place: 'Q_telluride' },
    { date: '+2026-10-16T00:00:00Z', place: 'Q30' },
    { date: '+2026-11-20T00:00:00Z', place: 'Q145' },
  ]), '2026-11-20');
  assert.equal(ukRelease([{ date: '+2026-12-18T00:00:00Z', place: 'Q30' }, { date: '+2026-12-17T00:00:00Z', place: 'Q213' }]), '2026-12-18');
  assert.equal(ukRelease([{ date: '+2026-11-13T00:00:00Z', place: null }, { date: '+2026-12-01T00:00:00Z', place: null }]), '2026-11-13');
  assert.equal(ukRelease([{ date: '+2026-11-13T00:00:00Z', place: 'Q183' }]), null); // only Germany: can't tell
});

t('in cinemas: out in the last 8 weeks, not in the future', () => {
  const now = new Date('2026-11-21T10:00:00Z');
  assert.equal(inCinemas('2026-11-20', now), true);
  assert.equal(inCinemas('2026-11-21', now), true);
  assert.equal(inCinemas('2026-10-23', now), true);
  assert.equal(inCinemas('2026-12-18', now), false); // not out yet
  assert.equal(inCinemas('2026-07-17', now), false); // long gone
  assert.equal(inCinemas(null, now), false);
});


t('Book views: asked titles map through normalising and redirects', () => {
  const m = resolveTitles(
    ['the_hunger games', 'Atomic Habits', 'Old Title'],
    [{ from: 'the_hunger games', to: 'The hunger games' }],
    [{ from: 'The hunger games', to: 'The Hunger Games' }, { from: 'Old Title', to: 'New Title' }],
  );
  assert.equal(m.get('the_hunger games'), 'The Hunger Games');
  assert.equal(m.get('Atomic Habits'), 'Atomic Habits');
  assert.equal(m.get('Old Title'), 'New Title');
});

t('Book views: a week adds up, days without a figure count as 0', () => {
  assert.equal(sumDays({ a: 10, b: null, c: 5 }), 15);
  assert.equal(sumDays(undefined), 0);
});

t('Book views: article titles come from Wikipedia links', () => {
  assert.equal(articleFromUrl('https://en.wikipedia.org/wiki/Orbital_(novel)'), 'Orbital (novel)');
  assert.equal(articleFromUrl('https://en.wikipedia.org/wiki/Diccionario_de_la_lengua_espa%C3%B1ola'), 'Diccionario de la lengua española');
});

t('book trending: lift compares this week with a usual week', () => {
  const days: Record<string, number | null> = {};
  for (let i = 1; i <= 60; i++) days[`2026-10-${String(i).padStart(2, '0')}`] = i > 53 ? 300 : 100; // fake dates, sorted as text
  const l = viewLift(days);
  assert.equal(l.last, 2100);
  assert.equal(Math.round(l.usual), 700);
  assert.equal(Math.round(l.lift), 3);
  const steady: Record<string, number | null> = { '2026-11-01': 500, '2026-11-02': null, '2026-11-03': 500 };
  assert.equal(viewLift(steady, 1).lift, 2); // null counts as 0, so the usual day is 250
  assert.equal(viewLift(undefined).last, 0);
});

t('book charts: Apple titles cleaned', () => {
  assert.equal(cleanChartTitle('Sunrise on the Reaping (A Hunger Games Novel)'), 'Sunrise on the Reaping');
  assert.equal(cleanChartTitle('The Hunger Games (Hunger Games, Book One)'), 'The Hunger Games');
  assert.equal(cleanChartTitle('Pachinko (National Book Award Finalist)'), 'Pachinko');
  assert.equal(cleanChartTitle('Nightshade: A Novel'), 'Nightshade');
  assert.equal(cleanChartTitle('Nightshade: A Renée Ballard Novel'), 'Nightshade');
  assert.equal(cleanChartTitle('Chain Reaction: A Jack Reacher Novel'), 'Chain Reaction');
  assert.equal(cleanChartTitle('Dark Secrets: A gripping psychological thriller'), 'Dark Secrets');
  assert.equal(cleanChartTitle('Tom Clancy The Coldest War'), 'Tom Clancy The Coldest War');
  assert.equal(cleanChartTitle('(Untitled)'), '(Untitled)');
});

t('book charts: matched to the right Wikidata book', () => {
  assert.deepEqual(surnames('Lee Child & Andrew Child'), ['child', 'child']);
  assert.deepEqual(surnames('James Patterson & Nancy Allen'), ['patterson', 'allen']);
  const chart = { title: 'Sunrise on the Reaping (A Hunger Games Novel)', author: 'Suzanne Collins' };
  assert.equal(sameBook(chart, { title: 'Sunrise on the Reaping', creator: 'Suzanne Collins' }), true);
  assert.equal(sameBook(chart, { title: 'Sunrise on the Reaping', creator: 'Someone Else' }), false); // same name, other author
  assert.equal(sameBook({ title: 'Odyssey', author: 'Stephen Fry' }, { title: 'Odyssey', creator: 'Homer' }), false);
  assert.equal(sameBook({ title: 'Chain Reaction', author: 'Lee Child & Andrew Child' }, { title: 'Chain Reaction', creator: 'Andrew Child, Lee Child' }), true);
  assert.equal(sameBook({ title: 'Les Misérables', author: 'Victor Hugo' }, { title: 'Les Miserables', creator: 'Victor Hugo' }), true);
});

t('book charts: two editions of one book are one book', () => {
  const uk = chartBookKey({ title: 'Chain Reaction', author: 'Lee Child & Andrew Child' });
  assert.equal(uk, chartBookKey({ title: 'Chain Reaction: A Jack Reacher Novel', author: 'Andrew Child, Lee Child' }));
  assert.notEqual(uk, chartBookKey({ title: 'Chain Reaction', author: 'Someone Else' }));
  assert.equal(chartBookKey({ title: 'The Hollow (Harry Bosch)', author: 'Michael Connelly' }), chartBookKey({ title: 'The Hollow', author: 'Michael Connelly' }));
});

t('book charts: UK first, books on both charts tagged with both', () => {
  const b = blendCharts([
    { title_id: 1, market: 'UK', rank: 1 }, { title_id: 2, market: 'UK', rank: 2 }, { title_id: 3, market: 'UK', rank: 3 },
    { title_id: 9, market: 'US', rank: 1 }, { title_id: 3, market: 'US', rank: 2 },
  ]);
  assert.deepEqual(b.map((x) => x.title_id), [1, 9, 2, 3]);
  assert.deepEqual(b.find((x) => x.title_id === 3), { title_id: 3, chart_uk: 3, chart_us: 2, score: 4 });
  assert.equal(blendCharts([{ title_id: 1, market: 'US', rank: 1 }, { title_id: 2, market: 'UK', rank: 1 }])[0].title_id, 2);
});

console.log(`${n} passed`);
