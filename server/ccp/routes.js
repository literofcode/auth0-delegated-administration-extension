// The CCP API, mounted at /api/ccp. One endpoint per Universal Portals flow.
//
// Every request:
//   1. must carry an ID token issued to this extension's login client
//      (verified against the tenant's JWKS);
//   2. is resolved to a CCP user by loadAgent(), read fresh from the
//      Management API;
//   3. reaches a customer only through loadCustomer(), the single scope check.
import crypto from 'crypto';
import { Router } from 'express';
import { middlewares } from '../../vendor/auth0-extension-express-tools';

import config from '../lib/config';
import logger from '../lib/logger';
import mapi, { uid, MapiError } from './mapi';
import { loadAgent, loadCustomer, scopeClause, phrase, customerConnection, ScopeError } from './scope';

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

// Status for "the action was sent but the result check failed". Not a 5xx:
// the webtask gateway replaces the body of a 502, so the screen would lose
// the message.
const NOT_APPLIED = 409;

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
    throw new ScopeError(NOT_APPLIED, 'The change was sent but did not show on the account. Reload and check before trying again.');
  }
  return { user: view(after), changed };
};

// ---------- account actions ----------
// The six actions on the customer detail page. Each returns the customer as
// it now is and a message the screen shows. A message that says something
// happened is only returned once the result has been checked.

