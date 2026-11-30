// Customer Care Portal screens for the CCP fork of the Delegated
// Administration Extension.
//
// Ported from the Universal Portals proof of concept. There, each screen was
// an HTML block that read flow output from a hidden element and had to be
// rebuilt by a full page load. Here the screens call the extension's own
// /api/ccp endpoints, and the server decides what a CCP user may see. Nothing
// in this file is a security control.
(function () {
  'use strict';

  var CFG = window.CCP_CONFIG;
  var ROOT = document.getElementById('ccp-root');
  var TOKEN_KEY = 'ccp:id_token';
  var AUTH_KEY = 'ccp:auth';

  // ---------- helpers ----------

  function esc(s) {
    var d = document.createElement('div');
    d.textContent = s == null ? '' : String(s);
    return d.innerHTML;
  }
  function pills(arr, cls) {
    if (!arr || !arr.length) return '<span class="ccp-mut">none</span>';
    return arr.map(function (a) { return '<span class="ccp-pill ' + (cls || '') + '">' + esc(a) + '</span>'; }).join(' ');
  }
  function dash(v) { return v == null || v === '' ? '<span class="ccp-mut">—</span>' : esc(v); }
  function fmtDate(s) { if (!s) return ''; var d = new Date(s); return isNaN(d) ? String(s) : d.toLocaleString(); }
  function initials(name, email) {
    var n = (name || email || '?').trim(); var p = n.split(/\s+/);
    return (p.length > 1 ? p[0][0] + p[p.length - 1][0] : n.slice(0, 2)).toUpperCase();
  }
  function randomString() {
    var a = new Uint8Array(24); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function decodeJwt(t) {
    var p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(p))));
  }
  function store() { try { return window.sessionStorage; } catch (e) { return null; } }

  // ---------- sign-in ----------
  // Implicit flow for an ID token, as the stock DAE uses. The server verifies
  // the token's signature, issuer and audience on every API call; the checks
  // here (state, nonce, expiry) only stop a bad token being stored.

  function login(returnTo) {
    var s = store(); var state = randomString(); var nonce = randomString();
    if (s) s.setItem(AUTH_KEY, JSON.stringify({ state: state, nonce: nonce, returnTo: returnTo || '' }));
    var q = new URLSearchParams({
      response_type: 'id_token',
      response_mode: 'fragment',
      client_id: CFG.CLIENT_ID,
      redirect_uri: CFG.BASE_URL + '/login',
      scope: 'openid profile email',
      state: state,
      nonce: nonce
    });
    window.location.assign('https://' + CFG.AUTH0_DOMAIN + '/authorize?' + q.toString());
  }

  function logout() {
    var s = store(); if (s) { s.removeItem(TOKEN_KEY); s.removeItem(AUTH_KEY); }
    var q = new URLSearchParams({ client_id: CFG.CLIENT_ID, returnTo: CFG.BASE_URL });
    window.location.assign('https://' + CFG.AUTH0_DOMAIN + '/v2/logout?' + q.toString());
  }

  function token() {
    var s = store(); var t = s && s.getItem(TOKEN_KEY);
    if (!t) return null;
    try { if (decodeJwt(t).exp * 1000 < Date.now() + 30000) return null; } catch (e) { return null; }
    return t;
  }

  function handleCallback() {
    var s = store();
    var hash = new URLSearchParams(window.location.hash.slice(1));
    var saved = {}; try { saved = JSON.parse((s && s.getItem(AUTH_KEY)) || '{}'); } catch (e) { saved = {}; }
    if (s) s.removeItem(AUTH_KEY);
    if (hash.get('error')) return showError('Sign-in failed: ' + (hash.get('error_description') || hash.get('error')));
    var t = hash.get('id_token');
    if (!t || !saved.state || hash.get('state') !== saved.state) return showError('Sign-in failed. Try again.', true);
    try { if (decodeJwt(t).nonce !== saved.nonce) return showError('Sign-in failed. Try again.', true); } catch (e) { return showError('Sign-in failed. Try again.', true); }
    if (s) s.setItem(TOKEN_KEY, t);
    navigate(saved.returnTo || '', true);
  }

  // ---------- API ----------

  function api(method, path, body) {
    var t = token();
    if (!t) { login(currentRoute()); return new Promise(function () {}); }
    return fetch(CFG.BASE_PATH + 'api/ccp' + path, {
      method: method,
      headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
      if (res.status === 401) { var s = store(); if (s) s.removeItem(TOKEN_KEY); login(currentRoute()); return new Promise(function () {}); }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || ('Something went wrong (' + res.status + '). Reload and check the account before trying again.'));
          err.status = res.status; err.existing = data.existing; throw err;
        }
        return data;
      });
    });
  }

  // ---------- routing ----------
  // Routes are relative to the extension's base path:
  //   ''                     search and work queue (?q=term)
  //   'users/<id>'           customer detail
  //   'users/<id>/recharge'  Recharge profile
  //   'users/<id>/fleet'     Fleet profile
  //   'invite'               invite a customer
  //   'login'                sign-in callback

  function currentRoute() {
    var p = window.location.pathname;
    var rel = p.indexOf(CFG.BASE_PATH) === 0 ? p.slice(CFG.BASE_PATH.length) : p.replace(/^\//, '');
    return rel + window.location.search;
  }
  function navigate(route, replace) {
    var url = CFG.BASE_PATH + route;
    if (replace) window.history.replaceState(null, '', url); else window.history.pushState(null, '', url);
    render();
  }
  window.addEventListener('popstate', render);
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('[data-nav]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); navigate(a.getAttribute('data-nav'));
  });

  var agent = null; // { email, name, apps }, loaded once per page load

  function render() {
    var route = currentRoute();
    if (route.indexOf('login') === 0) return handleCallback();
    if (!token()) return login(route);

    var load = agent ? Promise.resolve(agent) : api('GET', '/me').then(function (me) { agent = me; return me; });
    load.then(function () {
      var path = route.split('?')[0];
      var m = /^users\/([^/]+)$/.exec(path);
      if (m) return detailPage(decodeURIComponent(m[1]));
      var p = /^users\/([^/]+)\/(recharge|fleet)$/.exec(path);
      if (p) return profilePage(decodeURIComponent(p[1]), PROFILES[p[2]]);
      if (path === 'invite') return invitePage();
      return searchPage(new URLSearchParams(route.split('?')[1] || '').get('q') || '');
    }).catch(function (e) {
      if (e.status === 403) return showError('This account isn\'t set up as a CCP user. Sign in with a CCP user account.', true);
      return showError(e.message);
    });
  }

  // ---------- layout ----------

  var EMBLEM = (function () {
    var tips = [[1.93, 47.06], [5.47, 40.11], [10.59, 34.22], [16.98, 29.75], [24.26, 26.95], [32, 26], [39.74, 26.95], [47.02, 29.75], [53.41, 34.22], [58.53, 40.11], [62.07, 47.06]];
    var d = 'M32 58 L1.93 47.06 ';
    for (var i = 1; i < tips.length; i++) d += 'A7.8 7.8 0 0 1 ' + tips[i][0] + ' ' + tips[i][1] + ' ';
    var lines = tips.map(function (t) { return '<line x1="32" y1="58" x2="' + t[0] + '" y2="' + t[1] + '" stroke="#DA291C" stroke-width="1.4" stroke-linecap="round"/>'; }).join('');
    return '<svg class="ccp-emblem" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="' + d + 'Z" fill="#FBCE07" stroke="#DA291C" stroke-width="2.2" stroke-linejoin="round"/>' + lines + '</svg>';
  })();

  function header() {
    return '<div class="ccp-top"></div><div class="ccp-head">' + EMBLEM +
      '<div><div class="ccp-title">' + esc(CFG.TITLE) + '</div><div class="ccp-sub">Delegated user administration</div></div>' +
      '<div class="ccp-spacer"></div>' +
      (token() ? '<button type="button" class="ccp-signout" id="ccp-signout">Sign out</button>' : '') + '</div>';
  }
  function mount(html) {
    ROOT.innerHTML = header() + html;
    var so = document.getElementById('ccp-signout'); if (so) so.addEventListener('click', logout);
  }
  function showError(msg, offerSignIn) {
    mount('<div class="ccp-err">' + esc(msg) + '</div>' +
      (offerSignIn ? '<p><button type="button" class="ccp-btn" id="ccp-signin">Sign in</button></p>' : ''));
    var b = document.getElementById('ccp-signin');
    if (b) b.addEventListener('click', function () { var s = store(); if (s) s.removeItem(TOKEN_KEY); login(''); });
  }

  // ---------- search and work queue ----------

  function table(rows, reason) {
    var t = '<table class="ccp-table"><thead><tr><th>Name</th><th>Email</th><th>App access</th><th>' + (reason ? 'Reason' : 'Loyalty card') + '</th><th></th></tr></thead><tbody>';
    rows.forEach(function (u) {
      var am = u.app_metadata || {};
      t += '<tr class="ccp-row" data-nav="users/' + esc(encodeURIComponent(u.user_id)) + '">' +
        '<td class="ccp-name">' + dash(u.name) + '</td>' +
        '<td>' + esc(u.email || '') + '</td>' +
        '<td>' + pills(am.appAccess, 'alt') + '</td>' +
        '<td>' + (reason ? dash(am.closure_reason) : dash(am.loyaltyCard)) + '</td>' +
        '<td class="ccp-chev">›</td></tr>';
    });
    return t + '</tbody></table>';
  }

  function searchPage(term) {
    mount('<div class="ccp-scope"><span class="lbl">Signed in as</span> <b>' + esc(agent.email) + '</b>' +
      '<span class="lbl" style="margin-left:6px">Administering</span> ' + pills(agent.apps) +
      '<span class="brk"></span><span class="ccp-mut">Look up a customer by their email address or phone number. Results are scoped to these applications.</span></div>' +
      '<form class="ccp-searchbar" id="ccp-search"><input id="ccp-q" class="ccp-input" type="text" autocomplete="off" placeholder="Look up a customer by email address or phone number" value="' + esc(term) + '">' +
      '<button type="submit" class="ccp-btn">Search</button>' +
      '<a class="ccp-btn ghost" href="' + esc(CFG.BASE_PATH + 'invite') + '" data-nav="invite">Invite a customer</a></form>' +
      '<div id="ccp-results"><div class="ccp-loading">Loading…</div></div>');

    document.getElementById('ccp-search').addEventListener('submit', function (e) {
      e.preventDefault();
      var v = document.getElementById('ccp-q').value.trim();
      navigate(v ? '?q=' + encodeURIComponent(v) : '');
    });

    var res = document.getElementById('ccp-results');
    api('GET', '/search?q=' + encodeURIComponent(term)).then(function (data) {
      if (term) {
        var n = data.results.length;
        res.innerHTML = '<div class="ccp-count">' + n + ' result' + (n === 1 ? '' : 's') + ' for "' + esc(term) + '". Click a row to open.</div>' +
          (n ? table(data.results, false) : '<div class="ccp-empty">No customer matches "' + esc(term) + '" within your scope.</div>');
      } else {
        res.innerHTML = '<div class="ccp-count">Your work queue. Search above to look up a specific customer.</div>' +
          '<div class="ccp-sec-h">Accounts pending closure (' + data.queue.length + ')</div>' +
          (data.queue.length ? table(data.queue, true) : '<div class="ccp-empty">No accounts pending action.</div>');
      }
    }).catch(function (e) { res.innerHTML = '<div class="ccp-err">' + esc(e.message) + '</div>'; });
  }

  // ---------- customer detail ----------

  // ---------- forms ----------

  var LABELS = {
    given_name: 'given name', family_name: 'family name', name: 'name', email: 'email address',
    email_verified: 'email verification', 'app_metadata.recharge': 'tariff', 'app_metadata.fleet': 'fleet ID'
  };

  // The label is tied to its input by id as well as by wrapping, so every
  // screen reader announces the field's name.
  var fieldSeq = 0;
  function input(name, label, value, opts) {
    opts = opts || {};
    var id = 'ccp-f' + (++fieldSeq) + '-' + name.replace(/[^a-z0-9_-]/gi, '-');
    return '<label class="ccp-field" for="' + id + '"><span>' + esc(label) + (opts.required ? ' <i aria-hidden="true">*</i>' : '') + '</span>' +
      '<input class="ccp-input" id="' + id + '" name="' + name + '" type="' + (opts.type || 'text') + '" value="' + esc(value || '') + '"' +
      (opts.required ? ' required aria-required="true"' : '') + ' maxlength="' + (opts.max || 150) + '" autocomplete="off"></label>';
  }

  // Submit a form's fields with PATCH. The notice says "Saved" only after the
  // server has read the account back and confirmed every change.
  function wireSave(form, path, onSaved) {
    var note = form.querySelector('.ccp-note');
    var btn = form.querySelector('button[type=submit]');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = {};
      Array.prototype.forEach.call(form.elements, function (el) { if (el.name) body[el.name] = el.value; });
      btn.disabled = true; note.className = 'ccp-note'; note.textContent = 'Saving…';
      api('PATCH', path, body).then(function (data) {
        btn.disabled = false;
        var what = data.changed.filter(function (k) { return k !== 'name' && k !== 'email_verified'; })
          .map(function (k) { return LABELS[k] || k; });
        note.className = 'ccp-note ok';
        note.textContent = data.changed.length ? 'Saved. Updated ' + what.join(', ') + '.' : 'Nothing to save. The account already has these details.';
        if (onSaved) onSaved(data.user);
      }).catch(function (err) {
        btn.disabled = false; note.className = 'ccp-note bad'; note.textContent = err.message;
      });
    });
  }

  function hasApp(u, app) {
    var am = u.app_metadata || {};
    return (am.appAccess || []).indexOf(app) !== -1 && agent.apps.indexOf(app) !== -1;
  }

  // ---------- customer detail ----------

  var closureReasons = ['Agent-initiated closure'];

  function detailPage(id) {
    mount('<a class="ccp-back" href="' + esc(CFG.BASE_PATH) + '" data-nav="">← Back to search</a><div id="ccp-detail"><div class="ccp-loading">Loading…</div></div>');
    var box = document.getElementById('ccp-detail');
    var notice = flash; flash = null;
    api('GET', '/users/' + encodeURIComponent(id)).then(function (data) {
      if (data.closureReasons) closureReasons = data.closureReasons;
      showDetail(box, data.user, notice);
    }).catch(function (e) { box.innerHTML = '<div class="ccp-err">' + esc(e.message) + '</div>'; });
  }

  // A message to show on the next screen, such as an invite's result.
  var flash = null;

  // ---------- invite ----------

  function invitePage() {
    var appBoxes = agent.apps.map(function (a) {
      return '<label class="ccp-check"><input type="checkbox" name="apps" value="' + esc(a) + '"> ' + esc(a) + '</label>';
    }).join('');
    mount('<a class="ccp-back" href="' + esc(CFG.BASE_PATH) + '" data-nav="">← Back to search</a>' +
      '<div class="ccp-card"><div class="ccp-uh-name">Invite a customer</div>' +
      '<div class="ccp-uh-email">Creates the account and emails the customer a link to set their own password.</div>' +
      '<form class="ccp-form ccp-section" id="ccp-invite"><div class="ccp-grid">' +
        input('given_name', 'Given name', '', { required: true }) +
        input('family_name', 'Family name', '', { required: true }) +
        input('email', 'Email address', '', { required: true, type: 'email', max: 254 }) +
      '</div>' +
      '<div class="ccp-field" role="group" aria-labelledby="ccp-apps-h" aria-describedby="ccp-apps-d">' +
      '<span id="ccp-apps-h">Application access <i aria-hidden="true">*</i></span><div class="ccp-checks">' + appBoxes + '</div>' +
      '<span class="ccp-mut" id="ccp-apps-d">Only the applications you administer.</span></div>' +
      '<div class="ccp-actions ccp-gap"><button type="submit" class="ccp-btn">Create and send invite</button><span class="ccp-note"></span></div>' +
      '</form></div>');

    var form = document.getElementById('ccp-invite');
    form.elements.given_name.focus();
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var note = form.querySelector('.ccp-note'); var btn = form.querySelector('button[type=submit]');
      var apps = Array.prototype.filter.call(form.querySelectorAll('input[name=apps]'), function (c) { return c.checked; })
        .map(function (c) { return c.value; });
      if (!apps.length) { note.className = 'ccp-note bad'; note.textContent = 'Choose at least one application.'; return; }
      btn.disabled = true; note.className = 'ccp-note'; note.textContent = 'Creating the account…';
      api('POST', '/invite', {
        given_name: form.elements.given_name.value, family_name: form.elements.family_name.value,
        email: form.elements.email.value, apps: apps
      }).then(function (data) {
        flash = data.message;
        navigate('users/' + encodeURIComponent(data.user.user_id));
      }).catch(function (err) {
        btn.disabled = false; note.className = 'ccp-note bad'; note.textContent = err.message;
        if (err.existing) {
          var a = document.createElement('a'); a.className = 'ccp-link'; a.textContent = 'Open their account';
          a.href = CFG.BASE_PATH + 'users/' + encodeURIComponent(err.existing);
          a.setAttribute('data-nav', 'users/' + encodeURIComponent(err.existing));
          note.appendChild(document.createTextNode(' ')); note.appendChild(a);
        }
      });
    });
  }

  var FACTOR_NAMES = {
    totp: 'Authenticator app', phone: 'Phone', email: 'Email', push: 'Guardian push',
    'webauthn-roaming': 'Security key', 'webauthn-platform': 'Device biometrics', 'recovery-code': 'Recovery code'
  };

  // The six account actions, as in the proof of concept. Each opens a
  // confirmation panel, and the result message comes from the server once
  // it has checked the outcome.
  var ACTIONS = [
    { id: 'reset_password', label: 'Reset password', show: function () { return true; },
      text: function (u) { return 'Email a password reset link to ' + esc(u.email) + '. Their current password keeps working until they choose a new one.'; } },
    { id: 'resend_verification', label: 'Resend verification', show: function (u) { return !u.email_verified; },
      text: function (u) { return 'Email a new verification link to ' + esc(u.email) + '.'; } },
    { id: 'reset_mfa', label: 'Reset MFA', show: function () { return true; },
      text: function (u) {
        var n = u.mfa ? u.mfa.length : null;
        return 'Remove ' + (n == null ? 'every MFA factor' : n === 1 ? 'the 1 MFA factor' : 'all ' + n + ' MFA factors') +
          ' this customer has enrolled. They enrol again the next time MFA is required.';
      } },
    { id: 'require_mfa', label: 'Require MFA', show: function (u) { return !(u.app_metadata || {}).require_mfa; },
      text: function () { return 'Require this customer to enrol in MFA at their next login.'; } },
    { id: 'unlink_loyalty', label: 'Unlink loyalty', show: function (u) { return !!(u.app_metadata || {}).loyaltyCard; },
      text: function (u) { return 'Unlink loyalty card ' + esc(u.app_metadata.loyaltyCard) + ' from this account.'; } },
    { id: 'close_account', label: 'Close account', danger: true, show: function (u) { return (u.app_metadata || {}).user_status !== 'closure_requested'; },
      text: function () {
        return 'Request closure of this account. It joins the work queue of accounts pending closure.' +
          '<label class="ccp-field ccp-reason" for="ccp-close-reason"><span>Reason</span><select class="ccp-input" id="ccp-close-reason" name="reason">' +
          closureReasons.map(function (r) { return '<option>' + esc(r) + '</option>'; }).join('') + '</select></label>';
      } }
  ];

  function showDetail(box, u, notice) {
    var am = u.app_metadata || {};
    var idPath = 'users/' + encodeURIComponent(u.user_id);
    function row(k, v) { return '<dt>' + k + '</dt><dd>' + v + '</dd>'; }
    var profiles = (hasApp(u, 'shell-recharge') ? '<a class="ccp-btn ghost" href="' + esc(CFG.BASE_PATH + idPath + '/recharge') + '" data-nav="' + esc(idPath + '/recharge') + '">Recharge profile</a>' : '') +
      (hasApp(u, 'shell-fleet') ? '<a class="ccp-btn ghost" href="' + esc(CFG.BASE_PATH + idPath + '/fleet') + '" data-nav="' + esc(idPath + '/fleet') + '">Fleet profile</a>' : '');
    var badges = (u.blocked ? '<span class="ccp-badge warn">Blocked</span>' : '<span class="ccp-badge ok">Active</span>') +
      (u.email_verified ? '<span class="ccp-badge ok">Email verified</span>' : '<span class="ccp-badge warn">Email unverified</span>') +
      (am.require_mfa ? '<span class="ccp-badge ok">MFA required</span>' : '') +
      (am.user_status === 'closure_requested' ? '<span class="ccp-badge warn">Closure requested</span>' : '');
    var factors = u.mfa == null ? '<span class="ccp-mut">unavailable</span>'
      : u.mfa.length ? esc(u.mfa.map(function (m) { return FACTOR_NAMES[m.type] || m.type; }).join(', '))
      : '<span class="ccp-mut">none enrolled</span>';
    var buttons = ACTIONS.filter(function (a) { return a.show(u); }).map(function (a) {
      return '<button type="button" class="ccp-btn ghost' + (a.danger ? ' warn' : '') + '" data-action="' + a.id + '">' + esc(a.label) + '</button>';
    }).join('');

    box.innerHTML = '<div class="ccp-card">' +
      '<div class="ccp-userhead"><div class="ccp-avatar">' + esc(initials(u.name, u.email)) + '</div>' +
      '<div><div class="ccp-uh-name">' + dash(u.name) + '</div><div class="ccp-uh-email">' + esc(u.email || '') + '</div>' +
      '<div class="ccp-badges">' + badges + '</div></div></div>' +
      '<div class="ccp-section"><div class="ccp-sec-h">Identity <button type="button" class="ccp-link" id="ccp-edit">Edit details</button></div>' +
      '<form class="ccp-form" id="ccp-edit-form" hidden>' +
        '<div class="ccp-grid">' +
          input('given_name', 'Given name', u.given_name, { required: true }) +
          input('family_name', 'Family name', u.family_name, { required: true }) +
          input('email', 'Email address', u.email, { required: true, type: 'email', max: 254 }) +
        '</div>' +
        '<div class="ccp-actions"><button type="submit" class="ccp-btn">Save details</button>' +
        '<button type="button" class="ccp-btn ghost" id="ccp-edit-cancel">Cancel</button><span class="ccp-note"></span></div>' +
      '</form><dl class="ccp-dl" id="ccp-identity">' +
        row('User ID', '<span class="ccp-mut">' + esc(u.user_id) + '</span>') +
        row('Given name', dash(u.given_name)) +
        row('Family name', dash(u.family_name)) +
        row('Phone', dash(am.phone)) +
      '</dl></div>' +
      '<div class="ccp-section"><div class="ccp-sec-h">Application access</div><dl class="ccp-dl">' +
        row('Apps', pills(am.appAccess, 'alt')) +
        row('Loyalty card', dash(am.loyaltyCard)) +
        (am.recharge ? row('Recharge tariff', dash(am.recharge.tariff)) : '') +
        (am.fleet ? row('Fleet ID', dash(am.fleet.fleetId)) + row('Fleet vehicles', dash(am.fleet.vehicles)) : '') +
      '</dl>' + (profiles ? '<div class="ccp-actions ccp-gap">' + profiles + '</div>' : '') + '</div>' +
      '<div class="ccp-section"><div class="ccp-sec-h">Security</div><dl class="ccp-dl">' +
        row('MFA factors', factors) +
        row('MFA required', am.require_mfa ? 'Yes, at next login' : '<span class="ccp-mut">No</span>') +
        (am.user_status === 'closure_requested' ? row('Closure reason', dash(am.closure_reason)) : '') +
      '</dl></div>' +
      '<div class="ccp-section"><div class="ccp-sec-h">Activity</div><dl class="ccp-dl">' +
        row('Last login', u.last_login ? esc(fmtDate(u.last_login)) : '<span class="ccp-mut">never</span>') +
        row('Total logins', u.logins_count != null ? esc(u.logins_count) : '<span class="ccp-mut">0</span>') +
        row('Created', dash(fmtDate(u.created_at))) +
      '</dl></div>' +
      '<div class="ccp-section"><div class="ccp-sec-h">Actions</div><div class="ccp-actions">' + buttons + '</div>' +
      '<form class="ccp-confirm" id="ccp-confirm" hidden></form></div>' +
      '</div>';

    function clearBanner() { var b = box.querySelector('.ccp-banner'); if (b) b.parentNode.removeChild(b); }

    // Edit details.
    var form = document.getElementById('ccp-edit-form');
    var dl = document.getElementById('ccp-identity');
    var edit = document.getElementById('ccp-edit');
    function editing(on) { clearBanner(); form.hidden = !on; dl.hidden = on; edit.hidden = on; if (on) form.elements.given_name.focus(); }
    edit.addEventListener('click', function () { editing(true); });
    document.getElementById('ccp-edit-cancel').addEventListener('click', function () { editing(false); });
    wireSave(form, '/users/' + encodeURIComponent(u.user_id), function (saved) {
      // Redraw from the record the server read back, keeping the notice.
      saved.mfa = u.mfa;
      showDetail(box, saved, form.querySelector('.ccp-note').textContent);
    });

    // Actions.
    var confirmBox = document.getElementById('ccp-confirm');
    Array.prototype.forEach.call(box.querySelectorAll('[data-action]'), function (b) {
      b.addEventListener('click', function () {
        var a = ACTIONS.filter(function (x) { return x.id === b.getAttribute('data-action'); })[0];
        clearBanner();
        confirmBox.hidden = false;
        confirmBox.innerHTML = '<div class="ccp-confirm-h">' + esc(a.label) + '</div><div>' + a.text(u) + '</div>' +
          '<div class="ccp-actions"><button type="submit" class="ccp-btn' + (a.danger ? ' danger' : '') + '">' + esc(a.label) + '</button>' +
          '<button type="button" class="ccp-btn ghost" data-cancel>Cancel</button><span class="ccp-note"></span></div>';
        confirmBox.querySelector('[data-cancel]').addEventListener('click', function () { confirmBox.hidden = true; confirmBox.innerHTML = ''; });
        confirmBox.onsubmit = function (e) {
          e.preventDefault();
          var go = confirmBox.querySelector('button[type=submit]'); var note = confirmBox.querySelector('.ccp-note');
          var body = {}; if (confirmBox.elements.reason) body.reason = confirmBox.elements.reason.value;
          go.disabled = true; note.className = 'ccp-note'; note.textContent = 'Working…';
          api('POST', '/users/' + encodeURIComponent(u.user_id) + '/actions/' + a.id, body).then(function (data) {
            showDetail(box, data.user, data.message);
          }).catch(function (err) { go.disabled = false; note.className = 'ccp-note bad'; note.textContent = err.message; });
        };
        var first = confirmBox.querySelector('select, button[type=submit]'); if (first) first.focus();
      });
    });

    if (notice) {
      var n = document.createElement('div'); n.className = 'ccp-note ok ccp-banner'; n.setAttribute('role', 'status'); n.textContent = notice;
      box.insertBefore(n, box.firstChild);
      window.scrollTo(0, 0);
    }
  }

  // ---------- Recharge and Fleet profiles ----------

  var PROFILES = {
    recharge: {
      app: 'shell-recharge', title: 'Recharge profile', path: 'recharge',
      field: 'tariff', label: 'Tariff', value: function (am) { return (am.recharge || {}).tariff; },
      extra: function () { return ''; }
    },
    fleet: {
      app: 'shell-fleet', title: 'Fleet profile', path: 'fleet',
      field: 'fleetId', label: 'Fleet ID', value: function (am) { return (am.fleet || {}).fleetId; },
      extra: function (am) {
        var v = (am.fleet || {}).vehicles;
        return '<dl class="ccp-dl"><dt>Vehicles</dt><dd>' + dash(Array.isArray(v) ? v.join(', ') : v) + '</dd></dl>';
      }
    }
  };

  function profilePage(id, prof) {
    var idPath = 'users/' + encodeURIComponent(id);
    mount('<a class="ccp-back" href="' + esc(CFG.BASE_PATH + idPath) + '" data-nav="' + esc(idPath) + '">← Back to customer</a><div id="ccp-detail"><div class="ccp-loading">Loading…</div></div>');
    var box = document.getElementById('ccp-detail');
    api('GET', '/users/' + encodeURIComponent(id)).then(function (data) {
      var u = data.user;
      if (!hasApp(u, prof.app)) { box.innerHTML = '<div class="ccp-err">This customer has no ' + esc(prof.title) + ' in your scope.</div>'; return; }
      draw(u);
      function draw(user, notice) {
        var am = user.app_metadata || {};
        box.innerHTML = '<div class="ccp-card">' +
          '<div class="ccp-userhead"><div class="ccp-avatar">' + esc(initials(user.name, user.email)) + '</div>' +
          '<div><div class="ccp-uh-name">' + esc(prof.title) + '</div><div class="ccp-uh-email">' + dash(user.name) + ' · ' + esc(user.email || '') + '</div></div></div>' +
          '<form class="ccp-form ccp-section" id="ccp-prof-form"><div class="ccp-grid">' +
            input('given_name', 'Given name', user.given_name, { required: true }) +
            input('family_name', 'Family name', user.family_name, { required: true }) +
            input(prof.field, prof.label, prof.value(am), { max: 100 }) +
          '</div>' + prof.extra(am) +
          '<div class="ccp-actions"><button type="submit" class="ccp-btn">Save ' + esc(prof.title.toLowerCase()) + '</button><span class="ccp-note' + (notice ? ' ok' : '') + '">' + esc(notice || '') + '</span></div>' +
          '</form></div>';
        var form = document.getElementById('ccp-prof-form');
        wireSave(form, '/users/' + encodeURIComponent(id) + '/' + prof.path, function (saved) {
          draw(saved, form.querySelector('.ccp-note').textContent);
        });
      }
    }).catch(function (e) { box.innerHTML = '<div class="ccp-err">' + esc(e.message) + '</div>'; });
  }

  render();
})();
