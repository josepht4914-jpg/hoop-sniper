// Client-side admin check for the free, account-less site: "admin"
// means the operator has pasted the shared ADMIN_TOKEN into the Admin
// page (persisted in localStorage, sent as x-admin-token by api.ts).
//
// IMPORTANT: this is for UI cosmetics + UX (hiding the Admin/Feedback
// nav links). It is NOT a security boundary — the backend verifies the
// token on every admin route, so a fabricated localStorage value gets
// nothing but 401s.

import { useSyncExternalStore } from "react";
import { getAdminToken } from "../api";

// Token changes happen rarely (paste/clear on the Admin page), so a
// tiny external store keyed on a manual notify keeps every subscriber
// (nav, route guard) in sync without prop drilling.
const listeners = new Set<() => void>();

export function notifyAdminTokenChanged(): void {
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): boolean {
  return !!getAdminToken();
}

export function useIsAdmin(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
