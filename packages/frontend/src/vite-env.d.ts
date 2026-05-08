/// <reference types="vite/client" />

// Type-safe access to import.meta.env. Add new keys here whenever
// you read a new env var in client code so TypeScript catches typos.
interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_CLERK_PUBLISHABLE_KEY: string;
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_POSTHOG_KEY?: string;
  readonly VITE_POSTHOG_HOST?: string;
  // Comma-separated admin emails. Used to gate /admin and /feedback
  // routes + nav links. UI-cosmetic only; backend independently
  // enforces. Empty = no admins on the client.
  readonly VITE_ADMIN_EMAILS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
