// Keep the predicate aligned with User_email_lower_idx. '%' and '_' in an
// address are literals. Never prefer an exact-case row over a case collision.
function findUsersByEmail(prisma, email) {
  return prisma.$queryRaw`
    SELECT "id", "email", "web3authVerifier", "disabledAt", "sessionRevision"
    FROM "User" WHERE lower("email") = lower(${email}) LIMIT 2
  `;
}

module.exports = { findUsersByEmail };
