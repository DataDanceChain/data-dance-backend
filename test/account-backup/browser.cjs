'use strict';
// Run only via test/account-transfer/run.sh. All identities and keys are ephemeral.
const dir = require('node:path').resolve(process.env.DDC_WALLET_QA_ROOT),
  B = process.cwd(),
  req = (m) => require(m);
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const express = req('express'),
  jwt = req('jsonwebtoken'),
  esbuild = require(dir + '/node_modules/esbuild');
assert.equal(process.env.NODE_ENV, 'test');
Object.assign(process.env, {
  DDC_SHARED_AUTH_STATE: 'true',
  DDC_BACKUP_LOGIN: 'true',
  DDC_BACKUP_CALLBACK_ORIGIN: 'https://local.invalid',
  JWT_SECRET: require('node:crypto').randomBytes(48).toString('hex'),
  DDC_BACKUP_GOOGLE_CLIENT_ID: 'client',
  DDC_BACKUP_GOOGLE_CLIENT_SECRET: 'fixture',
  DDC_BACKUP_X_CLIENT_ID: 'client',
  DDC_BACKUP_X_CLIENT_SECRET: 'fixture',
});
const db = require(B + '/src/utils/prisma');
const { createSocial } = require(B + '/src/services/backupSocial');
const social = createSocial({
  fetchImpl: async (url, o) =>
    Response.json(
      o.method === 'POST'
        ? { access_token: 'fixture', token_type: 'Bearer' }
        : url.includes('api.x.com')
        ? { data: { id: '1234567890' } }
        : { sub: 'synthetic', email: 'google@example.invalid', email_verified: true }
    ),
});
const email = {};
const { Wallet } = require(dir + '/node_modules/ethers');
const { verifyMessage } = require(dir + '/node_modules/ethers');
const { randomUUID } = require('node:crypto');
const original = Wallet.createRandom(),
  other = Wallet.createRandom();
const app = express();
const source = '11111111-1111-4111-8111-111111111111';
const html =
  '<!doctype html><html><head><style>body{margin:0;background:var(--ion-background-color,#f6f4f0);color:var(--ion-text-color,#1c1917)}</style><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link href="/style.css" rel="stylesheet"></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
