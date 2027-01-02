import { useState, type CSSProperties, type ReactNode } from "react";
import type { Player } from "../api";
import { validNbaId } from "../hooks/useNbaFeed";

type Photos = { headshotUrl: string | null; backupUrl?: string | null };

type DisplayIdentity = Pick<Player, "espnId" | "externalId" | "directoryOnly" | "firstName" | "lastName">;

// Display only. Never change team membership or model inputs based on a
// spelling difference. Confirmed Jan 1, 2027 against the two profiles:
// https://www.nba.com/player/1626171/bobby-portis-jr/profile
// https://www.espn.com/nba/player/_/id/3064482/bobby-portis
// ESPN omits "Jr." for this player. Do not strip suffixes league-wide.
export function profileEspnId(player: DisplayIdentity): string | undefined {
  if (player.espnId != null) return validNbaId(player.espnId) ? player.espnId : undefined;
  if (!player.directoryOnly && player.externalId === "nba_player_1626171" &&
      player.firstName === "Bobby" && player.lastName === "Portis Jr.") return "3064482";
  return undefined;
}

// NBA can return a silhouette with HTTP 200. Prefer the verified ESPN
// photo, with the NBA photo as a fallback. Never fetch IDs by name.
export function playerPhotos(player: DisplayIdentity): Photos {
  const nba = nbaHeadshotUrl(player.externalId);
  const espnId = profileEspnId(player);
  if (!espnId) return { headshotUrl: nba };
  return {
    headshotUrl: `https://a.espncdn.com/i/headshots/nba/players/full/${espnId}.png`,
    backupUrl: nba,
  };
}

type PhotoProps = Photos & { name: string; style: CSSProperties; children: ReactNode };

export function PlayerPhoto(props: PhotoProps) {
  // Reset the image and its failure state immediately when two players swap.
  return <PhotoAttempt key={`${props.headshotUrl}|${props.backupUrl}`} {...props} />;
}

// Legacy projection cards supply a URL directly rather than roster IDs.
const approvedPhoto = /^https:\/\/(?:a\.espncdn\.com\/i\/headshots\/nba\/players\/full|cdn\.nba\.com\/headshots\/nba\/latest\/(?:260x190|1040x760))\/[1-9]\d{0,11}\.png$/;

function PhotoAttempt({ name, headshotUrl, backupUrl, style, children }: PhotoProps) {
  const [attempt, setAttempt] = useState(0);
  const src = attempt === 0 ? headshotUrl : attempt === 1 ? backupUrl : null;
  if (typeof src !== "string" || !approvedPhoto.test(src)) return <>{children}</>;
  return (
    <img key={src} src={src} alt={name} loading="lazy" referrerPolicy="no-referrer"
      onError={() => setAttempt(attempt + 1)} style={style} />
  );
}

// Round headshot avatar with a graceful fallback to a tinted
// silhouette when no headshot URL is available or the image fails
// to load. Used across the players list, player page hero, and the
// pick tiles on the upcoming-games dashboard so every player image
// follows the same visual rules.
export function PlayerAvatar({
  name,
  headshotUrl,
  backupUrl,
  tintColor,
  size = 56,
  ringWidth = 2,
}: Photos & {
  name: string;
  tintColor: string;
  // Pixel size of the outer ring. The inner photo sits inset by
  // ringWidth on each side.
  size?: number;
  ringWidth?: number;
}) {
  return (
    <div
      style={{
        position: "relative",
        width: size,
        height: size,
        borderRadius: "50%",
        padding: ringWidth,
        background: `linear-gradient(135deg, ${tintColor}, color-mix(in srgb, ${tintColor} 45%, transparent))`,
        flexShrink: 0,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: "50%",
          // NBA headshots ship with a light grey gradient backdrop baked
          // into the PNG, so the avatar circle uses a theme-aware muted
          // surface that approximates that grey in light mode and an
          // appropriate dark equivalent in dark mode. The silhouette
          // fallback sits on the same surface for consistency.
          background: "var(--surface-alt)",
          overflow: "hidden",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <PlayerPhoto name={name} headshotUrl={headshotUrl} backupUrl={backupUrl}
          style={{ width: "100%", height: "100%", objectFit: "cover", objectPosition: "center 12%" }}>
          <SilhouetteSvg tint={`color-mix(in srgb, ${tintColor} 30%, var(--text-primary))`} />
        </PlayerPhoto>
      </div>
    </div>
  );
}

function SilhouetteSvg({ tint }: { tint: string }) {
  // Stylized basketball-player silhouette. Uses currentColor for the
  // body and a separate fill for the negative-space accent, both
  // tinted by the team color via inline styles so each tile feels
  // custom rather than generic.
  return (
    <svg
      viewBox="0 0 64 64"
      width="100%"
      height="100%"
      aria-hidden
      style={{ color: tint, display: "block" }}
    >
      <defs>
        <linearGradient id="silhouetteBg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={tint} stopOpacity="0.18" />
          <stop offset="100%" stopColor={tint} stopOpacity="0.05" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" fill="url(#silhouetteBg)" />
      <circle cx="32" cy="24" r="11" fill="currentColor" opacity="0.85" />
      <path
        d="M12 64 C12 47 21 38 32 38 C43 38 52 47 52 64 Z"
        fill="currentColor"
        opacity="0.85"
      />
    </svg>
  );
}

// Helper to derive the NBA.com headshot URL from a player's
// externalId. Players in the DB use the `nba_player_<id>` convention;
// this strips the prefix and slots the numeric id into NBA's CDN URL
// pattern. Returns null when the externalId doesn't follow the
// convention so callers can show the silhouette fallback.
export function nbaHeadshotUrl(externalId: string | null | undefined): string | null {
  if (typeof externalId !== "string") return null;
  const m = externalId.match(/^nba_player_([1-9]\d{0,11})$/);
  if (!m) return null;
  return `https://cdn.nba.com/headshots/nba/latest/260x190/${m[1]}.png`;
}
