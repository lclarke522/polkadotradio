// lib/lastfm.js
// Shared Last.fm helpers for the like-sync scripts: credentials/session loading,
// signed requests, the loved-tracks cache, and track.love.
//
// Reads (user.getLovedTracks) only need your API key. Writes (track.love) also
// need a session key (from setup-lastfm.js) and every write request must be
// signed with your API shared secret.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { request, safeParseJSON, sleep } = require('./http');
const { loadTrackCache, saveTrackCache, trackCacheKey } = require('./spotify');

const ROOT_DIR = path.resolve(__dirname, '..');
const CREDENTIALS_FILE = path.join(ROOT_DIR, 'credentials.yaml');
const SESSION_FILE = path.join(ROOT_DIR, '.lastfm-session.json');
const LOVED_FILE = path.join(ROOT_DIR, '.lastfm-track-loved.json');

// Last.fm error codes worth retrying (11 = service offline, 16 = temporary
// error, 29 = rate limit exceeded)
const RETRYABLE_ERRORS = new Set([11, 16, 29]);

// ─── Credentials & session ────────────────────────────────────────────────────

// Returns { apiKey, username, sharedSecret, sessionKey }.
// needSecret: the caller makes signed calls (auth.getToken / auth.getSession)
// needSession: the caller writes (track.love); implies needSecret
function loadLastfmAuth({ needSecret = false, needSession = false } = {}) {
  if (!fs.existsSync(CREDENTIALS_FILE)) {
    console.error('❌ credentials.yaml not found! Run: cp credentials.example.yaml credentials.yaml');
    process.exit(1);
  }
  const credentials = yaml.load(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
  const lf = credentials.lastfm || {};

  if (!lf.api_key || !lf.username) {
    console.error('❌ credentials.yaml needs lastfm.api_key and lastfm.username');
    process.exit(1);
  }

  const auth = {
    apiKey: lf.api_key,
    username: lf.username,
    sharedSecret: lf.shared_secret || null,
    sessionKey: null,
  };

  if ((needSecret || needSession) && !auth.sharedSecret) {
    console.error('❌ credentials.yaml needs lastfm.shared_secret (shown next to your API key at https://www.last.fm/api/accounts)');
    process.exit(1);
  }

  if (needSession) {
    if (!fs.existsSync(SESSION_FILE)) {
      console.error('❌ Not authorized to write to Last.fm! Run: node setup-lastfm.js');
      process.exit(1);
    }
    auth.sessionKey = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')).session_key;
  }

  return auth;
}

// ─── Request signing & calls ──────────────────────────────────────────────────

// Last.fm signature: sort the parameter names alphabetically, concatenate
// name+value for each (raw values, not URL-encoded), append the shared secret,
// and take the MD5. "format" and "callback" are never part of the signature.
function sign(params, secret) {
  const base = Object.keys(params)
    .filter(k => k !== 'format' && k !== 'callback')
    .sort()
    .map(k => k + params[k])
    .join('');
  return crypto.createHash('md5').update(base + secret, 'utf8').digest('hex');
}

// Calls a Last.fm API method and returns the parsed JSON.
//   write:  POST with session key and signature (track.love etc.)
//   signed: GET with signature but no session (auth.getToken, auth.getSession)
// Throws an Error with .lastfmCode set when Last.fm returns an error.
async function lastfmCall(method, params, auth, { write = false, signed = false, maxRetries = 3 } = {}) {
  const all = { method, ...params, api_key: auth.apiKey };
  if (write) all.sk = auth.sessionKey;
  if (write || signed) all.api_sig = sign(all, auth.sharedSecret);
  all.format = 'json'; // added after signing on purpose
  const qs = new URLSearchParams(all).toString();

  let lastError = 'Last.fm request failed after multiple retries.';
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = write
      ? await request({
          hostname: 'ws.audioscrobbler.com',
          path: '/2.0/',
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(qs),
          },
        }, qs)
      : await request({
          hostname: 'ws.audioscrobbler.com',
          path: '/2.0/?' + qs,
          method: 'GET',
        });

    if (res.status >= 500) {
      console.log(`⏳ Last.fm temporary error ${res.status}. Retrying ${attempt}/${maxRetries}...`);
      await sleep(attempt * 2000);
      lastError = 'Last.fm ' + res.status + ' error persisted after multiple retries.';
      continue;
    }

    const data = safeParseJSON(res, 'Last.fm ' + method);

    if (data.error) {
      if (RETRYABLE_ERRORS.has(data.error)) {
        console.log(`⏳ Last.fm error ${data.error} (${data.message}). Retrying ${attempt}/${maxRetries}...`);
        await sleep(attempt * 3000);
        lastError = 'Last.fm error ' + data.error + ' persisted after multiple retries: ' + data.message;
        continue;
      }
      const err = new Error('Last.fm error ' + data.error + ': ' + data.message);
      err.lastfmCode = data.error;
      throw err;
    }

    return data;
  }

  throw new Error(lastError);
}

