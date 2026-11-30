// Live check of the CCP invite against a tenant. It invites one new test
// customer at an example.com address, checks the account, checks the
// refusals, then deletes the test account.
//
//   node tests/ccp/invite.live.js <path-to-.env> <agent-email> <customer-client-id>
//
// The .env needs an M2M client with read:users, create:users and
// delete:users. Auth0 refuses to deliver to example.com, so no email
// reaches anyone.
require('@babel/register')({
  presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  plugins: ['@babel/plugin-proposal-export-default-from']
});
const fs = require('fs');

const [envPath, agentEmail, customerClientId] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
env.CUSTOMER_CLIENT_ID = customerClientId;

const config = require('../../server/lib/config');
config.setProvider(key => env[key]);

const mapi = require('../../server/ccp/mapi').default;
const scope = require('../../server/ccp/scope');
const { inviteCustomer, unguessablePassword } = require('../../server/ccp/routes');

const check = (label, ok, extra) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`); if (!ok) process.exitCode = 1; };
const refusal = async (body, agent) => {
  try { await inviteCustomer({ agent, body }); return { status: 0 }; } catch (e) { return { status: e.status, existing: e.existing, message: e.message }; }
};

(async () => {
  const [agentRec] = await mapi('GET', '/users-by-email', { query: { email: agentEmail } });
  const agent = await scope.loadAgent(agentRec.user_id);
  const app = agent.apps[0];
  const other = 'shell-not-administered';
  const email = `ccp.invite.test.${Date.now()}@example.com`;
  const pw = unguessablePassword();
  check('generated password has every character class', /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw) && /[^a-zA-Z0-9]/.test(pw) && pw.length >= 30);

  check('no application refused', (await refusal({ given_name: 'Test', family_name: 'Invite', email, apps: [] }, agent)).status === 400);
  check('an application the CCP user does not administer refused',
    (await refusal({ given_name: 'Test', family_name: 'Invite', email, apps: [app, other] }, agent)).status === 400);
  check('invalid email refused', (await refusal({ given_name: 'Test', family_name: 'Invite', email: 'nope', apps: [app] }, agent)).status === 400);

  let created = null;
  try {
    const r = await inviteCustomer({ agent, body: { given_name: 'Test', family_name: 'Invite', email, apps: [app] } });
    created = r.user.user_id;
    const u = await mapi('GET', `/users/${encodeURIComponent(created)}`);
    check('account created in the customer connection', u.identities.some(i => i.connection === scope.customerConnection()));
    check('apps, names and email as invited', JSON.stringify(u.app_metadata.appAccess) === JSON.stringify([app]) &&
      u.name === 'Test Invite' && u.email === email && u.email_verified === false);
    check('result message says the set-password email was requested', /accepted the request/.test(r.message), r.message);
    check('new customer is in the CCP user\'s scope', scope.inScope(agent, u));

    const dup = await refusal({ given_name: 'Test', family_name: 'Invite', email, apps: [app] }, agent);
    check('second invite to the same email refused with the existing account', dup.status === 409 && dup.existing === created, dup.message);
  } finally {
    if (created) {
      await mapi('DELETE', `/users/${encodeURIComponent(created)}`);
      let gone = false;
      try { await mapi('GET', `/users/${encodeURIComponent(created)}`); } catch (e) { gone = e.status === 404; }
      check('test account deleted', gone);
    }
  }
})().catch(e => { console.error(e); process.exit(1); });
