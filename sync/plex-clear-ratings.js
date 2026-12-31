const { loadPlexAuth, findMusicSection, fetchPlexTracks, ratePlexTrack } = require('../lib/plex');

async function main() {

  const plex = loadPlexAuth();
  const tracks = await fetchPlexTracks(plex, await findMusicSection(plex));
  const hits = tracks.filter(t => t.rating === 10);

  hits.forEach(t => console.log(`${t.albumArtist} — ${t.title} (${t.album})`));
  console.log(`${hits.length} rating(s) in that window`);
  if (!process.argv.includes('--apply')) return;
  for (const t of hits) await ratePlexTrack(plex, t.ratingKey, -1); // -1 removes the rating
}

main().catch(err => { console.error(err.message); process.exit(1); });