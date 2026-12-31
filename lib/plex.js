// lib/plex.js
// Shared Plex helpers for the like-sync scripts: credentials, the music
// library's track list, and writing ratings.
//
// Plex "likes" are star ratings. Plex stores them on a 0-10 scale (10 = five
// stars, 9 = four and a half). A track counts as liked when its rating is at
// or above plex.like_threshold in credentials.yaml (default 10).

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { request, safeParseJSON, sleep } = require('./http');
const { trackCacheKey } = require('./spotify');
const { cleanTitleForLastfm } = require('./lastfm');

const ROOT_DIR = path.resolve(__dirname, '..');
const CREDENTIALS_FILE = path.join(ROOT_DIR, 'credentials.yaml');
const PAGE_SIZE = 500;
const ALIASES_FILE = path.join(ROOT_DIR, '.plex-track-aliases.json');

// ─── Credentials ──────────────────────────────────────────────────────────────

// Returns { protocol, hostname, port, token, library, likeThreshold }
function loadPlexAuth() {
  if (!fs.existsSync(CREDENTIALS_FILE)) {
    console.error('❌ credentials.yaml not found! Run: cp credentials.example.yaml credentials.yaml');
    process.exit(1);
  }
  const credentials = yaml.load(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
  const px = credentials.plex || {};

  if (!px.url || !px.token) {
    console.error('❌ credentials.yaml needs plex.url and plex.token');
    process.exit(1);
  }

  let url;
  try {
    url = new URL(px.url);
  } catch (e) {
    console.error('❌ plex.url is not a valid URL (expected something like http://localhost:32400)');
    process.exit(1);
  }

  const likeThreshold = px.like_threshold === undefined ? 10 : Number(px.like_threshold);
  if (!(likeThreshold > 0 && likeThreshold <= 10)) {
    console.error('❌ plex.like_threshold must be a number from 1 to 10 (10 = five stars)');
    process.exit(1);
  }

  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    token: px.token,
    library: px.library || null,
    likeThreshold,
  };
}

// ─── Requests ─────────────────────────────────────────────────────────────────

async function plexCall(auth, method, apiPath, maxRetries = 3) {
  const shortPath = apiPath.split('?')[0];
  let lastError = 'Plex request failed after multiple retries.';

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await request({
      protocol: auth.protocol,
      hostname: auth.hostname,
      port: auth.port,
      path: apiPath,
      method,
      headers: {
        'X-Plex-Token': auth.token,
        'X-Plex-Client-Identifier': 'polkadotradio',
        'X-Plex-Product': 'Polka Dot Radio',
        'Accept': 'application/json',
      },
    });

    if (res.status === 401) {
      throw new Error('Plex rejected the token (HTTP 401). Check plex.token in credentials.yaml.');
    }
    if (res.status >= 500) {
      console.log(`⏳ Plex temporary error ${res.status}. Retrying ${attempt}/${maxRetries}...`);
      await sleep(attempt * 2000);
      lastError = 'Plex ' + res.status + ' error persisted after multiple retries.';
      continue;
    }
    if (res.status >= 400) {
      throw new Error('Plex HTTP ' + res.status + ' for ' + method + ' ' + shortPath);
    }

    // Writes such as /:/rate answer with an empty body
    return res.raw ? safeParseJSON(res, 'Plex ' + method + ' ' + shortPath) : {};
  }

  throw new Error(lastError);
}

// ─── Reading ──────────────────────────────────────────────────────────────────

// Finds the music library ("artist"-type section): the one named by
// plex.library, or the only one if there's just one.
async function findMusicSection(auth) {
  const data = await plexCall(auth, 'GET', '/library/sections');
  const music = (data.MediaContainer?.Directory || []).filter(s => s.type === 'artist');

  if (music.length === 0) {
    throw new Error('No music library found on this Plex server.');
  }
  if (auth.library) {
    const match = music.find(s => s.title.toLowerCase() === auth.library.toLowerCase());
    if (!match) {
      throw new Error(`No music library named "${auth.library}". Found: ${music.map(s => s.title).join(', ')}`);
    }
    return match;
  }
  if (music.length > 1) {
    throw new Error(`Several music libraries found (${music.map(s => s.title).join(', ')}). Set plex.library in credentials.yaml.`);
  }
  return music[0];
}

