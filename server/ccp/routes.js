// The CCP API, mounted at /api/ccp. One endpoint per Universal Portals flow.
//
// Every request:
//   1. must carry an ID token issued to this extension's login client
//      (verified against the tenant's JWKS);
//   2. is resolved to a CCP user by loadAgent(), read fresh from the
//      Management API;
//   3. reaches a customer only through loadCustomer(), the single scope check.
import { Router } from 'express';
import { middlewares } from '../../vendor/auth0-extension-express-tools';

import config from '../lib/config';
import logger from '../lib/logger';
import mapi, { uid, MapiError } from './mapi';
import { loadAgent, loadCustomer, scopeClause, phrase, ScopeError } from './scope';

// The fields the screens use. Raw records are never sent to the browser.
const view = u => {
  const am = u.app_metadata || {};
  return {
    user_id: u.user_id,
    name: u.name,
    given_name: u.given_name,
    family_name: u.family_name,
    email: u.email,
    email_verified: !!u.email_verified,
    blocked: !!u.blocked,
    last_login: u.last_login,
    logins_count: u.logins_count,
    created_at: u.created_at,
    app_metadata: {
      appAccess: am.appAccess,
      loyaltyCard: am.loyaltyCard,
      phone: am.phone,
      recharge: am.recharge,
      fleet: am.fleet,
      user_status: am.user_status,
      closure_reason: am.closure_reason,
      require_mfa: am.require_mfa
    }
  };
};

const LIST_FIELDS = 'user_id,email,name,given_name,family_name,app_metadata,blocked,email_verified,identities';

// One line per CCP action, for the extension's logs. Every write calls this.
export const audit = (req, action, customerId, detail) =>
  logger.log('info', `CCP_AUDIT ${JSON.stringify({ action, agent: req.agent.email, agent_id: req.agent.user_id, customer_id: customerId, detail })}`);

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);

// ---------- profile edits ----------

const RECHARGE = 'shell-recharge';
const FLEET = 'shell-fleet';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const appMeta = u => u.app_metadata || {};

// A trimmed string field from the form. Required fields can't be blank.
const field = (body, key, max, required) => {
  const raw = body && body[key];
  if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new ScopeError(400, `${key} must be text.`);
  const v = String(raw || '').trim();
  if (required && !v) throw new ScopeError(400, 'Fill in every required field.');
  if (v.length > max) throw new ScopeError(400, `${key} is too long.`);
  return v;
};

export const names = body => {
  const given = field(body, 'given_name', 150, true);
  const family = field(body, 'family_name', 150, true);
  return { given_name: given, family_name: family, name: `${given} ${family}` };
};

// The Recharge and Fleet forms apply only to customers of that application,
// and only for a CCP user who administers it.
export const requireApp = (agent, customer, app) => {
  const has = Array.isArray(appMeta(customer).appAccess) && appMeta(customer).appAccess.includes(app);
  if (!has || !agent.apps.includes(app)) throw new ScopeError(404, 'This customer has no profile for that application in your scope.');
};

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

// The top-level and app_metadata keys in `want` that differ from the record.
const differences = (record, want) => {
  const out = [];
  Object.keys(want).forEach((k) => {
    if (k === 'app_metadata') {
      Object.keys(want.app_metadata).forEach((m) => {
        if (!same(appMeta(record)[m], want.app_metadata[m])) out.push(`app_metadata.${m}`);
      });
    } else if (!same(record[k], want[k])) out.push(k);
  });
  return out;
};

// Send only what changed, then read the record back by id and check every
// change took. The screen says "Saved" only when this returns.
export const save = async (req, customer, action, want) => {
  const changed = differences(customer, want);
  if (!changed.length) return { user: view(customer), changed };

  const patch = {};
  changed.forEach((k) => {
    if (k.indexOf('app_metadata.') === 0) {
      patch.app_metadata = patch.app_metadata || {};
      patch.app_metadata[k.slice(13)] = want.app_metadata[k.slice(13)];
    } else patch[k] = want[k];
  });
  // A new email address resets email_verified unless it's sent with it.
  if (patch.email && want.email_verified !== undefined) patch.email_verified = want.email_verified;

  try {
    await mapi('PATCH', `/users/${uid(customer.user_id)}`, { body: patch });
  } catch (e) {
    if (e instanceof MapiError && e.status === 400) {
      const msg = (e.body && e.body.message) || '';
      if (/already exists/i.test(msg)) throw new ScopeError(409, 'That email address is already used by another account.');
      throw new ScopeError(400, `The change was refused: ${msg || 'invalid value'}`);
    }
    throw e;
  }

  const after = await mapi('GET', `/users/${uid(customer.user_id)}`);
  const notApplied = differences(after, patch);
  audit(req, action, customer.user_id, { changed, confirmed: notApplied.length === 0 });
  if (notApplied.length) {
    logger.log('error', `CCP save not confirmed for ${customer.user_id}: ${notApplied.join(', ')}`);
    throw new ScopeError(502, 'The change was sent but did not show on the account. Reload and check before trying again.');
  }
  return { user: view(after), changed };
};

