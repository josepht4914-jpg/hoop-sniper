// Admin allowlist check. The operator's email(s) are configured via
// the `ADMIN_EMAILS` env var (comma-separated). Any authenticated user
// whose email is on the list passes the admin check; everyone else
// gets a 403 from admin-gated routes.
//
// Why env var vs DB flag:
//   - One source of truth: the .env file deploys with the app
//   - Easy to rotate: change the env var, redeploy, instant effect
//   - No risk of an "admin" boolean accidentally getting flipped via
//     a malformed Prisma update or a SQL injection
//   - Survives DB resets / migrations cleanly
//
// Production tip: keep ADMIN_EMAILS tight. Every email on the list
// has full read access to user feedback and any other admin-gated
// resource we add later. Treat it like a sudo list.

const ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.ADMIN_EMAILS;
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0),
  );
})();

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  if (!ALLOWLIST) {
    // Fail-closed: when no allowlist is configured (e.g. forgot to
    // set ADMIN_EMAILS in prod), nobody is admin. Better than the
    // alternative of "everyone is admin" which is what some lazy
    // implementations do.
    return false;
  }
  return ALLOWLIST.has(email.trim().toLowerCase());
}

// Convenience for routes: throw a 403 AuthError when the request's
// authenticated user isn't an admin. Pair with `await req.requireAuth()`
// at the top of the handler.
export function ensureAdmin(email: string | null | undefined): void {
  if (!isAdminEmail(email)) {
    const err = new Error("admin only") as Error & { statusCode: number };
    err.statusCode = 403;
    throw err;
  }
}
