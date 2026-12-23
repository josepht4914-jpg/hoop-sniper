// Dashboard responses are external JSON. A 200 status can still carry null,
// an error object, or a result set with missing or malformed rows.
export function readStatsTable(
  json: unknown,
  name: string,
): { headers: string[]; rowSet: unknown[][] } | null {
  if (!json || typeof json !== "object" || !("resultSets" in json) || !Array.isArray(json.resultSets)) {
    return null;
  }
  const table = json.resultSets.find((set) => set?.name === name);
  if (!Array.isArray(table?.headers) || !table.headers.every((key: unknown) => typeof key === "string")
    || !Array.isArray(table.rowSet) || !table.rowSet.every(Array.isArray)) {
    return null;
  }
  return { headers: table.headers, rowSet: table.rowSet };
}

// Preserve explicit zeroes. Number(null), Number("") and Number(false)
// would silently turn unavailable measurements into real zeroes.
export function toFloat(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
