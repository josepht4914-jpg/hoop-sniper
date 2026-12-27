import { useViewState } from "./NavigationHistory";
import "./modelValidation.css";

export type CalibrationResult = {
  market: string;
  model: string;
  metric: "Brier" | "MAE";
  paired: boolean;
  observations: number;
  games: number;
  trainingGames: number;
  trainingDays?: number;
  testGames: number;
  windows: number;
  baseline: number | null;
  challenger: number | null;
  bias: number;
  candidate: number;
  adjustment: number;
  status: "collecting" | "testing" | "rejected" | "validated";
};

type Decision = { at: string; model: string; market: string; status: string; adjustment: number };
const labels: Record<string, string> = {
  winner: "Home win chance",
  margin: "Home scoring margin",
  total: "Game total",
  points: "Points",
  assists: "Assists",
  rebounds: "Rebounds",
  threes: "Made threes",
  pra: "Points + rebounds + assists",
};
const statuses: Record<string, string> = {
  collecting: "Collecting games",
  testing: "Testing",
  rejected: "Rejected",
  validated: "Passed",
};
const unit: Record<string, string> = { winner: "pp", assists: "ast", rebounds: "reb", threes: "3PM", pra: "PRA" };
function signed(n: number, precision: number) {
  const digits = Math.abs(n).toFixed(precision);
  return (Number(digits) === 0 ? "" : n < 0 ? "−" : "+") + digits;
}
function amount(n: number, market: string) {
  return signed(market === "winner" ? n * 100 : n, 2) + " " + (unit[market] ?? "pts");
}
function action(c: CalibrationResult | Decision) {
  if (c.status === "validated")
    return c.model.endsWith(" rotation") || ("paired" in c && c.paired)
      ? "Minutes by role"
      : "Review only " + amount(c.adjustment, c.market);
  if (c.status === "testing" && "candidate" in c)
    return c.paired ? "Minutes by role" : "Trial " + amount(c.candidate, c.market);
  return c.status === "testing" ? "Trial started" : c.status === "rejected" ? "Trial stopped" : "Waiting for results";
}

function averageDifference(c: CalibrationResult) {
  const value = c.market === "winner" ? c.bias * 100 : c.bias;
  const magnitude = Math.abs(value).toFixed(2);
  if (Number(magnitude) === 0) return "No average bias";
  return (
    magnitude +
    " " +
    (c.market === "winner" ? "percentage points" : (unit[c.market] ?? "pts")) +
    (value < 0 ? " too high" : " too low")
  );
}

function remaining(c: CalibrationResult) {
  const games = Math.max(0, 100 - c.trainingGames);
  const days = c.trainingDays == null ? null : Math.max(0, 14 - c.trainingDays);
  const parts = [];
  if (games) parts.push(games + (games === 1 ? " more game" : " more games"));
  if (days) parts.push(days + (days === 1 ? " more date" : " more dates"));
  return parts.length ? "Needs " + parts.join(" and ") : "";
}

function Progress({ check: c }: { check: CalibrationResult }) {
  if (c.status !== "collecting")
    return (
      <>
        {c.games} games
        <small>
          {c.testGames} tested · {c.windows < 3 ? c.windows + " of 3" : c.windows} groups complete
        </small>
      </>
    );
  const needed = remaining(c);
  return (
    <>
      {c.trainingGames < 100 ? c.trainingGames + " of 100 games" : c.trainingGames + " games"}
      <small>
        {c.trainingDays == null
          ? "14 dates required"
          : c.trainingDays < 14
            ? c.trainingDays + " of 14 dates"
            : c.trainingDays + " dates"}
      </small>
      {needed && <small>{needed}</small>}
    </>
  );
}

function ErrorComparison({ check: c }: { check: CalibrationResult }) {
  if (c.baseline == null || c.challenger == null)
    return (
      <>
        —<small>Awaiting tests</small>
      </>
    );
  const digits = c.metric === "Brier" ? 4 : 2;
  const gain = c.baseline > 0 ? (100 * (c.baseline - c.challenger)) / c.baseline : null;
  return (
    <>
      {c.baseline.toFixed(digits)} → {c.challenger.toFixed(digits)}
      <small>
        {c.metric}
        {gain !== null &&
          (Math.abs(gain) < 0.05
            ? " · Level"
            : " · " + Math.abs(gain).toFixed(1) + (gain > 0 ? "% better" : "% worse"))}
      </small>
    </>
  );
}

