'use strict';
const assert = require('node:assert/strict');
const { randomUUID, generateKeyPairSync, sign } = require('node:crypto');
const { Wallet } = require('ethers');
const fs = require('node:fs');
const {
  db,
  source,
  target,
  review,
  invoke,
  one,
  load,
  session,
  who,
  snapshot,
  resolve,
  partnerPayload,
  otp,
} = require('./reassign.cjs');
const { message, purpose } = require('../../src/services/recoveryConsent');
async function main() {
  assert.ok(
    (
      await one(
        `SELECT current_database()='ddc_transfer_test' AND current_user='ddc_fixture'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
    AND current_setting('unix_socket_directories')=$1 AS safe`,
        process.env.PGHOST
      )
    ).safe
  );
  for (const sql of fs
    .readFileSync('scripts/account-transfer/consent.sql', 'utf8')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean))
    await db.$executeRawUnsafe(sql);
  const wa = Wallet.createRandom(),
    wb = Wallet.createRandom();
  const [a, b] = await Promise.all(
    [
      [source, wa],
      [target, wb],
    ].map(([id, w]) => db.user.update({ where: { id }, data: { walletAddress: w.address } }))
  );
  const old = await session(a.email, source),
    prior = await session(b.email, target);
  otp.resetEmailOtpState();
  const before = await snapshot();
  const batch = randomUUID();
  const spec = {
    batch,
    source,
    target,
    environment: 'test',
    sourceEmail: a.email,
    targetEmail: b.email,
    mode: 'reassign',
  };
  const { plan, validUntil } = invoke('plan', spec);
  const operator = process.env.QA_LOCAL_OPERATOR || 'qa-operator';
  const request = {
    ...spec,
    plan,
    validUntil,
    review: { ...review, operator },
    keepTargetDisabled: true,
    confirmWalletReplacement: true,
  };
  const signer = generateKeyPairSync('ed25519');
  const env = process.env;
  Object.assign(env, {
    OPS_ADMIN_USERNAME: operator,
    OPS_ADMIN_PASSWORD: randomUUID(),
    OPS_DEMO_USERNAME: 'qa-demo',
    OPS_DEMO_PASSWORD: randomUUID(),
    DDC_RECOVERY_OPERATOR: operator,
    DDC_TRANSFER_WRITE: 'test',
    DDC_RECOVERY_REVIEW_PUBLIC_KEY: signer.publicKey.export({ type: 'spki', format: 'pem' }),
  });
  delete env.DDC_RECOVERY_CASE;
  const manual = process.argv.includes('--manual');
  const record = manual
    ? { request, issued: Date.now(), operator, proofType: 'manual-review-v1' }
    : {
        request,
        issued: Date.now(),
        operator,
        sourceSignature: await wa.signMessage(message(request, 'source')),
        targetSignature: await wb.signMessage(message(request, 'target')),
      };
  const stage = async (data, wrong = false) => {
    const doc = JSON.stringify(data);
    const sig = sign(
      null,
      Buffer.from(purpose + '\n' + doc),
      wrong ? generateKeyPairSync('ed25519').privateKey : signer.privateKey
    );
    await db.$executeRaw`INSERT INTO ddc_account_ops.recovery_cases (batch,document,attestation)
    VALUES (${batch}::uuid,${doc},${sig}) ON CONFLICT(batch) DO UPDATE SET document=excluded.document,attestation=excluded.attestation`;
  };
  await stage(record);
  const authority = generateKeyPairSync('ed25519');
  const { audience } = require('../../src/services/manualRecoveryReview');
  const reviewFields = {
    aud: audience,
    decision: 'approved',
    batch,
    environment: 'test',
    operator,
    source,
    target,
    sourceWallet: a.walletAddress,
    targetWallet: b.walletAddress,
    sourceRevision: a.sessionRevision,
    targetRevision: b.sessionRevision,
    documentHash: require('node:crypto')
      .createHash('sha256')
      .update(JSON.stringify(record))
      .digest('hex'),
    ticket: review.ticket,
    originalAccountEvidence: review.sourceProof,
    replacementEvidence: review.targetProof,
    walletReview: review.walletProof,
    sourceOwnershipVerified: true,
    originalHolderConsent: review.consent,
    originalHolderConsentVerified: true,
    reviewer: 'synthetic-identity-review',
    plan,
    database: process.env.DDC_TRANSFER_DATABASE,
    replacementBindingVerified: true,
    checkedAt: record.issued,
    expires: validUntil,
  };
  const stageReview = async (changes = {}, key = authority.privateKey) => {
    const document = JSON.stringify({ ...reviewFields, ...changes });
    const signature = sign(null, Buffer.from(audience + '\n' + document), key);
    await db.$executeRaw`INSERT INTO ddc_account_ops.manual_recovery_reviews(batch,document,signature)
      VALUES (${batch}::uuid,${document},${signature})
      ON CONFLICT(batch) DO UPDATE SET document=excluded.document,signature=excluded.signature`;
  };
  if (manual) {
    assert.ok(!('sourceSignature' in record || 'targetSignature' in record));
    env.DDC_QA_REVIEW_AUTHORITY = authority.publicKey.export({ type: 'spki', format: 'pem' });
    await stageReview();
    console.log('QA manual review, independent synthetic issuer, zero wallet signatures');
  }
  const express = require('express'),
    app = express();
  app.use(require('../../src/recoveryServer'));
  let code;
  const file = require.resolve('../../src/utils/email');
  require.cache[file] = {
    id: file,
    filename: file,
    loaded: true,
    exports: {
      sendLoginCodeEmail: async (email, v) => {
        assert.equal(email, b.email);
        code = v;
      },
    },
  };
  app.use(express.json());
  app.use('/api/auth', require('../../src/routes/authRoutes'));
  app.use('/api/ops', require('../../src/routes/opsAdminRoutes'));

  const http = require('supertest')(app);
  async function mail() {
    code = undefined;
    await http.post('/api/auth/email-code/send').send({ email: b.email }).expect(200);
    assert.ok(code);
    const r = await http
      .post('/api/auth/email-code/verify')
      .send({ email: b.email, code })
      .expect(200);
    return r.body.data.token;
  }
  const login = async (username, password) =>
    (await http.post('/api/ops/auth/login').send({ username, password }).expect(200)).body.data
      .token;
  const get = (path, token) =>
    http.get('/api/recovery/' + path).set('Authorization', 'Bearer ' + token);
  const post = (path, token, payload) =>
    http
      .post('/api/recovery/' + path)
      .set('Authorization', 'Bearer ' + token)
      .send(payload);
  await get('pending', prior).expect(404);
  env.DDC_RECOVERY_WORKER = 'true';
  await get('pending', prior).expect(404);
  env.DDC_RECOVERY_CASE = batch;
  await http
    .post('/api/recovery/initiate')
    .send({ junk: 'x'.repeat(1100) })
    .expect(413);
  await get('review?batch=other', prior).expect(400);
  while (Math.floor(Date.now() / 1000) * 1000 <= record.issued)
    await new Promise((r) => setTimeout(r, 50));
  const admin = await login(operator, env.OPS_ADMIN_PASSWORD),
    demo = await login('qa-demo', env.OPS_DEMO_PASSWORD);
  const earlier = await mail();
  await get('review', demo).expect(403);
  await get('review', earlier).expect(403);
  await get('pending', earlier).expect(404);
  await get('pending', admin).expect(401);
  const reviewCase = (await get('review', admin).expect(200)).body;
  const payload = { batch, digest: reviewCase.digest, accept: true };
  if (manual) {
    assert.ok(!('manualReview' in reviewCase));
    assert.equal(reviewCase.current, a.email);
    assert.equal(reviewCase.replacement, b.email);
    await post('initiate', admin, { ...payload, manualReview: true }).expect(400);
    const originalKey = env.DDC_QA_REVIEW_AUTHORITY;
    delete env.DDC_QA_REVIEW_AUTHORITY;
    await get('review', admin).expect(404);
    env.DDC_QA_REVIEW_AUTHORITY = env.DDC_RECOVERY_REVIEW_PUBLIC_KEY;
    await stageReview({}, signer.privateKey);
    await get('review', admin).expect(404);
    env.DDC_QA_REVIEW_AUTHORITY = originalKey;
    await get('review', admin).expect(404);
    for (const change of [
      { decision: 'pending' },
      { sourceOwnershipVerified: false },
      { originalHolderConsentVerified: false },
      { originalHolderConsent: 'unrelated' },
      { reviewer: operator.toUpperCase() },
      { plan: 'unrelated' },
      { database: 'unrelated' },
      { replacementBindingVerified: false },
      { expires: record.issued - 1 },
      { operator: 'other' },
      { source: target },
      { target: source },
      { environment: 'production' },
      { ticket: 'foreign' },
      { sourceRevision: 999 },
      { targetWallet: a.walletAddress },
      { documentHash: '0'.repeat(64) },
    ]) {
      await stageReview(change);
      await get('review', admin).expect(404);
      await post('initiate', admin, payload).expect(409);
    }
    await stageReview();
    console.log(
      'PASS manual receipt rejects self-approval, wrong issuer, stale identity, tampering and expiry'
    );
  }
  await post('execute', admin, payload).expect(404);
  await post('initiate', demo, payload).expect(403);
  await post('initiate', earlier, payload).expect(403);
  await post('initiate', admin, { ...payload, source }).expect(400);
  await post('initiate', admin, { ...payload, batch: randomUUID() }).expect(400);
  await post('initiate', admin, { ...payload, accept: false }).expect(400);
  await post('confirm', earlier, payload).expect(409);
  env.DDC_RECOVERY_OPERATOR = 'other';
  await post('initiate', admin, payload).expect(404);
  env.DDC_RECOVERY_OPERATOR = operator;
  // An operator session and a new destination email session cannot establish
  // ownership of the source. Exercise the actual order of the UI requests.
  const unsigned = { ...record };
  delete unsigned.proofType;
  delete unsigned.sourceSignature;
  delete unsigned.targetSignature;
  await stage(unsigned);
  await get('review', admin).expect(404);
  await post('initiate', admin, payload).expect(409);
  otp.resetEmailOtpState();
  const destinationOnly = await mail();
  await get('pending', destinationOnly).expect(404);
  await post('confirm', destinationOnly, payload).expect(409);
  assert.deepEqual(await load(source), a);
  assert.deepEqual(await load(target), b);
  assert.deepEqual(await snapshot(), before);
  assert.equal(await who(old), source);
  assert.equal(await who(destinationOnly), target);
  console.log(
    'PASS no wallet proofs: review 404, start 409, B login 200, pending 404, confirm 409; accounts unchanged'
  );
  await stage(record, true);
  await post('initiate', admin, payload).expect(409);
  for (const changes of [
    { sourceSignature: manual ? 'unexpected' : record.targetSignature },
    { targetSignature: null },
    { issued: record.issued - 1800000 },
    { operator: 'other' },
  ]) {
    await stage({ ...record, ...changes });
    await post('initiate', admin, payload).expect(409);
  }
  await stage(record);
  // A code requested before the operator started the case is still a valid
  // login challenge. It cannot grant consent for this later request.
  otp.resetEmailOtpState();
  code = undefined;
  await http.post('/api/auth/email-code/send').send({ email: b.email }).expect(200);
  assert.ok(code);
  await new Promise((r) => setTimeout(r, 25));
  await post('initiate', admin, payload).expect(200);
  const lateVerification = (
    await http.post('/api/auth/email-code/verify').send({ email: b.email, code }).expect(200)
  ).body.data.token;
  await get('pending', lateVerification).expect(404);
  await post('confirm', lateVerification, payload).expect(409);
  console.log('PASS stale OTP cannot approve a newly initiated case even if verified later');
  await post('initiate', admin, payload).expect(409);
  assert.equal((await get('review', admin).expect(200)).body.state, 'pending');
  await get('pending', old).expect(404);
  await get('pending', prior).expect(404);
  await get('pending', earlier).expect(404);
  await post('confirm', admin, payload).expect(401);
  await post('confirm', earlier, payload).expect(409);
  assert.deepEqual(await snapshot(), before);
  otp.resetEmailOtpState();
  await new Promise((r) => setTimeout(r, 20));
  const fresh = await mail();
  const pending = (await get('pending', fresh).expect(200)).body;
  assert.equal(pending.state, 'pending');
  if (manual) {
    assert.ok(!('manualReview' in pending));
    await db.$executeRaw`UPDATE ddc_account_ops.manual_recovery_reviews SET revoked_at=now()`;
    await get('pending', fresh).expect(404);
    await post('confirm', fresh, payload).expect(409);
    await db.$executeRaw`UPDATE ddc_account_ops.manual_recovery_reviews SET revoked_at=NULL`;
    await stageReview({ checkedAt: Date.now() });
    await post('confirm', fresh, payload).expect(409);
    await stageReview();
    assert.deepEqual(await snapshot(), before);
    console.log(
      'PASS no review metadata for B, revoked and reissued approvals refused after initiation'
    );
  }
  assert.equal(pending.digest, reviewCase.digest);
  assert.ok(!JSON.stringify(pending).includes(a.email));
  await post('confirm', fresh, { ...payload, accept: false }).expect(400);
  await post('confirm', fresh, { ...payload, target }).expect(400);
  console.log('PASS admin initiates, no direct admin execute, fresh post-initiation OTP required');
  const outstanding = await db.mcpToken.create({
    data: { userId: source, tokenHash: randomUUID(), tokenPrefix: 'qa', label: 'fixture' },
  });
  await post('confirm', fresh, payload).expect(409);
  await db.mcpToken.delete({ where: { id: outstanding.id } });
  // Data drift after the users signed must invalidate their original consent.
  await db.$executeRaw`UPDATE "User" SET name='changed' WHERE id=${source}`;
  await post('confirm', fresh, payload).expect(409);
  assert.equal((await load(source)).email, a.email);
  await db.$executeRaw`UPDATE "User" SET name=${a.name} WHERE id=${source}`;
  console.log('PASS disabled worker, wrong operator, grant conflict, stale data and body limit');

  await post('confirm', fresh, { ...payload, digest: '0'.repeat(64) }).expect(409);
  await db.$executeRaw`UPDATE ddc_account_ops.recovery_cases SET revoked_at=now()`;
  await post('confirm', fresh, payload).expect(409);
  await db.$executeRaw`UPDATE ddc_account_ops.recovery_cases SET revoked_at=NULL`;
  console.log('PASS access boundaries, fresh OTP, verified case, revocation and tampering');
  // Abort the last statement, after the transaction has updated both users.
  await db.$executeRawUnsafe(
    'ALTER TABLE ddc_account_ops.recovery_cases ADD CONSTRAINT qa_abort CHECK (executed_at IS NULL)'
  );
  await post('confirm', fresh, payload).expect(503);
  assert.deepEqual(await load(source), a);
  assert.deepEqual(await load(target), b);
  assert.equal(await who(old), source);
  assert.equal(await who(prior), target);
  await db.$executeRawUnsafe('ALTER TABLE ddc_account_ops.recovery_cases DROP CONSTRAINT qa_abort');
  const results = await Promise.all([
    post('confirm', fresh, payload),
    post('confirm', fresh, payload),
  ]);
  console.log(
    'Parallel responses',
    results.map((r) => r.status)
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  await post('confirm', fresh, payload).expect(403);
  assert.equal(await who(old), 401);
  assert.equal(await who(prior), 403);
  assert.equal(await who(fresh), 403);
  otp.resetEmailOtpState();
  const after = await mail();
  assert.equal(await who(after), source);
  const retained = await load(source);
  assert.equal(retained.sessionRevision, 1);
  assert.equal(retained.walletAddress, b.walletAddress);
  assert.equal(retained.totalPoints, a.totalPoints);
  assert.equal(partnerPayload(retained).sub, source);
  assert.equal(await resolve(b), source);
  assert.ok((await load(target)).disabledAt);
  assert.deepEqual(await snapshot(), before);
  console.log(
    'PASS last statement rollback, single commit, old sessions 401/403, new OTP -> A, balances and business rows'
  );
  const receipt = invoke('status', { batch, environment: 'test' });
  assert.equal(receipt.state, 'applied');
  const rolled = invoke('rollback', { ...request, result: receipt.result });
  assert.equal(rolled.state, 'rolled_back');
  assert.equal(await who(after), 401);
  assert.equal(await who(old), 401);
  assert.equal(await resolve(a), source);
  assert.equal(await resolve(b), target);
  await post('confirm', fresh, payload).expect(401);
  console.log('PASS operator rollback, no reactivation or replay');
}
main()
  .catch((e) => {
    console.error(e.message, e.stack?.split('\n').slice(1, 4).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    await require('../../src/utils/prisma').$disconnect();
  });
