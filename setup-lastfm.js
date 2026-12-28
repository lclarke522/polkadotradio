#!/usr/bin/env node

// polkadotradio/setup-lastfm.js
// Authorizes this app to write to your Last.fm account (needed to "love"
// tracks) and saves the session key to .lastfm-session.json. Run it ONCE; the
// Last.fm session key does not expire. Works fine on a headless machine such
// as a Raspberry Pi: you open the approval link in any browser, on any device.
//
// Before running: put your API shared secret in credentials.yaml as
// lastfm.shared_secret (it is listed next to your API key at
// https://www.last.fm/api/accounts).
//
// Usage:  node setup-lastfm.js

const fs = require('fs');
const readline = require('readline');
const { loadLastfmAuth, lastfmCall, SESSION_FILE } = require('./lib/lastfm');

function waitForEnter(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(prompt, () => { rl.close(); resolve(); }));
}

async function main() {
  const auth = loadLastfmAuth({ needSecret: true });

  const tokenData = await lastfmCall('auth.getToken', {}, auth, { signed: true });
  const token = tokenData.token;

  console.log('\n1. Open this link in a browser and click "Yes, allow access":\n');
  console.log('   https://www.last.fm/api/auth/?api_key=' + auth.apiKey + '&token=' + token + '\n');
  await waitForEnter('2. When you have approved it, press Enter here... ');

  let sessionData;
  try {
    sessionData = await lastfmCall('auth.getSession', { token }, auth, { signed: true });
  } catch (err) {
    console.error('\n❌ ' + err.message);
    console.error('   (Tokens are single-use and expire after an hour. Run this script again.)');
    process.exit(1);
  }

  const session = sessionData.session;
  if (session.name.toLowerCase() !== auth.username.toLowerCase()) {
    console.log(`⚠️  Authorized as "${session.name}", but credentials.yaml says "${auth.username}".`);
  }

  fs.writeFileSync(
    SESSION_FILE,
    JSON.stringify({ session_key: session.key, username: session.name, created: new Date().toISOString() }, null, 2),
    { mode: 0o600 }
  );
  console.log(`\n✅ Authorized as ${session.name}. Session saved to ${SESSION_FILE}`);
}

main().catch(err => {
  console.error('\n❌ Error:', err.message);
  process.exit(1);
});
