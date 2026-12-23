// Small dependency-free ridge regression helper used by the
// teammate-effect and opponent-presence computers.
//
// Why ridge: the existing per-pair WOWY math computes a separate
// "X is out → beneficiary scores +Y" for each teammate independently.
// In real basketball, when 3+ teammates miss the same game, that
// usage redistribution is shared — but the per-pair math attributes
// the FULL +Y to each absent player individually, so multiple teammates
// each get a phantom +3 / +4 PPG attribution from the same handful
// of games. (Concrete case: Harden has +3.5 to +4 shrunkDelta on every
// Cavs teammate, including a 5-MPG backup like Craig Porter Jr.)
//
// The fix: fit ONE regression per (beneficiary, stat) where the
// features are "is teammate t out in game g?" (binary indicators).
// Coefficients give the partial effect of each teammate's absence
// CONTROLLING for the others. A 5-MPG backup who's only out when
// the team also has 3 starters out gets near-zero coefficient because
// the starters absorb the variance.
//
// Why ridge specifically: with 15+ teammates as features and binary
// presence vectors that are heavily correlated (when one starter
// rests, others often rest too), OLS produces near-singular X'X and
// wild coefficient inflation. Ridge adds λI to X'X — keeps the matrix
// well-conditioned and shrinks coefficients toward zero proportional
// to their data support. Lambda is tuned per-call based on sample
// size (more lambda when n is low).
//
// The scale of the math: typical fit is N=50-100 games × P=10-20
// teammate features. Inverting a 20×20 matrix in pure JS is
// microseconds, so no perf concern even at league-wide rebuild.

// ─── Matrix primitives ───────────────────────────────────────────────────

export type Matrix = number[][];

export function zeros(rows: number, cols: number): Matrix {
  const m: Matrix = [];
  for (let i = 0; i < rows; i++) m.push(new Array(cols).fill(0));
  return m;
}

export function identity(n: number): Matrix {
  const m = zeros(n, n);
  for (let i = 0; i < n; i++) m[i][i] = 1;
  return m;
}

// X^T × X — square Gram matrix, P×P from N×P input.
export function gram(x: Matrix): Matrix {
  const n = x.length;
  const p = x[0]?.length ?? 0;
  const out = zeros(p, p);
  for (let k = 0; k < n; k++) {
    const row = x[k];
    for (let i = 0; i < p; i++) {
      const xi = row[i];
      if (xi === 0) continue; // sparse-friendly: most teammate-out features are 0
      for (let j = 0; j < p; j++) {
        out[i][j] += xi * row[j];
      }
    }
  }
  return out;
}

// X^T × y — P-vector from N×P matrix and N-vector.
export function gramVec(x: Matrix, y: number[]): number[] {
  const n = x.length;
  const p = x[0]?.length ?? 0;
  const out = new Array(p).fill(0);
  for (let k = 0; k < n; k++) {
    const yk = y[k];
    const row = x[k];
    for (let i = 0; i < p; i++) {
      if (row[i] === 0) continue;
      out[i] += row[i] * yk;
    }
  }
  return out;
}

// Add λI to the diagonal in-place — for ridge regularization.
export function addRidge(m: Matrix, lambda: number): void {
  for (let i = 0; i < m.length; i++) m[i][i] += lambda;
}

// Gauss-Jordan elimination to invert an N×N matrix. We never need to
// invert anything bigger than ~25×25 (max teammates in a roster), so
// numerical stability of GJ is fine. Returns null when the matrix is
// singular even after ridge — caller should fall back to per-pair
// shrinkage in that case (extremely rare with λ > 0).
export function invert(m: Matrix): Matrix | null {
  const n = m.length;
  // Augmented matrix [m | I]
  const aug: Matrix = [];
  for (let i = 0; i < n; i++) {
    const row = new Array(2 * n).fill(0);
    for (let j = 0; j < n; j++) row[j] = m[i][j];
    row[n + i] = 1;
    aug.push(row);
  }
  // Forward elimination with partial pivoting.
  for (let col = 0; col < n; col++) {
    // Find pivot row.
    let pivot = col;
    let pivotMag = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r++) {
      const mag = Math.abs(aug[r][col]);
      if (mag > pivotMag) {
        pivot = r;
        pivotMag = mag;
      }
    }
    if (pivotMag < 1e-12) return null; // singular
    if (pivot !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivot];
      aug[pivot] = tmp;
    }
    // Scale pivot row to 1.
    const piv = aug[col][col];
    for (let j = 0; j < 2 * n; j++) aug[col][j] /= piv;
    // Eliminate other rows.
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j++) aug[r][j] -= factor * aug[col][j];
    }
  }
  // Extract right half = inverse.
  const inv: Matrix = [];
  for (let i = 0; i < n; i++) {
    inv.push(aug[i].slice(n));
  }
  return inv;
}

