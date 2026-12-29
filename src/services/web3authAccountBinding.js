// Only verified claims and the address proven by assertWalletBound may enter this boundary.
// Keep account persistence and legacy migration independent of token parsing and key retrieval.
const { isAddress } = require('ethers');
const { EMAIL_OTP_AUTH_TYPE } = require('./emailOtpLogin');
const { isMailbox, normalizeEmail } = require('../utils/emailMask');

module.exports = function createAccountBinding({ getConfig, isVerifierAllowed, EXTERNAL_WALLET_VERIFIER, fail, logger }) {
  function isOrganization(user) {
    return Boolean(user && (user.userType === 'organization' || user.isOrganization));
  }

  function sameAddress(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
  }

  function guardAccount(user) {
    if (user.disabledAt) throw fail('ACCOUNT_DISABLED', 'This account has been disabled');
    if (isOrganization(user)) throw fail('ORG_NOT_ALLOWED', 'Organization accounts cannot use Web3Auth');
  }

  /**
   * Does the token PROVE the candidate row's wallet? A row with a NULL wallet proves nothing and
   * is NOT "consistent": most legacy rows have no wallet, and treating that as consistency was
   * what let an IdP-asserted e-mail alone claim someone else's account.
   */
  function walletConsistent(candidate, walletAddress) {
    return Boolean(walletAddress) && sameAddress(candidate && candidate.walletAddress, walletAddress);
  }

  /**
   * The e-mail column is NOT NULL; the legacy frontend stored `verifierId` there when the
   * provider released no e-mail (X: `twitter|<id>`). Mirror that so legacy rows are found.
   */
  function accountEmailFor(identity) {
    return identity.email || identity.verifierId;
  }

  /**
   * A provider-proven address may replace a placeholder (`twitter|<id>`) without a second code.
   * A typed address never arrives here. Another account already holding the mailbox keeps it.
   */
  async function bindProvenEmail(db, user, identity) {
    const proven = normalizeEmail(identity && identity.email);
    if (!user || !isMailbox(proven) || isMailbox(user.email)) return user;
    const taken = await db.user.findFirst({
      where: {
        email: { equals: proven, mode: 'insensitive' },
        NOT: { id: user.id },
      },
    });
    if (taken) return user;
    const updated = await db.user.updateMany({
      where: { id: user.id, email: user.email },
      data: { email: proven },
    });
    if (updated.count !== 1) return user;
    return db.user.findUnique({ where: { id: user.id } });
  }

  function defaultName(identity, accountEmail) {
    if (identity.name) return identity.name;
    if (identity.email) return identity.email.split('@')[0];
    return accountEmail && accountEmail.includes('@') ? accountEmail.split('@')[0] : 'User';
  }

  // ---------------------------------------------------------------------------
  // Network re-bind (WEB3AUTH_NETWORK_REBIND=on; Sapphire devnet -> mainnet, phase 1)
  // ---------------------------------------------------------------------------
  //
  // A Web3Auth network switch changes every connection name (…-sapphire-devnet → …-sapphire-mainnet)
  // and every derived wallet, so no legacy account matches its owner's first new-network token:
  // the pair misses, the stored wallet is not the proven one (wallet_mismatch), and the e-mail
  // route needs an `email_verified` claim Web3Auth tokens never carry. The re-bind is the narrow
  // way back, and it only exists for accounts scripts/mainnetSwitch.js --apply recorded in
  // Web3AuthNetworkRebind (status `pending`):
  //
  //   - the connection is in WEB3AUTH_REBIND_VERIFIERS (and WEB3AUTH_ALLOWED_VERIFIERS);
  //   - an account found by an e-mail-shaped key needs a connection in
  //     WEB3AUTH_EMAIL_TRUSTED_VERIFIERS — one that verifies the address itself, which is what
  //     `email_verified` would have said. That holds whether the token carried the address as an
  //     `email` claim or as its verifierId: the shape of the key that matched decides, not the
  //     claim it came from. Only an account found by an exact non-e-mail verifierId (X:
  //     `twitter|<id>`) needs just the first list;
  //   - the e-mail must name exactly one account (case-insensitively), the account must be an
  //     unlinked, enabled, non-organization `web3auth` row;
  //   - walletPolicy `replace` (a Web3Auth-derived address of the old network): the address the
  //     token PROVES replaces it, the old one stays in the record — but only while the account still
  //     holds the archived address (or none); `keep` (a server-held key or an external wallet): the
  //     wallet is never touched.
  //
  // External wallets ("same account, never a duplicate"):
  //   - a recorded account found by the wallet the token proves is the ordinary wallet route; the
  //     record is then closed with the wallet kept;
  //   - a wallet a re-bind REPLACED is never a login credential again. Before P0 a legacy row's
  //     wallet came from the request body, so the archived address may belong to someone who
  //     squatted the e-mail, not to its owner. A token proving such an address gets
  //     IDENTITY_CONFLICT `replaced_wallet` — no login, and no duplicate account either. A real
  //     external-wallet owner is kept by listing the account in --keep-wallet-ids before --apply
  //     (walletPolicy `keep`), or handled by support.
  //
  // Accounts that once logged in through two connections with one e-mail (legacy accounts were
  // e-mail keyed) stay reachable through both while both verify e-mail: after the first re-bind,
  // a second e-mail-trusted connection with the same address logs in without changing the pair or
  // the wallet. Nothing of this applies to accounts created on the new network.

  const REBIND_STATUS = { PENDING: 'pending', REBOUND: 'rebound' };

  function rebindConflict(reason, candidate, identity, candidateBy) {
    logger.warn('identity_conflict', {
      reason,
      candidateBy,
      candidateUserId: candidate && candidate.id,
      verifier: identity.verifier,
      route: 'network_rebind',
    });
    return fail('IDENTITY_CONFLICT', 'This login cannot be linked to the existing account automatically', {
      reason,
      candidateUserId: candidate && candidate.id,
    });
  }

  function sameEmail(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
  }

  /**
   * Google, email-passwordless, and Apple verify the mailbox they release.
   * X and an external wallet do not, so they must not claim an email-code account.
   */
  function provesMailbox(verifier) {
    const value = String(verifier || '').toLowerCase();
    if (!value || value === EXTERNAL_WALLET_VERIFIER) return false;
    if (value.includes('twitter') || value.includes('x.com')) return false;
    if (value.includes('google')) return true;
    if (value.includes('passwordless')) return true;
    if (value.includes('apple')) return true;
    return false;
  }

  /**
   * An email-code registration has no key yet. A later Web3Auth login may write its proven
   * address onto that row only: same mailbox, no wallet, no prior link, and a connection
   * that verifies the mailbox. Any older account stays on the ordinary rules.
   */
  function canAttachEmailOtpAccount(candidate, identity, walletAddress, candidateBy) {
    if (!candidate || candidate.authType !== EMAIL_OTP_AUTH_TYPE) return false;
    if (candidate.walletAddress || candidate.web3authVerifier || candidate.web3authVerifierId) return false;
    if (candidateBy !== 'email') return false;
    if (!identity.email || !sameEmail(identity.email, candidate.email)) return false;
    if (!provesMailbox(identity.verifier)) return false;
    return Boolean(walletAddress) && isAddress(walletAddress);
  }

  const DEFAULT_CONFLICT_MESSAGE = 'This login cannot be linked to the existing account automatically';

  /**
   * User-facing description of how an existing account logs in, so a same-mailbox conflict can
   * guide the owner back to their original sign-in method without exposing internal verifier IDs.
   */
  function loginMethodFor(candidate) {
    if (!candidate) return null;
    const verifier = String(candidate.web3authVerifier || '').toLowerCase();
    if (verifier) {
      if (verifier === EXTERNAL_WALLET_VERIFIER) return { method: 'external_wallet', label: 'your wallet' };
      if (verifier.includes('google')) return { method: 'google', label: 'Google' };
      if (verifier.includes('apple')) return { method: 'apple', label: 'Apple' };
      if (verifier.includes('passwordless')) return { method: 'email', label: 'Email' };
      if (verifier.includes('twitter') || verifier.includes('x.com')) return { method: 'twitter', label: 'X' };
      return null;
    }
    if (candidate.authType === 'traditional') return { method: 'password', label: 'email and password' };
    if (candidate.authType === EMAIL_OTP_AUTH_TYPE) return { method: 'email_otp', label: 'email verification code' };
    return null;
  }

  /**
   * Only reveal the existing account's sign-in method when the incoming token comes from an allowed
   * connection that actually proves ownership of the mailbox (never for an unverified email claim).
   */
  function conflictGuidance(cfg, reason, candidate, identity, candidateBy) {
    if (candidateBy !== 'email' || identity?.emailVerified !== true || !cfg.allowedVerifiers.length) return null;
    if (reason !== 'candidate_already_linked' && reason !== 'candidate_not_web3auth') return null;
    if (!identity.email || !sameEmail(identity.email, candidate.email)) return null;
    if (!isVerifierAllowed(cfg, identity.verifier) || !provesMailbox(identity.verifier)) return null;
    const info = loginMethodFor(candidate);
    if (!info) return null;
    return {
      existingLoginMethod: info.method,
      message: `This email is already registered with ${info.label}. Please sign in with ${info.label} instead.`,
    };
  }

  /** Close a pending record after the account was linked on another route (wallet kept). */
  async function closeRebindRecord(db, userId, identity, address) {
    await db.web3AuthNetworkRebind.updateMany({
      where: { userId, status: REBIND_STATUS.PENDING },
      data: {
        status: REBIND_STATUS.REBOUND,
        newVerifier: identity.verifier,
        newVerifierId: identity.verifierId,
        newAddress: address || null,
        reboundAt: new Date(),
      },
    });
  }

  /**
   * The re-bind itself. Returns `{ user, action: 'rebound' }`, `{ user, action: 'login' }` (second
   * e-mail-trusted connection), throws IDENTITY_CONFLICT, or returns null to let the ordinary
   * checks decide (they then refuse or link exactly as without the switch).
   */
  async function networkRebind(db, cfg, { candidate, candidateBy, record, identity, walletAddress, ambiguousEmail }) {
    const unlinked = candidate.web3authVerifier == null && candidate.web3authVerifierId == null;
    const emailTrusted = cfg.emailTrustedVerifiers.includes(identity.verifier);

    if (record.status === REBIND_STATUS.REBOUND) {
      // The token proves the wallet the account holds now (an external wallet that was kept while
      // the account re-bound through a social connection): the cryptographic route, as always.
      if (
        candidateBy === 'wallet' &&
        !unlinked &&
        walletConsistent(candidate, walletAddress) &&
        isVerifierAllowed(cfg, identity.verifier)
      ) {
        logger.info('identity_kept_wallet_login', { userId: candidate.id, verifier: identity.verifier });
        return { user: candidate, action: 'login' };
      }
      // Second connection, same verified e-mail, on an account the first re-bind linked to an
      // e-mail-trusted connection. Anything else falls through to candidate_already_linked.
      if (
        candidateBy === 'email' &&
        !ambiguousEmail &&
        !unlinked &&
        emailTrusted &&
        isVerifierAllowed(cfg, identity.verifier) &&
        cfg.emailTrustedVerifiers.includes(candidate.web3authVerifier) &&
        candidate.web3authVerifier !== identity.verifier &&
        sameEmail(identity.email, candidate.email)
      ) {
        logger.info('identity_secondary_email_login', {
          userId: candidate.id,
          verifier: identity.verifier,
          linkedVerifier: candidate.web3authVerifier,
        });
        return { user: candidate, action: 'login' };
      }
      return null;
    }

    // pending
    if (candidateBy === 'wallet') return null; // the token proves the stored wallet: ordinary route
    if (candidate.authType !== 'web3auth' || !unlinked) return null;
    if (!cfg.rebindVerifiers.includes(identity.verifier)) return null;
    if (ambiguousEmail) throw rebindConflict('ambiguous_email', candidate, identity, candidateBy);
    if (!isVerifierAllowed(cfg, identity.verifier)) {
      throw rebindConflict('verifier_not_in_allowlist', candidate, identity, candidateBy);
    }
    // The key that found the account was its e-mail column (exactly or case-insensitively), so
    // the account is found by an e-mail-shaped key whenever that column holds an address — also
    // when the token carried the address as its verifierId and had no `email` claim.
    const emailKeyed = candidateBy === 'email' || (typeof candidate.email === 'string' && candidate.email.includes('@'));
    if (emailKeyed && !emailTrusted) throw rebindConflict('email_not_trusted', candidate, identity, candidateBy);

    // Replace only the address the record archived (or an empty slot). A wallet bound after the
    // apply by another path (a signed bind, a partner payout bind) is not an old-network address.
    const replace =
      record.walletPolicy === 'replace' &&
      (!candidate.walletAddress || sameAddress(candidate.walletAddress, record.oldAddress));
    if (replace && !walletAddress) throw rebindConflict('rebind_no_wallet_proof', candidate, identity, candidateBy);
    if (replace) {
      const holder = await db.user.findFirst({
        where: { walletAddress: { equals: walletAddress, mode: 'insensitive' }, id: { not: candidate.id } },
      });
      if (holder) throw rebindConflict('wallet_in_use', candidate, identity, candidateBy);
    }

    const now = new Date();
    const newAddress = replace ? walletAddress : candidate.walletAddress || null;
    try {
      await db.$transaction(async (tx) => {
        const linked = await tx.user.updateMany({
          where: { id: candidate.id, web3authVerifier: null, web3authVerifierId: null },
          data: {
            web3authVerifier: identity.verifier,
            web3authVerifierId: identity.verifierId,
            web3authLinkedAt: now,
            ...(replace && { walletAddress }),
          },
        });
        const closed = await tx.web3AuthNetworkRebind.updateMany({
          where: { userId: candidate.id, status: REBIND_STATUS.PENDING },
          data: {
            status: REBIND_STATUS.REBOUND,
            newVerifier: identity.verifier,
            newVerifierId: identity.verifierId,
            newAddress,
            reboundAt: now,
          },
        });
        if (linked.count !== 1 || closed.count !== 1) {
          throw Object.assign(new Error('rebind race'), { rebindRace: true });
        }
      });
    } catch (err) {
      if (err && err.rebindRace) throw rebindConflict('backfill_race', candidate, identity, candidateBy);
      if (err && err.code === 'P2002') throw rebindConflict('unique_violation', candidate, identity, candidateBy);
      throw err;
    }
    const user = await db.user.findUnique({ where: { id: candidate.id } });
    logger.info('identity_network_rebound', {
      userId: user.id,
      candidateBy,
      verifier: identity.verifier,
      walletPolicy: record.walletPolicy,
      evidence: record.evidence,
      walletReplaced: Boolean(replace && record.oldAddress && !sameAddress(record.oldAddress, walletAddress)),
    });
    return { user, action: 'rebound' };
  }

  /**
   * A wallet a re-bind replaced is not a credential. Pre-P0 rows took their wallet from the
   * request body, so the archived address proves nothing about who owns the account: logging in
   * with it would hand a squatter the owner's re-bound account. Refuse instead of logging in, and
   * instead of creating a duplicate account for that address. Only an address the token proves
   * reaches here, after the pair, e-mail and wallet lookups all missed.
   */
  async function refuseReplacedWallet(db, identity, walletAddress) {
    const record = await db.web3AuthNetworkRebind.findFirst({
      where: {
        oldAddress: { equals: walletAddress, mode: 'insensitive' },
        status: REBIND_STATUS.REBOUND,
        walletPolicy: 'replace',
      },
    });
    if (!record) return;
    throw rebindConflict('replaced_wallet', { id: record.userId }, identity, 'replaced_wallet');
  }

  // User_email_lower_idx can rule out an ordinary mailbox without scanning User.
  // Keep the original Prisma lookup for any possible match, including collisions,
  // and for ILIKE pattern/escape characters or non-ASCII casing.
  async function mayHaveLegacyEmail(db, email) {
    if (typeof db.$queryRaw !== 'function' || /[^!-~]|[%_\\]/.test(email)) return true;
    const rows = await db.$queryRaw`
      SELECT 1 FROM "User" WHERE lower("email") = lower(${email}) LIMIT 1
    `;
    return rows.length !== 0;
  }

  /**
   * Map a verified identity to a DDC user (plan §2.1):
   *   1. hit by (web3authVerifier, web3authVerifierId) → login
   *   2. lazy backfill of a legacy `web3auth` row, via updateMany(... web3authVerifier: null)
   *      requiring count === 1, on exactly two routes:
   *        - the token PROVES the wallet the row already holds (cryptographic), or
   *        - the row is found by the key the token carries in the e-mail column AND the verifier
   *          is named in WEB3AUTH_LEGACY_VERIFIERS AND, when that key is an IdP-asserted e-mail,
   *          the token asserts `email_verified === true` (F03: an e-mail claim alone is not proof)
   *      plus, only while WEB3AUTH_NETWORK_REBIND=on, the network re-bind described above
   *   3. otherwise IDENTITY_CONFLICT (never merged)
   *   4. no candidate → create
   *
   * @param identity from extractIdentity
   * @param options.walletAddress proven wallet from assertWalletBound (or null)
   * @param options.prepareCreate async () => extra `user.create` data (referralCode, x fields, ...);
   *        runs only when a new row will be created and may throw to abort
   * @param options.afterCreate async (tx, user) => void; runs inside the create transaction
   * @param options.db prisma client (tests inject a mock)
   * @returns {{ user, action: 'login'|'backfilled'|'rebound'|'created' }}
   */
  async function resolveUser(identity, options = {}) {
    const cfg = getConfig();
    const db = options.db || require('../utils/prisma');
    const walletAddress = options.walletAddress || null;
    const pair = { web3authVerifier: identity.verifier, web3authVerifierId: identity.verifierId };
    const rebindOn = cfg.networkRebind;

    // 1. Hit by pair
    const linked = await db.user.findUnique({ where: { web3authVerifier_web3authVerifierId: pair } });
    if (linked) {
      guardAccount(linked);
      return { user: linked, action: 'login' };
    }

    // 2. Lazy backfill candidate — only facts the verified token asserts (e-mail / verifierId / proven wallet)
    const accountEmail = accountEmailFor(identity);
    let candidate = accountEmail ? await db.user.findUnique({ where: { email: accountEmail } }) : null;
    let ambiguousEmail = false;
    if (!candidate && accountEmail && accountEmail.includes('@') && await mayHaveLegacyEmail(db, accountEmail)) {
      // Legacy rows kept the provider's casing; the unique index is case-sensitive.
      if (rebindOn) {
        // Two rows that differ only in case cannot be told apart by the token: never pick one.
        const rows = await db.user.findMany({
          where: { email: { equals: accountEmail, mode: 'insensitive' } },
          take: 2,
        });
        candidate = rows[0] || null;
        ambiguousEmail = rows.length > 1;
      } else {
        candidate = await db.user.findFirst({
          where: { email: { equals: accountEmail, mode: 'insensitive' } },
        });
      }
    }
    // `email` = the IdP asserted this address; `verifier_id` = the legacy column holds the
    // token-proven verifierId (X rows kept `twitter|<id>` there, the column being NOT NULL).
    let candidateBy = candidate ? (identity.email ? 'email' : 'verifier_id') : null;
    if (
      !candidate &&
      rebindOn &&
      identity.email &&
      identity.verifierId &&
      !identity.verifierId.includes('@')
    ) {
      // An X token that now carries an e-mail: the legacy row is still keyed by `twitter|<id>`.
      candidate = await db.user.findUnique({ where: { email: identity.verifierId } });
      candidateBy = candidate ? 'verifier_id' : null;
    }
    if (!candidate && walletAddress) {
      candidate = await db.user.findFirst({
        where: { walletAddress: { equals: walletAddress, mode: 'insensitive' } },
      });
      candidateBy = candidate ? 'wallet' : null;
    }
    if (!candidate && rebindOn && walletAddress) {
      await refuseReplacedWallet(db, identity, walletAddress);
    }

    if (candidate) {
      guardAccount(candidate);
      // After reassignment the exact verified provider pair is mandatory.
      if (candidate.sessionRevision) throw fail('IDENTITY_CONFLICT', 'Use the linked identity');
      const record = rebindOn
        ? await db.web3AuthNetworkRebind.findUnique({ where: { userId: candidate.id } })
        : null;
      if (rebindOn && ambiguousEmail && !record) {
        throw rebindConflict('ambiguous_email', candidate, identity, candidateBy);
      }
      if (record) {
        const rebound = await networkRebind(db, cfg, {
          candidate,
          candidateBy,
          record,
          identity,
          walletAddress,
          ambiguousEmail,
        });
        if (rebound) return rebound;
      }

      // Email-code accounts are not legacy rows. Attach only the key this token proves.
      if (canAttachEmailOtpAccount(candidate, identity, walletAddress, candidateBy)) {
        if (!isVerifierAllowed(cfg, identity.verifier)) {
          throw fail('IDENTITY_CONFLICT', 'This login cannot be linked to the existing account automatically', {
            reason: 'verifier_not_in_allowlist',
            candidateUserId: candidate.id,
          });
        }
        const holder = await db.user.findFirst({
          where: { walletAddress: { equals: walletAddress, mode: 'insensitive' }, id: { not: candidate.id } },
        });
        if (holder) {
          throw fail('IDENTITY_CONFLICT', 'This login cannot be linked to the existing account automatically', {
            reason: 'wallet_in_use',
            candidateUserId: candidate.id,
          });
        }
        const attached = await db.user.updateMany({
          where: {
            id: candidate.id,
            authType: EMAIL_OTP_AUTH_TYPE,
            walletAddress: null,
            web3authVerifier: null,
          },
          data: {
            ...pair,
            web3authLinkedAt: new Date(),
            walletAddress,
            authType: 'web3auth',
          },
        });
        if (attached.count !== 1) {
          throw fail('IDENTITY_CONFLICT', 'Account was linked concurrently; please retry', {
            reason: 'backfill_race',
            candidateUserId: candidate.id,
          });
        }
        const user = await db.user.findUnique({ where: { id: candidate.id } });
        logger.info('email_otp_wallet_attached', { userId: user.id, verifier: identity.verifier });
        return { user, action: 'attached' };
      }

      // Explicit opt-in, by verifier name: an EMPTY list links nothing by e-mail (it used to mean
      // "any verifier", and the Web3Auth client id ships in the SPA bundle, so "any verifier with a
      // token whose e-mail claim the holder controls" was enough to claim a victim's row).
      const verifierAllowed = cfg.legacyVerifiers.includes(identity.verifier);
      const unlinked = candidate.web3authVerifier == null && candidate.web3authVerifierId == null;
      const walletProven = walletConsistent(candidate, walletAddress);
      const walletMismatch =
        Boolean(walletAddress) &&
        Boolean(candidate.walletAddress) &&
        !sameAddress(candidate.walletAddress, walletAddress);

      let reason = null;
      if (candidate.authType !== 'web3auth') reason = 'candidate_not_web3auth';
      else if (!unlinked) reason = 'candidate_already_linked';
      else if (walletMismatch) reason = 'wallet_mismatch';
      // The connection allow-list guards EVERY route into an existing account, the cryptographic
      // one included (item 2). The "proof" on that route is a key Web3Auth derives for the
      // connection, so a connection we never chose proves nothing about the person — and in `log`
      // mode extractIdentity only warns, which used to leave this route wide open.
      else if (!isVerifierAllowed(cfg, identity.verifier)) reason = 'verifier_not_in_allowlist';
      else if (!walletProven) {
        // Not the cryptographic route: the e-mail-column route needs the opt-in, and a real
        // e-mail needs the IdP's own `email_verified` before it may key a legacy account.
        if (!verifierAllowed) reason = 'verifier_not_allowed';
        else if (candidateBy === 'email' && identity.emailVerified !== true) reason = 'email_not_verified';
      }

      if (reason) {
        const guidance = conflictGuidance(cfg, reason, candidate, identity, candidateBy);
        logger.warn('identity_conflict', {
          reason,
          candidateBy,
          candidateUserId: candidate.id,
          candidateAuthType: candidate.authType,
          verifier: identity.verifier,
          ...(guidance && { existingLoginMethod: guidance.existingLoginMethod }),
        });
        throw fail('IDENTITY_CONFLICT', guidance ? guidance.message : DEFAULT_CONFLICT_MESSAGE, {
          reason,
          candidateUserId: candidate.id,
          ...(guidance && { existingLoginMethod: guidance.existingLoginMethod }),
        });
      }

      const res = await db.user.updateMany({
        where: { id: candidate.id, web3authVerifier: null },
        data: { ...pair, web3authLinkedAt: new Date() },
      });
      if (res.count !== 1) {
        logger.warn('identity_conflict', {
          reason: 'backfill_race',
          candidateBy,
          candidateUserId: candidate.id,
          verifier: identity.verifier,
        });
        throw fail('IDENTITY_CONFLICT', 'Account was linked concurrently; please retry', {
          reason: 'backfill_race',
          candidateUserId: candidate.id,
        });
      }
      if (record && record.status === REBIND_STATUS.PENDING) {
        // Linked on an ordinary route (typically an external wallet proving the stored address):
        // the wallet stays, and the record says so.
        await closeRebindRecord(db, candidate.id, identity, candidate.walletAddress || walletAddress);
      }
      const user = await db.user.findUnique({ where: { id: candidate.id } });
      logger.info('identity_backfilled', { userId: user.id, candidateBy, verifier: identity.verifier });
      return { user, action: 'backfilled' };
    }

    // 4. Create
    const extra = options.prepareCreate ? (await options.prepareCreate()) || {} : {};
    const now = new Date();
    try {
      const user = await db.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: accountEmail,
            name: defaultName(identity, accountEmail),
            avatar: identity.profileImage || undefined,
            walletAddress: walletAddress || undefined,
            authType: 'web3auth',
            userType: 'regular',
            ...pair,
            web3authLinkedAt: now,
            ...extra,
            profile: { create: { language: 'en' } },
          },
        });
        if (options.afterCreate) await options.afterCreate(tx, created);
        return created;
      });
      logger.info('identity_created', { userId: user.id, verifier: identity.verifier });
      return { user, action: 'created' };
    } catch (err) {
      if (err && err.code === 'P2002') {
        logger.warn('identity_conflict', {
          reason: 'unique_violation',
          target: err.meta && err.meta.target,
          verifier: identity.verifier,
        });
        throw fail('IDENTITY_CONFLICT', 'An account with these details already exists', {
          reason: 'unique_violation',
        });
      }
      throw err;
    }
  }

  return { resolveUser, bindProvenEmail, accountEmailFor, guardAccount, walletConsistent };
};
