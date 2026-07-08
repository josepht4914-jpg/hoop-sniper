/// <reference types="vite/client" />

// Type-safe access to import.meta.env. Add new keys here whenever
// you read a new env var in client code so TypeScript catches typos.
interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_SENTRY_DSN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
