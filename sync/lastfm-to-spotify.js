#!/usr/bin/env node

// sync/lastfm-to-spotify.js
// Polka Dot Radio Last.fm Loves → Spotify Likes by Lisa R. Clarke
// Likes on Spotify every track you have loved on Last.fm that isn't already
// liked there. Additive only: it never unlikes anything.
//
// Needs the user-library-modify scope: run `node setup.js` once to grant it.
// Reads .spotify-track-liked.json (built by likes/index.js, so run that
// first). Afterwards, run `node likes/index.js` so the liked cache includes
// the newly saved tracks.
//
// Usage:  node sync/lastfm-to-spotify.js [--dry-run] [--rebuild] [--limit N]
//   --dry-run   find and list the tracks; don't save anything to Spotify
//   --rebuild   re-fetch every loved track from Last.fm instead of topping up
//   --limit N   look at (search for) at most N unliked loved tracks, newest
//               loves first. Handy for a small first test.

const path = require('path');
const { sleep } = require('../lib/http');
const { spotifyPut, loadTrackCache, saveTrackCache, trackCacheKey, resolveTrackWithCache } = require('../lib/spotify');
const { loadLastfmAuth, refreshLovedCache, cleanTitleForLastfm } = require('../lib/lastfm');
const { getSpotifyAccessToken } = require('../lib/spotifyAuth');
const { parseSyncArgs } = require('../lib/syncUtil');

const ROOT_DIR = path.resolve(__dirname, '..');
const TRACK_LIKED_FILE = path.join(ROOT_DIR, '.spotify-track-liked.json');
const TRACK_CACHE_FILE = path.join(ROOT_DIR, '.spotify-track-cache.json');
const TRACK_OVERRIDES_FILE = path.join(ROOT_DIR, '.spotify-track-overrides.json');
const TRACK_MISSING_FILE = path.join(ROOT_DIR, '.spotify-track-missing.json');    // loved tracks you know aren't on Spotify: { "artist|title": true }
const TRACK_MATCHES_FILE = path.join(ROOT_DIR, '.lastfm-spotify-matches.json');   // loved key -> URI of the liked Spotify track it matched

const SAVE_BATCH_SIZE = 40; // Spotify's maximum URIs per PUT /me/library call

async function saveToSpotifyLibrary(uris, accessToken) {
  const query = uris.map(encodeURIComponent).join(',');
  const res = await spotifyPut('/v1/me/library?uris=' + query, {}, accessToken);
  if (res.status >= 300) {
    throw new Error('Spotify returned HTTP ' + res.status + ' when saving tracks');
  }
}

