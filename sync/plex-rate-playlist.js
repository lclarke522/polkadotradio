const { loadPlexAuth, fetchPlaylistTracks, ratePlexTrack } = require('../lib/plex');

const USAGE = 'Usage: node sync/plex-rate-playlist.js --playlist "Name" --stars 5 [--dry-run]';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { dryRun: false };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') opts.dryRun = true;
    else if (args[i] === '--playlist') opts.playlist = args[++i];
    else if (args[i] === '--stars') opts.stars = Number(args[++i]);
    else throw new Error(`Unknown option: ${args[i]}\n${USAGE}`);
  }

  // Half-star steps from 0.5 to 5
  const validStars = opts.stars >= 0.5 && opts.stars <= 5 && Number.isInteger(opts.stars * 2);
  if (!opts.playlist || !validStars) throw new Error(USAGE);
  return opts;
}

async function main() {
  const { playlist, stars, dryRun } = parseArgs();
  const plex = loadPlexAuth();
  const rating = stars * 2;

  const tracks = await fetchPlaylistTracks(plex, playlist);
  const changes = tracks.filter(t => t.rating !== rating);

  for (const t of changes) {
    console.log(`${t.artist} — ${t.title} (${t.rating / 2}★ → ${stars}★)`);
    if (!dryRun) await ratePlexTrack(plex, t.ratingKey, rating);
  }

  console.log(`${dryRun ? 'Would change' : 'Changed'} ${changes.length} of ${tracks.length} track(s)`);
}

main().catch(err => { console.error(err.message); process.exit(1); });