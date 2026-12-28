'use strict';

const { createHash } = require('node:crypto');
const { isMailbox, normalizeEmail } = require('../utils/emailMask');

// Dedicated confidential clients. Do not borrow the engagement app's X credentials
// or start a second wallet connection to prove control of a social account.
const providers = {
  google: {
    prefix: 'DDC_BACKUP_GOOGLE',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    profile: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email',
  },
  twitter: {
    prefix: 'DDC_BACKUP_X',
    authorize: 'https://x.com/i/oauth2/authorize',
    token: 'https://api.x.com/2/oauth2/token',
    profile: 'https://api.x.com/2/users/me',
    scope: 'tweet.read users.read',
  },
};

function requireProof(valid) {
  if (!valid) throw new Error('BACKUP_SOCIAL_DENIED');
}

function validText(text, maxLength) {
  return typeof text === 'string' && text.length <= maxLength && /^[!-~]+$/.test(text);
}

// Caller supplies the registered server callback, never a return URL from the browser.
// The route also owns one-use state, provider selection and session binding.
function validateFlow(verifier, redirectUri) {
  requireProof(typeof verifier === 'string' && /^[a-zA-Z0-9._~-]{43,128}$/.test(verifier));
  requireProof(validText(redirectUri, 2048) && URL.canParse(redirectUri));
  const uri = new URL(redirectUri);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname);
  requireProof(uri.protocol === 'https:' || (local && uri.protocol === 'http:'));
  requireProof(!uri.username && !uri.password && !redirectUri.includes('#'));
}

function createSocial({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  function settings(provider) {
    if (typeof provider !== 'string' || !Object.hasOwn(providers, provider)) return null;
    const endpoints = providers[provider];
    const id = env[endpoints.prefix + '_CLIENT_ID'];
    const secret = env[endpoints.prefix + '_CLIENT_SECRET'];
    if (!validText(id, 512) || id.includes(':') || !validText(secret, 1024)) return null;
    return { ...endpoints, id, secret };
  }

  function available(provider) {
    return Boolean(settings(provider)) && typeof fetchImpl === 'function';
  }

  function url({ provider, state, verifier, redirectUri }) {
    requireProof(available(provider));
    validateFlow(verifier, redirectUri);
    requireProof(typeof state === 'string' && /^[a-zA-Z0-9._~-]{20,512}$/.test(state));
    const config = settings(provider);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: config.id,
      redirect_uri: redirectUri,
      scope: config.scope,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    if (provider === 'google') params.set('prompt', 'select_account');
    return config.authorize + '?' + params.toString();
  }

  async function request(endpoint, options) {
    const response = await fetchImpl(endpoint, { ...options, redirect: 'error' });
    requireProof(response.ok);
    const data = await response.json();
    requireProof(data && !data.error && !data.errors);
    return data;
  }

  async function exchange({ provider, code, verifier, redirectUri }) {
    requireProof(available(provider) && validText(code, 4096));
    validateFlow(verifier, redirectUri);
    const config = settings(provider);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (provider === 'twitter') {
      headers.Authorization = 'Basic ' + Buffer.from(config.id + ':' + config.secret).toString('base64');
    } else {
      body.set('client_id', config.id);
      body.set('client_secret', config.secret);
    }

    try {
      // The only accepted bearer comes directly from a server-to-server exchange.
      // Never accept an access token, decoded ID token or identity from the front end.
      const signal = AbortSignal.timeout(10000);
      const token = await request(config.token, { method: 'POST', body, headers, signal });
      requireProof(typeof token.token_type === 'string' && /^bearer$/i.test(token.token_type));
      requireProof(validText(token.access_token, 8192));
      const profile = await request(config.profile, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token.access_token },
        signal,
      });
      if (provider === 'twitter') {
        const id = profile.data?.id;
        requireProof(typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id));
        return { subject: id };
      }
      requireProof(validText(profile.sub, 255) && profile.email_verified === true);
      requireProof(typeof profile.email === 'string' && isMailbox(profile.email));
      return { subject: profile.sub, email: normalizeEmail(profile.email) };
    } catch {
      // Provider response bodies, credentials and transport errors never leave this boundary.
      throw new Error('BACKUP_SOCIAL_DENIED');
    }
  }

  return { available, url, exchange };
}

module.exports = { createSocial };
