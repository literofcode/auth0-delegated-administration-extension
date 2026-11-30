// Live check of the CCP profile saves against a tenant. It changes one
// in-scope customer's Recharge tariff or Fleet ID and names, checks the
// read-back, then puts the original values back.
//
//   node tests/ccp/save.live.js <path-to-.env> <agent-email> <customer-email>
//
// The .env needs an M2M client with read:users and update:users. Use test
// data only.
require('@babel/register')({
  presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  plugins: ['@babel/plugin-proposal-export-default-from']
});
const fs = require('fs');

const [envPath, agentEmail, customerEmail] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
  .filter(l => /^[A-Z0-9_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

const config = require('../../server/lib/config');
config.setProvider(key => env[key]);

const mapi = require('../../server/ccp/mapi').default;
const scope = require('../../server/ccp/scope');
const routes = require('../../server/ccp/routes');

const check = (label, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) process.exitCode = 1; };
const status = async (fn) => { try { await fn(); return 0; } catch (e) { return e.status || -1; } };

(async () => {
  const [agentRec] = await mapi('GET', '/users-by-email', { query: { email: agentEmail } });
  const agent = await scope.loadAgent(agentRec.user_id);
  const req = { agent };
  const [found] = await mapi('GET', '/users-by-email', { query: { email: customerEmail } });
  const original = await scope.loadCustomer(agent, found.user_id);
  const am = original.app_metadata || {};
  console.log('customer', original.email, am.appAccess);

  // Validation, before anything is sent.
  check('blank given name refused', await status(() => Promise.resolve(routes.names({ given_name: ' ', family_name: 'x' }))) === 400);
  check('non-text value refused', await status(() => Promise.resolve(routes.names({ given_name: ['a'], family_name: 'x' }))) === 400);

  // Saving the record unchanged sends nothing.
  const none = await routes.save(req, original, 'test', routes.names(original));
  check('unchanged names send nothing', none.changed.length === 0);

  try {
    if ((am.appAccess || []).includes('shell-fleet') && agent.apps.includes('shell-fleet')) {
      const fleet = { ...(am.fleet || {}), fleetId: 'TEST-' + Date.now() };
      const r = await routes.save(req, await scope.loadCustomer(agent, original.user_id), 'test',
        { ...routes.names({ given_name: original.given_name + 'x', family_name: original.family_name }), app_metadata: { fleet } });
      check(`fleet save confirmed (${r.changed.join(', ')})`, r.user.app_metadata.fleet.fleetId === fleet.fleetId);
      check('fleet vehicles kept', JSON.stringify(r.user.app_metadata.fleet.vehicles) === JSON.stringify((am.fleet || {}).vehicles));
      check('name rebuilt from given and family', r.user.name === `${original.given_name}x ${original.family_name}`);
    }
    if ((am.appAccess || []).includes('shell-recharge') && agent.apps.includes('shell-recharge')) {
      const recharge = { ...(am.recharge || {}), tariff: 'Test tariff ' + Date.now() };
      const r = await routes.save(req, await scope.loadCustomer(agent, original.user_id), 'test', { app_metadata: { recharge } });
      check('recharge save confirmed', r.user.app_metadata.recharge.tariff === recharge.tariff);
    }
  } finally {
    // Put everything back as it was.
    const restore = { given_name: original.given_name, family_name: original.family_name, name: original.name, app_metadata: {} };
    if (am.fleet !== undefined) restore.app_metadata.fleet = am.fleet;
    if (am.recharge !== undefined) restore.app_metadata.recharge = am.recharge;
    await mapi('PATCH', `/users/${encodeURIComponent(original.user_id)}`, { body: restore });
    const after = await mapi('GET', `/users/${encodeURIComponent(original.user_id)}`);
    check('original values restored', after.name === original.name &&
      JSON.stringify(after.app_metadata.fleet) === JSON.stringify(am.fleet) &&
      JSON.stringify(after.app_metadata.recharge) === JSON.stringify(am.recharge));
  }

  // An agent without the app can't use that app's form.
  const fakeAgent = { ...agent, apps: agent.apps.filter(a => a !== 'shell-fleet') };
  check('fleet form refused for a CCP user without shell-fleet', await status(() => Promise.resolve(routes.requireApp(fakeAgent, original, 'shell-fleet'))) === 404);
})().catch(e => { console.error(e); process.exit(1); });