export const CLOSURE_REASONS = ['Agent-initiated closure', 'Customer requested', 'GDPR erasure request', 'Duplicate account', 'Fraud review'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Enrolled MFA factors. The list doesn't normally include the password, but
// it's filtered out in case it does.
const mfaFactors = async (id) => {
  const list = await mapi('GET', `/users/${uid(id)}/authentication-methods`);
  return (Array.isArray(list) ? list : []).filter(m => m.type !== 'password');
};
const factorView = m => ({ type: m.type, name: m.name || '', created_at: m.created_at });

// For the detail screen. A failure here shouldn't hide the customer.
const factorsForView = async (id) => {
  try { return (await mfaFactors(id)).map(factorView); } catch (e) {
    logger.log('error', `CCP could not list MFA factors: ${e.message}`);
    return null;
  }
};

// Authentication API call, for the password reset email.
const authApi = async (path, body) => {
  const res = await fetch('https://' + (config('AUTH0_CUSTOM_DOMAIN') || config('AUTH0_DOMAIN')) + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new MapiError(res.status, text, 'POST', path);
  return text;
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// A password for a new account that nobody, the CCP user included, ever
// sees. The customer replaces it from the emailed link. It has every
// character class so it passes any password policy on the connection.
export const unguessablePassword = () =>
  `${crypto.randomBytes(24).toString('base64').replace(/[+/=]/g, '')}aA1!`;

export const ACTIONS = {
  // The proof of concept created a password-change ticket, which returns a
  // link and emails nobody. This asks Auth0 to email the customer. The
  // endpoint confirms the request, not delivery: a refused address shows
  // only in the tenant logs, so the message says no more than that.
  reset_password: async (req, customer) => {
    const clientId = config('CUSTOMER_CLIENT_ID');
    if (!clientId) throw new ScopeError(400, 'Reset password isn\'t set up. The extension needs the customer application\'s client ID.');
    if (!customer.email) throw new ScopeError(400, 'This customer has no email address.');
    await authApi('/dbconnections/change_password', { client_id: clientId, email: customer.email, connection: customerConnection() });
    audit(req, 'reset_password', customer.user_id, { requested: true });
    return { user: view(customer), message: `Auth0 accepted the request and is emailing a password reset link to ${customer.email}.` };
  },

  resend_verification: async (req, customer) => {
    if (customer.email_verified) return { user: view(customer), message: 'This email address is already verified. Nothing sent.' };
    const body = { user_id: customer.user_id };
    if (config('CUSTOMER_CLIENT_ID')) body.client_id = config('CUSTOMER_CLIENT_ID');
    let job = await mapi('POST', '/jobs/verification-email', { body });
    // The job usually finishes within a second or two.
    for (let i = 0; i < 4 && job.status === 'pending'; i += 1) {
      await sleep(750); // eslint-disable-line no-await-in-loop
      job = await mapi('GET', `/jobs/${uid(job.id)}`); // eslint-disable-line no-await-in-loop
    }
    audit(req, 'resend_verification', customer.user_id, { job: job.id, status: job.status });
    if (job.status === 'failed') throw new ScopeError(NOT_APPLIED, `Auth0 couldn't send the verification email to ${customer.email}. The tenant logs give the reason.`);
    return {
      user: view(customer),
      message: job.status === 'completed' ? `Verification email sent to ${customer.email}.` : `Verification email queued for ${customer.email}. Auth0 hasn't confirmed it yet.`
    };
  },

  reset_mfa: async (req, customer) => {
    const before = await mfaFactors(customer.user_id);
    if (!before.length) return { user: view(customer), message: 'No MFA factors are enrolled. Nothing to reset.' };
    await mapi('DELETE', `/users/${uid(customer.user_id)}/authentication-methods`);
    const after = await mfaFactors(customer.user_id);
    audit(req, 'reset_mfa', customer.user_id, { removed: before.map(m => m.type), confirmed: after.length === 0 });
    if (after.length) throw new ScopeError(NOT_APPLIED, 'Some MFA factors are still enrolled. Reload and check before trying again.');
    return { user: view(customer), message: `Removed ${plural(before.length, 'MFA factor')}. The customer enrols again when MFA is next required.` };
  },

  // Enforced at login by the "CCP - require MFA enrolment" Action.
  require_mfa: async (req, customer) => {
    const r = await save(req, customer, 'require_mfa', { app_metadata: { require_mfa: true } });
    return { user: r.user, message: r.changed.length ? 'MFA is now required. The customer enrols at their next login.' : 'MFA was already required.' };
  },

  unlink_loyalty: async (req, customer) => {
    const card = appMeta(customer).loyaltyCard;
    if (!card) return { user: view(customer), message: 'No loyalty card is linked. Nothing to unlink.' };
    const r = await save(req, customer, 'unlink_loyalty', { app_metadata: { loyaltyCard: null } });
    return { user: r.user, message: `Loyalty card ${card} unlinked.` };
  },

  close_account: async (req, customer, body) => {
    const reason = (body && body.reason) || CLOSURE_REASONS[0];
    if (!CLOSURE_REASONS.includes(reason)) throw new ScopeError(400, 'Choose a reason from the list.');
    if (appMeta(customer).user_status === 'closure_requested') {
      return { user: view(customer), message: 'Closure was already requested for this account.' };
    }
    const r = await save(req, customer, 'close_account', { app_metadata: { user_status: 'closure_requested', closure_reason: reason } });
    return { user: r.user, message: 'Closure requested. The account is now in the work queue.' };
  }
};

// Invite a customer. The proof of concept created the account with a fixed
// temporary password and sent a verification email, which doesn't let the
// customer set a password. Here the account gets a random password nobody
// sees, and the customer is emailed a link to choose their own.
export const inviteCustomer = async (req) => {
  const want = names(req.body);
  const email = field(req.body, 'email', 254, true).toLowerCase();
  if (!EMAIL.test(email)) throw new ScopeError(400, 'Enter a valid email address.');
  const apps = Array.isArray(req.body.apps) ? req.body.apps : [];
  if (!apps.length) throw new ScopeError(400, 'Choose at least one application.');
  if (apps.some(a => typeof a !== 'string' || !req.agent.apps.includes(a))) {
    throw new ScopeError(400, 'You can only give access to the applications you administer.');
  }
  const clientId = config('CUSTOMER_CLIENT_ID');
  if (!clientId) throw new ScopeError(400, 'Invite isn\'t set up. The extension needs the customer application\'s client ID.');

  let created;
  try {
    created = await mapi('POST', '/users', {
      body: {
        connection: customerConnection(),
        email,
        ...want,
        password: unguessablePassword(),
        email_verified: false,
        verify_email: false,
        app_metadata: { appAccess: [...new Set(apps)] }
      }
    });
  } catch (e) {
    if (e instanceof MapiError && e.status === 409) {
      // Say where the account is, if it's one this CCP user can open.
      const found = await mapi('GET', '/users-by-email', { query: { email, fields: 'user_id', include_fields: 'true' } });
      let existing = null;
      for (const u of found) {
        try { existing = (await loadCustomer(req.agent, u.user_id)).user_id; break; } catch (err) { if (!(err instanceof ScopeError)) throw err; } // eslint-disable-line no-await-in-loop
      }
      const err = new ScopeError(409, 'An account with that email address already exists.');
      err.existing = existing;
      throw err;
    }
    if (e instanceof MapiError && e.status === 400) {
      throw new ScopeError(400, `Auth0 refused the new account: ${(e.body && e.body.message) || 'invalid value'}`);
    }
    throw e;
  }

  // Read the account back and check it's what was asked for.
  const after = await mapi('GET', `/users/${uid(created.user_id)}`);
  const sameApps = JSON.stringify([...(appMeta(after).appAccess || [])].sort()) === JSON.stringify([...new Set(apps)].sort());
  const ok = after.email === email && after.given_name === want.given_name && after.family_name === want.family_name && sameApps &&
    (after.identities || []).some(i => i.connection === customerConnection());
  audit(req, 'invite', created.user_id, { apps, confirmed: ok });
  if (!ok) throw new ScopeError(NOT_APPLIED, 'The account was created but doesn\'t match the invite. Open it and check before going on.');

  let message;
  try {
    await authApi('/dbconnections/change_password', { client_id: clientId, email, connection: customerConnection() });
    audit(req, 'invite_email', created.user_id, { requested: true });
    message = `Account created. Auth0 accepted the request and is emailing ${email} a link to set their password.`;
  } catch (e) {
    logger.log('error', `CCP invite email failed for ${created.user_id}: ${e.message}`);
    message = 'Account created, but the set-password email couldn\'t be requested. Use Reset password to send it.';
  }
  const mfa = await factorsForView(created.user_id);
  return { user: { ...view(after), mfa }, message };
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
    const mfa = await factorsForView(customer.user_id);
    res.json({ user: { ...view(customer), mfa }, closureReasons: CLOSURE_REASONS });
  }));

  api.post('/invite', wrap(async (req, res) => {
    res.status(201).json(await inviteCustomer(req));
  }));

  api.post('/users/:id/actions/:action', wrap(async (req, res) => {
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, req.params.action)) throw new ScopeError(404, 'Unknown action');
    const customer = await loadCustomer(req.agent, req.params.id);
    const result = await ACTIONS[req.params.action](req, customer, req.body);
    const mfa = await factorsForView(customer.user_id);
    result.user = { ...result.user, mfa };
    res.json(result);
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
    if (err instanceof ScopeError) return res.status(err.status).json({ error: err.message, existing: err.existing });
    if (err && err.name === 'UnauthorizedError') return res.status(401).json({ error: 'Sign in again' });
    logger.log('error', `CCP API error: ${err && err.message} ${err && err.body ? JSON.stringify(err.body) : ''}`);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  });

  return api;
};