export function ModelValidation({ checks, history }: { checks: CalibrationResult[]; history: Decision[] }) {
  const [selection, select] = useViewState("calibration-filter", "");
  const markets = [...new Set(checks.map((c) => c.market))].sort();
  const selected = markets.includes(selection) ? selection : "";
  const visible = checks.filter((c) => !selected || c.market === selected);
  const decisions = history
    .filter((d) => !selected || d.market === selected)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const hasTests = visible.some((c) => c.baseline != null && c.challenger != null);
  const collecting = visible.length > 0 && visible.every((c) => c.status === "collecting");
  return (
    <section className="model-validation" aria-labelledby="validation-title">
      <div className="mv-toolbar">
        <h2 id="validation-title">{collecting ? "Still collecting games" : "Calibration checks"}</h2>
        {markets.length > 1 && (
          <select
            className="lfg-select"
            value={selected}
            aria-label="Filter calibration checks"
            onChange={(event) => select(event.target.value)}
          >
            <option value="">All forecasts</option>
            {markets.map((m) => (
              <option key={m} value={m}>
                {labels[m] ?? m}
              </option>
            ))}
          </select>
        )}
      </div>
      <p>
        <strong>Live picks stay the same.</strong> We compare forecasts saved before tipoff with final results
        to see whether the model tends to predict too high or too low.
      </p>
      {!visible.length ? (
        <p>Waiting for the first saved forecasts to finish.</p>
      ) : (
        <>
          <p className="mv-next">
            {collecting ? (
              <>
                It’s too early to recommend a change. Each row needs at least <strong>100 games across 14 dates</strong>{" "}
                before testing starts. The same game can count in several rows.
              </>
            ) : (
              <>
                Each trial compares the original forecast with a proposed change on three later groups of games.
                A pass adds a second estimate to future game reviews only.
              </>
            )}
          </p>
          <table aria-label="Calibration tests by forecast and model">
            <thead>
              <tr>
                <th scope="col">Forecast</th>
                <th scope="col">Progress</th>
                <th scope="col">Average difference</th>
                {hasTests && <th scope="col">Original → trial error</th>}
                {!collecting && <th scope="col">Decision</th>}
              </tr>
            </thead>
            <tbody>
              {visible.map((c) => (
                <tr key={c.model + "/" + c.market}>
                  <th scope="row">
                    {labels[c.market] ?? c.market}
                    <small>{c.model}</small>
                  </th>
                  <td data-caption="Progress">
                    <Progress check={c} />
                  </td>
                  <td data-caption="Average difference">{averageDifference(c)}</td>
                  {hasTests && (
                    <td data-caption="Original → trial error">
                      <ErrorComparison check={c} />
                    </td>
                  )}
                  {!collecting && (
                    <td data-caption="Decision">
                      <b data-status={c.status}>{statuses[c.status]}</b>
                      <small>{action(c)}</small>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {hasTests && (
        <p>
          Lower error is better. A trial can improve the average and still fail if it performs worse in one group of
          games.
        </p>
      )}
      <details>
        <summary>How to read these numbers</summary>
        <p>
          We compare each prediction with the result, then average the differences. For example, if the home team was expected to
          win by 5 and won by 3, its projected margin was 2 points too high. Errors in opposite directions can cancel
          out.
        </p>
        <p>
          For win chances, compare the average forecast with how often the home team won. A 60% average and a 55% win
          rate means the forecast ran 5 percentage points high.
        </p>
        <p>
          Each game counts once per check. We average player results within a game first. The same game can appear in
          several checks.
        </p>
      </details>
      <details>
        <summary>How a trial passes</summary>
        <p>
          We start with at least 100 games across 14 dates for one forecast type and model version. We then fix the
          proposed change and test it on three later groups of at least 50 games across seven dates each. A minutes
          trial compares two estimates saved before tipoff. A pass adds a second estimate to future game reviews only.
        </p>
        <p>
          Lower error is better. For scoring and player stats we use the average absolute miss (MAE). For win chances we
          use the Brier score, the average squared difference between the forecast probability and the result, where a
          win is 1 and a loss is 0.
        </p>
        <p>
          The trial must reduce error in every group and by at least 1% overall across the first three groups. Its
          average daily improvement must exceed 3.5 standard errors. It must also avoid worsening squared error, or log
          loss for win chances, in each group.
        </p>
        <p>Later groups can overturn a pass. A rejected trial stays rejected for that model version and season.</p>
      </details>
      <details>
        <summary>Recent decisions ({decisions.length})</summary>
        {!decisions.length ? (
          <p>No changes recorded yet.</p>
        ) : (
          <ol>
            {decisions.map((d, i) => (
              <li key={i}>
                <time dateTime={d.at}>
                  {new Date(d.at).toLocaleString("en-US", {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                    timeZone: "America/New_York",
                    timeZoneName: "short",
                  })}
                </time>
                <span>
                  {labels[d.market] ?? d.market} · {d.model}
                </span>
                <span>
                  <b data-status={d.status}>{statuses[d.status] ?? d.status}</b> · {action(d)}
                </span>
              </li>
            ))}
          </ol>
        )}
      </details>
    </section>
  );
}
