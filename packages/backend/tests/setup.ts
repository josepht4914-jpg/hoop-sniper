// Ensure tests don't accidentally hit a production database
process.env.NODE_ENV = "test";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://lfg:lfg_password@localhost:5432/lfg_basketball_test?schema=public";
process.env.JWT_SECRET = "test-secret";
