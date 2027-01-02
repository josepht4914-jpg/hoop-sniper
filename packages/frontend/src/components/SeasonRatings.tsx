import { instant } from "../lib/boardPayload";
import { useCallback } from "react";
import { Link } from "react-router-dom";
import type { EloHistoryResponse, EloHistoryRow } from "../api";
import { useBoardFeed } from "../hooks/useBoardFeed";
import { useMinuteClock } from "../hooks/useMinuteClock";
import type { Forecast } from "../hooks/useSlate";
import { isRow } from "../lib/boardPayload";
import { publicFeed } from "../lib/publicFeed";
import { teamColor } from "../lib/teamColors";
import { TeamLogo } from "./TeamLogo";
import "./ratings.css";

type Team = {
  teamId: string;
  teamName: string;
  abbreviation: string;
  wins: number;
  losses: number;
  rating: number;
  trend5: number;
  gamesPlayed: number;
};
type Chance = {
  id: string;
  home: string;
  away: string;
  tip: string;
  homeWin: number;
  neutral: boolean;
  inputs?: { homeRating: number; awayRating: number; homeCourt: number; homeRest: number; awayRest: number };
};
type Board = { season: string; checked: string; stale: boolean; rows: Team[]; forecasts: Chance[] };
const teamId = (id: unknown) => typeof id === "string" && /^(?:[1-9]|[12]\d|30)$/.test(id);
const code = (s: unknown) => typeof s === "string" && /^[A-Z]{2,4}$/.test(s);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const time = (stamp: unknown) => Number.isFinite(instant(stamp));
const validTeam = (t: unknown) =>
  isRow(t) &&
  teamId(t.teamId) &&
  typeof t.teamName === "string" &&
  !!t.teamName &&
  code(t.abbreviation) &&
  Number.isFinite(t.rating) &&
  count(t.wins) &&
  count(t.losses);
function validInfo(data: unknown) {
  return (
    isRow(data) &&
    typeof data.season === "string" &&
    /^\d{4}-\d{2}$/.test(data.season) &&
    time(data.checked) &&
    typeof data.stale === "boolean"
  );
}

