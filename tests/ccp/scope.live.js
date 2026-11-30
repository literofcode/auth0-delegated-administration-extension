// Live check of the CCP scope rules against a tenant. Read-only.
//
//   node tests/ccp/scope.live.js <path-to-.env> <agent-email>
//
// The .env needs AUTH0_DOMAIN, AUTH0_CLIENT_ID and AUTH0_CLIENT_SECRET for an
// M2M client with read:users. It stands in for the extension's own client.
require('@babel/register')({
  presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  plugins: ['@babel/plugin-proposal-export-default-from']
});
const fs = require('fs');

const [envPath, agentEmail] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const config = require('../../server/lib/config');
config.setProvider(key => env[key]);

const mapi = require('../../server/ccp/mapi').default;
const scope = require('../../server/ccp/scope');

const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) process.exitCode = 1; };

(async () => {
  const [agentRec] = await mapi('GET', '/users-by-email', { query: { email: agentEmail } });
  const agent = await scope.loadAgent(agentRec.user_id);
  console.log('agent', agent.email, agent.apps);

  // A customer account can't act as a CCP user.
  const customers = await mapi('GET', '/users', {
    query: { q: `identities.connection:"${scope.customerConnection()}"`, per_page: 50, search_engine: 'v3' }
  });
  let refused = false;
  try { await scope.loadAgent(customers[0].user_id); } catch (e) { refused = e.status === 403; }
  check('a customer account is refused as a CCP user', refused);

  // Each customer is in scope exactly when they share an app with the agent.
  let inCount = 0; let outCount = 0;
  for (const c of customers) {
    const expected = (c.app_metadata && Array.isArray(c.app_metadata.appAccess) ? c.app_metadata.appAccess : [])
      .some(a => agent.apps.includes(a));
    let got = true;
    try { await scope.loadCustomer(agent, c.user_id); } catch (e) { if (e.status !== 404) throw e; got = false; }
    if (got !== expected) check(`${c.email} in scope = ${expected}`, false);
    if (expected) inCount += 1; else outCount += 1;
  }
  check(`scope matches app overlap for ${customers.length} customers (${inCount} in, ${outCount} out)`, true);

  // Agents and unknown or malformed ids are refused like out-of-scope ones.
  for (const id of [agentRec.user_id, 'auth0|doesnotexist', 'x" OR "1"="1', '../users']) {
    let status = 0;
    try { await scope.loadCustomer(agent, id); } catch (e) { status = e.status; }
    check(`id ${JSON.stringify(id)} refused with 404`, status === 404);
  }

  // The search clause stays a single phrase whatever the input.
  const evil = 'a" OR identities.connection:"ccp-agents';
  const res = await mapi('GET', '/users', {
    query: { q: `${scope.scopeClause(agent)} AND app_metadata.phone:${scope.phrase(evil)}`, per_page: 5, search_engine: 'v3' }
  });
  check('a quote in a phone search cannot widen the query', Array.isArray(res) && res.length === 0);

  // The two queries the search screen runs parse and return in-scope records.
  const queue = await mapi('GET', '/users', {
    query: { q: `${scope.scopeClause(agent)} AND app_metadata.user_status:"closure_requested"`, per_page: 20, search_engine: 'v3' }
  });
  check(`work queue query runs (${queue.length} pending) and is all in scope`, queue.every(u => scope.inScope(agent, u)));
  const withPhone = customers.find(c => c.app_metadata && c.app_metadata.phone && scope.inScope(agent, c));
  if (withPhone) {
    const byPhone = await mapi('GET', '/users', {
      query: { q: `${scope.scopeClause(agent)} AND (phone_number:${scope.phrase(withPhone.app_metadata.phone)} OR app_metadata.phone:${scope.phrase(withPhone.app_metadata.phone)})`, per_page: 5, search_engine: 'v3' }
    });
    check(`phone lookup finds ${withPhone.email}`, byPhone.some(u => u.user_id === withPhone.user_id));
  }
})().catch(e => { console.error(e); process.exit(1); });
