// Uploads tabhand-extension-<version>.zip to the Chrome Web Store and submits it for review.
// Needs CWS_CLIENT_ID, CWS_CLIENT_SECRET and CWS_REFRESH_TOKEN in the environment (plus optional
// CWS_EXTENSION_ID, defaulting to Tabhand's store listing).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const zipPath = path.join(root, `tabhand-extension-${version}.zip`);

const extensionId = process.env.CWS_EXTENSION_ID || 'gcpbhianocgipfljeephofdmbpahkmei';
const clientId = process.env.CWS_CLIENT_ID;
const clientSecret = process.env.CWS_CLIENT_SECRET;
const refreshToken = process.env.CWS_REFRESH_TOKEN;

if (!clientId || !clientSecret || !refreshToken) {
  console.error('Missing CWS_CLIENT_ID, CWS_CLIENT_SECRET, or CWS_REFRESH_TOKEN.');
  process.exit(1);
}
if (!fs.existsSync(zipPath)) {
  console.error(`Missing ${path.relative(root, zipPath)}. Run npm run store-zip first.`);
  process.exit(1);
}

const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }),
});
const tokenData = await tokenRes.json();
if (!tokenRes.ok || !tokenData.access_token) {
  console.error('Failed to refresh Chrome Web Store access token:', JSON.stringify(tokenData));
  process.exit(1);
}

const headers = {
  authorization: `Bearer ${tokenData.access_token}`,
  'x-goog-api-version': '2',
};

const zipBytes = fs.readFileSync(zipPath);
const uploadRes = await fetch(
  `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${extensionId}`,
  { method: 'PUT', headers, body: zipBytes },
);
const uploadData = await uploadRes.json();
if (!uploadRes.ok || uploadData.uploadState === 'FAILURE') {
  console.error('Chrome Web Store upload failed:', JSON.stringify(uploadData));
  process.exit(1);
}
console.log(`Uploaded ${path.relative(root, zipPath)} (${uploadData.uploadState})`);

const publishRes = await fetch(
  `https://www.googleapis.com/chromewebstore/v1.1/items/${extensionId}/publish`,
  { method: 'POST', headers: { ...headers, 'content-length': '0' } },
);
const publishData = await publishRes.json();
if (!publishRes.ok || !(publishData.status || []).includes('OK')) {
  console.error('Chrome Web Store publish failed:', JSON.stringify(publishData));
  process.exit(1);
}
console.log(`Submitted ${extensionId} v${version} to Chrome Web Store:`, publishData.status.join(', '));