let current: { value: Board; expires: number } | undefined;
let pending: Promise<Board> | undefined;
async function getRatings() {
  if (current && current.expires > Date.now()) return current.value;
  if (pending) return pending;
  pending = publicFeed("/api/ratings")
    .then(async (res) => {
      if (!res.ok) throw Error("Ratings unavailable");
      const data: Board = await res.json();
      if (
        !validInfo(data) ||
        !Array.isArray(data.rows) ||
        data.rows.length !== 30 ||
        !data.rows.every((t) => validTeam(t) && Number.isFinite(t.trend5) && t.gamesPlayed === t.wins + t.losses) ||
        new Set(data.rows.map((t) => t.teamId)).size !== 30 ||
        !Array.isArray(data.forecasts) ||
        !data.forecasts.every(
          (p) =>
            p &&
            /^\d+$/.test(p.id) &&
            time(p.tip) &&
            code(p.home) &&
            code(p.away) &&
            p.home !== p.away &&
            Number.isFinite(p.homeWin) &&
            p.homeWin >= 0 &&
            p.homeWin <= 1,
        )
      )
        throw Error("Incomplete results");
      data.rows.sort((a, b) => b.rating - a.rating);
      current = data.stale ? undefined : { value: data, expires: Date.now() + 300_000 };
      return data;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}
export function useSeasonRatings() {
  const clock = useMinuteClock();
  const bucket = Math.floor(+clock / 600000);
  const feed = useBoardFeed(useCallback(() => getRatings(), [bucket]));
  if (!feed.value) return feed;
  const age = Math.max(+clock, Date.now()) - instant(feed.value.checked);
  return age > 3_600_000 || age < 0 ? { ...feed, value: { ...feed.value, stale: true } } : feed;
}

export async function seasonHistory(key: string): Promise<EloHistoryResponse> {
  const id = key.replace(/^season-/, "");
  if (!teamId(id)) throw Error("Unknown team");
  const res = await publicFeed("/api/ratings?team=" + id);
  if (!res.ok) throw Error("Unavailable season");
  const data = await res.json();
  const t = data?.team;
  if (
    !validInfo(data) ||
    !validTeam(t) ||
    t.teamId !== id ||
    !Array.isArray(t.history) ||
    t.history.length !== t.wins + t.losses
  )
    throw Error("Incomplete game history");
  const history = t.history.map((g: EloHistoryRow & { neutral: boolean }) => {
    if (
      !g ||
      !time(g.gameDate) ||
      !/^\d+$/.test(g.gameId) ||
      !teamId(g.opponent?.id) ||
      !code(g.opponent.abbreviation) ||
      !count(g.selfScore) ||
      !count(g.oppScore) ||
      ![g.preRating, g.postRating, g.delta, g.expectedWinProb, g.opponentRating].every(Number.isFinite)
    )
      throw Error("Invalid game");
    return {
      ...g,
      season: data.season,
      opponent: { ...g.opponent, id: "season-" + g.opponent.id },
      marginOfVictory: g.selfScore - g.oppScore,
      reason: g.neutral ? "Neutral court" : (g.isHome ? "Home" : "Away") + (g.won ? " win" : " loss"),
      espnGameId: g.gameId,
      espnUrl: "https://www.espn.com/nba/game/_/gameId/" + g.gameId,
    };
  });
  return {
    data: {
      team: { id: key, name: t.teamName, abbreviation: t.abbreviation },
      currentRating: t.rating,
      gamesPlayed: history.length,
      history,
    },
  };
}

export function ForecastPicker({
  games,
  value,
  onChange,
}: {
  games: Forecast[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (games.length < 2) return null;
  return (
    <div className="match-picker" role="group" aria-label="Choose a matchup">
      {games.map((g) => (
        <button key={g.id} type="button" onClick={() => onChange(g.id)} aria-pressed={value === g.id}>
          <span>
            {g.away} <span aria-hidden="true">@</span> {g.home}
          </span>
          <small>
            {new Date(g.tip).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              timeZone: "America/New_York",
            })}
          </small>
        </button>
      ))}
    </div>
  );
}

function OddsBreakdown({ p }: { p: Chance }) {
  // Older snapshots have no inputs. Never infer the original adjustments
  // from today's standings or a possibly different home-court setting.
  if (!p.inputs) return null;
  const { homeRating, awayRating, homeCourt, homeRest, awayRest } = p.inputs;
  if (![homeRating, awayRating, homeCourt, homeRest, awayRest].every(Number.isFinite) || (p.neutral && homeCourt !== 0))
    return null;
  const rest = homeRest - awayRest;
  const gap = homeRating - awayRating + homeCourt + rest;
  const homeTenths = Math.round(p.homeWin * 1000);
  function advantage(value: number, decimals = 0) {
    const points = Math.abs(value).toFixed(decimals);
    return Number(points) ? (value > 0 ? p.home : p.away) + " +" + points + " Elo" : "Even · 0 Elo";
  }
  return (
    <details className="elo-why">
      <summary>Why these odds?</summary>
      <dl>
        <div>
          <dt>Season Elo</dt>
          <dd>
            <span>
              {p.away} {awayRating.toFixed(1)}
            </span>
            <span>
              {p.home} {homeRating.toFixed(1)}
            </span>
          </dd>
        </div>
        <div>
          <dt>Home court</dt>
          <dd>{p.neutral ? "Neutral · 0 Elo" : advantage(homeCourt)}</dd>
        </div>
        <div>
          <dt>Rest difference</dt>
          <dd>{advantage(rest)}</dd>
        </div>
        <div>
          <dt>Adjusted gap</dt>
          <dd>{advantage(gap, 1)}</dd>
        </div>
        <div>
          <dt>Win chance</dt>
          <dd>
            <span>
              {p.away} {((1000 - homeTenths) / 10).toFixed(1)}%
            </span>
            <span>
              {p.home} {(homeTenths / 10).toFixed(1)}%
            </span>
          </dd>
        </div>
      </dl>
      <p>Season Elo uses unrounded ratings and excludes injury adjustments.</p>
    </details>
  );
}

function OddsBar({ p }: { p: Chance }) {
  const home = Math.round(100 * p.homeWin);
  return (
    <div className="elo-odds">
      <div>
        <strong>
          {p.away} {100 - home}%
        </strong>
        <Link to="/elo">Elo win chance</Link>
        <strong>
          {home}% {p.home}
        </strong>
      </div>
      <div className="elo-bar" aria-hidden="true">
        <span style={{ width: 100 - home + "%", background: teamColor(p.away) }} />
        <span style={{ width: home + "%", background: teamColor(p.home) }} />
      </div>
      <OddsBreakdown key={p.id} p={p} />
    </div>
  );
}
export function GameOdds({ game }: { game: Pick<Forecast, "id" | "home" | "away" | "tip"> }) {
  const { value } = useSeasonRatings();
  const p = value?.forecasts.find(
    (g) =>
      g.id === game.id && g.home === game.home && g.away === game.away && Date.parse(g.tip) === Date.parse(game.tip),
  );
  return p && Date.parse(p.tip) > Date.now() && !value?.stale ? <OddsBar p={p} /> : null;
}

export function GameForecasts() {
  const { value } = useSeasonRatings();
  const games = value?.forecasts.filter((p) => Date.parse(p.tip) > Date.now()) ?? [];
  if (!games.length || value?.stale) return null;
  return (
    <section className="elo-forecasts">
      <div className="dash-section-head">
        <h2>Game forecasts</h2>
        <Link className="dash-section-link" to="/projections">
          View all players →
        </Link>
      </div>
      <p className="nba-source">
        Pregame estimates from this season’s Elo, rest and venue. Select a matchup for game details.
      </p>
      <div>
        {games.map((p) => (
          <article key={p.id}>
            <Link to={"/nba/games/" + p.id}>
              <TeamLogo abbr={p.away} size={22} />
              {p.away} at {p.home}
              <TeamLogo abbr={p.home} size={22} />
              <time dateTime={p.tip}>
                {new Date(p.tip).toLocaleString("en-US", {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                  timeZoneName: "short",
                })}
              </time>
            </Link>
            <OddsBar p={p} />
          </article>
        ))}
      </div>
    </section>
  );
}
