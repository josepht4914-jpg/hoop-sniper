import { useState } from "react";
import { Link } from "react-router-dom";
import type { NbaPlayer, NbaTeam } from "../hooks/useNbaFeed";
import { TeamLogo } from "./TeamLogo";
import "./nba.css";

export function SourceLine({ checked, children }: { checked: string; children?: React.ReactNode }) {
  return (
    <p className="nba-source">
      ESPN · Checked <time dateTime={checked}>{new Date(checked).toLocaleString("en-US", {
        timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      })} ET</time>{children && <> · {children}</>}
    </p>
  );
}

export function ModelNotice({ label, retry }: { label: string; retry?: () => void }) {
  return (
    <div className="nba-note" role={retry ? "alert" : "status"}>
      <span>{label} {retry ? "unavailable." : "still loading."}</span>
      {retry && <button type="button" className="dash-refresh" onClick={retry}>Try again</button>}
    </div>
  );
}

export function RosterLink({ team }: { team: NbaTeam }) {
  return (
    <Link className="nba-team" to={"/nba/rosters/" + team.id}>
      <TeamLogo abbr={team.code} size={28} />
      <span>{team.name}</span>
    </Link>
  );
}

export function Headshot({ player, large = false }: { player: NbaPlayer; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <span aria-hidden="true" className={large ? "nba-photo nba-photo-lg" : "nba-photo"}>
      {failed ? player.name.split(" ").slice(0, 2).map(part => part[0]).join("") : (
        <img src={"https://a.espncdn.com/i/headshots/nba/players/full/" + player.id + ".png"}
          alt="" referrerPolicy="no-referrer" loading="lazy" onError={() => setFailed(true)} />
      )}
    </span>
  );
}
