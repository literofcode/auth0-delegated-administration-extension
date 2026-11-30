// The page shell for the CCP screens.
//
// Every browser route (/, /login, /users/<id>, ...) gets the same page; the
// client script reads the path and renders the right screen. The script and
// stylesheet are compiled into the server bundle (server/ccp/assets.js, built
// from client-ccp/ by tools/build-ccp.js), so the extension needs no CDN.
import { urlHelpers } from '../../vendor/auth0-extension-express-tools';
import config from '../lib/config';
import assets from '../ccp/assets';

// JSON for an inline <script>: escape '<' so a value can't close the tag.
const inlineJson = obj => JSON.stringify(obj).replace(/</g, '\\u003c');

export default () => (req, res) => {
  const basePath = urlHelpers.getBasePath(req);
  const settings = {
    AUTH0_DOMAIN: config('AUTH0_CUSTOM_DOMAIN') || config('AUTH0_DOMAIN'),
    CLIENT_ID: config('EXTENSION_CLIENT_ID'),
    BASE_URL: urlHelpers.getBaseUrl(req),
    BASE_PATH: basePath,
    TITLE: config('TITLE') || 'Customer Care Portal'
  };
  const title = String(settings.TITLE).replace(/[<>&"]/g, '');

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="${basePath}app/ccp.${assets.version}.css">
</head>
<body>
<div id="ccp-root" class="ccp">Loading…</div>
<script>window.CCP_CONFIG = ${inlineJson(settings)};</script>
<script src="${basePath}app/ccp.${assets.version}.js"></script>
</body>
</html>`);
};

// Serves the compiled client files. The version in the file name changes with
// every build, so these can be cached hard.
export const assetRoute = () => (req, res, next) => {
  const m = /^\/ccp\.([a-f0-9]+)\.(js|css)$/.exec(req.path);
  if (!m || m[1] !== assets.version) return next();
  res.setHeader('Content-Type', m[2] === 'js' ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.send(m[2] === 'js' ? assets.js : assets.css);
};
