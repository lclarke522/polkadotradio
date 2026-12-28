// lib/syncUtil.js
// Small helpers shared by the sync/ scripts added after spotify-to-lastfm.js.

const { sleep } = require('./http');
const { trackCacheKey } = require('./spotify');
const { loveTrack, saveLovedCache } = require('./lastfm');

// Every sync script accepts the same three flags:
//   --dry-run   show what would change; change nothing
//   --rebuild   re-fetch the whole Last.fm loved list instead of topping it up
//   --limit N   handle at most N items this run
// Unknown flags and a bad --limit exit with a message (same style as loves).
function parseSyncArgs() {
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

  return {
    dryRun: args.includes('--dry-run'),
    rebuild: args.includes('--rebuild'),
    limit,
  };
}

// Prints a numbered dry-run list. Each item needs name and artist.
function printDryRun(items, verb, target) {
  console.log(`\n🧪 DRY RUN — would have ${verb} ${items.length} track(s):`);
  items.forEach((t, i) => console.log(`   ${i + 1}. ${t.artist} — ${t.name}`));
  console.log(`\n   (dry run — no changes made to ${target})\n`);
}

// Loves each { name, artist } on Last.fm, recording every success in the
// loved cache as it goes. The cache is saved every few tracks and again at
// the end (even after a crash), so an interrupted run loses almost nothing.
// Returns { done, failed }.
async function loveBatch(auth, batch, loved, { delayMs = 300, saveEvery = 25 } = {}) {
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
        if (done % saveEvery === 0) {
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
      await sleep(delayMs);
    }
  } finally {
    saveLovedCache(loved);
  }

  return { done, failed };
}

module.exports = { parseSyncArgs, printDryRun, loveBatch };
