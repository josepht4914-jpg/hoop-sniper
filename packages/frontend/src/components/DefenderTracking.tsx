import { useCallback } from "react";
import type { DefenderFeed, DefenderRow } from "../../api/defenders";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { validNbaId, type NbaPlayer } from "../hooks/useNbaFeed";
import { publicFeed } from "../lib/publicFeed";
import { FeedFailure } from "./FeedFailure";
import "./defenderTracking.css";

const cache = new Map<string, { expires: number; result: Promise<DefenderFeed> }>();

function validLine(row: DefenderRow) {
  return row && validNbaId(row.id) &&
    [row.games, row.seconds, row.points, row.fgm, row.fga, row.threeMade, row.threeAtt, row.ftm, row.fta]
      .every(v => Number.isSafeInteger(v) && v >= 0) &&
    row.games > 0 && row.seconds > 0 && Number.isFinite(row.poss) && row.poss >= 0 &&
    row.fgm <= row.fga && row.threeMade <= row.threeAtt && row.threeMade <= row.fgm &&
    row.threeAtt <= row.fga && row.ftm <= row.fta && row.points === 2 * row.fgm + row.threeMade + row.ftm;
}

async function getTracking(id: string, previous: boolean) {
  if (!validNbaId(id)) throw new Error("Invalid player");
  const url = "/api/defenders?id=" + id + (previous ? "&previous=1" : "");
  const hit = cache.get(url);
  if (hit && hit.expires > Date.now()) return hit.result;
  const result = publicFeed(url).then(async res => {
    if (!res.ok) throw new Error("Tracking unavailable");
    const data = await res.json() as DefenderFeed;
    if (data?.id !== id || !/^20\d\d-\d\d$/.test(data.season) || !Number.isFinite(Date.parse(data.checked)) ||
        !Array.isArray(data.unavailable) || !data.unavailable.every(validNbaId) ||
        (data.snapshot && (!Array.isArray(data.covered) || !data.covered.every(validNbaId))) ||
        !Array.isArray(data.defenders) || !data.defenders.every(item => validLine(item) && item.id !== id) ||
        new Set(data.defenders.map(item => item.id)).size !== data.defenders.length) {
      throw new Error("Invalid tracking response");
    }
    const saved = cache.get(url);
    if (data.snapshot && saved?.result === result) saved.expires = Date.now() + 60_000;
    return data;
  });
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  cache.set(url, { result, expires: Date.now() + 300_000 });
  result.catch(() => { if (cache.get(url)?.result === result) cache.delete(url); });
  return result;
}

export function useTracking(id: string | undefined, previous: boolean) {
  return useBoardFeed(useCallback(
    () => id ? getTracking(id, previous) : Promise.resolve(null), [id, previous],
  ));
}

export const clock = (seconds: number) => Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");

export function DefenderTracking({ feed, offense, defense, players, choose }: {
  feed: ReturnType<typeof useTracking>; offense: NbaPlayer; defense?: NbaPlayer;
  players: NbaPlayer[]; choose: (player: NbaPlayer) => void;
}) {
  if (feed.status === "unavailable") return <FeedFailure label="NBA defender tracking" retry={feed.retry} />;
  if (!feed.value) return <p role="status">Checking NBA matchup totals…</p>;
  const { season, checked, unavailable, defenders, snapshot, covered } = feed.value;
  const unsupported = (id: string) => unavailable.includes(id) || (covered && !covered.includes(id));
  const line = defenders.find(item => item.id === defense?.id);
  const suggestions = !line && defense ? defenders.flatMap(item => {
    const player = players.find(p => p.id === item.id);
    return player ? [{ player, item }] : [];
  }).slice(0, 4) : [];
  return (
    <section className="tracking" aria-label="Defender matchup totals" aria-live="polite">
      <p className="nba-source">
        NBA Stats · {season} regular season · {snapshot ? "Snapshot saved" : "Checked"}{" "}
        <time dateTime={checked}>{new Date(checked).toLocaleString("en-US", {
          timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
        })} ET</time>
        {snapshot && <><br />Includes players matched across the active NBA and ESPN rosters when saved. Later games are excluded.</>}
      </p>
      {line && defense ? (
        <>
          <h2>{offense.name} scored <strong>{line.points} {line.points === 1 ? "point" : "points"}</strong> while guarded by {defense.name}.</h2>
          <dl className="nba-stats">
            {[
              ["Games", line.games], ["Time", clock(line.seconds)], ["Partial poss.", line.poss.toFixed(1)],
              ["Points", line.points], ["FG", line.fgm + "/" + line.fga],
              ["FG%", line.fga ? (100 * line.fgm / line.fga).toFixed(1) + "%" : "—"],
              ["3PT", line.threeMade + "/" + line.threeAtt], ["FT", line.ftm + "/" + line.fta],
            ].map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
          </dl>
          <p className="nba-source">
            Totals include free throws credited to this matchup. A partial possession is a share of a possession spent guarding the scorer.
            {line.poss < 10 && " Small sample of fewer than 10 partial possessions."}
          </p>
        </>
      ) : (
        <>
          {unsupported(offense.id) || (defense && unsupported(defense.id)) ? (
            <p>We couldn’t verify {unsupported(offense.id) ? offense.name : defense?.name} in the matched NBA roster.</p>
          ) : !defenders.length ? (
            <p>No tracked matchups found for {offense.name} in this {snapshot ? "snapshot" : "season"}.</p>
          ) : defense ? (
            <p>No possessions recorded with {defense.name} guarding {offense.name} in this {snapshot ? "snapshot" : "season"}. Points are unknown.</p>
          ) : (
            <p>Choose a defender to see {offense.name}’s points and shooting splits for that matchup.</p>
          )}
          {suggestions.length > 0 && (
            <>
              <h3>Most time guarding {offense.name}</h3>
              <div className="tracking-alternatives">
                {suggestions.map(({ player, item }) =>
                  <button key={player.id} type="button" className="nba-player" onClick={() => choose(player)}>
                    <strong>{player.name}</strong><span className="nba-meta">{clock(item.seconds)} · {item.points} PTS</span>
                  </button>)}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
