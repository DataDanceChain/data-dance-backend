const crypto = require('node:crypto');
const prisma = require('../utils/prisma');
const { publicBaseUrl, appPublicUrl } = require('../constants/lifeContext');
const { cleanName, cleanEmail, cleanRedirects, DeveloperClientError } = require('./ssoDeveloperClient');

const enabled = () => process.env.DDC_DEVELOPER_SANDBOX === 'on';
const playground = 'ddc_sandbox_playground';
const owned = id => typeof id === 'string' && /^ddc_sbx_[\w-]{24}$/.test(id);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const secret = () => 'ddc_sbx_secret_' + crypto.randomBytes(32).toString('base64url');
const fail = (status, code, message) => { throw new DeveloperClientError(status, code, message); };

function callback() {
  const url = process.env.DDC_SANDBOX_PLAYGROUND_REDIRECT_URI;
  if (!url || !process.env.APP_PUBLIC_URL) return null;
  if (url !== new URL('/developers/', appPublicUrl()).href) return null;
  return cleanRedirects([url])[0];
}

function callbacks(values) {
  const uris = cleanRedirects(values);
  for (const uri of uris) {
    const params = new URL(uri).searchParams;
    if (['error', 'code', 'state', 'iss'].some(key => params.has(key))) {
      fail(400, 'invalid_redirect_uri', 'Callback must not contain reserved OAuth response fields.');
    }
  }
  return uris;
}

function endpoints() {
  const issuer = publicBaseUrl() + '/sandbox';
  return {
    environment: 'sandbox', issuer, scopes: ['sso:identity'],
    authorization_endpoint: issuer + '/oauth/authorize',
    token_endpoint: issuer + '/oauth/token',
    revocation_endpoint: issuer + '/oauth/revoke',
    resource: issuer + '/partner/sso',
    userinfo_endpoint: issuer + '/partner/sso/me',
  };
}

function present(row) {
  return {
    ...endpoints(), client_id: row.clientId, client_name: row.clientName,
    redirect_uris: row.redirectUris, enabled: row.enabled, created_at: row.createdAt,
    kind: 'developer', managed: false, token_endpoint_auth_method: 'client_secret_post',
  };
}

async function list(owner) {
  const rows = await prisma.$queryRaw`SELECT "clientId","clientName","redirectUris",enabled,"createdAt"
    FROM "DeveloperSandboxClient" WHERE "ownerUserId"=${owner} ORDER BY "createdAt"`;
  return rows.map(present);
}

async function create(owner, body) {
  endpoints(); // Resolve trusted configuration before issuing a one-time secret.
  const name = cleanName(body.client_name);
  cleanEmail(body.contact_email);
  const uris = callbacks(body.redirect_uris);
  const key = secret();
  const id = 'ddc_sbx_' + crypto.randomBytes(18).toString('base64url');
  const [row] = await prisma.$queryRaw`INSERT INTO "DeveloperSandboxClient"
    ("clientId","clientName","ownerUserId","redirectUris","secretHash")
    VALUES (${id},${name},${owner},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(uris)}::jsonb)),${digest(key)}) RETURNING *`;
  return { ...present(row), client_secret: key };
}

// Changing settings invalidates all outstanding codes and tokens, even across disable/re-enable.
async function change(owner, body, rotate) {
  if (!enabled()) fail(404, 'not_found', 'Sandbox unavailable.');
  endpoints();
  if (!rotate && body.enabled !== undefined && typeof body.enabled !== 'boolean') {
    fail(400, 'invalid_request', 'enabled must be true or false.');
  }
  const key = rotate ? secret() : null;
  const uris = rotate ? null : callbacks(body.redirect_uris);
  const [row] = await prisma.$queryRaw`UPDATE "DeveloperSandboxClient" SET
    "secretHash"=coalesce(${key && digest(key)}::text,"secretHash"),
    "redirectUris"=CASE WHEN ${rotate}::boolean THEN "redirectUris" ELSE ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(uris || [])}::jsonb)) END,
    enabled=coalesce(${rotate ? null : body.enabled ?? null}::boolean,enabled), revision=revision+1
    WHERE "clientId"=${body.client_id} AND "ownerUserId"=${owner} RETURNING *`;
  if (!row) fail(404, 'not_found', 'This client is not on this account.');
  return rotate ? { ...present(row), client_secret: key } : present(row);
}

async function lookup(id) {
  if (id === playground && callback()) {
    return { clientId: id, redirectUris: [callback()], clientName: 'DDC Playground', revision: 0 };
  }
  if (!owned(id)) return null;
  const [row] = await prisma.$queryRaw`SELECT * FROM "DeveloperSandboxClient"
    WHERE "clientId"=${id} AND enabled`;
  return row;
}

module.exports = { enabled, playground, callback, owned, digest, endpoints, list, create, change, lookup };
