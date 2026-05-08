// Client-side admin check. Reads the comma-separated VITE_ADMIN_EMAILS
// env var and compares against the signed-in Clerk user's primary
// email. Used to hide admin-only nav links and gate admin-only routes
// at the React layer.
//
// IMPORTANT: this is for UI cosmetics + UX. It is NOT a security
// boundary. The actual security is enforced server-side on
// admin-only API routes (see backend services/auth/admin.ts). A
// determined user could fake the env var or edit the JS bundle to
// "see" the admin nav — but they still couldn't actually USE any
// admin endpoint without a backend allowlist match.

import { useUser } from "@clerk/clerk-react";

const ADMIN_EMAILS: Set<string> = (() => {
  const raw = import.meta.env.VITE_ADMIN_EMAILS;
  if (!raw) return new Set<string>();
  return new Set(
    raw
      .split(",")
      .map((s: string) => s.trim().toLowerCase())
      .filter((s: string) => s.length > 0),
  );
})();

export function useIsAdmin(): boolean {
  const { user, isLoaded } = useUser();
  if (!isLoaded || !user) return false;
  const email = user.primaryEmailAddress?.emailAddress?.toLowerCase();
  if (!email) return false;
  return ADMIN_EMAILS.has(email);
}
