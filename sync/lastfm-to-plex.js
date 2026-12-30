#!/usr/bin/env node

// sync/lastfm-to-plex.js
// Polka Dot Radio Last.fm Loves → Plex Ratings by Lisa R. Clarke
// Gives five stars in Plex to every track you have loved on Last.fm that is
// still unrated there. Additive only: it never lowers or removes a rating,
// and tracks you've deliberately rated lower are listed, not overwritten.
//
// Usage:  node sync/lastfm-to-plex.js [--dry-run] [--rebuild] [--limit N]
//   --dry-run   list what would be rated; change nothing
//   --rebuild   re-fetch every loved track from Last.fm instead of topping up
//   --limit N   rate at most N tracks this run

const { sleep } = require('../lib/http');
const { loadLastfmAuth, refreshLovedCache } = require('../lib/lastfm');
const { loadPlexAuth, findMusicSection, fetchPlexTracks, plexLoveArtist, loadPlexAliases, plexTrackKeys, ratePlexTrack, releaseRank } = require('../lib/plex');
const { parseSyncArgs } = require('../lib/syncUtil');

const FIVE_STARS = 10;
const WRITE_DELAY_MS = 50; // Plex is local, so this can be quick

function describe(t) {
  return `${plexLoveArtist(t)} — ${t.title}` + (t.album ? ` (${t.album})` : '');
}

async function main() {
  const { dryRun, rebuild, limit } = parseSyncArgs();
  const lastfm = loadLastfmAuth(); // reading loves needs no write session
  const plex = loadPlexAuth();

  console.log('🔁 Last.fm Loves → Plex Ratings — Starting run at', new Date().toLocaleString(), dryRun ? '(dry run)' : '', '\n');
  console.log('─'.repeat(50));

  const loved = await refreshLovedCache(lastfm, { rebuild });

  const section = await findMusicSection(plex);
  console.log(`🎧 Reading tracks from the Plex library "${section.title}"...`);
  const tracks = await fetchPlexTracks(plex, section);

  // Plex is the outer loop: look each Plex track up in the loved cache.
  // (Every copy of a song, e.g. on several albums, gets rated.)
  const songs = new Map();
  const aliases = loadPlexAliases();
  for (const t of tracks) {
    const key = plexTrackKeys(t, aliases).find(k => loved[k]);
    if (!key) continue;
    if (!songs.has(key)) songs.set(key, []);
    songs.get(key).push(t);
  }

  const toRate = [];
  const lowerRated = [];
  const matched = songs.size;
  let alreadyRated = 0;

  for (const copies of songs.values()) {
    if (copies.some(t => t.rating >= plex.likeThreshold)) { alreadyRated++; continue; }
    const lower = copies.filter(t => t.rating > 0);
    if (lower.length) { lowerRated.push(...lower); continue; }
    if (copies.length === 1) { toRate.push(copies[0]); continue; }

    const ranked = [];
    for (const t of copies) ranked.push({ t, rank: await releaseRank(plex, t) });
    ranked.sort((a, b) => a.rank - b.rank || a.t.year - b.t.year);
    toRate.push(ranked[0].t);

    if (ranked[0].rank === ranked[1].rank) {
      console.log('   Tie, picked the first:');
      ranked.filter(r => r.rank === ranked[0].rank)
        .forEach(r => console.log(`     ${describe(r.t)} [${r.t.year}]`));
    }
  }

  console.log(`\n   Plex tracks matching a Last.fm love:      ${matched}`);
  console.log(`   Already ${plex.likeThreshold / 2}★ or higher:                    ${alreadyRated}`);
  console.log(`   Unrated, to be given ${FIVE_STARS / 2}★ now:           ${toRate.length}`);
  console.log(`   Rated lower on purpose (left alone):      ${lowerRated.length}`);

  if (lowerRated.length > 0) {
    console.log('\n   Loved on Last.fm but rated lower in Plex (not changed):');
    lowerRated.forEach(t => console.log(`   - ${t.rating / 2}★  ${describe(t)}`));
  }

  const batch = toRate.slice(0, limit);
  if (batch.length < toRate.length) {
    console.log(`\n   (--limit ${limit}: only handling the first ${batch.length} this run)`);
  }

  if (dryRun) {
    console.log(`\n🧪 DRY RUN — would have rated ${batch.length} track(s) ${FIVE_STARS / 2}★:`);
    batch.forEach((t, i) => console.log(`   ${i + 1}. ${describe(t)}`));
    console.log('\n   (dry run — no changes made to Plex)\n');
    return;
  }

  let done = 0;
  let failed = 0;
  for (const t of batch) {
    try {
      await ratePlexTrack(plex, t.ratingKey, FIVE_STARS);
      done++;
      if (done % 100 === 0) console.log(`   ⭐ ${done}/${batch.length} rated...`);
    } catch (err) {
      failed++;
      console.log(`   ⚠️  Could not rate ${describe(t)}: ${err.message}`);
    }
    await sleep(WRITE_DELAY_MS);
  }

  console.log(`\n✅ Rated ${done} track(s) ${FIVE_STARS / 2}★ in Plex${failed ? `, ${failed} failed` : ''}.`);
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
