# Customer Care Portal fork of the Delegated Administration Extension

A proof of concept. It rebuilds the Customer Care Portal from the Universal
Portals proof of concept as a custom Auth0 extension, so it's hosted by Auth0
without the limits of Universal Portals forms and flows.

## What's different from the stock extension

- The stock screens and API are removed. They list and change any user, with
  no scoping by application. What's left is the install and uninstall hooks,
  `/meta`, and the webtask plumbing.
- `client-ccp/` holds the CCP screens: plain JavaScript and CSS, with no build
  step and no CDN. `tools/build-ccp.js` packs them into
  `server/ccp/assets.js`, and the extension serves them itself.
- `server/ccp/` holds the CCP API, mounted at `/api/ccp`:
  - `scope.js` is the one scope check. A CCP user is an account in the agent
    connection with `app_metadata.appAccess`. They may act on a customer in
    the customer connection who shares at least one application with them.
  - `routes.js` has one endpoint per Universal Portals flow.
  - `mapi.js` calls the Management API with the extension's own client.
- `webtask.json` sets `"runtime": "node22"`. Without it a custom extension
  installs but crashes on every request.

## Build

```bash
npm install --ignore-scripts
node tools/build-ccp.js
node ./vendor/auth0-extensions-cli/bin/a0-ext build:server ./webtask.js ./dist
cp dist/auth0-delegated-admin.extension.*.js build/bundle.js
```

Commit `build/bundle.js`. Create Extension installs from that file on the
default branch.

The stock UI build (`npm run build`) doesn't work outside Auth0. It needs the
private `@a0/auth0-extension-ui` package. The CCP screens don't use it.

## Install

1. Create a single page application for CCP users to sign in with:
   - callback `<extension URL>/login`
   - allowed logout URL `<extension URL>`
   - web origin `<extension origin>`
   Enable only the agent connection on it.
2. Go to Extensions, then Create Extension, and enter this repository's URL.
3. Set the extension client ID to that application's client ID, and set the
   agent and customer connection names.

## Test

`node tests/ccp/scope.live.js <.env> <agent email>` checks the scope rules
read-only against a tenant. The `.env` needs an M2M client with `read:users`.
