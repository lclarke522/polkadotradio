#!/usr/bin/env node

// sync/spotify-to-lastfm.js
// Polka Dot Radio Spotify Likes → Last.fm Loves by Lisa R. Clarke
// Loves on Last.fm every track you have liked on Spotify that isn't already
// loved there. Additive only: it never unloves anything.
//
// Reads .spotify-track-liked.json (built by likes/index.js, so run that first)
// and .lastfm-track-loved.json (kept up to date by this script).
//
// Usage:  node sync/spotify-to-lastfm.js [--dry-run] [--rebuild] [--limit N]
//   --dry-run   list what would be loved; change nothing
//   --rebuild   re-fetch every loved track from Last.fm instead of topping up
//   --limit N   love at most N tracks this run (good for a first small test)

const path = require('path');
const { sleep } = require('../lib/http');
const { loadTrackCache, trackCacheKey } = require('../lib/spotify');
const {
  loadLastfmAuth,
  refreshLovedCache,
  saveLovedCache,
  loveTrack,
  cleanTitleForLastfm,
} = require('../lib/lastfm');

const ROOT_DIR = path.resolve(__dirname, '..');
const TRACK_LIKED_FILE = path.join(ROOT_DIR, '.spotify-track-liked.json');

const DRY_RUN = process.argv.includes('--dry-run');
const REBUILD = process.argv.includes('--rebuild');

const WRITE_DELAY_MS = 300;   // keeps us well under Last.fm's request-rate guidance
const SAVE_EVERY = 25;        // persist the loved cache this often, so a crash loses little

function parseArgs() {
  const args = process.argv.slice(2);
  const validFlags = new Set(['--dry-run', '--rebuild', '--limit']);
  const errors = [];

  const unknown = args.filter(a => a.startsWith('--') && !validFlags.has(a));
  if (unknown.length > 0) {
    errors.push(`Unknown option(s): ${unknown.join(', ')}`);
    errors.push('Valid flags are: --dry-run, --rebuild, --limit N');
  }

  let limit = Infinity;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1) {
    limit = Number(args[limitIdx + 1]);
    if (!Number.isInteger(limit) || limit < 1) {
      errors.push('--limit requires a positive whole number');
    }
  }

  if (errors.length > 0) {
    console.error('❌ Config validation failed:');
    errors.forEach(e => console.error('   - ' + e));
    process.exit(1);
  }
  return { limit };
}

// The liked cache has several keys (one per credited artist) pointing at the
// same track, so group the keys back together by URI before comparing.
function groupLikedTracks(liked) {
  const byUri = new Map();
  for (const [key, value] of Object.entries(liked)) {
    if (!byUri.has(value.uri)) byUri.set(value.uri, { value, keys: [] });
    byUri.get(value.uri).keys.push(key);
  }
  return [...byUri.values()];
}

async function main() {
  const { limit } = parseArgs();
  const auth = loadLastfmAuth({ needSession: !DRY_RUN });

  console.log('🔁 Spotify Likes → Last.fm Loves — Starting run at', new Date().toLocaleString(), DRY_RUN ? '(dry run)' : '', '\n');
  console.log('─'.repeat(50));

  const liked = loadTrackCache(TRACK_LIKED_FILE);
  if (Object.keys(liked).length === 0) {
    console.error('❌ No liked tracks found. Run: node likes/index.js');
    process.exit(1);
  }

  const loved = await refreshLovedCache(auth, { rebuild: REBUILD });

  // Work out what's missing
  const missing = [];
  let alreadyLoved = 0;
  let needsRebuild = 0;
  for (const { value, keys } of groupLikedTracks(liked)) {
    if (!value.name || !value.artists || value.artists.length === 0) {
      needsRebuild++; // entry predates name/artists being stored in the liked cache
      continue;
    }
    const track = {
      name: cleanTitleForLastfm(value.name),
      artist: value.artists[0], // Last.fm credits a single primary artist
    };
    if (loved[trackCacheKey(track)] || keys.some(k => loved[k])) {
      alreadyLoved++;
      continue;
    }
    missing.push(track);
  }

  console.log(`\n   Liked tracks already loved on Last.fm: ${alreadyLoved}`);
  console.log(`   Liked tracks to love now:              ${missing.length}`);
  if (needsRebuild > 0) {
    console.log(`   ⚠️  Skipped ${needsRebuild} liked track(s) saved before names were stored.`);
    console.log('      Run: node likes/index.js --rebuild   then run this script again.');
  }

  const batch = missing.slice(0, limit);
  if (batch.length < missing.length) {
    console.log(`   (--limit ${limit}: only handling the first ${batch.length} this run)`);
  }

  if (DRY_RUN) {
    console.log(`\n🧪 DRY RUN — would have loved ${batch.length} track(s):`);
    batch.forEach((t, i) => console.log(`   ${i + 1}. ${t.artist} — ${t.name}`));
    console.log('\n   (dry run — no changes made to Last.fm)\n');
    return;
  }

  // Real run
  let done = 0;
  let failed = 0;
  try {
    for (const track of batch) {
      try {
        await loveTrack(auth, track);
        loved[trackCacheKey(track)] = {
          name: track.name,
          artist: track.artist,
          loved_at: Math.floor(Date.now() / 1000),
        };
        done++;
        if (done % SAVE_EVERY === 0) {
          saveLovedCache(loved);
          console.log(`   ❤️  ${done}/${batch.length} loved...`);
        }
      } catch (err) {
        if (err.lastfmCode === 9) {
          console.error('\n❌ Last.fm rejected the session key. Run: node setup-lastfm.js');
          break;
        }
        failed++;
        console.log(`   ⚠️  Could not love "${track.name}" by ${track.artist}: ${err.message}`);
      }
      await sleep(WRITE_DELAY_MS);
    }
  } finally {
    saveLovedCache(loved);
  }

  console.log(`\n✅ Loved ${done} track(s) on Last.fm${failed ? `, ${failed} failed` : ''}.`);
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
