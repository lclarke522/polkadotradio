#!/usr/bin/env node

// sync/plex-to-lastfm.js
// Polka Dot Radio Plex Ratings → Last.fm Loves by Lisa R. Clarke
// Loves on Last.fm every track you have rated at or above plex.like_threshold
// in Plex (default 10, five stars) that isn't already loved there.
// Additive only: it never unloves anything and never changes Plex.
//
// Usage:  node sync/plex-to-lastfm.js [--dry-run] [--rebuild] [--limit N]
//   --dry-run   list what would be loved; change nothing
//   --rebuild   re-fetch every loved track from Last.fm instead of topping up
//   --limit N   love at most N tracks this run

const { loadLastfmAuth, refreshLovedCache } = require('../lib/lastfm');
const { loadPlexAuth, findMusicSection, fetchPlexTracks, plexLoveArtist, plexTrackKeys } = require('../lib/plex');
const { parseSyncArgs, printDryRun, loveBatch } = require('../lib/syncUtil');

async function main() {
  const { dryRun, rebuild, limit } = parseSyncArgs();
  const lastfm = loadLastfmAuth({ needSession: !dryRun });
  const plex = loadPlexAuth();

  console.log('🔁 Plex Ratings → Last.fm Loves — Starting run at', new Date().toLocaleString(), dryRun ? '(dry run)' : '', '\n');
  console.log('─'.repeat(50));

  const section = await findMusicSection(plex);
  console.log(`🎧 Reading tracks from the Plex library "${section.title}"...`);
  const tracks = await fetchPlexTracks(plex, section);
  const liked = tracks.filter(t => t.rating >= plex.likeThreshold);
  console.log(`   ${tracks.length} tracks, ${liked.length} rated ${plex.likeThreshold / 2}★ or higher`);

  const loved = await refreshLovedCache(lastfm, { rebuild });

  // The same song can be in Plex on several albums; only love it once.
  const seen = new Set();
  const missing = [];
  let alreadyLoved = 0;
  let unusable = 0;
  for (const t of liked) {
    const keys = plexTrackKeys(t);
    if (seen.has(keys[0])) continue;
    seen.add(keys[0]);

    if (keys.some(k => loved[k])) {
      alreadyLoved++;
      continue;
    }

    const artist = plexLoveArtist(t);
    if (!artist || /^various artists$/i.test(artist)) {
      unusable++; // a compilation track with no track artist tag: nothing sensible to send
      continue;
    }
    // Plex's own title is sent as-is: it's the title Plex scrobbles with.
    missing.push({ name: t.title, artist });
  }

  console.log(`\n   Liked songs already loved on Last.fm: ${alreadyLoved}`);
  console.log(`   Liked songs to love now:              ${missing.length}`);
  if (unusable > 0) {
    console.log(`   ⚠️  Skipped ${unusable} song(s) credited only to "Various Artists" (no track artist tag in Plex).`);
  }

  const batch = missing.slice(0, limit);
  if (batch.length < missing.length) {
    console.log(`   (--limit ${limit}: only handling the first ${batch.length} this run)`);
  }

  if (dryRun) {
    printDryRun(batch, 'loved', 'Last.fm');
    return;
  }

  const { done, failed } = await loveBatch(lastfm, batch, loved);
  console.log(`\n✅ Loved ${done} track(s) on Last.fm${failed ? `, ${failed} failed` : ''}.`);
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
