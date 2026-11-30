// Who the signed-in CCP user is, and which customers they may act on.
//
// This replaces the nine-step scope guard that the Universal Portals proof of
// concept repeats in ten flows. Every customer endpoint goes through
// loadCustomer(), so the rule lives in one place:
//
//   a CCP user may act on a customer when the customer is in the customer
//   connection and shares at least one application with the CCP user
//   (app_metadata.appAccess on both records).
//
// Unlike the portal's guard, the customer is read by id rather than found by
// search, so the check sees the current record, not the search index.
import config from '../lib/config';
import mapi, { uid, MapiError } from './mapi';

export class ScopeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const customerConnection = () => config('CUSTOMER_CONNECTION') || 'Username-Password-Authentication';
export const agentConnection = () => config('AGENT_CONNECTION') || 'ccp-agents';

const apps = user => {
  const a = user && user.app_metadata && user.app_metadata.appAccess;
  return Array.isArray(a) ? a.filter(x => typeof x === 'string' && x) : [];
};

// The CCP user, read fresh from the Management API on every request: their
// application access is never taken from the token, so a change to it applies
// at once. Only accounts in the agent connection with at least one
// application are CCP users.
export async function loadAgent(sub) {
  if (!sub) throw new ScopeError(401, 'Not signed in');
  let agent;
  try {
    agent = await mapi('GET', `/users/${uid(sub)}`, {
      query: { fields: 'user_id,email,name,app_metadata,identities', include_fields: 'true' }
    });
  } catch (e) {
    if (e instanceof MapiError && e.status === 404) throw new ScopeError(403, 'Not a CCP user');
    throw e;
  }
  const inAgentConnection = (agent.identities || []).some(i => i.connection === agentConnection());
  if (!inAgentConnection || apps(agent).length === 0) throw new ScopeError(403, 'Not a CCP user');
  return { user_id: agent.user_id, email: agent.email, name: agent.name, apps: apps(agent) };
}

export function inScope(agent, customer) {
  if (!customer) return false;
  const inCustomerConnection = (customer.identities || []).some(i => i.connection === customerConnection());
  const shared = apps(customer).some(a => agent.apps.includes(a));
  return inCustomerConnection && shared;
}

// The customer, if the CCP user may act on them. Out of scope and not found
// give the same answer, so the response doesn't reveal which customers exist.
export async function loadCustomer(agent, id) {
  let customer = null;
  try {
    customer = await mapi('GET', `/users/${uid(id)}`);
  } catch (e) {
    if (!(e instanceof MapiError && (e.status === 404 || e.status === 400))) throw e;
  }
  if (!inScope(agent, customer)) throw new ScopeError(404, 'Customer not found, or outside the applications you administer.');
  return customer;
}

// Quote a value for a Lucene phrase in a v3 user search. Inside double quotes
// only the quote and the backslash need escaping; everything else is literal.
export const phrase = v => `"${String(v).replace(/[\\"]/g, m => `\\${m}`)}"`;

// The search clause that limits a query to the CCP user's customers.
export const scopeClause = agent =>
  `app_metadata.appAccess:(${agent.apps.map(phrase).join(' OR ')}) AND identities.connection:${phrase(customerConnection())}`;
