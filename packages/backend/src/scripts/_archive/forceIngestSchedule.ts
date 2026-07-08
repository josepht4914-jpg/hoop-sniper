// One-shot: force-run ingestNbaSchedule against whatever DATABASE_URL
// points at. Used to manually catch up scores when the scheduler is
// wedged or Azure App Service was idle when the cron should have fired.
//
// Run: DATABASE_URL=postgresql://... npx tsx src/scripts/forceIngestSchedule.ts
import { ingestNbaSchedule } from "../services/ingest/nbaStats";

(async () => {
  console.log("Calling ingestNbaSchedule()...");
  const t0 = Date.now();
  const r = await ingestNbaSchedule({ includeUpcoming: true });
  const ms = Date.now() - t0;
  console.log(`\nResult (${ms}ms):`);
  console.log(JSON.stringify(r, null, 2));
})().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