// Matrix × vector, P×P · P → P.
export function matVec(m: Matrix, v: number[]): number[] {
  const out: number[] = new Array(m.length).fill(0);
  for (let i = 0; i < m.length; i++) {
    let s = 0;
    const row = m[i];
    for (let j = 0; j < row.length; j++) s += row[j] * v[j];
    out[i] = s;
  }
  return out;
}

// ─── Ridge regression ───────────────────────────────────────────────────

export interface RidgeFit {
  // Coefficient vector — one per feature (teammate). intercept is at
  // index 0 (we prepend a 1-column) when `includeIntercept` is true.
  coefs: number[];
  intercept: number;
  // Effective sample size used by callers for Bayesian shrinkage of
  // the resulting coefficients.
  n: number;
  // Tukey-style observation residuals for diagnostic only.
  rss: number;
}

// Solve β = (X'X + λI)^-1 X'y with ridge λ. The intercept (mean of y
// when all features are 0 — i.e., beneficiary's stat in games where
// no relevant teammate is out) is fit alongside by prepending a
// 1-column to X.
//
// `lambda` should be tuned by the caller to the data — typical values
// 0.5–5 for stat units like PPG with N=50–100 games. Larger lambda
// → coefficients pulled harder toward zero. With features that are
// near-singular (e.g., teammates A and B always out together),
// individual coefficients become unidentifiable; ridge picks the
// minimum-norm solution, which roughly splits the joint effect
// between them.
export function ridgeFit(
  x: Matrix,
  y: number[],
  lambda: number,
  includeIntercept = true,
  // When true, the caller has ALREADY prepended the intercept column
  // at index 0 (e.g. for sqrt-weighted WLS where the intercept also
  // needs to carry sqrt(w)). We skip both auto-augmentation AND ridge
  // regularization on column 0. Without this, the manual-prepended
  // intercept column gets penalized like a feature, which biases the
  // intercept toward zero — and downstream `withoutMean = baseline +
  // rawCoef` inherits the bias. Used by teammateOutEffects.ts and
  // opponentPresenceEffects.ts.
  manualIntercept = false,
): RidgeFit | null {
  const n = x.length;
  if (n === 0 || y.length !== n) return null;
  const pOrig = x[0]?.length ?? 0;
  if (pOrig === 0 || !Number.isFinite(lambda) || lambda < 0 ||
      !y.every(Number.isFinite) ||
      x.some(row => row.length !== pOrig || !row.every(Number.isFinite))) return null;
  // Augment with intercept column if requested.
  const xa: Matrix = [];
  if (includeIntercept) {
    for (let i = 0; i < n; i++) xa.push([1, ...x[i]]);
  } else {
    for (let i = 0; i < n; i++) xa.push(x[i].slice());
  }
  const p = xa[0].length;
  const xtx = gram(xa);
  // Don't ridge the intercept term — whether it was added by us
  // (includeIntercept) or pre-prepended by the caller (manualIntercept).
  const skipRidgeOnCol0 = includeIntercept || manualIntercept;
  for (let i = skipRidgeOnCol0 ? 1 : 0; i < p; i++) xtx[i][i] += lambda;
  const xty = gramVec(xa, y);
  const inv = invert(xtx);
  if (!inv) return null;
  const beta = matVec(inv, xty);
  const intercept = includeIntercept ? beta[0] : 0;
  const coefs = includeIntercept ? beta.slice(1) : beta;
  // Residual sum of squares for diagnostics.
  let rss = 0;
  for (let i = 0; i < n; i++) {
    let yhat = intercept;
    const xi = includeIntercept ? xa[i].slice(1) : xa[i];
    for (let j = 0; j < coefs.length; j++) yhat += coefs[j] * xi[j];
    const e = y[i] - yhat;
    rss += e * e;
  }
  if (!Number.isFinite(rss) || !beta.every(Number.isFinite)) return null;
  return { coefs, intercept, n, rss };
}
