#!/usr/bin/env node

// sync/all.js
// Runs the whole like sync, in the order that makes Spotify, Plex and Last.fm
// converge: refresh the Spotify liked cache, push Spotify and Plex likes into
// Last.fm, then pull Last.fm loves back out to Spotify and Plex.
//
// Usage:  node sync/all.js [--dry-run]
//   --dry-run   passed to every sync step (the liked-cache refresh still runs,
//               since it only reads from Spotify)
//
// Stops at the first step that fails.

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const dryRun = process.argv.includes('--dry-run');

const unknown = process.argv.slice(2).filter(a => a !== '--dry-run');
if (unknown.length > 0) {
  console.error('❌ Unknown option(s): ' + unknown.join(', ') + '\n   Only valid flag is: --dry-run');
  process.exit(1);
}

const STEPS = [
  { script: 'likes/index.js',            label: 'Refresh Spotify liked-tracks cache', takesDryRun: false },
  { script: 'sync/spotify-to-lastfm.js', label: 'Spotify likes → Last.fm loves',      takesDryRun: true },
  { script: 'sync/plex-to-lastfm.js',    label: 'Plex ratings → Last.fm loves',       takesDryRun: true },
  { script: 'sync/lastfm-to-spotify.js', label: 'Last.fm loves → Spotify likes',      takesDryRun: true },
  { script: 'sync/lastfm-to-plex.js',    label: 'Last.fm loves → Plex ratings',       takesDryRun: true },
];

STEPS.forEach((step, i) => {
  console.log(`\n${'═'.repeat(60)}\n▶ Step ${i + 1}/${STEPS.length}: ${step.label}\n${'═'.repeat(60)}`);
  const args = [path.join(ROOT_DIR, step.script)];
  if (dryRun && step.takesDryRun) args.push('--dry-run');

  const result = spawnSync(process.execPath, args, { cwd: ROOT_DIR, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`\n❌ Step ${i + 1} (${step.label}) failed. Stopping here.`);
    process.exit(result.status || 1);
  }
});

console.log('\n✅ All sync steps finished.');