async function main() {
  const { dryRun, rebuild, limit } = parseSyncArgs();
  const lastfm = loadLastfmAuth(); // reading loves needs no write session

  console.log('🔁 Last.fm Loves → Spotify Likes — Starting run at', new Date().toLocaleString(), dryRun ? '(dry run)' : '', '\n');
  console.log('─'.repeat(50));

  const liked = loadTrackCache(TRACK_LIKED_FILE);
  if (Object.keys(liked).length === 0) {
    console.error('❌ No liked tracks found. Run: node likes/index.js');
    process.exit(1);
  }

  const loved = await refreshLovedCache(lastfm, { rebuild });
  const accessToken = await getSpotifyAccessToken();

  // What counts as "already liked": the liked cache's own keys, plus the keys
  // spotify-to-lastfm.js would have produced from each liked track (cleaned
  // title, first artist), so tracks that came from Spotify in the first place
  // aren't searched for again. likedUris catches anything that slips past both.
  const likedKeys = new Set(Object.keys(liked));
  const likedUris = new Set();
  const likedByUri = new Map();
  for (const v of Object.values(liked)) {
    likedUris.add(v.uri);
    likedByUri.set(v.uri, v);
    if (v.name && v.artists?.length) {
      likedKeys.add(trackCacheKey({ name: cleanTitleForLastfm(v.name), artist: v.artists[0] }));
    }
  }

  const notOnSpotify = loadTrackCache(TRACK_MISSING_FILE);
  const matches = loadTrackCache(TRACK_MATCHES_FILE);

  // Skipped: tracks already matching a like, tracks you've listed as not on
  // Spotify, and tracks matched to a still-liked Spotify track on an earlier run.
  const candidates = Object.entries(loved)
  .filter(([key]) => !likedKeys.has(key) && !notOnSpotify[key] && !(matches[key] && likedUris.has(matches[key])))
  .map(([key, v]) => ({ ...v, key }))    .sort((a, b) => (b.loved_at || 0) - (a.loved_at || 0));

  console.log(`\n   Loved tracks not matching a Spotify like: ${candidates.length}`);
  const toExamine = candidates.slice(0, limit);
  if (toExamine.length < candidates.length) {
    console.log(`   (--limit ${limit}: only looking at the first ${toExamine.length} this run)`);
  }

  // Find each one on Spotify (cached and override-aware, like the other tools).
  // The blocklist is for keeping tracks out of playlists, not out of your
  // library, so it is deliberately not applied here.
  const trackCache = loadTrackCache(TRACK_CACHE_FILE);
  const trackOverrides = loadTrackCache(TRACK_OVERRIDES_FILE);
  const toSave = [];
  const unresolved = [];
  let alreadyLikedByUri = 0;

  console.log(`   Looking up ${toExamine.length} track(s) on Spotify...`);
  try {
    for (const c of toExamine) {
      const { resolved } = await resolveTrackWithCache(
        { name: c.name, artist: c.artist }, accessToken, trackCache, trackOverrides, {}
      );
      if (!resolved) {
        unresolved.push(c);
        continue;
      }
      if (likedUris.has(resolved.uri)) {
        alreadyLikedByUri++;
        matches[c.key] = resolved.uri; // remember, so this track isn't looked up again
        const s = likedByUri.get(resolved.uri);
        console.log(`   ✓ Already liked: ${c.artist} — ${c.name}` +
          (s && s.name ? `  (Spotify has it as "${s.name}" by ${(s.artists || []).join(', ')})` : ''));
        continue;
      }
      likedUris.add(resolved.uri); // also de-duplicates within this run
      toSave.push({ uri: resolved.uri, name: c.name, artist: c.artist });
    }
  } finally {
    saveTrackCache(trackCache, TRACK_CACHE_FILE);
    saveTrackCache(matches, TRACK_MATCHES_FILE);
  }

  console.log(`\n   Already liked on Spotify (matched by track):   ${alreadyLikedByUri}`);
  console.log(`   Not found on Spotify (see warnings above):     ${unresolved.length}`);
  console.log(`   Found, to be liked now:                        ${toSave.length}`);

  if (unresolved.length > 0) {
    console.log('\n   Not on Spotify? To stop looking for these, add lines to .spotify-track-missing.json:');
    unresolved.forEach(c => console.log(`     "${c.key}": true,`));
  }

  if (dryRun) {
    console.log(`\n🧪 DRY RUN — would have liked ${toSave.length} track(s):`);
    toSave.forEach((t, i) => console.log(`   ${i + 1}. ${t.artist} — ${t.name}`));
    console.log('\n   (dry run — no changes made to Spotify)\n');
    return;
  }

  let done = 0;
  try {
    for (let i = 0; i < toSave.length; i += SAVE_BATCH_SIZE) {
      const chunk = toSave.slice(i, i + SAVE_BATCH_SIZE);
      await saveToSpotifyLibrary(chunk.map(t => t.uri), accessToken);
      done += chunk.length;
      console.log(`   💚 ${done}/${toSave.length} liked...`);
      await sleep(250);
    }
  } catch (err) {
    console.error('\n❌ ' + err.message);
    if (err.message.includes('403')) {
      console.error('   Spotify refused the save. Run: node setup.js to grant the user-library-modify scope.');
    }
    console.error(`   ${done} of ${toSave.length} were saved before the error; rerun to finish.`);
    process.exit(1);
  }

  console.log(`\n✅ Liked ${done} track(s) on Spotify.`);
  if (done > 0) console.log('   Run: node likes/index.js   to refresh your liked-tracks cache.');
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