// ─── Names ────────────────────────────────────────────────────────────────────

// Same cleanup loves/index.js applies to Last.fm artist names.
function cleanArtistName(name) {
  return String(name || '').replace(/\s*\(from .+?\)\s*$/i, '').trim();
}

// Spotify titles often carry a remaster tag ("Song - Remastered 2011",
// "Song (Remastered)") that your Last.fm scrobbles usually don't. Strip it
// before sending a title to Last.fm so we love the same track you scrobble.
// Trailing noise that Spotify adds to titles but your Last.fm scrobbles
// usually don't. Each pattern is anchored to the END of the title.
const TRAILING_NOISE = [
  /\s-\s.*remaster.*$/i,                                           // " - Remastered 2011"
  /\s*[([][^)\]]*remaster[^)\]]*[)\]]\s*$/i,                       // "(2009 Remaster)"
  /\s*[([]\s*(?:feat\.?|featuring|ft\.?)\s[^)\]]*[)\]]\s*$/i,      // "(feat. ...)", "[ft. ...]"
  /\s*[([]\s*from\s[^)\]]*[)\]]\s*$/i,                             // '(from the "Ghostbusters" ... Soundtrack)'
];

function cleanTitleForLastfm(title) {
  const original = String(title || '').trim();
  let out = original;
  let prev;
  do {
    prev = out;
    for (const re of TRAILING_NOISE) out = out.replace(re, '').trim();
  } while (out !== prev);
  return out || original;
}
// ─── Loved tracks cache ───────────────────────────────────────────────────────

// Fetches loved tracks (newest first). When knownCache is given, stops at the
// first track already in it (same incremental idea as likes/index.js).
// Returns { [trackCacheKey]: { name, artist, loved_at } }
async function fetchLovedTracks(auth, { knownCache = null, pageSize = 1000 } = {}) {
  const found = {};
  let page = 1;
  let totalPages = 1;
  let hitKnown = false;

  while (page <= totalPages && !hitKnown) {
    const data = await lastfmCall(
      'user.getLovedTracks',
      { user: auth.username, limit: pageSize, page },
      auth
    );

    const lt = data.lovedtracks || {};
    totalPages = parseInt(lt['@attr']?.totalPages || '0', 10);
    const items = Array.isArray(lt.track) ? lt.track : lt.track ? [lt.track] : [];

    for (const t of items) {
      const artist = cleanArtistName(t.artist?.name);
      const key = trackCacheKey({ name: t.name, artist });
      if (knownCache && knownCache[key]) {
        hitKnown = true;
        break;
      }
      found[key] = { name: t.name, artist, loved_at: parseInt(t.date?.uts || '0', 10) };
    }

    page += 1;
  }

  return found;
}

// Loads the loved cache, tops it up from Last.fm (or rebuilds it), saves it,
// and returns it.
async function refreshLovedCache(auth, { rebuild = false } = {}) {
  let cache = rebuild ? {} : loadTrackCache(LOVED_FILE);
  const known = Object.keys(cache).length > 0 ? cache : null;

  console.log(known ? '❤️  Checking Last.fm for newly loved tracks...' : '❤️  Fetching all your loved tracks from Last.fm...');
  const found = await fetchLovedTracks(auth, { knownCache: known });
  console.log(`   Found ${Object.keys(found).length} ${known ? 'new ' : ''}loved track(s)`);

  cache = { ...cache, ...found };
  saveTrackCache(cache, LOVED_FILE);
  return cache;
}

function saveLovedCache(cache) {
  saveTrackCache(cache, LOVED_FILE);
}

// ─── Writing ──────────────────────────────────────────────────────────────────

// Loves one track. Loving an already-loved track is harmless (Last.fm just
// ignores the duplicate), so a retry after a crash can't do damage.
async function loveTrack(auth, { name, artist }) {
  await lastfmCall('track.love', { track: name, artist }, auth, { write: true });
}

module.exports = {
  SESSION_FILE,
  LOVED_FILE,
  loadLastfmAuth,
  sign,
  lastfmCall,
  cleanArtistName,
  cleanTitleForLastfm,
  fetchLovedTracks,
  refreshLovedCache,
  saveLovedCache,
  loveTrack,
};
