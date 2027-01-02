import { useEffect, useRef, useState } from "react";
// Scoped d3 imports (May 2026 perf fix). The previous `import * as d3
// from "d3"` pulled the full d3 bundle (~270 KB minified) when we only
// use 5 functions across selection/scale/shape/array. Scoped imports
// drop that to ~40 KB.
import { select } from "d3-selection";
import { scaleLinear, scaleSqrt } from "d3-scale";
import { arc } from "d3-shape";
import { max as d3max } from "d3-array";
import { ShotBin, RawShot } from "../api";
import { useTheme } from "../hooks/useTheme";

/**
 * Interactive SVG shot chart — realistic NBA half-court.
 * Court coordinates: NBA standard (-250 to 250 x, -47 to 423 y), tenths of feet.
 *
 * Responsive: when no width/height is supplied, the component
 * measures its container with a ResizeObserver and renders to fill
 * available width (preserving the court's natural aspect ratio).
 * Pass explicit dimensions to opt out of responsive behavior.
 */

interface ShotChartProps {
  bins: ShotBin[];
  // When provided, the chart renders these individual shots instead
  // of the aggregated bins — used for the "isolate one game" mode
  // on the player page. Each shot becomes a small green-or-red dot
  // (made/missed) at its actual court coordinates. `bins` is still
  // accepted in case the caller wants to fall back when this list
  // is empty.
  rawShots?: RawShot[] | null;
  // Title overlay shown in the top-left when the chart is in
  // isolated mode (e.g. "vs LAL · Mar 28"). Caller controls the
  // copy so the chart doesn't need to know about game records.
  isolatedTitle?: string | null;
  width?: number;
  height?: number;
  // Aspect ratio used in responsive mode. The court's playable area
  // is ~500 × 470 internal units, so 1.07 keeps the court at its
  // natural proportions when the parent stretches the width.
  aspectRatio?: number;
}

