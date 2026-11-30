// Management API access for the CCP routes.
//
// Calls go to the tenant's Management API with the extension's own
// machine-to-machine client, the one the install creates and grants the
// scopes listed in webtask.json. The token is cached by the vendored helper,
// so a client-credentials exchange happens once per token lifetime, not per
// request.
import { managementApi } from '../../vendor/auth0-extension-tools';
import config from '../lib/config';

export class MapiError extends Error {
  constructor(status, body, method, path) {
    super(`${method} ${path} -> ${status}`);
    this.status = status;
    this.body = body;
  }
}

const token = () => managementApi.getAccessTokenCached(
  config('AUTH0_DOMAIN'),
  config('AUTH0_CLIENT_ID'),
  config('AUTH0_CLIENT_SECRET')
);

// mapi('GET', '/users/abc', { query: { fields: 'email' } })
// mapi('PATCH', '/users/abc', { body: { given_name: 'Ada' } })
export default async function mapi(method, path, { query, body } = {}) {
  // Built as a string first: webpack's parser rejects `new URL(<template>)`.
  const href = 'https://' + config('AUTH0_DOMAIN') + '/api/v2' + path;
  const url = new URL(href);
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  });

  // Awaited outside the template string: the build's async transform can't
  // handle `await` inside one.
  const accessToken = await token();
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = text; }

  if (!res.ok) throw new MapiError(res.status, parsed, method, url.pathname);
  return parsed;
}

// Encode a user id for a path segment. Ids contain '|'.
export const uid = id => encodeURIComponent(id);
