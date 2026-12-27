import { useState } from "react";
import "./modelValidation.css";

export type CalibrationResult = {
  market: string;
  model: string;
  metric: "Brier" | "MAE";
  paired: boolean;
  observations: number;
  games: number;
  trainingGames: number;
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
  winner: "Home win", margin: "Home margin", total: "Game total", points: "Points", assists: "Assists",
  rebounds: "Rebounds", threes: "Made threes", pra: "Points + rebounds + assists",
};
const statuses: Record<string, string> = {
  collecting: "Collecting", testing: "Testing", rejected: "Rejected", validated: "Passed",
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
  if (c.status === "validated") return c.model.endsWith(" rotation")
    ? "Minutes by role" : amount(c.adjustment, c.market);
  if (c.status === "testing" && "candidate" in c) return c.paired
    ? "Minutes by role" : "Trial " + amount(c.candidate, c.market);
  return "Original retained";
}

function ErrorComparison({ check: c }: { check: CalibrationResult }) {
  if (c.baseline == null || c.challenger == null) return <>—<small>Awaiting tests</small></>;
  const digits = c.metric === "Brier" ? 4 : 2;
  const gain = c.baseline > 0 ? 100 * (c.baseline - c.challenger) / c.baseline : null;
  return <>
    {c.baseline.toFixed(digits)} → {c.challenger.toFixed(digits)}
    <small>{c.metric}{gain !== null && (Math.abs(gain) < 0.05 ? " · Level" :
      " · " + Math.abs(gain).toFixed(1) + (gain > 0 ? "% better" : "% worse"))}</small>
  </>;
}

export function ModelValidation({ checks, history }: { checks: CalibrationResult[]; history: Decision[] }) {
  const [selection, select] = useState("");
  const markets = [...new Set(checks.map(c => c.market))].sort();
  const selected = markets.includes(selection) ? selection : "";
  const visible = checks.filter(c => !selected || c.market === selected);
  const decisions = [...history].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <section className="model-validation" aria-labelledby="validation-title">
      <div className="mv-toolbar">
        <h2 id="validation-title">Calibration checks</h2>
        {markets.length > 1 && (
          <select className="lfg-select" value={selected} aria-label="Filter calibration checks"
            onChange={event => select(event.target.value)}>
            <option value="">All forecasts</option>
            {markets.map(m => <option key={m} value={m}>{labels[m] ?? m}</option>)}
          </select>
        )}
      </div>
      <p>We test changes on later games before using them here. Each game counts once, even when it has several player projections.</p>
      {!visible.length ? <p>Waiting for the first saved forecasts to finish.</p> : <>
        <p>Positive bias means the forecast was too low on average. Home win bias is in percentage points (pp).</p>
        <table aria-label="Calibration tests by forecast and model">
          <thead><tr>
            <th scope="col">Forecast</th><th scope="col">Games</th><th scope="col">Bias</th>
            <th scope="col">Original → trial error</th><th scope="col">Decision</th>
          </tr></thead>
          <tbody>
            {visible.map(c => (
              <tr key={c.model + "/" + c.market}>
                <th scope="row">{labels[c.market] ?? c.market}<small>{c.model}</small></th>
                <td data-caption="Games">{c.games.toLocaleString("en-US")}
                  <small>{c.status === "collecting" ? (c.trainingGames >= 100 ? "Need 14 dates" : c.trainingGames + " of 100 to start") :
                    c.testGames + " tested · " + c.windows + (c.windows < 3 ? "/3 windows" : " windows")}</small>
                </td>
                <td data-caption="Bias">{amount(c.bias, c.market)}</td>
                <td data-caption="Original → trial"><ErrorComparison check={c} /></td>
                <td data-caption="Decision"><b data-status={c.status}>{statuses[c.status]}</b><small>{action(c)}</small></td>
              </tr>
            ))}
          </tbody>
        </table>
      </>}
      <details>
        <summary>How changes qualify</summary>
        <p>Each model and forecast type starts with at least 100 games across 14 dates. We freeze a small correction or compare two minutes forecasts saved before tip. Each of the next three test windows needs at least 50 games across seven dates.</p>
        <p>Lower error is better. MAE measures the average absolute miss. The Brier score measures the squared error in home win probability. The percentage compares trial error with the original on the same games.</p>
        <p>The trial must improve every window and cut overall error by at least 1% across the first three. The average daily gain must exceed 3.5 standard errors. We also check for larger misses using squared error, or log loss for win chances.</p>
        <p>Later windows can revoke a pass. Changes apply only to future forecasts here. We keep the original for comparison.</p>
      </details>
      <details>
        <summary>Decision history ({decisions.length})</summary>
        {!decisions.length ? <p>No changes recorded yet.</p> : (
          <ol>{decisions.map((d, i) => (
            <li key={i}>
              <time dateTime={d.at}>{new Date(d.at).toLocaleString("en-US", {
                month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
                timeZone: "America/New_York", timeZoneName: "short",
              })}</time>
              <span>{labels[d.market] ?? d.market} · {d.model}</span>
              <span><b data-status={d.status}>{statuses[d.status] ?? d.status}</b> · {action(d)}</span>
            </li>
          ))}</ol>
        )}
      </details>
    </section>
  );
}