export function ShotChart({
  bins,
  rawShots,
  isolatedTitle,
  width: widthProp,
  height: heightProp,
  aspectRatio = 1.07,
}: ShotChartProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const [tooltip, setTooltip] = useState<{
    x: number;
    y: number;
    bin: ShotBin;
  } | null>(null);
  // Measured container size for responsive mode. Initialized to the
  // legacy default so the first paint isn't a 0×0 SVG before the
  // ResizeObserver fires.
  const [measured, setMeasured] = useState<{ w: number; h: number }>({ w: 540, h: 510 });

  useEffect(() => {
    // Skip the observer when the caller pinned dimensions explicitly.
    if (widthProp != null && heightProp != null) return;
    const node = containerRef.current;
    if (!node) return;
    const update = () => {
      const w = Math.max(280, Math.floor(node.clientWidth));
      const h = Math.round(w / aspectRatio);
      setMeasured((cur) => (cur.w === w && cur.h === h ? cur : { w, h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(node);
    return () => ro.disconnect();
  }, [widthProp, heightProp, aspectRatio]);

  const width = widthProp ?? measured.w;
  const height = heightProp ?? measured.h;

  useEffect(() => {
    if (!svgRef.current) return;
    const svg = select(svgRef.current);
    svg.selectAll("*").remove();

    // Margins and scaling
    const margin = { top: 20, right: 20, bottom: 20, left: 20 };
    const courtWidth = width - margin.left - margin.right;
    const courtHeight = height - margin.top - margin.bottom;

    // Map court coordinates to SVG
    // x: [-250, 250] → [0, courtWidth]
    // y: [-47, 423]  → [courtHeight, 0] (flip so basket is at bottom)
    const xScale = scaleLinear().domain([-250, 250]).range([0, courtWidth]);
    const yScale = scaleLinear().domain([-47, 423]).range([courtHeight, 0]);

    const g = svg
      .append("g")
      .attr("transform", `translate(${margin.left}, ${margin.top})`);

    // Detect theme. The court reads better with a dark canvas in dark
    // mode and a light hardwood-ish canvas in light mode. We use the
    // React state directly rather than reading the DOM attribute —
    // the DOM attribute is set by a sibling component's effect, and
    // effect ordering across components isn't guaranteed within a
    // single render cycle, so a DOM read here would race and pick up
    // the previous theme on toggle.
    const isLight = theme === "light";
    const courtBg = isLight ? "#fef3c7" : "#1a1a2e";        // light: warm hardwood; dark: deep navy
    const courtBgDeep = isLight ? "#fde68a" : "#2a2a4a";    // gradient inner
    const lineColor = isLight ? "#92400e" : "#3d3d6b";       // court lines
    const foulLine = -47 + 190; // 19 feet from the baseline in tenths of a foot.
    const paintColor = isLight ? "#fcd34d" : "#252547";      // restricted-area / lane fill
    const restrictedArc = isLight ? "#b45309" : "#5a5a8a";   // RA arc
    const backboard = isLight ? "#475569" : "#8a8ab0";       // backboard
    const halfCourtText = isLight ? "#64748b" : "#94a3b8";   // empty-state copy
    const lineWidth = 1.5;

    // --- Court background ---
    g.append("rect")
      .attr("width", courtWidth)
      .attr("height", courtHeight)
      .attr("fill", courtBg)
      .attr("rx", 4);

    // Court floor with subtle gradient
    const courtGrad = svg.append("defs").append("radialGradient").attr("id", "courtGrad");
    courtGrad.append("stop").attr("offset", "0%").attr("stop-color", courtBgDeep);
    courtGrad.append("stop").attr("offset", "100%").attr("stop-color", courtBg);
    g.append("rect")
      .attr("width", courtWidth)
      .attr("height", courtHeight)
      .attr("fill", "url(#courtGrad)")
      .attr("rx", 4);

    const court = g.append("g").attr("class", "court-lines");

    // --- Paint / Lane (16 feet wide = 160 units, 19 feet deep = 190 units) ---
    court
      .append("rect")
      .attr("x", xScale(-80))
      .attr("y", yScale(foulLine))
      .attr("width", xScale(80) - xScale(-80))
      .attr("height", yScale(-47) - yScale(foulLine))
      .attr("fill", paintColor)
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Inner lane lines (12 feet wide = 120 units) ---
    court
      .append("rect")
      .attr("x", xScale(-60))
      .attr("y", yScale(foulLine))
      .attr("width", xScale(60) - xScale(-60))
      .attr("height", yScale(-47) - yScale(foulLine))
      .attr("fill", "none")
      .attr("stroke", lineColor)
      .attr("stroke-width", 0.75)
      .attr("stroke-dasharray", "4,4");

    // --- Free throw circle (6 feet radius = 60 units) ---
    const ftRadius = Math.abs(xScale(60) - xScale(0));
    // Top half (solid)
    court
      .append("path")
      .attr("d", arc<unknown>()({
        innerRadius: ftRadius,
        outerRadius: ftRadius,
        startAngle: -Math.PI / 2,
        endAngle: Math.PI / 2,
      } as never) ?? "")
      .attr("transform", `translate(${xScale(0)}, ${yScale(foulLine)})`)
      .attr("fill", "none")
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // Bottom half (dashed)
    court
      .append("path")
      .attr("d", arc<unknown>()({
        innerRadius: ftRadius,
        outerRadius: ftRadius,
        startAngle: Math.PI / 2,
        endAngle: Math.PI * 1.5,
      } as never) ?? "")
      .attr("transform", `translate(${xScale(0)}, ${yScale(foulLine)})`)
      .attr("fill", "none")
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth)
      .attr("stroke-dasharray", "5,5");

    // --- Restricted area arc (4 feet = 40 units) ---
    const raRadius = Math.abs(xScale(40) - xScale(0));
    court
      .append("path")
      .attr("d", arc<unknown>()({
        innerRadius: raRadius,
        outerRadius: raRadius,
        startAngle: -Math.PI / 2,
        endAngle: Math.PI / 2,
      } as never) ?? "")
      .attr("transform", `translate(${xScale(0)}, ${yScale(0)})`)
      .attr("fill", "none")
      .attr("stroke", restrictedArc)
      .attr("stroke-width", lineWidth);

    // --- Basket (rim) ---
    const rimRadius = Math.abs(xScale(7.5) - xScale(0));
    court
      .append("circle")
      .attr("cx", xScale(0))
      .attr("cy", yScale(0))
      .attr("r", rimRadius)
      .attr("fill", "none")
      .attr("stroke", "#ff6b35")
      .attr("stroke-width", 2.5);

    // Basket center dot
    court
      .append("circle")
      .attr("cx", xScale(0))
      .attr("cy", yScale(0))
      .attr("r", 2)
      .attr("fill", "#ff6b35");

    // --- Backboard ---
    court
      .append("line")
      .attr("x1", xScale(-30))
      .attr("y1", yScale(-7))
      .attr("x2", xScale(30))
      .attr("y2", yScale(-7))
      .attr("stroke", backboard)
      .attr("stroke-width", 3);

    // --- Three-point line ---
    // Corner segments (straight vertical lines at x = ±220, from baseline to y=92.5)
    court
      .append("line")
      .attr("x1", xScale(-220))
      .attr("y1", yScale(-47))
      .attr("x2", xScale(-220))
      .attr("y2", yScale(92.5))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    court
      .append("line")
      .attr("x1", xScale(220))
      .attr("y1", yScale(-47))
      .attr("x2", xScale(220))
      .attr("y2", yScale(92.5))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // Arc portion — 23.75 feet = 237.5 units from basket center
    const arcRadius = Math.abs(xScale(237.5) - xScale(0));
    const cornerAngle = Math.acos(220 / 237.5);
    court
      .append("path")
      .attr("d", arc<unknown>()({
        innerRadius: arcRadius,
        outerRadius: arcRadius,
        startAngle: -(Math.PI / 2 - cornerAngle),
        endAngle: Math.PI / 2 - cornerAngle,
      } as never) ?? "")
      .attr("transform", `translate(${xScale(0)}, ${yScale(0)})`)
      .attr("fill", "none")
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Half-court line (top boundary) ---
    court
      .append("line")
      .attr("x1", xScale(-250))
      .attr("y1", yScale(423))
      .attr("x2", xScale(250))
      .attr("y2", yScale(423))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Center court circle (visible at top) ---
    const ccRadius = Math.abs(xScale(60) - xScale(0));
    court
      .append("path")
      .attr("d", arc<unknown>()({
        innerRadius: ccRadius,
        outerRadius: ccRadius,
        startAngle: Math.PI / 2,
        endAngle: Math.PI * 1.5,
      } as never) ?? "")
      .attr("transform", `translate(${xScale(0)}, ${yScale(423)})`)
      .attr("fill", "none")
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Baseline ---
    court
      .append("line")
      .attr("x1", xScale(-250))
      .attr("y1", yScale(-47))
      .attr("x2", xScale(250))
      .attr("y2", yScale(-47))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Side lines ---
    court
      .append("line")
      .attr("x1", xScale(-250))
      .attr("y1", yScale(-47))
      .attr("x2", xScale(-250))
      .attr("y2", yScale(423))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    court
      .append("line")
      .attr("x1", xScale(250))
      .attr("y1", yScale(-47))
      .attr("x2", xScale(250))
      .attr("y2", yScale(423))
      .attr("stroke", lineColor)
      .attr("stroke-width", lineWidth);

    // --- Lane hash marks (4 per side) ---
    const hashPositions = [70, 110, 150, 170];
    for (const yPos of hashPositions) {
      // Left side
      court.append("line")
        .attr("x1", xScale(-80)).attr("y1", yScale(yPos))
        .attr("x2", xScale(-90)).attr("y2", yScale(yPos))
        .attr("stroke", lineColor).attr("stroke-width", 1);
      // Right side
      court.append("line")
        .attr("x1", xScale(80)).attr("y1", yScale(yPos))
        .attr("x2", xScale(90)).attr("y2", yScale(yPos))
        .attr("stroke", lineColor).attr("stroke-width", 1);
    }

    // ========================================
    // --- Shot markers ---
    // ========================================
    // Two modes: per-shot dots (when rawShots is supplied — the
    // "isolated single game" view) or aggregated hex bins (the
    // default season view). Per-shot mode shows green for makes and
    // red for misses, plotted at the actual court coordinates.
    const isolatedMode = Array.isArray(rawShots);

    if (isolatedMode) {
      const shots = rawShots as RawShot[];
      if (shots.length === 0) {
        g.append("text")
          .attr("x", courtWidth / 2)
          .attr("y", courtHeight / 2)
          .attr("text-anchor", "middle")
          .attr("fill", halfCourtText)
          .attr("font-size", "13px")
          .text("No play-by-play shot data for this game");
      } else {
        const shotGroup = g.append("g").attr("class", "isolated-shots");
        for (const s of shots) {
          const cx = xScale(s.x);
          const cy = yScale(s.y);
          if (cx < 0 || cx > courtWidth || cy < 0 || cy > courtHeight) continue;
          const made = s.made;
          // Made shots are filled green; missed shots are an open
          // red ring (industry convention — easier to scan
          // make-vs-miss distribution at a glance).
          shotGroup
            .append("circle")
            .attr("cx", cx)
            .attr("cy", cy)
            .attr("r", 5.5)
            .attr("fill", made ? "#22c55e" : "transparent")
            .attr("stroke", made ? "rgba(15,23,42,0.5)" : "#ef4444")
            .attr("stroke-width", made ? 0.6 : 1.5)
            .attr("opacity", made ? 0.92 : 0.78);
        }
        // Inline title in the top-left so the user can confirm what
        // game they're looking at without leaving the chart.
        if (isolatedTitle) {
          g.append("text")
            .attr("x", 8)
            .attr("y", 16)
            .attr("fill", halfCourtText)
            .attr("font-size", "11px")
            .attr("font-weight", "600")
            .text(isolatedTitle);
        }
        // Make/miss legend in the top-right corner.
        const legendW = 110;
        const legendG = g.append("g").attr("transform", `translate(${courtWidth - legendW - 4}, 6)`);
        legendG
          .append("rect")
          .attr("x", -6)
          .attr("y", -2)
          .attr("width", legendW)
          .attr("height", 38)
          .attr("fill", "var(--surface)")
          .attr("fill-opacity", 0.92)
          .attr("stroke", "var(--surface-border)")
          .attr("stroke-width", 1)
          .attr("rx", 4);
        legendG
          .append("circle")
          .attr("cx", 4)
          .attr("cy", 8)
          .attr("r", 5)
          .attr("fill", "#22c55e");
        legendG
          .append("text")
          .attr("x", 16)
          .attr("y", 12)
          .attr("fill", halfCourtText)
          .attr("font-size", "11px")
          .text(`Made (${shots.filter((s) => s.made).length})`);
        legendG
          .append("circle")
          .attr("cx", 4)
          .attr("cy", 26)
          .attr("r", 5)
          .attr("fill", "transparent")
          .attr("stroke", "#ef4444")
          .attr("stroke-width", 1.5);
        legendG
          .append("text")
          .attr("x", 16)
          .attr("y", 30)
          .attr("fill", halfCourtText)
          .attr("font-size", "11px")
          .text(`Missed (${shots.filter((s) => !s.made).length})`);
      }
      return;
    }

    if (bins.length === 0) {
      g.append("text")
        .attr("x", courtWidth / 2)
        .attr("y", courtHeight / 2)
        .attr("text-anchor", "middle")
        .attr("fill", halfCourtText)
        .attr("font-size", "14px")
        .text("No shot data available");
      return;
    }

    // Color scale: red (cold) → yellow → green (hot)
    const colorScale = scaleLinear<string>()
      .domain([0.25, 0.40, 0.50, 0.65])
      .range(["#ef4444", "#f59e0b", "#84cc16", "#22c55e"])
      .clamp(true);

    const maxAttempts = d3max(bins, (b) => b.attempts) ?? 1;
    // Bumped the upper bound a touch — circles read as smaller than
    // hexes at the same nominal radius (no points sticking out).
    const sizeScale = scaleSqrt().domain([1, maxAttempts]).range([5, 19]);

    const shotGroup = g.append("g").attr("class", "shotmarkers");

    // Deterministic pseudo-random in [-1, 1] derived from a seed. The
    // backend hex-bins shots so every bin sits exactly on a grid
    // center — visually that reads as "shots laid out on a grid"
    // rather than the natural scatter you'd see on a real chart. We
    // jitter each marker by a small, stable offset based on the bin's
    // identity so the layout looks organic without re-rendering
    // differently every paint.
    function seededOffset(seed: number): number {
      // Cheap hash → fractional in [-1, 1]. Stable across renders.
      const x = Math.sin(seed) * 43758.5453;
      return (x - Math.floor(x)) * 2 - 1;
    }

    for (const bin of bins) {
      const baseX = xScale(bin.centerX);
      const baseY = yScale(bin.centerY);
      const r = sizeScale(bin.attempts);

      // Jitter scaled to the bin radius so high-volume markers move
      // proportionally less (they already cover the area) and
      // low-volume markers spread out more visibly. Capped at ±10px
      // so markers don't drift outside their catchment hex.
      const jitterMag = Math.min(10, r * 0.65);
      const seed = bin.centerX * 31.7 + bin.centerY * 17.3;
      const jx = seededOffset(seed) * jitterMag;
      const jy = seededOffset(seed + 0.5) * jitterMag;
      const cx = baseX + jx;
      const cy = baseY + jy;

      // Skip bins outside visible court
      if (cx < 0 || cx > courtWidth || cy < 0 || cy > courtHeight) continue;

      const marker = shotGroup
        .append("circle")
        .attr("cx", cx)
        .attr("cy", cy)
        .attr("r", r)
        .attr("fill", colorScale(bin.fgPct))
        .attr("opacity", 0.78)
        .attr("stroke", "rgba(15,23,42,0.6)")
        .attr("stroke-width", 0.6)
        .attr("tabindex", 0)
        .attr("role", "button")
        .attr(
          "aria-label",
          `${bin.makes} of ${bin.attempts} made (${(bin.fgPct * 100).toFixed(1)}%) at ${bin.centerX},${bin.centerY}, ${bin.expectedPoints.toFixed(2)} expected points per shot`,
        )
        .style("cursor", "pointer")
        .style("outline", "none")
        .on("mouseenter", (event: MouseEvent) => {
          setTooltip({ x: event.offsetX, y: event.offsetY, bin });
          select(event.target as SVGElement)
            .attr("opacity", 1)
            .attr("stroke", "#fff")
            .attr("stroke-width", 1.5);
        })
        .on("mouseleave", (event: MouseEvent) => {
          setTooltip(null);
          select(event.target as SVGElement)
            .attr("opacity", 0.78)
            .attr("stroke", "rgba(15,23,42,0.6)")
            .attr("stroke-width", 0.6);
        })
        .on("focus", function () {
          const node = this as SVGCircleElement;
          const bbox = node.getBoundingClientRect();
          const containerRect =
            (node.ownerSVGElement?.parentElement?.getBoundingClientRect() ?? null);
          const offsetX = containerRect ? bbox.left - containerRect.left + bbox.width / 2 : Number(node.getAttribute("cx") ?? 0);
          const offsetY = containerRect ? bbox.top - containerRect.top + bbox.height / 2 : Number(node.getAttribute("cy") ?? 0);
          setTooltip({ x: offsetX, y: offsetY, bin });
          select(node)
            .attr("opacity", 1)
            .attr("stroke", "var(--accent)")
            .attr("stroke-width", 2);
        })
        .on("blur", function () {
          const node = this as SVGCircleElement;
          setTooltip(null);
          select(node)
            .attr("opacity", 0.78)
            .attr("stroke", "rgba(15,23,42,0.6)")
            .attr("stroke-width", 0.6);
        });
      // Wrap label as <title> for native SVG hover tooltips
      // (especially helpful in environments without JS hover handling).
      marker.append("title").text(
        `${bin.makes}/${bin.attempts} (${(bin.fgPct * 100).toFixed(1)}%) · ${bin.expectedPoints.toFixed(2)} ePts`,
      );
    }

    // --- Legend ---
    const legendG = g.append("g").attr("transform", `translate(${courtWidth - 120}, 10)`);
    const legendData = [
      { label: "< 30%", color: "#ef4444" },
      { label: "40%", color: "#f59e0b" },
      { label: "50%", color: "#84cc16" },
      { label: "> 60%", color: "#22c55e" },
    ];

    legendG
      .append("rect")
      .attr("x", -8)
      .attr("y", -4)
      .attr("width", 115)
      .attr("height", legendData.length * 20 + 8)
      .attr("fill", "var(--surface)")
      .attr("fill-opacity", 0.92)
      .attr("stroke", "var(--surface-border)")
      .attr("stroke-width", 1)
      .attr("rx", 4);

    legendData.forEach((d, i) => {
      legendG
        .append("circle")
        .attr("cx", 6)
        .attr("cy", 8 + i * 20)
        .attr("r", 5)
        .attr("fill", d.color);
      legendG
        .append("text")
        .attr("x", 18)
        .attr("y", 12 + i * 20)
        .attr("fill", "var(--text-secondary)")
        .attr("font-size", "11px")
        .text(`FG% ${d.label}`);
    });
    // theme is read inside the effect body — including it in the dep
    // array forces a redraw when the user flips the toggle so the
    // court colors swap instead of staying stuck in the prior theme.
    // rawShots / isolatedTitle drive the per-game isolation mode.
  }, [bins, rawShots, isolatedTitle, width, height, theme]);

  return (
    <div
      ref={containerRef}
      style={{
        position: "relative",
        // Responsive mode wants the wrapper to fill its parent so the
        // ResizeObserver can measure it. Pinned mode keeps the legacy
        // inline-block behavior so callers that pass explicit
        // dimensions don't get an unexpected layout shift.
        display: widthProp != null && heightProp != null ? "inline-block" : "block",
        width: widthProp != null ? widthProp : "100%",
      }}
    >
      <svg
        ref={svgRef}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Player shot chart on an NBA half court. Tab through markers to hear shot frequency and field-goal percentage by zone."
        style={{
          // Scale the entire court below the 280px drawing minimum.
          ...(widthProp == null ? { maxWidth: "100%", height: "auto" } : {}),
          borderRadius: "8px",
          border: "1px solid var(--surface-border)",
          display: "block",
        }}
      />

      {tooltip && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "absolute",
            left: Math.min(tooltip.x + 12, width - 160),
            top: tooltip.y - 10,
            background: "var(--surface)",
            border: "1px solid var(--surface-border)",
            color: "var(--text-primary)",
            borderRadius: "8px",
            padding: "0.6rem 0.85rem",
            fontSize: "0.82rem",
            pointerEvents: "none",
            whiteSpace: "nowrap",
            zIndex: 10,
            boxShadow: "var(--shadow-card)",
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: "0.2rem" }}>
            {tooltip.bin.makes}/{tooltip.bin.attempts} made
          </div>
          <div style={{ color: tooltip.bin.fgPct >= 0.45 ? "var(--success)" : tooltip.bin.fgPct >= 0.35 ? "var(--warn)" : "var(--danger)" }}>
            {(tooltip.bin.fgPct * 100).toFixed(1)}% FG
          </div>
          <div style={{ color: "var(--text-secondary)" }}>
            {tooltip.bin.expectedPoints.toFixed(2)} ePts/shot
          </div>
          <div style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
            n = {tooltip.bin.sampleSize}
          </div>
        </div>
      )}
    </div>
  );
}
