// Live check of the six CCP account actions against a tenant. It runs each
// action on one in-scope test customer, checks the result, then puts the
// customer's app_metadata back as it was.
//
//   node tests/ccp/actions.live.js <path-to-.env> <agent-email> <customer-email> [customer-client-id]
//
// The .env needs an M2M client with read:users, update:users and
// read/delete:authentication_methods (create:authentication_methods as well
// to test a real MFA reset). With a customer client ID, it also sends the
// customer a real password reset email, so use test data only.
require('@babel/register')({
  presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  plugins: ['@babel/plugin-proposal-export-default-from']
});
const fs = require('fs');

const [envPath, agentEmail, customerEmail, customerClientId] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
env.CUSTOMER_CLIENT_ID = customerClientId || '';

const config = require('../../server/lib/config');
config.setProvider(key => env[key]);

const mapi = require('../../server/ccp/mapi').default;
const scope = require('../../server/ccp/scope');
const { ACTIONS } = require('../../server/ccp/routes');

const check = (label, ok, extra) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`); if (!ok) process.exitCode = 1; };
const KEYS = ['require_mfa', 'loyaltyCard', 'user_status', 'closure_reason'];

(async () => {
  const [agentRec] = await mapi('GET', '/users-by-email', { query: { email: agentEmail } });
  const agent = await scope.loadAgent(agentRec.user_id);
  const req = { agent };
  const [found] = await mapi('GET', '/users-by-email', { query: { email: customerEmail } });
  const id = found.user_id;
  const original = await scope.loadCustomer(agent, id);
  const am0 = original.app_metadata || {};
  const run = async (name, body) => ACTIONS[name](req, await scope.loadCustomer(agent, id), body);
  const fresh = async () => (await mapi('GET', `/users/${encodeURIComponent(id)}`)).app_metadata || {};
  console.log('customer', original.email, KEYS.map(k => `${k}=${JSON.stringify(am0[k])}`).join(' '));

  try {
    // Require MFA, twice.
    let r = await run('require_mfa');
    check('require MFA sets the flag', (await fresh()).require_mfa === true, r.message);
    r = await run('require_mfa');
    check('require MFA again changes nothing', /already/.test(r.message), r.message);

    // Unlink loyalty.
    if (am0.loyaltyCard) {
      r = await run('unlink_loyalty');
      check('unlink loyalty removes the card', (await fresh()).loyaltyCard === undefined, r.message);
    }
    r = await run('unlink_loyalty');
    check('unlink with no card changes nothing', /Nothing/.test(r.message), r.message);

    // Close account.
    let status = 0;
    try { await run('close_account', { reason: 'Because I said so' }); } catch (e) { status = e.status; }
    check('close account refuses a reason not on the list', status === 400);
    if (am0.user_status !== 'closure_requested') {
      r = await run('close_account', { reason: 'Duplicate account' });
      const am = await fresh();
      check('close account sets status and reason', am.user_status === 'closure_requested' && am.closure_reason === 'Duplicate account', r.message);
    }
    r = await run('close_account', {});
    check('close account again changes nothing', /already/.test(r.message), r.message);

    // Reset MFA, with a factor enrolled if the client can create one.
    let enrolled = false;
    try {
      await mapi('POST', `/users/${encodeURIComponent(id)}/authentication-methods`, {
        body: { type: 'totp', name: 'CCP test', totp_secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' }
      });
      enrolled = true;
    } catch (e) { console.log(`  (could not enrol a test factor: ${e.status} ${JSON.stringify(e.body)})`); }
    r = await run('reset_mfa');
    if (enrolled) check('reset MFA removes the enrolled factor', /Removed 1 MFA factor/.test(r.message), r.message);
    const left = await mapi('GET', `/users/${encodeURIComponent(id)}/authentication-methods`);
    check('no MFA factors left', left.length === 0);
    r = await run('reset_mfa');
    check('reset MFA with none enrolled changes nothing', /Nothing/.test(r.message), r.message);

    // Resend verification.
    r = await run('resend_verification');
    if (original.email_verified) check('resend verification skips a verified address', /already verified/.test(r.message), r.message);
    else check('resend verification sends or queues', /sent|queued/.test(r.message), r.message);

    // Reset password.
    if (customerClientId) {
      r = await run('reset_password');
      check('reset password request accepted', /accepted/.test(r.message), r.message);
    } else {
      status = 0;
      try { await run('reset_password'); } catch (e) { status = e.status; }
      check('reset password refuses without a customer client ID', status === 400);
    }
  } finally {
    const restore = {};
    KEYS.forEach((k) => { restore[k] = am0[k] === undefined ? null : am0[k]; });
    await mapi('PATCH', `/users/${encodeURIComponent(id)}`, { body: { app_metadata: restore } });
    const am = await fresh();
    check('original app_metadata restored', KEYS.every(k => JSON.stringify(am[k]) === JSON.stringify(am0[k])));
  }
})().catch(e => { console.error(e); process.exit(1); });