// Fetches every track in the section, a page at a time.
// Returns [{ ratingKey, title, album, albumArtist, trackArtist, duration, rating }]
//   albumArtist = Plex's grandparentTitle ("Various Artists" on compilations)
//   trackArtist = Plex's originalTitle, only set when it differs from the album artist
//   rating      = 0 when the track is unrated, otherwise 1-10
async function fetchPlexTracks(auth, section) {
  const tracks = [];
  let start = 0;
  let total = Infinity;

  while (start < total) {
    const data = await plexCall(
      auth,
      'GET',
      `/library/sections/${section.key}/all?type=10&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`
    );
    const mc = data.MediaContainer || {};
    const items = mc.Metadata || [];

    for (const t of items) {
      tracks.push({
        ratingKey: String(t.ratingKey),
        title: t.title,
        album: t.parentTitle || '',
        albumArtist: t.grandparentTitle || '',
        trackArtist: t.originalTitle || null,
        duration: t.duration || 0,
        rating: Number(t.userRating) || 0,
        albumKey: String(t.parentRatingKey),
        year: t.parentYear || 9999, 
      });
    }

    if (items.length === 0) break;
    start += items.length;
    if (mc.totalSize !== undefined) total = mc.totalSize;
    else if (items.length < PAGE_SIZE) break; // no total reported: a short page is the last one
  }

  return tracks;
}

// Lower is better
async function releaseRank(auth, track) {
  const data = await plexCall(auth, 'GET', `/library/metadata/${track.albumKey}`);
  const album = data.MediaContainer?.Metadata?.[0] || {};
  const has = (list, name) => (list || []).some(x => x.tag.toLowerCase() === name);

  if (has(album.Subformat, 'live')) return 4;
  if (/^various artists$/i.test(track.albumArtist)) return 3;
  if (has(album.Subformat, 'compilation')) return 2;
  if (has(album.Format, 'single') || has(album.Format, 'ep')) return 1;
  return 0; // studio album
}

// ─── Matching helpers ─────────────────────────────────────────────────────────

// The artist to credit when loving this track on Last.fm: the track artist
// when Plex has one (compilations), otherwise the album artist.
function plexLoveArtist(track) {
  return track.trackArtist || track.albumArtist;
}

// Optional .plex-track-aliases.json: a list of { from: {artist, name}, to: {artist, name} }
// meaning "when Plex has the 'from' track, treat it as the 'to' track".
function loadPlexAliases() {
  if (!fs.existsSync(ALIASES_FILE)) return {};
  const aliases = {};
  for (const { from, to } of JSON.parse(fs.readFileSync(ALIASES_FILE, 'utf8'))) {
    aliases[trackCacheKey(from)] = to;
  }
  return aliases;
}

// The track as it should be known on Last.fm: the same cleaned title
// spotify-to-lastfm sends, the track artist, then any alias applied.
function plexCanonicalTrack(track, aliases = {}) {
  const canonical = { name: cleanTitleForLastfm(track.title), artist: plexLoveArtist(track) };
  return aliases[trackCacheKey(canonical)] || canonical;
}

// Every key this track could be known by; the first is the canonical one.
function plexTrackKeys(track, aliases = {}) {
  const canonical = plexCanonicalTrack(track, aliases);
  const titles = [canonical.name, track.title];
  const artists = [canonical.artist, plexLoveArtist(track)];
  if (track.trackArtist && track.albumArtist) artists.push(track.albumArtist);

  const keys = [];
  for (const name of titles) {
    for (const artist of artists) keys.push(trackCacheKey({ name, artist }));
  }
  return [...new Set(keys)];
}

// Returns the tracks of the audio playlist with this name (case-insensitive).
async function fetchPlaylistTracks(auth, name) {
  const data = await plexCall(auth, 'GET', '/playlists?playlistType=audio');
  const lists = data.MediaContainer?.Metadata || [];
  const list = lists.find(p => p.title.toLowerCase() === name.toLowerCase());
  if (!list) {
    throw new Error(`No playlist named "${name}". Found: ${lists.map(p => p.title).join(', ')}`);
  }

  const items = await plexCall(auth, 'GET', `/playlists/${list.ratingKey}/items`);
  return (items.MediaContainer?.Metadata || []).map(t => ({
    ratingKey: String(t.ratingKey),
    title: t.title,
    artist: t.originalTitle || t.grandparentTitle || '',
    rating: Number(t.userRating) || 0,
  }));
}

// ─── Writing ──────────────────────────────────────────────────────────────────

// Sets a rating (10 = five stars) on one track.
async function ratePlexTrack(auth, ratingKey, rating) {
  await plexCall(
    auth,
    'PUT',
    `/:/rate?key=${encodeURIComponent(ratingKey)}&identifier=com.plexapp.plugins.library&rating=${rating}`
  );
}

module.exports = {
  loadPlexAuth,
  findMusicSection,
  fetchPlexTracks,
  plexLoveArtist,
  plexTrackKeys,
  ratePlexTrack,
  releaseRank,
  loadPlexAliases,
  plexCanonicalTrack,
  fetchPlaylistTracks,
};