app.use(
  '/api/account-security',
  require(B + '/src/routes/accountSecurity')({
    social,
    send: async (to, code, purpose) => {
      email[purpose] = code;
    },
  })
);
app.get(
  '/api/users/me',
  require(B + '/src/middlewares/authMiddleware').protect,
  require(B + '/src/controllers/userController').getMe
);
let server, browser;
async function main() {
  const [g] =
    await db.$queryRaw`SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture' AND current_setting('listen_addresses')='' AND inet_server_addr() IS NULL AND current_setting('unix_socket_directories')=${process.env.PGHOST} AS safe`;
  assert.ok(g.safe);
  // Exercise the actual migration on this empty, disposable table.
  assert.deepEqual(await db.$queryRawUnsafe('SELECT * FROM "AccountBackup"'), []);
  await db.$executeRawUnsafe('DROP TABLE "AccountBackup"');

  require('node:child_process').execFileSync(
    'node_modules/.bin/prisma',
    [
      'db',
      'execute',
      '--schema',
      'prisma/schema.prisma',
      '--file',
      'prisma/migrations/20261228144500_backup_login/migration.sql',
    ],
    { stdio: 'pipe' }
  );
  await db.user.update({ where: { id: source }, data: { walletAddress: original.address } });
  const bundle = await esbuild.build({
    stdin: {
      resolveDir: dir,
      loader: 'tsx',
      contents: `
 import './src/theme/variables.css';
 import {createRoot} from 'react-dom/client';
 import i18next from 'i18next';
 import {initReactI18next} from 'react-i18next';
 import AccountSecurity from './src/pages/user/AccountSecurity';
 import {createBackupAdapter} from './src/services/auth/backupLogin';
 import {setToken} from './src/services/api';
 i18next.use(initReactI18next).init({lng:'en',resources:{en:{translation:{}}}});
 window.changeLanguage=(lang)=>i18next.changeLanguage(lang);
 const loginOnly=location.pathname==='/login';
 if(!loginOnly)setToken(window.fixture);
 const adapter=createBackupAdapter(loginOnly?{loginOnly,onSignIn:async(verify)=>{const {token,user}=await verify();
 const profile=await (await fetch('/api/users/me',{headers:{Authorization:'Bearer '+token}})).json();
 document.body.dataset.success=String(profile.data?.user.id===user.id&&profile.data.user.walletAddress===user.walletAddress&&user.walletAddress==='${original.address}'&&user.id==='${source}');
 }}:{loginOnly,uuid:'${source}'});
 createRoot(document.querySelector('#root')).render(<AccountSecurity adapter={adapter} loginOnly={loginOnly} onBack={()=>{}}/>)
 `,
    },
    plugins: [
      {
        name: 'isolated',
        setup(b) {
          b.onLoad({ filter: /config\/environment\.ts$/ }, async (a) => ({
            loader: 'ts',
            contents: require('fs')
              .readFileSync(a.path, 'utf8')
              .replace(/development:\s*'[^']*'/g, 'development:location.origin+"/api"'),
          }));
        },
      },
    ],
    define: { __DDC_WALLET_ENV__: '{}', 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    jsx: 'automatic',
    bundle: true,
    write: false,
    outdir: __dirname + '/virtual',
    logLevel: 'silent',
  });
  app.get('/app.js', (req, res) =>
    res.type('js').send(bundle.outputFiles.find((f) => f.path.endsWith('.js')).text)
  );
  app.get('/style.css', (req, res) =>
    res.type('css').send(bundle.outputFiles.find((f) => f.path.endsWith('.css')).text)
  );
  app.get(['/settings', '/login'], (req, res) => res.send(html));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.DDC_QA_CHROME });
  const fresh = async (login) => {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    c.setDefaultTimeout(3800);
    await c.route('**/*', (r) => {
      const url = new URL(r.request().url());
      if (url.origin === origin) return r.continue();
      if (['accounts.google.com', 'x.com'].includes(url.hostname)) {
        const cb = new URL(url.searchParams.get('redirect_uri'));
        return r.fulfill({
          status: 302,
          headers: { location: origin + cb.pathname + '?code=test&state=' + url.searchParams.get('state') },
        });
      }
      console.log('denied other origin', url.hostname);
      return r.abort();
    });
    const page = await c.newPage();
    page.on('response', (r) => console.log('HTTP', new URL(r.url()).pathname, r.status()));
    page.on('pageerror', (e) => console.log('browser exception', e.name));
    if (!login)
      await page.addInitScript((v) => {
        window.fixture = v;
      }, jwt.sign({ id: source, ver: 2 }, process.env.JWT_SECRET, { expiresIn: '1h' }));
    await page.goto(origin + (login ? '/login' : '/settings'));
    return page;
  };
  const bind = await fresh(false);
  for (const login of [false, true]) {
    let i = 0;
    for (const name of ['Backup email', 'Google', 'X (Twitter)']) {
      await db.$executeRawUnsafe('DELETE FROM "DdcAuthWindow"');
      const page = login ? await fresh(true) : bind;
      const next = i ? page.waitForEvent('popup') : null;
      await page
        .getByRole('button', { name: new RegExp(name.split(' ')[0]) })
        .first()
        .click();
      if (i === 0) await page.locator('input[type=email]').fill('backup@example.invalid');
      if (!login || i === 0) await page.locator('button[type=submit]').click();
      let code;
      if (i) {
        const popup = await next;
        code = await popup.locator('strong').textContent();
      }
      await page.locator('input[inputmode=numeric]').first().waitFor();
      await page
        .locator('input[inputmode=numeric]')
        .first()
        .fill(code || email[login ? 'login' : 'bind']);
      if (!login) await page.locator('input[inputmode=numeric]').nth(1).fill(email.approve);
      await page.locator('button[type=submit]').click();
      if (login) {
        await page.waitForSelector('body[data-success=true]', { state: 'attached' });
        await page.context().close();
        const user = await db.user.findUnique({ where: { id: source } });
        assert.equal(user.walletAddress, original.address);
        // Positive control. The signer remains in the harness, never in the browser.
        const message = () => 'DDC offline QA only. No authorization. ' + randomUUID();
        const challenge = message();
        assert.notEqual(verifyMessage(challenge, await other.signMessage(challenge)), user.walletAddress);
        const signature = await original.signMessage(challenge);
        assert.equal(verifyMessage(challenge, signature), user.walletAddress);
        assert.notEqual(verifyMessage(message(), signature), user.walletAddress);
        console.log(
          'PASS original synthetic signer, wrong signer denied, fresh challenge rejects stale signature'
        );
      } else await page.getByText('Linked', { exact: true }).nth(i).waitFor();
      console.log(
        'PASS',
        name,
        login ? 'new browser session plus protected same owner and stored address' : 'bind via browser'
      );
      i++;
    }
  }
  const signin = await fresh(true);
  await signin.getByRole('button', { name: /Google/ }).waitFor();
  for (const [label, page] of [
    ['signin', signin],
    ['linked', bind],
  ]) {
    for (const locale of ['zh-TW', 'en', 'ko', 'ja']) {
      await page.evaluate(async (lang) => {
        await window.changeLanguage(lang);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }, locale);
      if (process.env.DDC_QA_SCREENS)
        await page.screenshot({
          path: process.env.DDC_QA_SCREENS + '/' + locale + '-integrated-' + label + '.png',
        });
      for (const width of [320, 390, 768]) {
        await page.setViewportSize({ width, height: 640 });
        assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      }
      await page.setViewportSize({ width: 390, height: 844 });
    }
  }
  console.log('PASS 4 locales, 3 widths, backup login and bound account');
}
main()
  .catch((e) => {
    console.error(
      e.name,
      'Local browser test failed',
      e.stack?.split('\n').find((l) => l.includes('browser.cjs:'))
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await browser?.close();
    server?.close();
    await db.$disconnect();
  });