export default () => {
  const api = Router();

  api.use(middlewares.authenticateUsers({
    domain: config('AUTH0_CUSTOM_DOMAIN') || config('AUTH0_DOMAIN'),
    audience: config('EXTENSION_CLIENT_ID'),
    credentialsRequired: true
  }));

  api.use(wrap(async (req, res, next) => {
    req.agent = await loadAgent(req.user && req.user.sub);
    res.setHeader('Cache-Control', 'no-store');
    next();
  }));

  api.get('/me', (req, res) => res.json({ email: req.agent.email, name: req.agent.name, apps: req.agent.apps }));

  // Search by exact email address or phone number, as in the proof of
  // concept. With no term, the work queue of accounts pending closure.
  api.get('/search', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 256);

    if (!q) {
      const queue = await mapi('GET', '/users', {
        query: {
          q: `${scopeClause(req.agent)} AND app_metadata.user_status:"closure_requested"`,
          fields: LIST_FIELDS, include_fields: 'true', per_page: 20, search_engine: 'v3'
        }
      });
      return res.json({ term: '', queue: queue.map(view), results: [] });
    }

    let results;
    if (q.includes('@')) {
      // Direct lookup, no search index, then the same scope check as
      // everything else.
      const found = await mapi('GET', '/users-by-email', { query: { email: q, fields: LIST_FIELDS, include_fields: 'true' } });
      results = [];
      for (const u of found) {
        try { results.push(await loadCustomer(req.agent, u.user_id)); } catch (e) { if (!(e instanceof ScopeError)) throw e; }
      }
    } else {
      // No direct endpoint for phone: an exact, scoped search. The demo data
      // keeps the number in app_metadata.phone; production uses phone_number.
      results = await mapi('GET', '/users', {
        query: {
          q: `${scopeClause(req.agent)} AND (phone_number:${phrase(q)} OR app_metadata.phone:${phrase(q)})`,
          fields: LIST_FIELDS, include_fields: 'true', per_page: 5, search_engine: 'v3'
        }
      });
    }
    return res.json({ term: q, queue: [], results: results.map(view) });
  }));

  api.get('/users/:id', wrap(async (req, res) => {
    const customer = await loadCustomer(req.agent, req.params.id);
    res.json({ user: view(customer) });
  }));

  // Profile edits. As in the proof of concept, the customer's details form
  // saves names and email, and the Recharge and Fleet profile forms save
  // names plus their own application's field.
  api.patch('/users/:id', wrap(async (req, res) => {
    const customer = await loadCustomer(req.agent, req.params.id);
    const want = names(req.body);
    want.email = field(req.body, 'email', 254, true).toLowerCase();
    if (!EMAIL.test(want.email)) throw new ScopeError(400, 'Enter a valid email address.');
    if (want.email !== customer.email) {
      // The proof of concept marks a changed address as verified. The CCP
      // user has confirmed it with the customer.
      want.email_verified = true;
    }
    res.json(await save(req, customer, 'update_details', want));
  }));

  api.patch('/users/:id/recharge', wrap(async (req, res) => {
    const customer = await loadCustomer(req.agent, req.params.id);
    requireApp(req.agent, customer, RECHARGE);
    const want = names(req.body);
    const current = appMeta(customer).recharge || {};
    want.app_metadata = { recharge: { ...current, tariff: field(req.body, 'tariff', 100, false) } };
    res.json(await save(req, customer, 'update_recharge_profile', want));
  }));

  api.patch('/users/:id/fleet', wrap(async (req, res) => {
    const customer = await loadCustomer(req.agent, req.params.id);
    requireApp(req.agent, customer, FLEET);
    const want = names(req.body);
    // app_metadata merges one level deep, so the whole fleet object is sent,
    // carrying over vehicles and anything else already in it.
    const current = appMeta(customer).fleet || {};
    want.app_metadata = { fleet: { ...current, fleetId: field(req.body, 'fleetId', 100, false) } };
    res.json(await save(req, customer, 'update_fleet_profile', want));
  }));

  // Errors: scope refusals keep their status; anything else is a 500 with a
  // generic message, and the detail goes to the log.
  api.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof ScopeError) return res.status(err.status).json({ error: err.message });
    if (err && err.name === 'UnauthorizedError') return res.status(401).json({ error: 'Sign in again' });
    logger.log('error', `CCP API error: ${err && err.message} ${err && err.body ? JSON.stringify(err.body) : ''}`);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  });

  return api;
};
