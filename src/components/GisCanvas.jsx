import { useState, useRef, useCallback, useEffect, useMemo, Fragment } from "react";
import { A, Icon } from "../assets.jsx";
import NodePicker from "./NodePicker.jsx";
import ReachPicker from "./ReachPicker.jsx";
import OsmBasemap, {
  lonLatToWorld,
  METERS_PER_WORLD_UNIT,
  BASEMAP_SOURCES,
} from "./OsmBasemap.jsx";
import MapFooter from "./MapFooter.jsx";
import TransectPopup from "./TransectPopup.jsx";
import ContextMenu from "./ContextMenu.jsx";
import EditToolbar from "./EditToolbar.jsx";
import SaveModal from "./SaveModal.jsx";
import ConfirmModal from "./ConfirmModal.jsx";
import { sampleRamp, hexToRgb, makeNoiseGrid, terrainHeight, PRESET_RAMPS } from "./LayerPropertiesModal.jsx";
import { PulsePreview, editValue } from "./FlowLinesPanel.jsx";
import { FLOW_LABEL_METRICS } from "../flowMock.js";
import polygonClipping from "polygon-clipping";

// Grouped-unit visuals (Figma "1D Grouped Units" — Group select box / Grouped
// state): dashed orange bounding box + translucent orange fill, reused for
// an expanded group's bounding box and a collapsed group's representative box.
const GROUP_BOX_STYLE = {
  border: "1.5px dashed #ce4c00",
  background: "rgba(255,217,177,0.2)",
  borderRadius: 1,
};
const GROUP_PAD = 16; // px, screen-space padding around member nodes for the expanded bbox

// Node geometry (Figma: 28px footprint, 20px icon). Diamonds (Interpolate /
// Replicate) use a smaller footprint + icon so the rotated box hugs its
// glyph tightly instead of ballooning past the square units' size — a 24px
// square rotated 45° has a ~34px tip-to-tip footprint, which read as
// noticeably *larger* than the 28px squares, backwards from the Figma spec.
const OUTER = 28,
  ICONSZ = 20;
const DIAMOND = 16,
  DIAMOND_ICONSZ = 14;
// Live Edit node-merge: dropping a dragged unit within half a footprint of
// another drops it on top and merges the two (see mergeNodesInto).
const MERGE_DIST = OUTER / 2;
const MERGE_MIN_DRAG = 3; // world units — below this a "drag" was really a click
// Rect-shaped units (e.g. Spill) render wider-than-tall so they stay visually
// distinct from square/diamond units, but keep the same OUTER logical
// footprint as squares (for line-attachment/hit-testing/ports math) — the
// box is just recentred within that footprint via a render-only offset.
const RECT_W = 32,
  RECT_H = 18;
const PR = 5;
const MIN_SCALE = 0.25,
  MAX_SCALE = 4;
const WHEEL_ZOOM_FACTOR = 1.05; // per wheel notch — gentle
const KEY_ZOOM_FACTOR = 1.2; // per +/- keypress — a deliberate step
// A marquee/select/zoom box this small is a click, not a drag — don't paint
// the blue selection overlay or commit a selection for it (a stray taps
// with the Group-select tool or a held Shift/Ctrl used to flash a whole
// screen-filling box on "drag runs" that were meant to be panning).
const MARQUEE_MIN = 4;
// If a drag covers more than MARQUEE_MIN within this window it's a quick
// "fling" of the mouse, almost always meant as panning — so a marquee (blue
// box) that starts that fast is turned into a pan instead. A deliberate
// box-select is slower than this, so real marquee use is unaffected.
const FLING_MS = 200;

// Snapshot helpers for the network undo/redo (nodes + reach edges). Nodes
// are the "map view" state this project is built around, so Cmd/Ctrl+Z and
// Cmd/Ctrl+Shift+Z step through these snapshots.
const snapNet = (nodes, edges) => ({
  nodes: JSON.parse(JSON.stringify(nodes)),
  edges: JSON.parse(JSON.stringify(edges)),
});
const eqNet = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const MAX_NET_HISTORY = 60;

// Absorb node `fromId` into `toId` (Live Edit drag-and-drop merge): the
// absorbed unit disappears and every reach touching it is redirected to the
// survivor. Reaches that collapse to a self-loop, or that duplicate an
// existing connection in the same direction, are dropped rather than left
// stacked on one another.
const mergeNodesInto = (nodes, edges, fromId, toId) => {
  const out = [];
  const seen = new Set();
  for (const ed of edges) {
    const from = ed.from === fromId ? toId : ed.from;
    const to = ed.to === fromId ? toId : ed.to;
    if (from === to) continue;
    const key = from + ">" + to;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(from === ed.from && to === ed.to ? ed : { ...ed, from, to });
  }
  return { nodes: nodes.filter((n) => n.id !== fromId), edges: out };
};

let uid = 0;
const genId = () => "g" + uid++;
let mCounter = 30;

const sizeOf = (n) => (n.shape === "diamond" ? DIAMOND : OUTER);

// The 1D Weir unit family — every ribbon Weirs entry that drops as a weir
// node. Any of these (or a node already carrying form data) double-clicks
// back into the 1D Weir unit editor.
const WEIR_UNIT_ICONS = new Set([
  "broadWeir", "crumpWeir", "flowHeadControl", "flatVWeir", "gatedWeir",
  "labyrinthWeir", "notionalWeir", "sharpCrestedWeir", "syphonWeir", "generalWeir",
]);
const isWeirUnit = (n) => Boolean(n?.weirData) || WEIR_UNIT_ICONS.has(n.icon);

// World <-> screen space. World coords are the node's stored x/y (pan+zoom
// +rotation independent); screen coords are pixels inside the canvas wrap.
// Node boxes are always drawn at their fixed screen size and unrotated, so
// units never grow/shrink/tilt with the view — only their position does.
const toScreen = (view, wx, wy) => {
  const rad = ((view.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rad),
    sin = Math.sin(rad);
  const rx = wx * cos - wy * sin,
    ry = wx * sin + wy * cos;
  return { x: rx * view.scale + view.tx, y: ry * view.scale + view.ty };
};
const toWorld = (view, sx, sy) => {
  const ux = (sx - view.tx) / view.scale,
    uy = (sy - view.ty) / view.scale;
  const rad = (-(view.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rad),
    sin = Math.sin(rad);
  return { x: ux * cos - uy * sin, y: ux * sin + uy * cos };
};

// A node's screen-space centre. Uses the node's *fixed* on-screen size (not
// scaled), matching how it's actually rendered — computing this by scaling
// world-space half-size instead (as an earlier version did) is what caused
// icons to visibly drift off the ends of their reaches while zooming.
const centerScreen = (n, view) => {
  const s = toScreen(view, n.x, n.y),
    sz = sizeOf(n);
  return { x: s.x + sz / 2, y: s.y + sz / 2 };
};

// World-space position of a chain point, whether it's a real node (centre
// of its footprint) or a plain vertex (its raw stored point).
const pointWorld = (id, ed, nodesArr) => {
  const n = nodesArr.find((x) => x.id === id);
  if (n) {
    const sz = sizeOf(n);
    return { x: n.x + sz / 2, y: n.y + sz / 2 };
  }
  const v = ed.points.find((x) => x.id === id);
  return v ? { x: v.x, y: v.y } : { x: 0, y: 0 };
};

const hit = (n, view, px, py, pad = 6) => {
  const s = toScreen(view, n.x, n.y),
    sz = sizeOf(n);
  return (
    px >= s.x - pad &&
    px <= s.x + sz + pad &&
    py >= s.y - pad &&
    py <= s.y + sz + pad
  );
};

// Closest point on segment (x1,y1)-(x2,y2) to (px,py), plus the distance —
// used to hit-test a dragged ribbon unit against reach lines (splicing it
// into the chain rather than dropping a standalone node).
const closestOnSegment = (px, py, x1, y1, x2, y2) => {
  const dx = x2 - x1,
    dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx,
    cy = y1 + t * dy;
  return { x: cx, y: cy, dist: Math.hypot(px - cx, py - cy) };
};

// --- Polygon ring helpers (Live Edit boolean combine/punch) --------------
// A polygon is `{ points, holes }` — `points` is the outer ring, `holes` is
// an array of inner rings (each an array of {id,x,y}, same shape as
// `points`). Vertices are addressed everywhere by a `ring` key: the string
// "outer", or an integer index into `holes`. `polygon-clipping` speaks a
// different, index-free ring format (arrays of closed [x,y] pairs) so the
// `ringToXY`/`xyToRing`/`polyToGeom` trio only exists to cross that bridge
// at the edges (finishDrawPoly) — everywhere else in this file still just
// reads/writes `{id,x,y}` points.
const polyRing = (poly, ring) => (ring === "outer" ? poly.points : poly.holes[ring]);
const polyWithRing = (poly, ring, pts) => (ring === "outer"
  ? { ...poly, points: pts }
  : { ...poly, holes: poly.holes.map((h, i) => (i === ring ? pts : h)) });
const polyAllRings = (poly) => [["outer", poly.points], ...(poly.holes || []).map((h, i) => [i, h])];

// Signed area (shoelace) of a ring of {x,y} points — only used (via its
// absolute value) to size a polygon-clipping result for the "is this a
// real, area-bearing overlap?" test below.
const signedArea = (pts) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i], p2 = pts[(i + 1) % pts.length];
    a += p1.x * p2.y - p2.x * p1.y;
  }
  return a / 2;
};

const ringToXY = (pts) => { const r = pts.map((p) => [p.x, p.y]); r.push(r[0]); return r; };
const xyToRing = (xy) => {
  const closed = xy.length > 1 && xy[0][0] === xy[xy.length - 1][0] && xy[0][1] === xy[xy.length - 1][1];
  return (closed ? xy.slice(0, -1) : xy).map(([x, y]) => ({ id: genId(), x, y }));
};
// A polygon-clipping "Polygon" geom: outer ring + hole rings, all closed xy.
const polyToGeom = (poly) => [ringToXY(poly.points), ...(poly.holes || []).map(ringToXY)];
const ptsBbox = (pts) => pts.reduce((b, p) => ({
  minX: Math.min(b.minX, p.x), maxX: Math.max(b.maxX, p.x),
  minY: Math.min(b.minY, p.y), maxY: Math.max(b.maxY, p.y),
}), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
const bboxOverlap = (a, b) => a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
// Total area of a polygon-clipping MultiPolygon result (outer rings only —
// good enough for an "is this a real, area-bearing overlap?" test).
const geomArea = (multi) => multi.reduce((sum, rings) => sum + Math.abs(signedArea(rings[0].map(([x, y]) => ({ x, y })))), 0);
// Pen's three modes — plain draw, plus the two explicit Pathfinder
// boolean-combine modes (Punch/Union) hanging off its dropdown. All three
// share the same click-to-place-points drawing mechanics; only what
// `finishDrawPoly` does with the finished shape differs.
const PEN_MODES = new Set(["pen", "pathfinderPunch", "pathfinderUnion"]);
// Vertex-average centroid (not a true area centroid, but a fine pivot for
// rotate/reverse on the kind of shapes this app draws).
const polyCentroid = (pts) => ({
  x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
  y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
});

const ports = (n, view) => {
  const s = toScreen(view, n.x, n.y),
    sz = sizeOf(n);
  const c = centerScreen(n, view);
  return [
    { d: "N", x: c.x, y: s.y - PR },
    { d: "E", x: s.x + sz + PR, y: c.y },
    { d: "S", x: c.x, y: s.y + sz + PR },
    { d: "W", x: s.x - PR, y: c.y },
  ];
};

function NodeBox({ iconKey, shape, selected, hovered, snap, size }) {
  const diamond = shape === "diamond";
  const rect = shape === "rect";
  const borderWidth = hovered ? 3 : 2;
  const boxW = rect ? RECT_W : size;
  const boxH = rect ? RECT_H : size;
  return (
    <div
      style={{
        width: boxW,
        height: boxH,
        boxSizing: "border-box",
        background: selected ? "var(--node-selected-fill)" : "#fff",
        borderRadius: diamond ? 2 : 4,
        border: `${borderWidth}px solid ${selected ? "var(--node-selected-border)" : "var(--text-primary)"}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        transform: rect
          ? `translate(${(size - RECT_W) / 2}px, ${(size - RECT_H) / 2}px)`
          : diamond
            ? "rotate(45deg)"
            : "none",
        boxShadow: snap ? "0 0 0 3px rgba(70,138,243,0.5)" : "none",
      }}
    >
      <img
        src={A[iconKey]}
        alt=""
        draggable={false}
        style={{
          // Rect icons (Spill) are wider than they are tall (18x14 native
          // aspect) inside a much-wider-than-that box (32x18) — matching
          // width's margin convention on the height axis too (RECT_H - 8 =
          // 10) was tried, but that scales the icon down well below its
          // native size (it becomes the shrink-bound axis), reading as
          // "significantly smaller" next to every other unit. Keeping
          // height at its native-fitting size (RECT_H - 4 = 14, i.e. no
          // scaling at all) preserves the actual icon size; the resulting
          // border isn't perfectly even top/bottom vs. left/right, but
          // that's an inherent trade-off of this icon's own aspect ratio
          // versus the box's, not a sizing bug — evening it out fully would
          // require a taller box that no longer reads as flat/wide (the
          // point of using shape "rect" in the first place).
          width: diamond ? DIAMOND_ICONSZ : rect ? RECT_W - 8 : ICONSZ,
          height: diamond ? DIAMOND_ICONSZ : rect ? RECT_H - 4 : ICONSZ,
          objectFit: "contain",
          display: "block",
          transform: diamond ? "rotate(-45deg)" : "none",
          pointerEvents: "none",
        }}
      />
    </div>
  );
}

// Left vertical tool rail (select / group-select / measure / query / comment / edit).
// Group-select and Measure each have a right-click submenu (shape picker;
// Transect) — `hasMenu` flags that so the rail can show a small chevron hint.
const railTools = [
  { icon: A.cursorSelect, name: "Select" },
  { icon: A.rectangleSelect, name: "Group select", hasMenu: true },
  { icon: A.measureTool, name: "Measure", hasMenu: true },
  { icon: A.pointQuery, name: "Point query" },
  { icon: A.edit, name: "Edit" },
];
const EDIT_TOOL_INDEX = railTools.length - 1;

const GROUP_SELECT_SHAPES = [
  { id: "rect", icon: A.rectangleSelect, label: "Rectangle select" },
  { id: "ellipse", icon: A.ellipticalSelect, label: "Elliptical select" },
  { id: "freeform", icon: A.freeformSelect, label: "Freehand select" },
];

// Point-in-polygon (ray casting) — used for the freeform group-select lasso.
function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x,
      yi = poly[i].y,
      xj = poly[j].x,
      yj = poly[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

const btnStyle = {
  font: "inherit",
  fontSize: "var(--fs-xs)",
  padding: "5px 10px",
  borderRadius: 2,
  border: "1px solid var(--border-primary)",
  background: "var(--surface-1)",
  cursor: "pointer",
};

export default function GisCanvas({
  nodes,
  setNodes,
  edges,
  setEdges,
  selected,
  setSelected,
  basemap,
  flyTo,
  onConsumeFlyTo,
  zoomExtent,
  onConsumeZoomExtent,
  ribbonDrag,
  onConsumeRibbonDrag,
  onOpenWeirForm,
  onOpenLongSection,
  weirCommit,
  onWeirCommitted,
  edgeColors,
  degree,
  reachRegistry,
  edgesByReach,
  reachKeyOfEdge,
  onReassignReach,
  annotateTool,
  setAnnotateTool,
  annotations,
  setAnnotations,
  annotationStyle,
  flowLinesOn,
  flowByEdge,
  velocityRange,
  setVelocityRange,
  clipOutOfRange,
  flowLabelsOn,
  flowLabelMetric,
  flowTracerOn,
  flowWidgetOpen,
  setFlowWidgetOpen,
  onOpenFlowLinesPanel,
  polygons,
  setPolygons,
  layers,
  activeLayerId,
  depthLayerOn,
  depthLayerRamp,
}) {
  const showBasemap = !!BASEMAP_SOURCES[basemap];

  // Dummy DTM depth raster (Results panel ▸ Raster ▸ Depth) — a fake
  // heightfield coloured live from whatever ramp the Layer Properties ▸
  // Symbology tab has set (see App.jsx's `depthLayerRamp`). Same terrain
  // generator LayerPropertiesModal uses for its own preview swatch, just
  // rendered full-size onto the map. A real LIDAR/DTM survey tile set always
  // covers a lot more than just the reaches someone happened to draw — see
  // the DEFRA "Survey Data Download" tool — so the tile extends well past
  // the modelled network on every side, not just hugging it.
  const depthBBox = useMemo(() => {
    if (!nodes?.length) return null;
    const xs = nodes.map((n) => n.x), ys = nodes.map((n) => n.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const rangeX = (maxX - minX) || 400, rangeY = (maxY - minY) || 400;
    const padX = rangeX * 1.5, padY = rangeY * 1.5;
    return { x: minX - padX, y: minY - padY, w: rangeX + 2 * padX, h: rangeY + 2 * padY };
  }, [nodes]);
  const depthFineGrid = useMemo(() => makeNoiseGrid("upton-depth-dtm", "fine", 6), []);
  const depthSeed = useMemo(() => (k) => {
    let x = 2166136261;
    const s = `upton-depth-dtm-${k}`;
    for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
    return (x >>> 0) / 4294967295;
  }, []);
  // Real DTM tiles read as a blocky pixel grid at their native cell size
  // (classically 1m/2m for LIDAR, but Defra's coarser Composite DTM is
  // 10m) — each canvas pixel below is one grid cell, and `imageRendering:
  // pixelated` on the <image> (see the render below) stops the browser
  // from smoothing them back into a blur on upscale. `cellWorld` is a
  // single value shared by both axes so cells come out square regardless
  // of the tile's aspect ratio — clamping resX/resY independently (as an
  // earlier version did) let a non-square bbox end up with a different
  // cell size per axis, i.e. rectangles. Cell count is capped per axis —
  // both so the fill loop stays fast on a large tile, and so the blocks
  // stay chunky enough to actually read as "pixelated" at a normal
  // zoomed-out map view; past the cap, cells quietly get coarser than a
  // true 10m rather than the grid growing unbounded.
  const CELL_METRES = 10;
  const MAX_CELLS_PER_AXIS = 256;
  const depthDataUrl = useMemo(() => {
    if (!depthLayerOn || !depthBBox) return null;
    const stops = depthLayerRamp?.stops || PRESET_RAMPS[0].stops;
    // Symbology's step table (colour/value/label/on, one per band, built
    // from Min/Max + Ramp intervals) is what "Graduated" rendering means —
    // classify each cell into a band instead of sampling the continuous
    // gradient, so editing a step's colour, unticking it, or changing the
    // interval count actually shows up on the map. Steps run band 0 = Max
    // down to band N-1 = Min (see LayerPropertiesModal's buildSteps), at
    // the same fractional spacing as `h`, so the nearest band by fraction
    // is the correct classification — Min/Max only relabels the values
    // shown in the table, it doesn't shift which cells land in which band.
    const steps = depthLayerRamp?.steps;
    const targetCellWorld = CELL_METRES / METERS_PER_WORLD_UNIT;
    const rawResX = depthBBox.w / targetCellWorld, rawResY = depthBBox.h / targetCellWorld;
    const growth = Math.max(1, rawResX / MAX_CELLS_PER_AXIS, rawResY / MAX_CELLS_PER_AXIS);
    const cellWorld = targetCellWorld * growth;
    const resX = Math.max(8, Math.round(depthBBox.w / cellWorld));
    const resY = Math.max(8, Math.round(depthBBox.h / cellWorld));
    // terrainHeight's raw output doesn't reliably span the full 0..1 range
    // (the slope/valley/noise mix realistically tops out well short of 1) —
    // sample every cell once first and contrast-stretch against the actual
    // min/max achieved, the same way a real DTM's colour ramp is stretched
    // to the layer's true data range rather than a nominal 0..1. Without
    // this, the ramp's outer stops/bands never appear on the map at all.
    const raw = new Float32Array(resX * resY);
    let minH = Infinity, maxH = -Infinity;
    for (let y = 0; y < resY; y++) {
      for (let x = 0; x < resX; x++) {
        const h = terrainHeight(x / (resX - 1), y / (resY - 1), depthSeed, depthFineGrid);
        raw[y * resX + x] = h;
        if (h < minH) minH = h;
        if (h > maxH) maxH = h;
      }
    }
    const span = (maxH - minH) || 1;
    const canvas = document.createElement("canvas");
    canvas.width = resX; canvas.height = resY;
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(resX, resY);
    for (let y = 0; y < resY; y++) {
      for (let x = 0; x < resX; x++) {
        const h = (raw[y * resX + x] - minH) / span;
        let r, g, b, a = 222;
        if (steps && steps.length > 1) {
          const band = steps[Math.min(steps.length - 1, Math.max(0, Math.round((1 - h) * (steps.length - 1))))];
          if (band.on === false) { r = g = b = a = 0; }
          else [r, g, b] = hexToRgb(band.color);
        } else {
          [r, g, b] = hexToRgb(sampleRamp(stops, h));
        }
        const i = (y * resX + x) * 4;
        img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = a;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  }, [depthLayerOn, depthLayerRamp, depthBBox, depthFineGrid, depthSeed]);
  const [hovered, setHovered] = useState(null);
  const [dragNode, setDragNode] = useState(null);
  const [dragVertex, setDragVertex] = useState(null);
  const [selectedVertex, setSelectedVertex] = useState(null); // { edgeId, pid }
  const [hoverSplice, setHoverSplice] = useState(null); // { edgeId, segIndex, x, y } — ribbon-drag hovering a reach line
  const [dragCurve, setDragCurve] = useState(null);
  const [wire, setWire] = useState(null);
  const [snapTo, setSnapTo] = useState(null);
  const [hoverSeg, setHoverSeg] = useState(null);
  const [hoverLine, setHoverLine] = useState(null);
  const [dropHint, setDropHint] = useState(false);
  const [activeTool, setActiveTool] = useState(0);
  const [liveEdit, setLiveEdit] = useState(false);
  // Set true by any Edit-toolbar action once Live Edit is on; gates whether
  // stopping edit shows the Discard/Cancel/Save dialog or just exits clean.
  const [editDirty, setEditDirty] = useState(false);
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const handleStopEdit = () => {
    if (editDirty) setSaveModalOpen(true);
    else { setLiveEdit(false); setActiveTool(0); }
  };
  const handleEditSave = () => {
    setSaveModalOpen(false); setEditDirty(false); setLiveEdit(false); setActiveTool(0);
    setDrawPoly(null); setPolyDrag(null); setSelectedPolyId(null); setSelectedPolyVertices([]);
    setPolyPast([]); setPolyFuture([]);
  };
  const handleEditDiscard = () => {
    setSaveModalOpen(false); setEditDirty(false); setLiveEdit(false); setActiveTool(0);
    setPolygons(polygonsAtEditStart.current ?? polygons);
    setDrawPoly(null); setPolyDrag(null); setSelectedPolyId(null); setSelectedPolyVertices([]);
    setPolyPast([]); setPolyFuture([]);
  };
  const handleEditCancel = () => setSaveModalOpen(false);
  const [revertModalOpen, setRevertModalOpen] = useState(false);
  const handleRevertConfirm = () => {
    setRevertModalOpen(false);
    setPolygons(polygonsAtEditStart.current ?? polygons);
    setDrawPoly(null); setPolyDrag(null); setSelectedPolyId(null); setSelectedPolyIds([]); setSelectedPolyVertices([]);
    setPolyPast([]); setPolyFuture([]); setPolySubTool(null);
  };

  // --- Polygon editing (Live Edit phase 3) -----------------------------
  // Real editable vector layer, gated to Live Edit — `polygons`/
  // `setPolygons` are lifted to App.jsx so they persist across Live Edit
  // sessions; `polySubTool`/`snapOn` are controlled here and passed down to
  // EditToolbar so its buttons reflect real state instead of being
  // decorative. Undo/redo is a plain snapshot stack — simple and correct
  // at this data scale (a handful of polygons, not thousands).
  const [armedSubTool, setPolySubTool] = useState(null); // "pen" | "addVertex" | "movePolygon" | "viewAttribute" | null
  // Holding Ctrl/Cmd temporarily swaps the armed edit tool for plain cursor
  // select, so a shape can be picked without e.g. adding a vertex.
  const [modHeld, setModHeld] = useState(false);
  useEffect(() => {
    const sync = (e) => setModHeld(e.ctrlKey || e.metaKey);
    const clear = () => setModHeld(false);
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", clear);
    };
  }, []);
  const [snapOn, setSnapOn] = useState(true);
  const [drawPoly, setDrawPoly] = useState(null); // { points: [{x,y}], cursor } — in-progress new polygon
  const polySubTool = modHeld && liveEdit && !drawPoly ? null : armedSubTool;
  // Cursor-select behaviour in Live Edit: shapes and vertices are clickable
  // for selection only — either Ctrl/Cmd over an armed edit tool, or the
  // rail's Cursor tool picked manually with no edit tool armed.
  const cursorSelectMode = liveEdit && !drawPoly && (armedSubTool ? modHeld : activeTool === 0);
  const [polyDrag, setPolyDrag] = useState(null); // { type: "vertex", polyId, ring, vIdx, ox, oy } | { type: "polygon", polyId, sx, sy, origPoints, origHoles } | { type: "polygon-group", polyIds, sx, sy, origById: Map(id -> {points, holes}) }
  const [selectedPolyId, setSelectedPolyId] = useState(null);
  // Multi-select for the rail's Select/Group-select tools (marquee'd or
  // shift/ctrl-clicked polygons) — separate from `selectedPolyId`, which is
  // the EditToolbar's own single-shape concept (Move/View attribute). When
  // exactly one polygon is in `selectedPolyIds` the two stay in sync so the
  // attribute popup etc. still works no matter which tool selected it.
  const [selectedPolyIds, setSelectedPolyIds] = useState([]);
  // Which vertex/vertices are currently selected — an array so Shift+click
  // can build up a temporary multi-vertex group (Move/Add vertex/Pen) that
  // then drags/deletes together; a plain click collapses it back to one.
  const [selectedPolyVertices, setSelectedPolyVertices] = useState([]); // [{ polyId, ring, vIdx }] — ring is "outer" or a holes[] index
  const isVertexSelected = (polyId, ring, vIdx) => selectedPolyVertices.some((t) => t.polyId === polyId && t.ring === ring && t.vIdx === vIdx);
  // Shift+click-and-hold on empty canvas (Move/Add vertex, Pen) draws a
  // temporary rectangular marquee across every polygon's vertices — same
  // "keep building the group" idea as Shift+clicking them one at a time,
  // just faster for grabbing a cluster at once. Screen-space {x0,y0,x1,y1}.
  const [polyVertexMarquee, setPolyVertexMarquee] = useState(null);
  const [polySnapPoint, setPolySnapPoint] = useState(null); // world {x,y} — visual snap feedback ring
  const [polyHoverSeg, setPolyHoverSeg] = useState(null); // { x, y } world — "add vertex here" ghost preview while hovering an edge
  const [hoveredPolyVertex, setHoveredPolyVertex] = useState(null); // { polyId, ring, vIdx } — hover target for the Delete/Backspace shortcut (Add/Delete-vertex tools)
  const [polyPast, setPolyPast] = useState([]);
  const [polyFuture, setPolyFuture] = useState([]);
  const polygonsAtEditStart = useRef(null);
  // While a Live Edit polygon tool is armed, the 1D network layer must not
  // intercept pointer events — its nodes/vertices are plain divs and SVG
  // shapes that paint on top of the polygon layer, so without this they'd
  // silently swallow clicks/drags meant for polygons underneath (a real bug:
  // dragging "through" a node used to drag the node instead of the polygon).
  const networkReadOnly = liveEdit && !!armedSubTool;

  const pushPolyHistory = () => { setPolyPast((p) => [...p, polygons]); setPolyFuture([]); };
  const undoPoly = () => {
    if (!polyPast.length) return;
    setPolyFuture((f) => [polygons, ...f]);
    setPolygons(polyPast[polyPast.length - 1]);
    setPolyPast((p) => p.slice(0, -1));
  };
  const redoPoly = () => {
    if (!polyFuture.length) return;
    setPolyPast((p) => [...p, polygons]);
    setPolygons(polyFuture[0]);
    setPolyFuture((f) => f.slice(1));
  };

  // Network undo/redo (Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z): a snapshot stack of
  // { nodes, edges }. Refs, not state, because nothing renders it — this
  // sidesteps stale-closure issues when the keys are rolled rapidly. A
  // "begin" snapshot is captured when a gesture starts (node/vertex/curve
  // drag) and committed once on completion; discrete one-shot mutations
  // (drops, links, deletes, curve adds) push their before-state directly.
  // If an undo entry turns out to have made no actual change (e.g. an
  // idempotent curve click, or a drag that never moved), it's skipped.
  const netPastRef = useRef([]);
  const netFutureRef = useRef([]);
  const netBeginRef = useRef(null);
  const pushNet = (pre) => {
    netPastRef.current = [...netPastRef.current, pre].slice(-MAX_NET_HISTORY);
    netFutureRef.current = [];
  };
  const reconcileNetSelection = (state) => {
    const ids = new Set(state.nodes.map((n) => n.id));
    setSelected((sel) => sel.filter((id) => ids.has(id)));
    setSelectedVertex((v) => {
      if (!v) return null;
      const edge = state.edges.find((e) => e.id === v.edgeId);
      return edge && edge.points.some((p) => p.id === v.pid) ? v : null;
    });
    setConfirmIds(null);
    setPicker(null);
    setWire(null);
  };
  const undoNet = () => {
    const past = netPastRef.current;
    let pruned = past;
    while (pruned.length) {
      const prev = pruned[pruned.length - 1];
      if (eqNet(prev, { nodes, edges })) {
        pruned = pruned.slice(0, -1);
        continue;
      }
      netFutureRef.current = [...netFutureRef.current, { nodes, edges }];
      reconcileNetSelection(prev);
      setNodes(prev.nodes);
      setEdges(prev.edges);
      netPastRef.current = pruned.slice(0, -1);
      return;
    }
    netPastRef.current = pruned;
  };
  const redoNet = () => {
    const future = netFutureRef.current;
    if (!future.length) return;
    const next = future[future.length - 1];
    netPastRef.current = [...netPastRef.current, { nodes, edges }].slice(-MAX_NET_HISTORY);
    reconcileNetSelection(next);
    setNodes(next.nodes);
    setEdges(next.edges);
    netFutureRef.current = future.slice(0, -1);
  };
  const POLY_SNAP_PX = 10;
  const ADD_VERTEX_PRECISE_PX = 8; // tight — right on a line, any shape
  const ADD_VERTEX_LOOSE_PX = 80; // generous — anywhere between two of the *active* shape's vertices, not necessarily on the line
  const VERTEX_HIT_PX = 7; // if the closest point on a segment is this close to one of its own endpoints, the click is aimed at that existing vertex, not the line — don't offer to insert a near-duplicate right beside it
  const nearAnEndpoint = (c, a, b) => Math.hypot(c.x - a.x, c.y - a.y) < VERTEX_HIT_PX || Math.hypot(c.x - b.x, c.y - b.y) < VERTEX_HIT_PX;
  // Finds where an Add-vertex click/hover at screen point `p` would insert
  // a point: a precise pass against every polygon's edges (projected onto
  // the line, tight radius), falling back — once a shape is "active"
  // (`activeId`) — to a loose pass against just that shape's edges, using
  // the raw point instead of the projection (standard GIS-tool
  // "click roughly between two vertices" convenience). Either pass skips
  // a segment where the click is really on one of its existing endpoints
  // — otherwise a near-miss on a vertex (easy to do; they're small) reads
  // as "insert a new one right next to it" instead of doing nothing.
  const findAddVertexTarget = (p, w, activeId) => {
    let best = null, bestDist = ADD_VERTEX_PRECISE_PX;
    polygons.forEach((poly) => {
      polyAllRings(poly).forEach(([ring, pts]) => {
        const chain = pts.map((v) => toScreen(view, v.x, v.y));
        for (let i = 0; i < chain.length; i++) {
          const a = chain[i], b = chain[(i + 1) % chain.length];
          const c = closestOnSegment(p.x, p.y, a.x, a.y, b.x, b.y);
          if (c.dist < bestDist && !nearAnEndpoint(c, a, b)) { bestDist = c.dist; best = { polyId: poly.id, ring, segIndex: i, world: toWorld(view, c.x, c.y) }; }
        }
      });
    });
    if (best || !activeId) return best;
    const poly = polygons.find((pg) => pg.id === activeId);
    if (!poly) return null;
    let loose = null, looseDist = ADD_VERTEX_LOOSE_PX;
    polyAllRings(poly).forEach(([ring, pts]) => {
      const chain = pts.map((v) => toScreen(view, v.x, v.y));
      for (let i = 0; i < chain.length; i++) {
        const a = chain[i], b = chain[(i + 1) % chain.length];
        const c = closestOnSegment(p.x, p.y, a.x, a.y, b.x, b.y);
        if (c.dist < looseDist && !nearAnEndpoint(c, a, b)) { looseDist = c.dist; loose = { polyId: poly.id, ring, segIndex: i, world: w }; }
      }
    });
    return loose;
  };
  // Shared by Add-vertex and Pen (before Pen's started its own new shape):
  // inserts at a `findAddVertexTarget` hit, then immediately arms the same
  // drag Move-vertex uses on the point just placed — click to add, hold to
  // adjust, Delete/Backspace to remove once it's selected.
  const insertVertexAndArmDrag = (target) => {
    pushPolyHistory();
    const newVIdx = target.segIndex + 1;
    const newId = genId();
    setPolygons((ps) => ps.map((pg) => {
      if (pg.id !== target.polyId) return pg;
      const pts = [...polyRing(pg, target.ring)];
      pts.splice(newVIdx, 0, { id: newId, x: target.world.x, y: target.world.y });
      return polyWithRing(pg, target.ring, pts);
    }));
    setEditDirty(true);
    setPolyHoverSeg(null);
    setSelectedPolyId(target.polyId);
    setSelectedPolyVertices([{ polyId: target.polyId, ring: target.ring, vIdx: newVIdx }]);
    setPolyDrag({
      type: "vertex", ox: 0, oy: 0, anchor: { x: target.world.x, y: target.world.y },
      targets: [{ polyId: target.polyId, ring: target.ring, vIdx: newVIdx, x: target.world.x, y: target.world.y }],
    });
  };
  const findPolySnap = (wx, wy, excludePolyId, excludeRing, excludeVIdx) => {
    if (!snapOn) return null;
    const thresh = POLY_SNAP_PX / view.scale;
    let best = null, bestD = thresh * thresh;
    polygons.forEach((poly) => {
      polyAllRings(poly).forEach(([ring, pts]) => {
        pts.forEach((v, i) => {
          if (poly.id === excludePolyId && ring === excludeRing && i === excludeVIdx) return;
          const d = (v.x - wx) ** 2 + (v.y - wy) ** 2;
          if (d < bestD) { bestD = d; best = { x: v.x, y: v.y }; }
        });
      });
    });
    return best;
  };
  // Finishing a new shape doesn't just append it — following standard
  // GIS-editor convention, a clockwise shape drawn over an existing one on
  // the same layer unions into it; an anti-clockwise shape drawn inside one
  // punches a hole out of it. Only a shape that doesn't overlap anything
  // becomes a new standalone polygon.
  // Plain Pen always draws its own standalone shape — combining/punching
  // is no longer inferred from winding direction. That's now an explicit
  // choice, Pen's own "Pathfinder" sub-menu (Punch/Union), decoupled from
  // drawing itself per review — pick one of those first if that's what
  // you want; drawing over nothing is otherwise always just a new shape.
  const finishDrawPoly = () => {
    if (!drawPoly || drawPoly.points.length < 3) { setDrawPoly(null); return; }
    pushPolyHistory();
    const layerId = activeLayerId || "demo-shapefile";
    const mode = polySubTool; // "pen" | "pathfinderPunch" | "pathfinderUnion"
    const standalone = (ps) => [...ps, {
      id: genId(), name: "Polygon " + (ps.length + 1), layerId,
      points: drawPoly.points.map((p) => ({ id: genId(), x: p.x, y: p.y })), holes: [],
    }];

    if (mode !== "pathfinderPunch" && mode !== "pathfinderUnion") {
      setPolygons(standalone);
      setDrawPoly(null);
      setEditDirty(true);
      return;
    }

    const newRing = ringToXY(drawPoly.points);
    const newBbox = ptsBbox(drawPoly.points);
    setPolygons((ps) => {
      const candidates = ps.filter((pg) => pg.layerId === layerId
        && bboxOverlap(newBbox, ptsBbox(pg.points))
        && geomArea(polygonClipping.intersection(polyToGeom(pg), [newRing])) > 1e-6);

      if (candidates.length === 0) return standalone(ps);

      const consumedIds = new Set(candidates.map((c) => c.id));
      const resultGeom = mode === "pathfinderUnion"
        ? polygonClipping.union([newRing], candidates.map(polyToGeom))
        : polygonClipping.difference(candidates.map(polyToGeom), [newRing]);
      const resultPolys = resultGeom.map((rings, i) => {
        const reused = i === 0 ? candidates[0] : null;
        return {
          id: reused?.id || genId(),
          name: reused?.name || ("Polygon " + (ps.length + 1 + i)),
          layerId,
          points: xyToRing(rings[0]),
          holes: rings.slice(1).map(xyToRing),
        };
      });
      return [...ps.filter((pg) => !consumedIds.has(pg.id)), ...resultPolys];
    });
    setDrawPoly(null);
    setEditDirty(true);
  };
  // Delete vertex is exclusive — it only ever removes on click, so precise
  // manipulation doesn't get muddied by drag/insert affordances. Move
  // vertex, Add vertex, and Pen all drag an existing point the same way
  // when the mousedown actually lands on its circle (Pen's and Add
  // vertex's own "insert on a line" behaviour is a separate click target —
  // clicking blank canvas or a line, not an existing vertex).
  const vertexMouseDown = (e, polyId, ring, vIdx) => {
    e.stopPropagation();
    if (polySubTool === "moveVertex" || polySubTool === "addVertex" || polySubTool === "pen") {
      const poly = polygons.find((pg) => pg.id === polyId);
      const v = polyRing(poly, ring)[vIdx];
      const p = pt(e);
      const s = toScreen(view, v.x, v.y);
      pushPolyHistory();
      setSelectedPolyId(polyId);
      // Shift+click toggles this vertex into/out of a temporary multi-
      // selection; a plain click on one already in a multi-selection keeps
      // dragging the whole group, otherwise it collapses to just this one.
      const already = isVertexSelected(polyId, ring, vIdx);
      const nextSelection = e.shiftKey
        ? already
          ? selectedPolyVertices.filter((t) => !(t.polyId === polyId && t.ring === ring && t.vIdx === vIdx))
          : [...selectedPolyVertices, { polyId, ring, vIdx }]
        : already && selectedPolyVertices.length > 1
          ? selectedPolyVertices
          : [{ polyId, ring, vIdx }];
      setSelectedPolyVertices(nextSelection);
      if (!nextSelection.some((t) => t.polyId === polyId && t.ring === ring && t.vIdx === vIdx)) {
        // Shift-clicked to remove this one from the group — nothing to drag.
        setEditDirty(true);
        return;
      }
      const targets = nextSelection.map((t) => {
        const tp = polygons.find((pg) => pg.id === t.polyId);
        const tv = polyRing(tp, t.ring)[t.vIdx];
        return { ...t, x: tv.x, y: tv.y };
      });
      setPolyDrag({ type: "vertex", ox: p.x - s.x, oy: p.y - s.y, anchor: { x: v.x, y: v.y }, targets });
      setEditDirty(true);
      return;
    }
    if (polySubTool === "deleteVertex") {
      deletePolyVertex(polyId, ring, vIdx);
      setHoveredPolyVertex(null);
    }
  };
  // Ctrl/Cmd-held select: pick a vertex (Shift adds to the group) without dragging it.
  const vertexSelectDown = (e, polyId, ring, vIdx) => {
    e.stopPropagation();
    const already = isVertexSelected(polyId, ring, vIdx);
    setSelectedPolyId(polyId);
    setSelectedPolyIds([polyId]);
    setSelectedPolyVertices(e.shiftKey
      ? already
        ? selectedPolyVertices.filter((t) => !(t.polyId === polyId && t.ring === ring && t.vIdx === vIdx))
        : [...selectedPolyVertices, { polyId, ring, vIdx }]
      : [{ polyId, ring, vIdx }]);
  };
  // Small sequential vertex number beside a point ("draw by numbers").
  const vertexLabel = (x, y, n) => (
    <text x={x + 8} y={y + 12} fontSize={10} fontWeight={600} fill="var(--orange-900)"
      stroke="var(--surface-1)" strokeWidth={3} paintOrder="stroke"
      style={{ pointerEvents: "none", userSelect: "none" }}>{n}</text>
  );
  const polyBodyDown = (e, polyId) => {
    // Ctrl/Cmd held over an armed edit tool: plain select, no vertex/move edits.
    if (cursorSelectMode) {
      e.stopPropagation();
      setSelectedPolyIds([polyId]);
      setSelectedPolyId(polyId);
      setSelectedPolyVertices([]);
      return;
    }
    // No EditToolbar sub-tool armed — the rail's own Group-select tool can
    // still grab and drag a shape directly (click-drag to move like it
    // would a network node), same as marquee-then-move-as-a-group.
    // Deliberately not the plain Cursor/Select tool — moving a shape is
    // exclusively Move-shape's (or Group-select's) job, not an incidental
    // side effect of the general-purpose selection tool.
    if (!polySubTool && liveEdit && activeTool === 1) {
      e.stopPropagation();
      const asGroup = selectedPolyIds.includes(polyId) && selectedPolyIds.length > 1;
      const dragIds = asGroup ? selectedPolyIds : [polyId];
      if (!asGroup) { setSelectedPolyIds([polyId]); setSelectedPolyId(polyId); }
      pushPolyHistory();
      const origById = new Map(dragIds.map((id) => {
        const pg = polygons.find((p) => p.id === id);
        return [id, { points: pg.points, holes: pg.holes || [] }];
      }));
      setPolyDrag({ type: "polygon-group", polyIds: dragIds, sx: e.clientX, sy: e.clientY, origById });
      setEditDirty(true);
      return;
    }
    if (polySubTool === "movePolygon") {
      e.stopPropagation();
      const poly = polygons.find((pg) => pg.id === polyId);
      pushPolyHistory();
      setSelectedPolyId(polyId);
      setSelectedPolyVertices([]);
      setPolyDrag({ type: "polygon", polyId, sx: e.clientX, sy: e.clientY, origPoints: poly.points, origHoles: poly.holes || [] });
      setEditDirty(true);
      return;
    }
    if (polySubTool === "rotateShape") {
      e.stopPropagation();
      const poly = polygons.find((pg) => pg.id === polyId);
      const centroid = polyCentroid(poly.points);
      const p = pt(e);
      const w = toWorld(view, p.x, p.y);
      pushPolyHistory();
      setSelectedPolyId(polyId);
      setSelectedPolyVertices([]);
      setPolyDrag({
        type: "rotate", polyId, centroid,
        startAngle: Math.atan2(w.y - centroid.y, w.x - centroid.x),
        origPoints: poly.points, origHoles: poly.holes || [],
      });
      setEditDirty(true);
      return;
    }
    if (polySubTool === "reverseShape") {
      // Click-to-flip, not a drag — default mirrors left/right, Alt+click
      // mirrors top/bottom, both around the shape's own centroid.
      e.stopPropagation();
      const poly = polygons.find((pg) => pg.id === polyId);
      const centroid = polyCentroid(poly.points);
      const flip = e.altKey
        ? (v) => ({ ...v, y: 2 * centroid.y - v.y })
        : (v) => ({ ...v, x: 2 * centroid.x - v.x });
      pushPolyHistory();
      setPolygons((ps) => ps.map((pg) => (
        pg.id === polyId ? { ...pg, points: pg.points.map(flip), holes: (pg.holes || []).map((h) => h.map(flip)) } : pg
      )));
      setSelectedPolyId(polyId);
      setSelectedPolyVertices([]);
      setEditDirty(true);
      return;
    }
    if (polySubTool === "deleteShape") {
      // Select only — the actual delete is Delete/Backspace, a deliberate
      // two-step so a whole shape can't disappear from a single stray
      // click. Shift+click builds up a temporary multi-shape selection
      // the same way Shift+click does for vertices; a plain click on one
      // already in that group keeps it, otherwise it collapses to just
      // the one clicked.
      e.stopPropagation();
      const already = selectedPolyIds.includes(polyId);
      const next = e.shiftKey
        ? already ? selectedPolyIds.filter((id) => id !== polyId) : [...selectedPolyIds, polyId]
        : already && selectedPolyIds.length > 1 ? selectedPolyIds : [polyId];
      setSelectedPolyIds(next);
      setSelectedPolyId(next.length === 1 ? next[0] : null);
      setSelectedPolyVertices([]);
      return;
    }
    if (polySubTool === "viewAttribute") {
      e.stopPropagation();
      setSelectedPolyId(polyId);
      setSelectedPolyVertices([]);
      return;
    }
    // pen/addVertex: don't stopPropagation — let clicks pass through to the
    // canvas so drawing/inserting still works even over an existing shape.
  };
  // Deletes any number of vertices (a Shift+click group, or just one) in a
  // single pass. Grouped per polygon, then per ring, removing each ring's
  // indices highest-first so multiple deletions in the same ring don't
  // invalidate each other's positions; ring keys themselves are processed
  // numeric-descending (holes only — "outer" never shifts a hole's index)
  // so a fully-emptied hole disappearing doesn't renumber another hole
  // still queued for its own removal in the same pass.
  const deletePolyVertices = (targets) => {
    if (!targets.length) return;
    pushPolyHistory();
    const byPoly = new Map();
    targets.forEach((t) => {
      if (!byPoly.has(t.polyId)) byPoly.set(t.polyId, []);
      byPoly.get(t.polyId).push(t);
    });
    setPolygons((ps) => ps.map((pg) => {
      const forThis = byPoly.get(pg.id);
      if (!forThis) return pg;
      const byRing = new Map();
      forThis.forEach((t) => {
        if (!byRing.has(t.ring)) byRing.set(t.ring, []);
        byRing.get(t.ring).push(t.vIdx);
      });
      const ringKeys = [...byRing.keys()].sort((a, b) => {
        if (a === "outer") return 1;
        if (b === "outer") return -1;
        return b - a;
      });
      let next = pg;
      ringKeys.forEach((ring) => {
        const pts = polyRing(next, ring);
        const vIdxs = new Set(byRing.get(ring));
        if (pts.length - vIdxs.size < 3) {
          // A hole ring shrunk below a triangle just disappears instead of
          // leaving a degenerate 1-2 point ring around; the outer ring
          // can't go below 3 at all (that would delete the shape), so its
          // over-eager deletions in this pass are simply skipped.
          if (ring !== "outer") next = { ...next, holes: next.holes.filter((_, i) => i !== ring) };
          return;
        }
        next = polyWithRing(next, ring, pts.filter((_, i) => !vIdxs.has(i)));
      });
      return next;
    }));
    setSelectedPolyVertices([]);
    setHoveredPolyVertex(null);
    setEditDirty(true);
  };
  const deletePolyVertex = (polyId, ring, vIdx) => deletePolyVertices([{ polyId, ring, vIdx }]);
  // Deletes any number of shapes (a Shift+click group, or just one) in a
  // single pass — mirrors deletePolyVertices.
  const deletePolygons = (ids) => {
    if (!ids.length) return;
    pushPolyHistory();
    const idSet = new Set(ids);
    setPolygons((ps) => ps.filter((pg) => !idSet.has(pg.id)));
    setSelectedPolyId(null);
    setSelectedPolyIds([]);
    setSelectedPolyVertices([]);
    setEditDirty(true);
  };
  const deletePolygon = (polyId) => deletePolygons([polyId]);
  // Any change of sub-tool abandons an in-progress polygon draw rather
  // than leaving it orphaned mid-shape — including switching between
  // Pen's own Draw/Punch/Union, not just leaving the pen family entirely.
  // Without this, a half-finished draw survived a mode switch and the
  // next shape's clicks kept appending to it instead of starting fresh —
  // exactly what produced the stray, far-flung "vertex artefact" points
  // and scribble lines a pan would later reveal.
  useEffect(() => {
    setDrawPoly(null);
    if (polySubTool !== "addVertex" && polySubTool !== "deleteVertex") setHoveredPolyVertex(null);
  }, [polySubTool]);
  useEffect(() => {
    if (!liveEdit) { setDrawPoly(null); setPolySubTool(null); setSelectedPolyId(null); setSelectedPolyIds([]); setSelectedPolyVertices([]); setHoveredPolyVertex(null); }
  }, [liveEdit]);
  const [navHover, setNavHover] = useState(null);
  // tx/ty/scale centre+fit the default view on the demo network's real-
  // georeferenced Upton-upon-Severn coordinates (see App.jsx's INIT_NODES —
  // 23 nodes the user drew in-app, spanning ~1450 world units north-south
  // along the River Severn). Scale is dialled back from 1 to keep the whole
  // reach in view on load instead of only showing a zoomed-in fragment.
  const [view, setView] = useState({ scale: 0.45, tx: 746, ty: 416, rotation: 0 });
  const [panMode, setPanMode] = useState(false);
  const [zoomMode, setZoomMode] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panDrag, setPanDrag] = useState(null);
  const [toolDrag, setToolDrag] = useState(null);
  const [picker, setPicker] = useState(null);
  const [reachPicker, setReachPicker] = useState(null);
  const [confirmIds, setConfirmIds] = useState(null);
  const [cursorWorld, setCursorWorld] = useState(null);
  const [groups, setGroups] = useState([]); // { id, name, memberIds, collapsed }
  const [contextMenu, setContextMenu] = useState(null); // { x, y, items }

  // Annotation tools (Home tab's Add Content menu): `annotateTool` is armed
  // externally (App owns it, since the Home ribbon lives outside GisCanvas)
  // and stays set across multiple placements until Escape or picking another
  // tool. `annotateDraft` is the in-progress stroke/arrow; `textEditing` is
  // the text box currently being typed (world-space position + live value).
  const [annotateDraft, setAnnotateDraft] = useState(null); // { type:'marker'|'highlighter', points:[world] } | { type:'arrow', from, to }
  const [textEditing, setTextEditing] = useState(null); // { id, x, y, value }

  useEffect(() => {
    setAnnotateDraft(null);
  }, [annotateTool]);

// Committing a confirmed 1D Weir form. The form only opens for editing
// (double-click an existing weir) — dropping a Weir from the ribbon places
// the node directly through the ordinary drop path above, and confirming the
// form just saves the data onto that node. The App clears `weirCommit` via
// `onWeirCommitted` once the node is updated.
useEffect(() => {
  if (!weirCommit) return;
  const { draft, data } = weirCommit;
  pushNet(snapNet(nodes, edges));
  setNodes((ns) =>
    ns.map((node) => (node.id === draft.id ? { ...node, weirData: data } : node)),
  );
  setSelected([draft.id]);
  onWeirCommitted?.();
}, [weirCommit, nodes, edges]);

  // Group-select tool: shape (rect/ellipse/freeform, picked via right-click
  // submenu) + the in-progress marquee itself. `mode` on the marquee is
  // replace (plain drag) / add (Shift+drag) / subtract (Alt+drag).
  const [groupSelectShape, setGroupSelectShape] = useState("rect");
  const [groupSelectMenuOpen, setGroupSelectMenuOpen] = useState(false);
  const [marquee, setMarquee] = useState(null); // { mode, shape, x0,y0,x1,y1, path:[{x,y}] }
  // Fling guard: on the first onMove that takes the drag past MARQUEE_MIN we
  // check how fast the drag started; a lightning-quick start becomes a pan.
  const marqueeFirstRef = useRef(false);

  // Measure tool: click to add points, Enter/double-click to finish. Each
  // segment shows its own distance plus a running total; `mode` distinguishes
  // a plain measure line from a Transect (finishing one opens the popup).
  const [measure, setMeasure] = useState(null); // { mode:'measure'|'transect', points:[{x,y} world], cursor:{x,y} world }
  const [measureArmedMode, setMeasureArmedMode] = useState("measure"); // which mode a click starts — set by the rail button (measure) or its Transect submenu item
  const [measureMenuOpen, setMeasureMenuOpen] = useState(false);
  const [finishedMeasure, setFinishedMeasure] = useState(null); // last completed measure line, stays drawn until cleared
  const [transectPopup, setTransectPopup] = useState(null); // { lengthM }

  const wrapRef = useRef(null);

  // Close either rail submenu on any click elsewhere (both stopPropagation
  // themselves, so this only fires for genuine outside clicks).
  useEffect(() => {
    if (!groupSelectMenuOpen && !measureMenuOpen) return;
    const onDown = () => {
      setGroupSelectMenuOpen(false);
      setMeasureMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [groupSelectMenuOpen, measureMenuOpen]);

  // Switching away from the group-select / measure tools drops whatever was
  // mid-draw for that tool, matching how other tools reset when you leave them.
  useEffect(() => {
    if (activeTool !== 1) setMarquee(null);
    if (activeTool !== 2) {
      setMeasure(null);
      setFinishedMeasure(null);
    }
  }, [activeTool]);

  const pt = (e) => {
    const r = wrapRef.current.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // Node id -> the group it currently belongs to (a node is a member of at
  // most one group at a time).
  const groupOfNode = {};
  for (const g of groups) for (const id of g.memberIds) groupOfNode[id] = g;

  // Flow Tracer: walks upstream (against edge direction) from the single
  // selected node, collecting every edge on the way back to an origin —
  // demo-only "where did this water come from" trace.
  const tracedEdgeIds = useMemo(() => {
    if (!flowTracerOn || selected.length !== 1 || !edges.length) return null;
    const ids = new Set();
    const queue = [selected[0]];
    const seenNodes = new Set(queue);
    while (queue.length) {
      const nodeId = queue.shift();
      edges.forEach((e) => {
        if (e.to === nodeId && !ids.has(e.id)) {
          ids.add(e.id);
          if (!seenNodes.has(e.from)) {
            seenNodes.add(e.from);
            queue.push(e.from);
          }
        }
      });
    }
    return ids;
  }, [flowTracerOn, selected, edges]);

  const groupCentroidWorld = (g) => {
    const members = nodes.filter((n) => g.memberIds.includes(n.id));
    if (!members.length) return { x: 0, y: 0 };
    const cx =
      members.reduce((s, n) => s + n.x + sizeOf(n) / 2, 0) / members.length;
    const cy =
      members.reduce((s, n) => s + n.y + sizeOf(n) / 2, 0) / members.length;
    return { x: cx, y: cy };
  };

  // A chain endpoint's effective screen position — substitutes a collapsed
  // group's single representative position for any hidden member node.
  const resolveEndpoint = (nodeId) => {
    const g = groupOfNode[nodeId];
    if (g && g.collapsed) {
      const c = groupCentroidWorld(g);
      return { screen: toScreen(view, c.x, c.y), groupId: g.id };
    }
    const n = nodes.find((x) => x.id === nodeId);
    return n ? { screen: centerScreen(n, view), groupId: null } : null;
  };

  // Create a group from a multi-selection — members already in another
  // group are pulled out of it first (a node belongs to only one group).
  const createGroup = (ids) => {
    if (ids.length < 2) return;
    setGroups((gs) => {
      const cleaned = gs
        .map((g) => ({
          ...g,
          memberIds: g.memberIds.filter((id) => !ids.includes(id)),
        }))
        .filter((g) => g.memberIds.length > 1);
      return [
        ...cleaned,
        {
          id: genId(),
          name: "Group " + (gs.length + 1),
          memberIds: ids,
          collapsed: false,
        },
      ];
    });
    setSelected(ids);
  };
  const toggleGroupCollapsed = (groupId) => {
    setGroups((gs) =>
      gs.map((g) => (g.id === groupId ? { ...g, collapsed: !g.collapsed } : g)),
    );
  };
  const ungroup = (groupId) => {
    setGroups((gs) => gs.filter((g) => g.id !== groupId));
  };

  // Right-click menu contents for a resolved set of node ids — Create Group
  // when they're a plain multi-selection, or Collapse/Expand + Ungroup when
  // the whole selection sits inside one existing group.
  const buildMenuItems = (ids) => {
    const items = [];
    const touchedGroupIds = [
      ...new Set(ids.map((id) => groupOfNode[id]?.id).filter(Boolean)),
    ];
    if (
      touchedGroupIds.length === 1 &&
      ids.every((id) => groupOfNode[id]?.id === touchedGroupIds[0])
    ) {
      const g = groups.find((x) => x.id === touchedGroupIds[0]);
      items.push({
        label: g.collapsed ? "Expand Group" : "Collapse Group",
        onClick: () => toggleGroupCollapsed(g.id),
      });
      items.push({ label: "Ungroup", onClick: () => ungroup(g.id) });
    } else if (ids.length > 1) {
      items.push({ label: "Create Group", onClick: () => createGroup(ids) });
    }
    if (ids.length >= 2) {
      items.push({
        label: "Plot long section",
        onClick: () => onOpenLongSection?.(ids),
      });
    } else {
      items.push({
        label: "Plot long section",
        disabled: true,
        disabledReason: "Select at least two units to plot a long section",
      });
    }
    if (ids.length > 0 && !(ids.length === 1 && groupOfNode[ids[0]])) {
      items.push({
        label: ids.length > 1 ? `Delete ${ids.length} units` : "Delete",
        danger: true,
        onClick: () => setConfirmIds(ids),
      });
    }
    return items;
  };

  const onNodeContext = (e, id) => {
    e.preventDefault();
    e.stopPropagation();
    const ids = selected.includes(id) && selected.length > 1 ? selected : [id];
    if (!(selected.includes(id) && selected.length > 1)) setSelected([id]);
    setContextMenu({ x: e.clientX, y: e.clientY, items: buildMenuItems(ids) });
  };

  const onGroupContext = (e, g) => {
    e.preventDefault();
    e.stopPropagation();
    setSelected(g.memberIds);
    setContextMenu({ x: e.clientX, y: e.clientY, items: buildMenuItems(g.memberIds) });
  };

  // Mousedown on a group's box (expanded bbox or collapsed representative)
  // selects the whole group and drags every member together.
  const groupBoxDown = (e, g) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    if (e.altKey) {
      setSelected((sel) => sel.filter((x) => !g.memberIds.includes(x)));
      return;
    }
    const p = pt(e);
    setSelectedVertex(null);
    setSelected(g.memberIds);
    const startWorld = toWorld(view, p.x, p.y);
    const startPositions = {};
    g.memberIds.forEach((nid) => {
      const n = nodes.find((x) => x.id === nid);
      if (n) startPositions[nid] = { x: n.x, y: n.y };
    });
    setDragNode({ ids: g.memberIds, startWorld, startPositions });
  };

  const openPicker = (sx, sy, extra) => {
    const el = wrapRef.current;
    const w = el ? el.clientWidth : 800,
      h = el ? el.clientHeight : 600;
    const pw = 244,
      ph = 300;
    const x = Math.min(Math.max(8, sx), Math.max(8, w - pw - 8));
    const y = Math.min(Math.max(8, sy), Math.max(8, h - ph - 8));
    setPicker({ x, y, ...extra });
  };

  const openReachPicker = (sx, sy, edgeId) => {
    const el = wrapRef.current;
    const w = el ? el.clientWidth : 800,
      h = el ? el.clientHeight : 600;
    const pw = 200,
      ph = 220;
    const x = Math.min(Math.max(8, sx), Math.max(8, w - pw - 8));
    const y = Math.min(Math.max(8, sy), Math.max(8, h - ph - 8));
    setReachPicker({ x, y, edgeId });
  };

  const zoomBy = useCallback((factor, center) => {
    const el = wrapRef.current;
    const cx = center ? center.x : el ? el.clientWidth / 2 : 400;
    const cy = center ? center.y : el ? el.clientHeight / 2 : 300;
    setView((v) => {
      const newScale = Math.min(
        MAX_SCALE,
        Math.max(MIN_SCALE, v.scale * factor),
      );
      const w = toWorld(v, cx, cy);
      return {
        ...v,
        scale: newScale,
        tx: cx - w.x * newScale,
        ty: cy - w.y * newScale,
      };
    });
  }, []);

  // Box zoom (Zoom tool, click-drag on canvas): rather than a generic
  // vertical scrub centred on the viewport middle, the rectangle the user
  // actually dragged out becomes the new view — its centre becomes the new
  // viewport centre and its screen-space size (relative to the viewport)
  // sets the scale change, so the area they clicked and held is what gets
  // zoomed into. `zoomOut` (Alt held, or the box dragged from its
  // bottom-right corner up to its top-left corner) inverts this: the
  // *current* view shrinks down to fit inside the drawn box instead.
  const boxZoom = useCallback((sx, sy, ex, ey, zoomOut) => {
    const el = wrapRef.current;
    const w = el ? el.clientWidth : 800,
      h = el ? el.clientHeight : 600;
    const p0 = pt({ clientX: sx, clientY: sy }),
      p1 = pt({ clientX: ex, clientY: ey });
    const boxW = Math.max(1, Math.abs(p1.x - p0.x)),
      boxH = Math.max(1, Math.abs(p1.y - p0.y));
    const cx = (p0.x + p1.x) / 2,
      cy = (p0.y + p1.y) / 2;
    setView((v) => {
      const worldCenter = toWorld(v, cx, cy);
      const ratio = zoomOut
        ? Math.min(boxW / w, boxH / h)
        : Math.min(w / boxW, h / boxH);
      const newScale = Math.min(
        MAX_SCALE,
        Math.max(MIN_SCALE, v.scale * ratio),
      );
      return {
        ...v,
        scale: newScale,
        tx: w / 2 - worldCenter.x * newScale,
        ty: h / 2 - worldCenter.y * newScale,
      };
    });
  }, []);

  // Reset view helpers, pivoting around the current viewport centre so the
  // content you're looking at doesn't jump.
  const resetView = () => setView({ scale: 1, tx: 660, ty: 430, rotation: 0 });
  // North Star's plain click reorientates only — zero the rotation but keep
  // the current pan/zoom so the map doesn't snap back to project extent.
  const resetRotation = () => setView((v) => ({ ...v, rotation: 0 }));
  // Pan and Zoom are mutually exclusive persistent tools — turning one on
  // turns the other off, like a normal tool selector.
  const togglePanMode = () =>
    setPanMode((m) => {
      const next = !m;
      if (next) setZoomMode(false);
      return next;
    });
  const toggleZoomMode = () =>
    setZoomMode((m) => {
      const next = !m;
      if (next) setPanMode(false);
      return next;
    });
  // Picking any left-hand rail tool (Cursor/Group select/Measure/Point
  // query/Edit) hands canvas clicks straight to it, so Zoom/Pan mode must
  // drop out here explicitly. A plain `useEffect` keyed on `activeTool`
  // isn't enough — reselecting the *tool already active* (e.g. pressing
  // "V" again while already on Cursor) is a no-op for that piece of state
  // and wouldn't retrigger anything, which is exactly the bug this fixes.
  const selectRailTool = (i) => {
    setActiveTool(i);
    setZoomMode(false);
    setPanMode(false);
  };
  const resetNorth = () => {
    const el = wrapRef.current;
    const cx = el ? el.clientWidth / 2 : 400,
      cy = el ? el.clientHeight / 2 : 300;
    setView((v) => {
      const w = toWorld(v, cx, cy);
      return {
        ...v,
        rotation: 0,
        tx: cx - w.x * v.scale,
        ty: cy - w.y * v.scale,
      };
    });
  };

  // One-shot "jump to this location" request from the top-bar search.
  const FLY_TO_SCALE = 2;
  useEffect(() => {
    if (!flyTo) return;
    const el = wrapRef.current;
    const cx = el ? el.clientWidth / 2 : 400,
      cy = el ? el.clientHeight / 2 : 300;
    const w = flyTo.x != null && flyTo.y != null ? { x: flyTo.x, y: flyTo.y } : lonLatToWorld(flyTo.lon, flyTo.lat);
    setView({
      scale: FLY_TO_SCALE,
      rotation: 0,
      tx: cx - w.x * FLY_TO_SCALE,
      ty: cy - w.y * FLY_TO_SCALE,
    });
    onConsumeFlyTo();
  }, [flyTo, onConsumeFlyTo]);

  // One-shot "zoom to these bounds" request (Project panel's layer
  // right-click → Zoom to layer). Fits the layer's feature bbox centred in
  // the viewport with a little padding, north-up, so the whole layer lands
  // on screen whatever the current pan/zoom/rotation.
  useEffect(() => {
    if (!zoomExtent) return;
    const el = wrapRef.current;
    const w = el ? el.clientWidth : 800,
      h = el ? el.clientHeight : 600;
    const { minX, minY, maxX, maxY } = zoomExtent.bounds;
    const pad = 48;
    const bw = Math.max(1e-6, maxX - minX), bh = Math.max(1e-6, maxY - minY);
    const scale = Math.min(
      MAX_SCALE,
      Math.max(MIN_SCALE, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)),
    );
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    setView({ scale, rotation: 0, tx: w / 2 - cx * scale, ty: h / 2 - cy * scale });
    onConsumeZoomExtent();
  }, [zoomExtent, onConsumeZoomExtent]);

  // Wheel = zoom, centred on the cursor. Attached natively so preventDefault
  // reliably stops page scroll (React's onWheel is passive by default).
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const zoomingIn = e.deltaY < 0 !== e.altKey;
      const base = zoomingIn ? WHEEL_ZOOM_FACTOR : 1 / WHEEL_ZOOM_FACTOR;
      const factor = e.shiftKey ? Math.pow(base, 0.3) : base;
      zoomBy(factor, { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  // Click-and-hold-drag on the North Star / Zoom / Pan nav buttons: Alt
  // inverts the direction, Shift slows it down. Releasing without moving
  // falls back to each button's plain-click shortcut.
  useEffect(() => {
    if (!toolDrag) return;
    const onMove = (e) => {
      const dx = e.clientX - toolDrag.sx,
        dy = e.clientY - toolDrag.sy;
      if (!toolDrag.moved && Math.hypot(dx, dy) > 4)
        setToolDrag((td) => td && { ...td, moved: true });
      // Zoom tool dragging directly on the canvas (armed via zoomMode) is a
      // box zoom, not a scrub — just track the live pointer + modifier
      // state here so the rubber-band preview can render; boxZoom() runs
      // once on release (see onUp below).
      if (toolDrag.tool === "zoom" && toolDrag.viaCanvas) {
        setToolDrag((td) => td && { ...td, curX: e.clientX, curY: e.clientY, altKey: e.altKey });
        return;
      }
      const invert = e.altKey ? -1 : 1;
      const slow = e.shiftKey ? 0.3 : 1;
      const el = wrapRef.current;
      const cx = el ? el.clientWidth / 2 : 400,
        cy = el ? el.clientHeight / 2 : 300;

      if (toolDrag.tool === "rotate") {
        const rotation = toolDrag.startView.rotation + dx * 0.5 * slow * invert;
        const w = toWorld(toolDrag.startView, cx, cy);
        const rad = (rotation * Math.PI) / 180,
          cos = Math.cos(rad),
          sin = Math.sin(rad);
        const scale = toolDrag.startView.scale;
        setView((v) => ({
          ...v,
          rotation,
          tx: cx - (w.x * cos - w.y * sin) * scale,
          ty: cy - (w.x * sin + w.y * cos) * scale,
        }));
      } else if (toolDrag.tool === "zoom") {
        // Nav-button click-and-hold (not yet armed via zoomMode): still a
        // quick vertical-scrub shortcut centred on the viewport middle,
        // since there's no on-canvas click point to anchor a box to here.
        const factor = Math.pow(1.01, -dy * slow * invert);
        const newScale = Math.min(
          MAX_SCALE,
          Math.max(MIN_SCALE, toolDrag.startView.scale * factor),
        );
        const w = toWorld(toolDrag.startView, cx, cy);
        setView((v) => ({
          ...v,
          scale: newScale,
          tx: cx - w.x * newScale,
          ty: cy - w.y * newScale,
        }));
      } else if (toolDrag.tool === "pan") {
        setView((v) => ({
          ...v,
          tx: toolDrag.startView.tx + dx * slow * invert,
          ty: toolDrag.startView.ty + dy * slow * invert,
        }));
      }
    };
    const onUp = () => {
      if (!toolDrag.moved) {
        if (toolDrag.tool === "zoom" && toolDrag.viaCanvas) {
          zoomBy(toolDrag.altKey ? 1 / KEY_ZOOM_FACTOR : KEY_ZOOM_FACTOR, pt({ clientX: toolDrag.sx, clientY: toolDrag.sy }));
        } else if (toolDrag.tool === "zoom") toggleZoomMode();
        else if (toolDrag.tool === "pan") togglePanMode();
        else if (toolDrag.tool === "rotate") resetRotation();
      } else if (toolDrag.tool === "zoom" && toolDrag.viaCanvas) {
        // Box zoom out either via Alt, or by dragging from the box's
        // bottom-right corner up to its top-left corner (the classic
        // reversed-diagonal convention for "zoom out to this box").
        const ex = toolDrag.curX ?? toolDrag.sx,
          ey = toolDrag.curY ?? toolDrag.sy;
        const zoomOut = toolDrag.altKey || (ex < toolDrag.sx && ey < toolDrag.sy);
        boxZoom(toolDrag.sx, toolDrag.sy, ex, ey, zoomOut);
      }
      setToolDrag(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [toolDrag, zoomBy, boxZoom, resetRotation, togglePanMode, toggleZoomMode, pt]);

  // Clear the "drop here" affordance once a ribbon drag ends.
  useEffect(() => {
    if (!ribbonDrag) {
      setDropHint(false);
      setHoverSplice(null);
    }
  }, [ribbonDrag]);

  const onMove = useCallback(
    (e) => {
      const p = pt(e);
      setCursorWorld(toWorld(view, p.x, p.y));
      // Panning (space/middle-mouse held-drag) always wins over every
      // other hover/drag mode below — otherwise a multi-click mode with
      // its own per-move cursor tracking (Pen/Add-vertex's hover ghost,
      // Measure, an in-progress draw, ...) swallows the mousemove first
      // and the pan never actually applies, even though its cursor still
      // shows "grab" (that's driven by a separate, simpler boolean).
      if (panDrag) {
        const slow = e.shiftKey ? 0.3 : 1;
        const invert = e.altKey ? -1 : 1;
        setView((v) => ({
          ...v,
          tx: panDrag.tx0 + (e.clientX - panDrag.sx) * slow * invert,
          ty: panDrag.ty0 + (e.clientY - panDrag.sy) * slow * invert,
        }));
        return;
      }
      if (polyVertexMarquee) {
        setPolyVertexMarquee((m) => m && { ...m, x1: p.x, y1: p.y });
        return;
      }
      // Only show the "you can drop here" hint for items that are actually
      // placeable (see the ribbonDrag guard in onUp below) — otherwise a
      // Favourites reference chip like "1D-2D link" would visually invite a
      // drop it's just going to reject.
      if (ribbonDrag?.items[ribbonDrag.index]?.drag && !dropHint) setDropHint(true);
      if (polyDrag) {
        if (polyDrag.type === "vertex") {
          // One or more vertices (Shift+click group) move together — the
          // anchor (the one actually grabbed) gets cursor + snap, every
          // target shifts by that same world-space delta from its own
          // original position, so the group's shape relative to each
          // other never distorts as it moves.
          const anchorTarget = polyDrag.targets[0];
          const w = toWorld(view, p.x - polyDrag.ox, p.y - polyDrag.oy);
          const snap = findPolySnap(w.x, w.y, anchorTarget.polyId, anchorTarget.ring, anchorTarget.vIdx);
          const pos = snap || w;
          const dx = pos.x - polyDrag.anchor.x, dy = pos.y - polyDrag.anchor.y;
          setPolySnapPoint(snap);
          setPolygons((ps) => ps.map((pg) => {
            const relevant = polyDrag.targets.filter((t) => t.polyId === pg.id);
            if (!relevant.length) return pg;
            let next = pg;
            relevant.forEach((t) => {
              const pts = polyRing(next, t.ring).map((v, i) => (i === t.vIdx ? { ...v, x: t.x + dx, y: t.y + dy } : v));
              next = polyWithRing(next, t.ring, pts);
            });
            return next;
          }));
        } else if (polyDrag.type === "polygon") {
          const dx = (e.clientX - polyDrag.sx) / view.scale, dy = (e.clientY - polyDrag.sy) / view.scale;
          setPolygons((ps) => ps.map((pg) => (
            pg.id === polyDrag.polyId
              ? {
                ...pg,
                points: polyDrag.origPoints.map((v) => ({ ...v, x: v.x + dx, y: v.y + dy })),
                holes: polyDrag.origHoles.map((h) => h.map((v) => ({ ...v, x: v.x + dx, y: v.y + dy }))),
              }
              : pg
          )));
        } else if (polyDrag.type === "polygon-group") {
          const dx = (e.clientX - polyDrag.sx) / view.scale, dy = (e.clientY - polyDrag.sy) / view.scale;
          const shift = (v) => ({ ...v, x: v.x + dx, y: v.y + dy });
          setPolygons((ps) => ps.map((pg) => {
            const orig = polyDrag.origById.get(pg.id);
            if (!orig) return pg;
            return { ...pg, points: orig.points.map(shift), holes: orig.holes.map((h) => h.map(shift)) };
          }));
        } else if (polyDrag.type === "rotate") {
          const w = toWorld(view, p.x, p.y);
          let angle = Math.atan2(w.y - polyDrag.centroid.y, w.x - polyDrag.centroid.x) - polyDrag.startAngle;
          if (e.shiftKey) {
            const step = Math.PI / 12; // 15°
            angle = Math.round(angle / step) * step;
          }
          const cos = Math.cos(angle), sin = Math.sin(angle);
          const { x: cx, y: cy } = polyDrag.centroid;
          const rotate = (v) => {
            const dx = v.x - cx, dy = v.y - cy;
            return { ...v, x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
          };
          setPolygons((ps) => ps.map((pg) => (
            pg.id === polyDrag.polyId
              ? { ...pg, points: polyDrag.origPoints.map(rotate), holes: polyDrag.origHoles.map((h) => h.map(rotate)) }
              : pg
          )));
        }
        return;
      }
      if (drawPoly) {
        const w = toWorld(view, p.x, p.y);
        const snap = findPolySnap(w.x, w.y, null, null, null);
        setPolySnapPoint(snap);
        setDrawPoly((d) => d && { ...d, cursor: snap || w });
        return;
      }
      // "Add vertex" tool (and Pen, before it's started a new shape): ghost-
      // preview the point that would be inserted if the user clicked right
      // now, so hovering a shape's edge (or, once a shape's active,
      // anywhere near two of its vertices) signals "you can add a vertex
      // here" before committing to the click. A 1D unit being dragged takes
      // precedence over the ghost so nodes stay draggable mid-Live-Edit.
      if (
        !dragNode && !dragVertex && !dragCurve &&
        liveEdit && (polySubTool === "addVertex" || polySubTool === "pen")
      ) {
        const target = findAddVertexTarget(p, toWorld(view, p.x, p.y), selectedPolyId);
        setPolyHoverSeg(target ? target.world : null);
        return;
      }
      if (polyHoverSeg) setPolyHoverSeg(null);
      if (annotateDraft) {
        const w = toWorld(view, p.x, p.y);
        if (annotateDraft.type === "arrow") {
          setAnnotateDraft((d) => d && { ...d, to: w });
        } else {
          setAnnotateDraft((d) => d && { ...d, points: [...d.points, w] });
        }
        return;
      }
      if (marquee) {
        // Quick-start guard: the first onMove to cross MARQUEE_MIN decides
        // intent. If the pointer covered that distance in under FLING_MS the
        // drag "run" was really a fling meant as panning, so drop the blue
        // box and pan instead. (marquee stores its birth time; the ref makes
        // this decision once per drag.)
        if (
          !marqueeFirstRef.current &&
          (Math.abs(p.x - marquee.x0) > MARQUEE_MIN ||
            Math.abs(p.y - marquee.y0) > MARQUEE_MIN) &&
          Date.now() - marquee.t < FLING_MS
        ) {
          marqueeFirstRef.current = true;
          setMarquee(null);
          setPanDrag({ sx: e.clientX, sy: e.clientY, tx0: view.tx, ty0: view.ty });
          return;
        }
        marqueeFirstRef.current = true;
        setMarquee(
          (m) => m && { ...m, x1: p.x, y1: p.y, path: [...m.path, p] },
        );
        return;
      }
      if (measure) {
        setMeasure((m) => m && { ...m, cursor: toWorld(view, p.x, p.y) });
        return;
      }
      const h = nodes.find((n) => hit(n, view, p.x, p.y));
      setHovered(h ? h.id : null);
      // While dragging a ribbon unit, hovering a reach line (and not a
      // node) offers to splice the new unit into that line instead of
      // dropping it as a standalone node — see onUp's ribbonDrag handling.
      if (ribbonDrag) {
        if (h) {
          setHoverSplice(null);
        } else {
          let best = null,
            bestDist = 10;
          edges.forEach((ed) => {
            const fEnd = resolveEndpoint(ed.from),
              tEnd = resolveEndpoint(ed.to);
            if (!fEnd || !tEnd) return;
            if (fEnd.groupId && fEnd.groupId === tEnd.groupId) return;
            const chain = [
              fEnd.screen,
              ...ed.points.map((v) => toScreen(view, v.x, v.y)),
              tEnd.screen,
            ];
            for (let i = 0; i < chain.length - 1; i++) {
              const c = closestOnSegment(
                p.x,
                p.y,
                chain[i].x,
                chain[i].y,
                chain[i + 1].x,
                chain[i + 1].y,
              );
              if (c.dist < bestDist) {
                bestDist = c.dist;
                best = { edgeId: ed.id, segIndex: i, x: c.x, y: c.y };
              }
            }
          });
          setHoverSplice(best);
        }
      }
      if (dragNode) {
        const w = toWorld(view, p.x, p.y);
        const dx = w.x - dragNode.startWorld.x,
          dy = w.y - dragNode.startWorld.y;
        setNodes((ns) =>
          ns.map((n) =>
            dragNode.ids.includes(n.id)
              ? {
                  ...n,
                  x: dragNode.startPositions[n.id].x + dx,
                  y: dragNode.startPositions[n.id].y + dy,
                }
              : n,
          ),
        );
      }
      if (dragVertex) {
        const w = toWorld(view, p.x - dragVertex.ox, p.y - dragVertex.oy);
        setEdges((es) =>
          es.map((ed) =>
            ed.id !== dragVertex.edgeId
              ? ed
              : {
                  ...ed,
                  points: ed.points.map((v) =>
                    v.id === dragVertex.pid ? { ...v, x: w.x, y: w.y } : v,
                  ),
                },
          ),
        );
      }
      if (dragCurve) {
        const w = toWorld(view, p.x - dragCurve.ox, p.y - dragCurve.oy);
        setEdges((es) =>
          es.map((ed) =>
            ed.id !== dragCurve.edgeId
              ? ed
              : {
                  ...ed,
                  curves: {
                    ...(ed.curves || {}),
                    [dragCurve.key]: { x: w.x, y: w.y },
                  },
                },
          ),
        );
      }
      if (wire) {
        const s = nodes.find(
          (n) => n.id !== wire.fromId && hit(n, view, p.x, p.y),
        );
        setSnapTo(s ? s.id : null);
        const c = s ? centerScreen(s, view) : { x: p.x, y: p.y };
        setWire((w) => ({ ...w, x2: c.x, y2: c.y }));
      }
    },
    [
      nodes,
      dragNode,
      dragVertex,
      dragCurve,
      wire,
      panDrag,
      view,
      ribbonDrag,
      dropHint,
      marquee,
      measure,
      edges,
      groups,
      annotateDraft,
      polyDrag,
      drawPoly,
      polygons,
      snapOn,
      liveEdit,
      polySubTool,
      polyHoverSeg,
      selectedPolyId,
      polyVertexMarquee,
    ],
  );

  const onUp = useCallback(
    (e) => {
      if (annotateDraft) {
        if (annotateDraft.type === "arrow") {
          const dx = annotateDraft.to.x - annotateDraft.from.x,
            dy = annotateDraft.to.y - annotateDraft.from.y;
          if (Math.hypot(dx, dy) * view.scale > 3) {
            setAnnotations((a) => [
              ...a,
              {
                id: genId(),
                type: "arrow",
                from: annotateDraft.from,
                to: annotateDraft.to,
                color: annotationStyle.arrowColor,
              },
            ]);
          }
        } else if (annotateDraft.points.length > 1) {
          setAnnotations((a) => [
            ...a,
            {
              id: genId(),
              type: annotateDraft.type,
              points: annotateDraft.points,
              color:
                annotateDraft.type === "marker"
                  ? annotationStyle.markerColor
                  : annotationStyle.highlighterColor,
              width:
                annotateDraft.type === "marker"
                  ? annotationStyle.markerWidth
                  : annotationStyle.highlighterWidth,
            },
          ]);
        }
        setAnnotateDraft(null);
        return;
      }
      if (polyVertexMarquee) {
        const x0 = Math.min(polyVertexMarquee.x0, polyVertexMarquee.x1), x1 = Math.max(polyVertexMarquee.x0, polyVertexMarquee.x1);
        const y0 = Math.min(polyVertexMarquee.y0, polyVertexMarquee.y1), y1 = Math.max(polyVertexMarquee.y0, polyVertexMarquee.y1);
        const hits = [];
        polygons.forEach((poly) => {
          polyAllRings(poly).forEach(([ring, pts]) => {
            pts.forEach((v, vIdx) => {
              const s = toScreen(view, v.x, v.y);
              if (s.x >= x0 && s.x <= x1 && s.y >= y0 && s.y <= y1) hits.push({ polyId: poly.id, ring, vIdx });
            });
          });
        });
        if (hits.length) {
          const key = (t) => `${t.polyId}|${t.ring}|${t.vIdx}`;
          setSelectedPolyVertices((sel) => {
            const seen = new Set(sel.map(key));
            return [...sel, ...hits.filter((h) => !seen.has(key(h)))];
          });
          setSelectedPolyId(hits[0].polyId);
        }
        setPolyVertexMarquee(null);
        return;
      }
      if (marquee) {
        const x0 = Math.min(marquee.x0, marquee.x1),
          x1 = Math.max(marquee.x0, marquee.x1);
        const y0 = Math.min(marquee.y0, marquee.y1),
          y1 = Math.max(marquee.y0, marquee.y1);
        // Click, not a drag — don't commit a box selection. Replace-mode
        // still acts as a plain click (empty canvas deselects); add/subtract
        // mode does nothing so a stray modifier+click can't nuke a selection.
        if (x1 - x0 <= MARQUEE_MIN && y1 - y0 <= MARQUEE_MIN) {
          if (marquee.mode === "replace") setSelected([]);
          setMarquee(null);
          return;
        }
        const inMarquee = (c) => {
          if (marquee.shape === "ellipse") {
            const rx = (x1 - x0) / 2,
              ry = (y1 - y0) / 2;
            if (rx <= 0 || ry <= 0) return false;
            const cx = x0 + rx,
              cy = y0 + ry;
            return ((c.x - cx) / rx) ** 2 + ((c.y - cy) / ry) ** 2 <= 1;
          }
          if (marquee.shape === "freeform")
            return pointInPolygon(c.x, c.y, marquee.path);
          return c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1;
        };
        const hitIds = nodes.filter((n) => inMarquee(centerScreen(n, view))).map((n) => n.id);
        setSelected((sel) => {
          if (marquee.mode === "add")
            return Array.from(new Set([...sel, ...hitIds]));
          if (marquee.mode === "subtract")
            return sel.filter((id) => !hitIds.includes(id));
          return hitIds;
        });
        // Group select also rounds up Live Edit shapes — a shape counts as
        // "in" the marquee if any of its vertices (outer ring or a hole) do.
        if (liveEdit) {
          const polyHitIds = polygons
            .filter((poly) => polyAllRings(poly).some(([, pts]) => pts.some((v) => inMarquee(toScreen(view, v.x, v.y)))))
            .map((poly) => poly.id);
          setSelectedPolyIds((sel) => {
            const next = marquee.mode === "add" ? Array.from(new Set([...sel, ...polyHitIds]))
              : marquee.mode === "subtract" ? sel.filter((id) => !polyHitIds.includes(id))
                : polyHitIds;
            setSelectedPolyId(next.length === 1 ? next[0] : null);
            return next;
          });
        }
        setMarquee(null);
        return;
      }
      if (ribbonDrag) {
        const p = pt(e);
        const item = ribbonDrag.items[ribbonDrag.index];
        const preRibbon = snapNet(nodes, edges);
        // Only genuine placeable 1D units (FM 1D/SWMM 1D/Hydrology+ 1D —
        // the only entries ever flagged `drag: true`, see ModeRibbon's
        // RIBBON/SWMM_RIBBON/HYDROLOGY_RIBBON) can actually be dropped as a
        // node on this 1D network canvas. Everything else that still ends
        // up in `ribbonDrag` — e.g. a Favourites-tab reference chip like
        // "Active area" or "1D-2D link", which are 2D-only concepts kept
        // in Favourites as plain shortcuts, not real 1D units — gets its
        // drag simply cancelled here instead of creating a fake node.
        if (!item?.drag) {
          setDropHint(false);
          setHoverSplice(null);
          onConsumeRibbonDrag();
          return;
        }
        const sz = sizeOf(item);
        const id = genId();
        const label = "M0" + mCounter++;

        // Dropped on a reach line — splice the new unit into the chain
        // (cross section > line > cross section becomes
        //  cross section > line > new unit > line > cross section)
        // instead of placing a standalone node.
        if (hoverSplice) {
          const edge = edges.find((x) => x.id === hoverSplice.edgeId);
          if (edge) {
            const beforePoints = edge.points.slice(0, hoverSplice.segIndex);
            const afterPoints = edge.points.slice(hoverSplice.segIndex);
            const e1Ids = new Set([
              edge.from,
              ...beforePoints.map((v) => v.id),
            ]);
            const e2Ids = new Set([...afterPoints.map((v) => v.id), edge.to]);
            const splitCurves = (idSet) => {
              if (!edge.curves) return undefined;
              const out = {};
              for (const [key, val] of Object.entries(edge.curves)) {
                const [a, b] = key.split("|");
                if (idSet.has(a) && idSet.has(b)) out[key] = val;
              }
              return Object.keys(out).length ? out : undefined;
            };
            const w = toWorld(view, hoverSplice.x, hoverSplice.y);
            pushNet(preRibbon);
            setNodes((ns) => [
              ...ns,
              {
                id,
                icon: item.icon,
                shape: item.shape,
                x: w.x - sz / 2,
                y: w.y - sz / 2,
                label,
                unitLabel: item.label,
              },
            ]);
            setEdges((es) =>
              es
                .filter((x) => x.id !== hoverSplice.edgeId)
                .concat([
                  {
                    id: genId(),
                    from: edge.from,
                    to: id,
                    points: beforePoints,
                    curves: splitCurves(e1Ids),
                    reach: edge.reach,
                  },
                  {
                    id: genId(),
                    from: id,
                    to: edge.to,
                    points: afterPoints,
                    curves: splitCurves(e2Ids),
                    reach: edge.reach,
                  },
                ]),
            );
            setSelected([id]);
            setDropHint(false);
            setHoverSplice(null);
            onConsumeRibbonDrag();
            return;
          }
        }

        const w = toWorld(view, p.x, p.y);
        pushNet(preRibbon);
        setNodes((ns) => [
          ...ns,
          {
            id,
            icon: item.icon,
            shape: item.shape,
            x: w.x - sz / 2,
            y: w.y - sz / 2,
            label,
            unitLabel: item.label,
          },
        ]);
        setSelected([id]);
        setDropHint(false);
        onConsumeRibbonDrag();
        return;
      }
      if (panDrag) {
        setPanDrag(null);
        return;
      }
      if (wire) {
        if (snapTo) {
          const dup = edges.some(
            (e2) =>
              (e2.from === wire.fromId && e2.to === snapTo) ||
              (e2.from === snapTo && e2.to === wire.fromId),
          );
          if (!dup) {
            pushNet(snapNet(nodes, edges));
            setEdges((es) => [
              ...es,
              { id: genId(), from: wire.fromId, to: snapTo, points: [] },
            ]);
          }
        } else {
          openPicker(wire.x2, wire.y2, {
            mode: "create",
            fromId: wire.fromId,
            atWorld: toWorld(view, wire.x2, wire.y2),
          });
        }
      }
      // A single dragged unit dropped "exactly" on top of another (within
      // half a footprint, and only if it actually travelled far enough to be
      // a drag rather than a click) merges the two into one. The dragged node
      // is absorbed into the one it lands on; the survivor stays selected.
      // Runs before the undo commit below so the whole drag-and-merge is a
      // single undo step.
      if (dragNode && dragNode.ids.length === 1) {
        const id = dragNode.ids[0];
        const dragged = nodes.find((n) => n.id === id);
        const start = dragNode.startPositions[id];
        const travelled = dragged && start
          ? Math.hypot(dragged.x - start.x, dragged.y - start.y)
          : 0;
        if (dragged && travelled > MERGE_MIN_DRAG) {
          const target = nodes.find(
            (n) => n.id !== id && Math.hypot(n.x - dragged.x, n.y - dragged.y) <= MERGE_DIST,
          );
          if (target) {
            const merged = mergeNodesInto(nodes, edges, id, target.id);
            setNodes(merged.nodes);
            setEdges(merged.edges);
            setSelected([target.id]);
          }
        }
      }
      // End of a position/vertex/curve drag — commit the before-snapshot as
      // a single undo step (skipped if nothing actually moved).
      if (netBeginRef.current) {
        const pre = netBeginRef.current;
        netBeginRef.current = null;
        if ((dragNode || dragVertex || dragCurve) && !eqNet(pre, { nodes, edges }))
          pushNet(pre);
      }
      setDragNode(null);
      setDragVertex(null);
      setDragCurve(null);
      setWire(null);
      setSnapTo(null);
      setPolyDrag(null);
      setPolySnapPoint(null);
    },
    [
      ribbonDrag,
      wire,
      snapTo,
      edges,
      view,
      onConsumeRibbonDrag,
      marquee,
      nodes,
      dragNode,
      dragVertex,
      dragCurve,
      hoverSplice,
      annotateDraft,
      annotationStyle,
      liveEdit,
      polygons,
      polyVertexMarquee,
    ],
  );

  // Alt/Option+click on a node or vertex adds a bezier handle to every reach
  // segment touching that point (at the segment midpoint) instead of
  // starting a position-drag. Idempotent — clicking the same point again
  // leaves an already-curved segment alone rather than flattening it back.
  const addCurvesAt = (pointId) => {
    pushNet(snapNet(nodes, edges));
    setEdges((es) =>
      es.map((ed) => {
        const chain = [ed.from, ...ed.points.map((p) => p.id), ed.to];
        if (!chain.includes(pointId)) return ed;
        const curves = { ...(ed.curves || {}) };
        let changed = false;
        for (let i = 0; i < chain.length - 1; i++) {
          if (chain[i] !== pointId && chain[i + 1] !== pointId) continue;
          const key = chain[i] + "|" + chain[i + 1];
          if (curves[key]) continue;
          const p1 = pointWorld(chain[i], ed, nodes),
            p2 = pointWorld(chain[i + 1], ed, nodes);
          curves[key] = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
          changed = true;
        }
        return changed ? { ...ed, curves } : ed;
      }),
    );
  };

  // Alt/Option+click directly on a reach segment bends *that* segment,
  // bowing toward the clicked point — idempotent, same as addCurvesAt.
  const addCurveToSegment = (edgeId, key, screenPoint) => {
    pushNet(snapNet(nodes, edges));
    const w = toWorld(view, screenPoint.x, screenPoint.y);
    setEdges((es) =>
      es.map((ed) =>
        ed.id !== edgeId || ed.curves?.[key]
          ? ed
          : {
              ...ed,
              curves: { ...(ed.curves || {}), [key]: { x: w.x, y: w.y } },
            },
      ),
    );
  };

  const nodeDown = (e, id) => {
    // Nodes stay draggable even while a Live Edit polygon sub-tool is armed,
    // so you can rearrange the network mid-edit. (The polygon layer still
    // receives clicks anywhere a node isn't; a node drop on top of another
    // merges them — see onUp.)
    e.stopPropagation();
    // Only the primary button selects/drags. Right-clicks are handled by the
    // node's contextmenu handler, and on macOS a Ctrl+click secondary click
    // would otherwise fall into the toggle branch below and strip the
    // right-clicked unit out of a multi-selection before its menu appears.
    if (e.button !== 0) return;
    setSelectedVertex(null);
    // Alt+click deselects this specific unit (Keyboard Shortcuts spec —
    // "Deselect: Left-click, Alt+Left-click"). Ctrl/Cmd+click and
    // Shift+click both add-or-toggle it in the current multi-selection.
    if (e.altKey) {
      setSelected((sel) => sel.filter((x) => x !== id));
      return;
    }
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      setSelected((sel) =>
        sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id],
      );
      return;
    }
    const p = pt(e);
    // Clicking an already-multi-selected node keeps the whole selection (so
    // dragging moves the group); otherwise it replaces the selection.
    const dragIds =
      selected.includes(id) && selected.length > 1 ? selected : [id];
    if (!(selected.includes(id) && selected.length > 1)) setSelected([id]);
    const startWorld = toWorld(view, p.x, p.y);
    const startPositions = {};
    dragIds.forEach((nid) => {
      const n = nodes.find((x) => x.id === nid);
      if (n) startPositions[nid] = { x: n.x, y: n.y };
    });
    netBeginRef.current = snapNet(nodes, edges);
    setDragNode({ ids: dragIds, startWorld, startPositions });
  };
  const portDown = (e, fromId, px, py) => {
    e.stopPropagation();
    setWire({ fromId, x1: px, y1: py, x2: px, y2: py });
  };

  const vertexDown = (e, edgeId, pid) => {
    if (liveEdit && polySubTool) return;
    e.stopPropagation();
    if (e.altKey) {
      addCurvesAt(pid);
      return;
    }
    const edge = edges.find((x) => x.id === edgeId);
    const v = edge.points.find((x) => x.id === pid);
    const p = pt(e);
    const s = toScreen(view, v.x, v.y);
    netBeginRef.current = snapNet(nodes, edges);
    setSelected([]);
    setSelectedVertex({ edgeId, pid });
    setDragVertex({ edgeId, pid, ox: p.x - s.x, oy: p.y - s.y });
  };
  const vertexDouble = (e, edgeId, pid) => {
    e.stopPropagation();
    const edge = edges.find((x) => x.id === edgeId);
    const v = edge.points.find((x) => x.id === pid);
    const s = toScreen(view, v.x, v.y);
    openPicker(s.x, s.y, { mode: "convert", edgeId, pid });
  };
  // Deleting a midpoint vertex merges its two segments back into one — the
  // inverse of addVertex — and drops any curve handle anchored to it.
  const deleteVertex = (edgeId, pid) => {
    pushNet(snapNet(nodes, edges));
    setEdges((es) =>
      es.map((ed) => {
        if (ed.id !== edgeId) return ed;
        const points = ed.points.filter((v) => v.id !== pid);
        let curves = ed.curves;
        if (curves) {
          curves = Object.fromEntries(
            Object.entries(curves).filter(
              ([key]) => !key.split("|").includes(pid),
            ),
          );
          if (!Object.keys(curves).length) curves = undefined;
        }
        return { ...ed, points, curves };
      }),
    );
    setSelectedVertex(null);
  };
  const curveDown = (e, edgeId, key) => {
    e.stopPropagation();
    const edge = edges.find((x) => x.id === edgeId);
    const c = edge.curves[key];
    const p = pt(e);
    const s = toScreen(view, c.x, c.y);
    netBeginRef.current = snapNet(nodes, edges);
    setDragCurve({ edgeId, key, ox: p.x - s.x, oy: p.y - s.y });
  };
  const addVertex = (edgeId, segIndex, worldMid) => {
    pushNet(snapNet(nodes, edges));
    setEdges((es) =>
      es.map((ed) => {
        if (ed.id !== edgeId) return ed;
        const pts = [...ed.points];
        pts.splice(segIndex, 0, { id: genId(), x: worldMid.x, y: worldMid.y });
        return { ...ed, points: pts };
      }),
    );
  };

  // Deletes any number of nodes in a single pass — used for both single
  // deletes and shift/ctrl-click multi-selections (the old code only ever
  // deleted `selected[0]`, so deleting a group silently dropped everybody
  // but the first unit). Removes their connected edges and strips the ids
  // out of any groups, then clears the selection.
  const delNodes = (ids) => {
    const gone = new Set(ids);
    pushNet(snapNet(nodes, edges));
    setNodes((ns) => ns.filter((n) => !gone.has(n.id)));
    setEdges((es) => es.filter((e) => !gone.has(e.from) && !gone.has(e.to)));
    setGroups((gs) =>
      gs
        .map((g) => ({ ...g, memberIds: g.memberIds.filter((m) => !gone.has(m)) }))
        .filter((g) => g.memberIds.length > 1),
    );
    setSelected([]);
  };

  const delNode = (id) => delNodes([id]);

  // Commits the in-progress text-box annotation (on blur, Escape, or when a
  // new one is started) — a blank box is discarded rather than left as a
  // stray empty annotation.
  const commitTextEditing = () => {
    if (textEditing && textEditing.value.trim()) {
      setAnnotations((a) => [
        ...a,
        {
          id: textEditing.id,
          type: "text",
          x: textEditing.x,
          y: textEditing.y,
          value: textEditing.value,
        },
      ]);
    }
    setTextEditing(null);
  };
  const deleteAnnotation = (id) =>
    setAnnotations((a) => a.filter((an) => an.id !== id));

  // Segment distances + running total, in metres (same ground scale as the
  // footer's scale bar) — used for both the live in-progress readout and the
  // finished measure line's labels.
  const measureDistances = (points) => {
    const segs = [];
    let total = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const dx = points[i + 1].x - points[i].x,
        dy = points[i + 1].y - points[i].y;
      const m = Math.hypot(dx, dy) * METERS_PER_WORLD_UNIT;
      total += m;
      segs.push(m);
    }
    return { segs, total };
  };

  // Enter/double-click ends the current measure line. A plain measure just
  // stays drawn (with its distance labels) until cleared; a Transect instead
  // opens the demo DEM/water-stage popup for the drawn length.
  const finishMeasure = () => {
    if (!measure || measure.points.length < 2) {
      setMeasure(null);
      return;
    }
    const { total } = measureDistances(measure.points);
    if (measure.mode === "transect") {
      setTransectPopup({ lengthM: total });
    } else {
      setFinishedMeasure({ points: measure.points });
    }
    setMeasure(null);
  };

  const handlePick = (item) => {
    if (!picker) return;
    const shape = item.shape || "square";
    const sz = shape === "diamond" ? DIAMOND : OUTER;
    const prePick = snapNet(nodes, edges);
    if (picker.mode === "create") {
      const id = genId();
      const label = "M0" + mCounter++;
      pushNet(prePick);
      setNodes((ns) => [
        ...ns,
        {
          id,
          icon: item.icon,
          shape,
          x: picker.atWorld.x - sz / 2,
          y: picker.atWorld.y - sz / 2,
          label,
          unitLabel: item.label,
        },
      ]);
      setEdges((es) => [
        ...es,
        { id: genId(), from: picker.fromId, to: id, points: [] },
      ]);
      setSelected([id]);
    } else if (picker.mode === "convert") {
      const edge = edges.find((x) => x.id === picker.edgeId);
      if (edge) {
        const idx = edge.points.findIndex((x) => x.id === picker.pid);
        const v = edge.points[idx];
        const before = edge.points.slice(0, idx);
        const after = edge.points.slice(idx + 1);
        const id = genId();
        const label = "M0" + mCounter++;
        const e1 = { id: genId(), from: edge.from, to: id, points: before };
        const e2 = { id: genId(), from: id, to: edge.to, points: after };
        pushNet(prePick);
        setNodes((ns) => [
          ...ns,
          {
            id,
            icon: item.icon,
            shape,
            x: v.x - sz / 2,
            y: v.y - sz / 2,
            label,
            unitLabel: item.label,
          },
        ]);
        setEdges((es) =>
          es.filter((x) => x.id !== picker.edgeId).concat([e1, e2]),
        );
        setSelected([id]);
      }
    }
    setPicker(null);
  };

  // Keyboard: Delete/Backspace opens a confirm dialog (no direct delete);
  // Escape backs out of whatever's active, in priority order; Space pans;
  // =/+ and -/_ step-zoom in/out.
  useEffect(() => {
    const isTyping = (e) => {
      const t = (e.target.tagName || "").toLowerCase();
      return t === "input" || t === "textarea";
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        if (saveModalOpen) return handleEditCancel();
        if (textEditing) {
          commitTextEditing();
          return;
        }
        if (annotateDraft) return setAnnotateDraft(null);
        if (contextMenu) return setContextMenu(null);
        if (picker) return setPicker(null);
        if (reachPicker) return setReachPicker(null);
        if (confirmIds) return setConfirmIds(null);
        if (transectPopup) return setTransectPopup(null);
        if (measure) return setMeasure(null);
        if (marquee) return setMarquee(null);
        if (wire) {
          setWire(null);
          setSnapTo(null);
          return;
        }
        if (drawPoly) return setDrawPoly(null);
        // An armed-but-idle polygon sub-tool (Pen/Add vertex/Move/View
        // attribute with nothing drawn or picked yet) previously fell all
        // the way through to the generic "deselect everything" fallback
        // below, so Escape looked like it did nothing while editing.
        // Disarming it also drops the rail back to the default Cursor
        // tool, rather than leaving whatever it happened to be on.
        if (polySubTool) { setPolySubTool(null); selectRailTool(0); return; }
        if (selectedPolyVertices.length) return setSelectedPolyVertices([]);
        if (selectedPolyIds.length) { setSelectedPolyIds([]); return setSelectedPolyId(null); }
        if (selectedPolyId) return setSelectedPolyId(null);
        if (selectedVertex) return setSelectedVertex(null);
        if (annotateTool) return setAnnotateTool(null);
        // With nothing more specific in progress, Escape exits Live Edit mode —
        // which prompts the Save changes dialog first if there are unsaved edits.
        if (liveEdit) {
          handleStopEdit();
          return;
        }
        return setSelected([]);
      }
      if (
        (e.key === "Enter" || e.key === "NumpadEnter") &&
        measure &&
        !isTyping(e)
      ) {
        e.preventDefault();
        finishMeasure();
        return;
      }
      if (
        (e.key === "Enter" || e.key === "NumpadEnter") &&
        drawPoly &&
        !isTyping(e)
      ) {
        e.preventDefault();
        finishDrawPoly();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey &&
        !isTyping(e)
      ) {
        e.preventDefault();
        // Inside Live Edit the polygon history owns the shortcut (matching
        // the Edit toolbar's Undo); otherwise it undoes network edits —
        // node moves, unit drops, link changes, deletes — via the snapshot stack.
        if (liveEdit && polyPast.length) undoPoly();
        else undoNet();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z" &&
        !isTyping(e)
      ) {
        e.preventDefault();
        if (liveEdit && polyFuture.length) redoPoly();
        else redoNet();
        return;
      }
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        selected.length &&
        !confirmIds &&
        !picker &&
        !isTyping(e)
      ) {
        e.preventDefault();
        setConfirmIds(selected.slice());
      }
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        selectedVertex &&
        !confirmIds &&
        !picker &&
        !isTyping(e)
      ) {
        e.preventDefault();
        deleteVertex(selectedVertex.edgeId, selectedVertex.pid);
      }
      // Move vertex is exclusively for dragging — Delete/Backspace is
      // deliberately a no-op there so a slip mid-nudge can't remove a
      // point. Add/Delete vertex both support the hover-then-key shortcut.
      // These two used to be separate `if`s, both keyed off the same
      // keypress — when a vertex was both selected AND separately
      // hovered (e.g. select one, then drift the mouse over another
      // without clicking), one Delete press ran both deletes, and the
      // second one used an index that had already shifted from the
      // first removal, so it could take out the wrong point too. Now it's
      // one or the other, never both, per keypress.
      if ((e.key === "Delete" || e.key === "Backspace") && !isTyping(e)) {
        if (selectedPolyVertices.length && polySubTool !== "moveVertex") {
          e.preventDefault();
          deletePolyVertices(selectedPolyVertices);
        } else if (hoveredPolyVertex && (polySubTool === "addVertex" || polySubTool === "deleteVertex")) {
          e.preventDefault();
          deletePolyVertex(hoveredPolyVertex.polyId, hoveredPolyVertex.ring, hoveredPolyVertex.vIdx);
        }
      }
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        selectedPolyIds.length && !selectedPolyVertices.length &&
        !isTyping(e)
      ) {
        e.preventDefault();
        deletePolygons(selectedPolyIds);
      }
      if (e.code === "Space" && !spaceHeld && !isTyping(e) && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setSpaceHeld(true);
      }
      if ((e.key === "=" || e.key === "+") && !isTyping(e)) {
        e.preventDefault();
        zoomBy(KEY_ZOOM_FACTOR);
      }
      if ((e.key === "-" || e.key === "_") && !isTyping(e)) {
        e.preventDefault();
        zoomBy(1 / KEY_ZOOM_FACTOR);
      }
      // Keyboard Shortcuts spec (FM v8.0): View/GUI/FM 1D sections.
      const noMods = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (e.key === "0" && noMods && !isTyping(e)) {
        e.preventDefault();
        resetView();
      }
      if (noMods && !isTyping(e)) {
        // "P" arms/disarms Live Edit's Pen tool — independent of the rail
        // shortcuts below, since the rail's own Select/Group select/
        // Measure/Point query tools stay fully usable during Live Edit
        // (they no longer stop editing — see the rail's onClick) and "V"
        // should keep meaning Cursor Select even while a shape's mid-draw.
        if (liveEdit && e.key.toLowerCase() === "p") {
          e.preventDefault();
          setPolySubTool((v) => (v === "pen" ? null : "pen"));
        } else {
          const toolKey = { v: 0, g: 1, m: 2, q: 3 }[e.key.toLowerCase()];
          if (toolKey !== undefined) {
            e.preventDefault();
            selectRailTool(toolKey);
            // Picking a rail tool hands the canvas back to it — whatever
            // Live Edit sub-tool (pen/add vertex/move/etc.) was armed steps
            // aside rather than fighting it for clicks.
            if (liveEdit) setPolySubTool(null);
          }
        }
        if (e.key.toLowerCase() === "x") {
          e.preventDefault();
          togglePanMode();
        }
        if (e.key.toLowerCase() === "z") {
          e.preventDefault();
          toggleZoomMode();
        }
      }
      // Selection shortcuts (Keyboard Shortcuts spec — GUI section).
      if (
        e.ctrlKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "a" &&
        !isTyping(e)
      ) {
        e.preventDefault();
        setSelected(nodes.map((n) => n.id));
      }
      if (
        e.ctrlKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "d" &&
        !isTyping(e)
      ) {
        e.preventDefault();
        setSelected([]);
      }
      if (
        e.ctrlKey &&
        e.shiftKey &&
        e.key.toLowerCase() === "i" &&
        !isTyping(e)
      ) {
        e.preventDefault();
        setSelected((sel) =>
          nodes.filter((n) => !sel.includes(n.id)).map((n) => n.id),
        );
      }
      if (
        (e.key === "," || e.key === ".") &&
        selected.length === 1 &&
        !isTyping(e)
      ) {
        e.preventDefault();
        const i = nodes.findIndex((n) => n.id === selected[0]);
        if (i !== -1) {
          const next =
            e.key === ","
              ? Math.max(0, i - 1)
              : Math.min(nodes.length - 1, i + 1);
          setSelected([nodes[next].id]);
        }
      }
    };
    const onKeyUp = (e) => {
      if (e.code === "Space") setSpaceHeld(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("keyup", onKeyUp);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("keyup", onKeyUp);
    };
  }, [
    selected,
    selectedVertex,
    confirmIds,
    picker,
    reachPicker,
    wire,
    spaceHeld,
    zoomBy,
    resetView,
    nodes,
    edges,
    polyPast,
    polyFuture,
    togglePanMode,
    toggleZoomMode,
    measure,
    marquee,
    transectPopup,
    contextMenu,
    textEditing,
    annotateDraft,
    annotateTool,
    setAnnotateTool,
    drawPoly,
    selectedPolyId,
    selectedPolyIds,
    selectedPolyVertices,
    hoveredPolyVertex,
    liveEdit,
    polySubTool,
  ]);

  // Middle-click, space/Pan-tool held drag always pans. A plain left-click
  // hold on empty canvas also pans, but only while nothing is selected —
  // otherwise it deselects (as before).
  const onWrapDown = (e) => {
    setContextMenu(null);
    if (e.button === 1 || ((panMode || spaceHeld) && e.button === 0)) {
      e.preventDefault();
      setPanDrag({ sx: e.clientX, sy: e.clientY, tx0: view.tx, ty0: view.ty });
      return;
    }
    // Polygon editing tools (Live Edit) — only act on clicks that land on
    // the raw canvas background (e.target===e.currentTarget); clicks on an
    // existing vertex/polygon body are handled by their own onMouseDown
    // (polyVertexDown/polyBodyDown), which stopPropagation before this ever
    // runs.
    if (liveEdit && polySubTool && e.target === e.currentTarget && e.button === 0) {
      const p = pt(e);
      const w = toWorld(view, p.x, p.y);
      if (e.shiftKey && (polySubTool === "moveVertex" || polySubTool === "addVertex" || (polySubTool === "pen" && !drawPoly))) {
        setPolyVertexMarquee({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
        return;
      }
      if (PEN_MODES.has(polySubTool)) {
        // Plain Pen only: before starting a new shape, a click near an
        // existing one's edge (or, once that shape's active, loosely near
        // two of its points) works exactly like Add-vertex — insert and
        // arm the hold-to-adjust drag — instead of dropping a draw point.
        // The Pathfinder modes skip this entirely, since drawing directly
        // on/inside an existing shape is the whole point of Punch/Union.
        if (polySubTool === "pen" && !drawPoly) {
          const target = findAddVertexTarget(p, w, selectedPolyId);
          if (target) { insertVertexAndArmDrag(target); return; }
        }
        const snap = findPolySnap(w.x, w.y, null, null, null);
        const pos = snap || w;
        setDrawPoly((d) => d
          ? { ...d, points: [...d.points, pos] }
          : { points: [pos] });
        setEditDirty(true);
        return;
      }
      if (polySubTool === "addVertex") {
        const target = findAddVertexTarget(p, w, selectedPolyId);
        if (target) insertVertexAndArmDrag(target);
        return;
      }
      if (polySubTool === "movePolygon" || polySubTool === "viewAttribute") {
        // Reaching here means the click landed on empty canvas, not on an
        // existing polygon (which has its own onMouseDown — polyBodyDown —
        // that stops propagation before this branch ever runs).
        setSelectedPolyId(null);
        setSelectedPolyVertices([]);
        return;
      }
    }
    if (annotateTool && e.target === e.currentTarget && e.button === 0) {
      // Prevent the browser's default mousedown behaviour (blurring
      // whatever's focused, since this non-focusable wrap div "wins" the
      // click) — without this, the text box's autoFocus textarea gets
      // immediately un-focused right after mounting.
      e.preventDefault();
      const p = pt(e);
      const w = toWorld(view, p.x, p.y);
      if (annotateTool === "textbox") {
        commitTextEditing();
        setTextEditing({ id: genId(), x: w.x, y: w.y, value: "" });
        return;
      }
      if (annotateTool === "marker" || annotateTool === "highlighter") {
        setAnnotateDraft({ type: annotateTool, points: [w] });
        return;
      }
      if (annotateTool === "arrow") {
        setAnnotateDraft({ type: "arrow", from: w, to: w });
        return;
      }
    }
    if (zoomMode && e.button === 0 && e.target === e.currentTarget) {
      e.preventDefault();
      // Same click+hold-drag mechanism as holding the nav Zoom button itself
      // (see the toolDrag effect below) — a plain click still steps zoom by
      // one increment (onUp's !moved branch), but now dragging up/down while
      // armed also does a smooth continuous zoom, not just single clicks.
      setToolDrag({ tool: "zoom", sx: e.clientX, sy: e.clientY, startView: view, moved: false, viaCanvas: true, altKey: e.altKey });
      return;
    }
    if (activeTool === 1 && e.target === e.currentTarget && e.button === 0) {
      const p = pt(e);
      const mode = e.shiftKey ? "add" : e.altKey ? "subtract" : "replace";
      marqueeFirstRef.current = false;
      setMarquee({
        mode,
        shape: groupSelectShape,
        x0: p.x,
        y0: p.y,
        x1: p.x,
        y1: p.y,
        path: [p],
        t: Date.now(),
      });
      return;
    }
    if (activeTool === 2 && e.target === e.currentTarget && e.button === 0) {
      const p = pt(e);
      const w = toWorld(view, p.x, p.y);
      setMeasure((m) => {
        if (!m) return { mode: measureArmedMode, points: [w], cursor: w };
        return { ...m, points: [...m.points, w], cursor: w };
      });
      return;
    }
    // Box-select (marquee) via modifier keys: Ctrl/Shift+drag adds to the
    // selection, Alt+drag removes from it — works on plain empty-canvas
    // drag regardless of which tool is active (rect shape).
    if (e.target === e.currentTarget && e.button === 0) {
      const p = pt(e);
      if (e.ctrlKey || e.shiftKey) {
        marqueeFirstRef.current = false;
        setMarquee({
          mode: "add",
          shape: "rect",
          x0: p.x,
          y0: p.y,
          x1: p.x,
          y1: p.y,
          path: [p],
          t: Date.now(),
        });
        return;
      }
      if (e.altKey) {
        marqueeFirstRef.current = false;
        setMarquee({
          mode: "subtract",
          shape: "rect",
          x0: p.x,
          y0: p.y,
          x1: p.x,
          y1: p.y,
          path: [p],
          t: Date.now(),
        });
        return;
      }
    }
    if (e.target === e.currentTarget) {
      if (e.button === 0 && !selected.length && !selectedVertex && !selectedPolyIds.length) {
        setPanDrag({
          sx: e.clientX,
          sy: e.clientY,
          tx0: view.tx,
          ty0: view.ty,
        });
        return;
      }
      setSelected([]);
      setSelectedVertex(null);
      setPicker(null);
      setReachPicker(null);
      setSelectedPolyIds([]);
      setSelectedPolyId(null);
    }
  };

  const confirmNode = confirmIds ? nodes.find((n) => n.id === confirmIds[0]) : null;
  const isPanning = panMode || spaceHeld;
  const hoverNode = hovered ? nodes.find((n) => n.id === hovered) : null;

  // Footer guide: reflects whatever the user is actually doing right now,
  // most-specific state first. Falls through to MapFooter's own baseline
  // (Select/Zoom/Options) when nothing below applies.
  const guideItems = (() => {
    if (confirmIds)
      return [{ label: "Click Delete: confirm" }, { label: "Esc: cancel" }];
    if (textEditing)
      return [{ label: "Type your note" }, { label: "Click away/Esc: finish" }];
    if (annotateTool === "textbox")
      return [{ label: "Click: place text box" }, { label: "Esc: stop" }];
    if (annotateTool === "marker" || annotateTool === "highlighter")
      return [{ label: "Drag to draw" }, { label: "Esc: stop" }];
    if (annotateTool === "arrow")
      return [{ label: "Drag start to end" }, { label: "Esc: stop" }];
    if (picker || reachPicker)
      return [{ label: "Click an item to choose" }, { label: "Esc: cancel" }];
    if (ribbonDrag)
      return hoverSplice
        ? [
            { label: "Tab: cycle unit type" },
            { label: "Release: insert into reach" },
          ]
        : [
            { label: "Tab: cycle unit type" },
            { label: "Drop on canvas to place, on a line to insert" },
          ];
    if (toolDrag?.tool === "zoom")
      return toolDrag.viaCanvas
        ? [
            {
              icon: "mouseLeftDrag",
              label: "Drag a box to zoom in",
            },
            { label: "Alt, or drag bottom-right→top-left, to zoom out" },
          ]
        : [
            {
              icon: "mouseLeftDrag",
              label: "Drag up/down: zoom in/out",
            },
            { label: "Alt inverts · Shift slows" },
          ];
    if (toolDrag?.tool === "rotate")
      return [
        { label: "Drag to rotate" },
        { label: "Alt inverts · Shift slows" },
      ];
    if (toolDrag?.tool === "pan")
      return [{ label: "Drag to pan" }, { label: "Alt inverts · Shift slows" }];
    if (panDrag)
      return [{ label: "Drag to pan" }, { label: "Alt inverts · Shift slows" }];
    if (marquee)
      return [
        {
          label:
            marquee.mode === "subtract"
              ? "Release: remove from selection"
              : "Release to select",
        },
      ];
    if (measure)
      return [
        { label: "Click: add point" },
        { label: "Enter/dbl-click: finish" },
      ];
    if (wire)
      return [
        { label: "Drop on node: connect" },
        { label: "Release elsewhere: choose unit" },
      ];
    if (dragNode)
      return [{ label: "Drag to reposition" }, { label: "Release to drop" }];
    if (dragVertex)
      return [
        { label: "Drag: move point" },
        { label: "Dbl-click: convert to unit" },
      ];
    if (dragCurve) return [{ label: "Drag: bend curve" }];
    if (zoomMode)
      return [
        { label: "Click: zoom in · Alt+click: zoom out" },
        { label: "Drag a box to zoom to it" },
      ];
    if (panMode) return [{ label: "Click-drag to pan" }];
    if (selected.length > 1)
      return [
        { icon: "mouseRight", label: "Right-click: group" },
        { label: "Shift/Ctrl+Click: add/remove" },
        { label: "Alt+Click: deselect one" },
      ];
    if (selected.length === 1) {
      const selNode = nodes.find((n) => n.id === selected[0]);
      const items = [
        { icon: "mouseRight", label: "Right-click: options" },
        { label: "Shift/Ctrl+Click: add" },
        { label: "Alt+Click: deselect · Del: remove" },
      ];
      if (isWeirUnit(selNode)) items.push({ label: "Dbl-click: open unit" });
      return items;
    }
    if (selectedVertex)
      return [
        { label: "Dbl-click: convert to unit" },
        { label: "Del to remove" },
      ];
    if (hovered) {
      const items = [
        { icon: "mouseLeft", label: "Click to select" },
        { label: "Shift/Ctrl+Click: multi-select" },
      ];
      if (isWeirUnit(hoverNode)) items.push({ label: "Dbl-click: open unit" });
      return items;
    }
    if (hoverLine)
      return [
        { label: "Click midpoint: add point" },
        { label: "Alt+Click: bend · Click: reassign reach" },
      ];
    return null;
  })();

  return (
    <div
      style={{
        flex: "1 0 0",
        minWidth: 0,
        height: "100%",
        position: "relative",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div
        ref={wrapRef}
        style={{
          flex: "1 0 0",
          position: "relative",
          overflow: "hidden",
          boxSizing: "border-box",
          background:
            "radial-gradient(var(--neutral-700) 1px, transparent 1px)",
          backgroundSize: `${28 * view.scale}px ${28 * view.scale}px`,
          backgroundPosition: `${view.tx}px ${view.ty}px`,
          backgroundColor: "#eef0ec",
          // Matches every other panel's 1px var(--border-primary) edge (see
          // ProjectPanel.jsx etc.) — the live-edit ring is a sibling in the
          // outer div (see below), not a child here, so it stays visually
          // unaffected by this border's width/color.
          border: dropHint
            ? "1px dashed var(--blue-700)"
            : "1px solid var(--border-primary)",
          borderRadius: 4,
          cursor: ribbonDrag
            ? "copy"
            : panDrag
              ? "grabbing"
              : isPanning
                ? "grab"
                : zoomMode
                  ? "zoom-in"
                  : annotateTool === "textbox"
                    ? "text"
                    : annotateTool
                      ? "crosshair"
                      : liveEdit && (PEN_MODES.has(polySubTool) || polySubTool === "addVertex")
                        ? "crosshair"
                        : dragNode || dragVertex || dragCurve || wire
                          ? "crosshair"
                          : "default",
        }}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseDown={onWrapDown}
        onDoubleClick={() => { if (measure) finishMeasure(); else if (drawPoly) finishDrawPoly(); }}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            setContextMenu(null);
          }
        }}
        onMouseLeave={() => {
          setDragNode(null);
          setDragVertex(null);
          setDragCurve(null);
          setWire(null);
          setSnapTo(null);
          setHovered(null);
          setPanDrag(null);
          setMarquee(null);
          setHoverSplice(null);
        }}
      >
        {showBasemap && (
          <OsmBasemap
            view={view}
            basemap={basemap}
            width={wrapRef.current?.clientWidth}
            height={wrapRef.current?.clientHeight}
          />
        )}

        {/* Dummy DTM depth raster — sits above the basemap, below every
            vector layer (network/polygons/annotations), like a real raster
            result would. The <g> transform replicates `toScreen` exactly
            (translate∘rotate∘scale) so the image pans/zooms/rotates with
            everything else instead of needing per-pixel reprojection. */}
        {depthLayerOn && depthDataUrl && depthBBox && (
          <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
            <g transform={`translate(${view.tx},${view.ty}) rotate(${view.rotation || 0}) scale(${view.scale})`}>
              <image
                href={depthDataUrl}
                x={depthBBox.x} y={depthBBox.y} width={depthBBox.w} height={depthBBox.h}
                preserveAspectRatio="none" opacity={0.85}
                style={{ imageRendering: "pixelated" }}
              />
            </g>
          </svg>
        )}

        {/* Left tool rail — hugged to the map's left edge (FM v8.0 GIS
            toolbar sits flush against the perimeter). */}
        <div
          style={{
            position: "absolute",
            top: 2,
            left: 2,
            zIndex: 12,
            display: "flex",
            flexDirection: "column",
            gap: 2,
            padding: 3,
            background: "var(--surface-1)",
            border: "1px solid var(--border-primary)",
            borderRadius: 4,
            boxShadow: "0 1px 4px rgba(0,0,0,0.06)",
          }}
        >
          {railTools.map((t, i) => {
            // The group-select rail icon reflects whichever shape (rect/
            // ellipse/freeform) is currently armed via its submenu. The
            // Edit tool (last rail item) swaps to a red stop-edit pill —
            // matching the Figma "fm-v8.0-tool" Edit-select state — once
            // Live Edit is active.
            const isEditSlot = i === EDIT_TOOL_INDEX;
            const editActive = isEditSlot && liveEdit;
            // Once an edit sub-tool (Pen/Vertex/Shape/Snap) is armed, the
            // rail's own activeTool highlight goes quiet — two things
            // showing "active" at once (the rail slot AND the edit
            // toolbar's tool) reads as ambiguous about what's selected.
            const ctrlSwap = liveEdit && modHeld && !!armedSubTool && !drawPoly;
            const showActive = ctrlSwap ? i === 0 : activeTool === i && !polySubTool;
            const icon = editActive
              ? A.editStop
              : i === 1
                ? GROUP_SELECT_SHAPES.find((s) => s.id === groupSelectShape).icon
                : t.icon;
            return (
              <div key={t.name} style={{ position: "relative" }}>
                <button
                  title={isEditSlot ? (liveEdit ? "Stop editing" : "Live Edit") : t.name + " [" + { 0: "V", 1: "G", 2: "M", 3: "Q" }[i] + "]" + (t.hasMenu ? " (click for options)" : "")}
                  onClick={() => {
                    if (isEditSlot) {
                      if (liveEdit) handleStopEdit();
                      // Pen is the tool users reach for immediately after
                      // arming Live Edit (start drawing/adding to a shape),
                      // so arm it by default instead of leaving no edit
                      // sub-tool selected and making them click Pen first.
                      else { polygonsAtEditStart.current = polygons; setLiveEdit(true); selectRailTool(i); setPolySubTool("pen"); }
                    } else {
                      // Switching rail tools no longer exits Live Edit —
                      // Select/Group select/Measure/Point query are all
                      // usable mid-edit (they just hand off from whatever
                      // Live Edit sub-tool was armed, same as the keyboard
                      // shortcuts above).
                      if (liveEdit) setPolySubTool(null);
                      selectRailTool(i);
                    }
                    if (i === 1) setGroupSelectMenuOpen((v) => !v);
                    if (i === 2) setMeasureMenuOpen((v) => !v);
                  }}
                  style={{
                    width: 28,
                    height: 28,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: "none",
                    borderRadius: editActive ? "50%" : 2,
                    cursor: "pointer",
                    // While Live Edit is on, the active tool highlights red
                    // (not the usual brand blue) so every highlighted icon
                    // in the rail reads as part of the same "you're
                    // editing" state as the red border/stop-edit pill.
                    background: editActive
                      ? "var(--red-700)"
                      : showActive
                        ? (liveEdit ? "var(--red-700)" : "var(--surface-brand)")
                        : "transparent",
                  }}
                  onMouseOver={(e) => {
                    if (!showActive && !editActive)
                      e.currentTarget.style.background = "var(--surface-3)";
                  }}
                  onMouseOut={(e) => {
                    if (!showActive && !editActive)
                      e.currentTarget.style.background = "transparent";
                  }}
                >
                  <Icon
                    src={icon}
                    size={16}
                    style={
                      showActive || editActive
                        ? { filter: "brightness(0) invert(1)" }
                        : undefined
                    }
                  />
                  {t.hasMenu && (
                    <div
                      style={{
                        position: "absolute",
                        right: 1,
                        bottom: 1,
                        width: 0,
                        height: 0,
                        borderLeft: "3.5px solid transparent",
                        borderBottom: "3.5px solid var(--text-tertiary)",
                        pointerEvents: "none",
                      }}
                    />
                  )}
                </button>

                {i === 1 && groupSelectMenuOpen && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    style={{
                      position: "absolute",
                      left: "100%",
                      top: 0,
                      marginLeft: 4,
                      zIndex: 30,
                      width: 150,
                      background: "var(--surface-1)",
                      border: "1px solid var(--border-primary)",
                      borderRadius: 2,
                      boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
                      padding: 4,
                      display: "flex",
                      flexDirection: "column",
                      gap: 2,
                    }}
                  >
                    {GROUP_SELECT_SHAPES.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => {
                          setGroupSelectShape(s.id);
                          selectRailTool(1);
                          setGroupSelectMenuOpen(false);
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                          height: 24,
                          padding: 4,
                          border: "none",
                          borderRadius: 2,
                          cursor: "pointer",
                          textAlign: "left",
                          background:
                            groupSelectShape === s.id
                              ? "var(--surface-3)"
                              : "transparent",
                          fontSize: "var(--fs-xs)",
                          color: "var(--text-primary)",
                        }}
                      >
                        <Icon src={s.icon} size={16} />
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}

                {i === 2 && measureMenuOpen && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    style={{
                      position: "absolute",
                      left: "100%",
                      top: 0,
                      marginLeft: 4,
                      zIndex: 30,
                      width: 150,
                      background: "var(--surface-1)",
                      border: "1px solid var(--border-primary)",
                      borderRadius: 2,
                      boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
                      padding: 4,
                      display: "flex",
                      flexDirection: "column",
                      gap: 2,
                    }}
                  >
                    <button
                      onClick={() => {
                        setMeasureArmedMode("measure");
                        selectRailTool(2);
                        setMeasureMenuOpen(false);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        height: 24,
                        padding: 4,
                        border: "none",
                        borderRadius: 2,
                        cursor: "pointer",
                        textAlign: "left",
                        background:
                          measureArmedMode === "measure"
                            ? "var(--surface-3)"
                            : "transparent",
                        fontSize: "var(--fs-xs)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <Icon src={A.measureTool} size={16} />
                      Measure
                    </button>
                    <button
                      onClick={() => {
                        setMeasureArmedMode("transect");
                        selectRailTool(2);
                        setMeasureMenuOpen(false);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        height: 24,
                        padding: 4,
                        border: "none",
                        borderRadius: 2,
                        cursor: "pointer",
                        textAlign: "left",
                        background:
                          measureArmedMode === "transect"
                            ? "var(--surface-3)"
                            : "transparent",
                        fontSize: "var(--fs-xs)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <Icon src={A.measureTool} size={16} />
                      Transect
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Right nav controls — click-and-hold + drag: North Star rotates
            (double-click = true north, click = reorientate to north keeping
            the current pan/zoom), Zoom scrubs in/out with vertical drag
            (click = one step in), Pan drags the view directly (click =
            toggle the sticky Pan tool). Alt inverts direction, Shift slows
            any of the three down. */}
        <div
          style={{
            position: "absolute",
            top: 2,
            right: 2,
            zIndex: 12,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          {[
            {
              icon: A.northStar,
              tool: "rotate",
              name: "Rotate (drag) · double-click = true north · click = reorientate to north (keeps current pan/zoom)",
              active: Math.abs(((view.rotation % 360) + 360) % 360) > 0.5,
              iconStyle: { transform: `rotate(${view.rotation}deg)` },
            },
            {
              icon: A.zoomTool,
              tool: "zoom",
              name: "Zoom · click = toggle Zoom tool (Z) · while active, click canvas to zoom in (Alt+click to zoom out), or drag a box on canvas to zoom to it (drag bottom-right→top-left, or hold Alt, to zoom out) · drag this button up/down for a quick continuous zoom",
              active: zoomMode,
            },
            {
              icon: A.pan,
              tool: "pan",
              name: "Pan (drag) · click = toggle Pan tool (X)",
              active: panMode,
            },
          ].map((b) => (
            <div
              key={b.name}
              title={b.name}
              onMouseDown={(e) => {
                e.preventDefault();
                setToolDrag({
                  tool: b.tool,
                  sx: e.clientX,
                  sy: e.clientY,
                  startView: view,
                  moved: false,
                });
              }}
              onDoubleClick={b.tool === "rotate" ? resetNorth : undefined}
              style={{
                width: 34,
                height: 34,
                borderRadius: "50%",
                background: b.active
                  ? "var(--surface-brand)"
                  : "var(--surface-1)",
                border: b.active ? "none" : "1px solid var(--border-primary)",
                boxShadow: "0 1px 4px rgba(0,0,0,0.08)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "grab",
              }}
            >
              <Icon
                src={b.icon}
                size={18}
                style={{
                  ...b.iconStyle,
                  ...(b.active ? { filter: "brightness(0) invert(1)" } : null),
                }}
              />
            </div>
          ))}
        </div>

        {/* Vector polygon layers (Live Edit phase 3) — real editable
            shapes, drawn under the 1D network so reach lines/units stay
            legible on top. Each polygon carries a `layerId` back to the
            Project panel's Layers tab (see App.jsx); layers hidden there
            (visible:false) are simply filtered out of both rendering and
            hit-testing here, and newly-drawn shapes are tagged onto
            whichever layer is currently active for drawing. */}
        {(() => {
          const layerById = (id) => (layers || []).find((l) => l.id === (id || "demo-shapefile"));
          const visible = polygons.filter((p) => (layerById(p.layerId)?.visible ?? true));
          return (
          <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
            {visible.map((poly) => {
              const ringsData = polyAllRings(poly).map(([ring, pts]) => ({ ring, pts, screen: pts.map((v) => toScreen(view, v.x, v.y)) }));
              // evenodd so hole rings visually punch through the outer fill
              // regardless of winding direction — matches how they were
              // combined (polygon-clipping doesn't guarantee a fixed
              // winding on its output).
              const pathD = ringsData.map(({ screen }) => `M${screen.map((pt) => `${pt.x},${pt.y}`).join("L")}Z`).join(" ");
              const screenPts = ringsData[0].screen;
              const isSel = selectedPolyId === poly.id || selectedPolyIds.includes(poly.id);
              // The rail's own Select/Group-select tools can also grab and
              // drag a shape directly (no EditToolbar sub-tool needed) —
              // same click-drag-to-move affordance the network layer's
              // nodes already have.
              // Move/Rotate drag the shape; Reverse/Delete act on a single
              // click instead. Either way, the shape's vertices are drawn
              // as a reference ("this is a real shape, here's its
              // structure") but only the vertex-editing tools above make
              // those dots themselves interactive.
              const dragShape = polySubTool === "movePolygon" || polySubTool === "rotateShape";
              const clickShape = polySubTool === "reverseShape" || polySubTool === "deleteShape";
              const shapeToolActive = dragShape || clickShape;
              const vertexInteractive = polySubTool === "addVertex" || polySubTool === "moveVertex" || polySubTool === "deleteVertex" || polySubTool === "pen";
              // Group-select (not plain Cursor/Select) can also grab and
              // drag a shape directly — moving is Move-shape's/Group-
              // select's job, not the general selection tool's.
              const railSelectable = liveEdit && !polySubTool && activeTool === 1;
              const movable = liveEdit && (dragShape || railSelectable);
              const inspectable = liveEdit && polySubTool === "viewAttribute";
              const ctrlSelect = cursorSelectMode;
              const color = layerById(poly.layerId)?.color || "var(--orange-900)";
              const layerOpacity = (layerById(poly.layerId)?.opacity ?? 100) / 100;
              return (
                <g key={poly.id}>
                  <path
                    d={pathD}
                    fillRule="evenodd"
                    fill="var(--orange-100)"
                    fillOpacity={(isSel ? 0.6 : 0.35) * layerOpacity}
                    stroke={isSel ? "var(--orange-900)" : color}
                    strokeOpacity={layerOpacity}
                    strokeWidth={isSel ? 2.5 : 1.5}
                    style={{
                      pointerEvents: liveEdit && (shapeToolActive || railSelectable || ctrlSelect) || inspectable ? "all" : "none",
                      cursor: movable
                        ? (polyDrag?.type === "polygon" || polyDrag?.type === "polygon-group" || polyDrag?.type === "rotate" ? "grabbing" : "grab")
                        : liveEdit && clickShape ? "pointer"
                          : inspectable ? "pointer" : "default",
                    }}
                    onMouseDown={(e) => polyBodyDown(e, poly.id)}
                  />
                  {liveEdit && (PEN_MODES.has(polySubTool) || vertexInteractive || shapeToolActive || ctrlSelect) &&
                    ringsData.flatMap(({ ring, pts, screen }) => screen.map((sp, i) => {
                      const v = pts[i];
                      const vSel = (vertexInteractive || ctrlSelect || polySubTool === "pen") && isVertexSelected(poly.id, ring, i);
                      const isHoverTarget = (polySubTool === "addVertex" || polySubTool === "deleteVertex")
                        && hoveredPolyVertex?.polyId === poly.id && hoveredPolyVertex?.ring === ring && hoveredPolyVertex?.vIdx === i;
                      const cursor = polyDrag?.type === "vertex" && polyDrag.targets.some((t) => t.polyId === poly.id && t.ring === ring && t.vIdx === i)
                        ? "grabbing" // covers Move-vertex dragging (single or Shift+click group) and a just-inserted Add-vertex point being held/adjusted
                        : polySubTool === "moveVertex" || polySubTool === "addVertex" || polySubTool === "pen" ? "grab"
                          : polySubTool === "deleteVertex" ? "pointer" : "default";
                      return (
                        <Fragment key={v.id}>
                        <circle
                          cx={sp.x} cy={sp.y} r={isHoverTarget ? 6 : 5}
                          fill={vSel ? "var(--node-selected-fill)" : isHoverTarget ? "var(--red-700)" : "var(--orange-600)"}
                          stroke={vSel ? "var(--node-selected-border)" : isHoverTarget ? "var(--red-700)" : "var(--orange-900)"}
                          strokeWidth={1.5}
                          style={{ pointerEvents: vertexInteractive || ctrlSelect ? "all" : "none", cursor }}
                          onMouseDown={vertexInteractive ? (e) => vertexMouseDown(e, poly.id, ring, i) : ctrlSelect ? (e) => vertexSelectDown(e, poly.id, ring, i) : undefined}
                          onMouseEnter={vertexInteractive ? () => { if (polySubTool === "addVertex" || polySubTool === "deleteVertex") setHoveredPolyVertex({ polyId: poly.id, ring, vIdx: i }); } : undefined}
                          onMouseLeave={vertexInteractive ? () => setHoveredPolyVertex((h) => (h && h.polyId === poly.id && h.ring === ring && h.vIdx === i ? null : h)) : undefined}
                        />
                        {vertexLabel(sp.x, sp.y, i + 1)}
                        </Fragment>
                      );
                    }))}
                  {inspectable && isSel && (
                    <g style={{ pointerEvents: "none" }}>
                      <rect x={screenPts[0].x + 10} y={screenPts[0].y - 34} width={150} height={44} rx={4} fill="var(--surface-1)" stroke="var(--border-primary)" />
                      <text x={screenPts[0].x + 20} y={screenPts[0].y - 16} fontSize={12} fontWeight={500} fill="var(--text-primary)">{poly.name}</text>
                      <text x={screenPts[0].x + 20} y={screenPts[0].y - 2} fontSize={10} fill="var(--text-secondary)">{poly.points.length} vertices</text>
                    </g>
                  )}
                </g>
              );
            })}
            {/* In-progress polygon being drawn with the pen tool */}
            {drawPoly && (() => {
              const screenPts = drawPoly.points.map((v) => toScreen(view, v.x, v.y));
              const cursorScreen = drawPoly.cursor ? toScreen(view, drawPoly.cursor.x, drawPoly.cursor.y) : null;
              const d = screenPts.map((s) => `${s.x},${s.y}`).join(" ");
              return (
                <g style={{ pointerEvents: "none" }}>
                  {screenPts.length > 1 && <polyline points={d} fill="none" stroke="var(--orange-900)" strokeWidth={1.5} strokeDasharray="4 3" />}
                  {cursorScreen && screenPts.length > 0 && (
                    <line x1={screenPts[screenPts.length - 1].x} y1={screenPts[screenPts.length - 1].y} x2={cursorScreen.x} y2={cursorScreen.y}
                      stroke="var(--orange-900)" strokeWidth={1.5} strokeDasharray="4 3" />
                  )}
                  {screenPts.map((s, i) => (
                    <Fragment key={i}>
                      <circle cx={s.x} cy={s.y} r={4} fill="var(--orange-600)" />
                      {vertexLabel(s.x, s.y, i + 1)}
                    </Fragment>
                  ))}
                </g>
              );
            })()}
            {/* "Add vertex" (and Pen, pre-draw) hover ghost — a translucent
                preview of the vertex that would be inserted if the user
                clicked now. */}
            {liveEdit && (polySubTool === "addVertex" || polySubTool === "pen") && !polyDrag && polyHoverSeg && (() => {
              const s = toScreen(view, polyHoverSeg.x, polyHoverSeg.y);
              return (
                <circle cx={s.x} cy={s.y} r={5} fill="var(--orange-600)" fillOpacity={0.55}
                  stroke="var(--orange-900)" strokeWidth={1.5} strokeDasharray="1.5 1.5"
                  style={{ pointerEvents: "none" }} />
              );
            })()}
            {/* Snap feedback — a highlighted ring at whatever vertex the
                point currently being placed/dragged has snapped to. */}
            {snapOn && polySnapPoint && (() => {
              const s = toScreen(view, polySnapPoint.x, polySnapPoint.y);
              return (
                <circle cx={s.x} cy={s.y} r={9} fill="none" stroke="var(--red-700)" strokeWidth={2} style={{ pointerEvents: "none" }} />
              );
            })()}
            {/* Shift+drag vertex marquee — rectangle only. */}
            {polyVertexMarquee && (
              <rect
                x={Math.min(polyVertexMarquee.x0, polyVertexMarquee.x1)}
                y={Math.min(polyVertexMarquee.y0, polyVertexMarquee.y1)}
                width={Math.abs(polyVertexMarquee.x1 - polyVertexMarquee.x0)}
                height={Math.abs(polyVertexMarquee.y1 - polyVertexMarquee.y0)}
                fill="rgba(206,76,0,0.1)" stroke="var(--orange-900)" strokeWidth={1} strokeDasharray="4 3"
                style={{ pointerEvents: "none" }}
              />
            )}
          </svg>
          );
        })()}

        {/* Reaches (as editable polylines, optionally curved) + active wire */}
        <svg
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            pointerEvents: "none",
          }}
        >
          {edges.map((e) => {
            const fEnd = resolveEndpoint(e.from),
              tEnd = resolveEndpoint(e.to);
            if (!fEnd || !tEnd) return null;
            // Both ends resolve into the same collapsed group — this reach
            // is entirely internal to it, so it's hidden while collapsed.
            if (fEnd.groupId && fEnd.groupId === tEnd.groupId) return null;
            const chain = [
              { id: e.from, screen: fEnd.screen },
              ...e.points.map((v) => ({
                id: v.id,
                screen: toScreen(view, v.x, v.y),
              })),
              { id: e.to, screen: tEnd.screen },
            ];
            const reachStroke = edgeColors?.[e.id] || "var(--reach)";
            return (
              <g key={e.id}>
                {chain.slice(0, -1).map((c1, i) => {
                  const c2 = chain[i + 1];
                  const key = c1.id + "|" + c2.id;
                  const ctrl = e.curves?.[key];
                  if (ctrl) {
                    const cs = toScreen(view, ctrl.x, ctrl.y);
                    return (
                      <g key={i}>
                        <path
                          d={`M ${c1.screen.x} ${c1.screen.y} Q ${cs.x} ${cs.y} ${c2.screen.x} ${c2.screen.y}`}
                          stroke={reachStroke}
                          strokeWidth={hoverLine === e.id + ":" + i ? 3.5 : 2.5}
                          fill="none"
                          strokeLinecap="round"
                          style={{ pointerEvents: "stroke", cursor: "pointer" }}
                          onMouseEnter={() => setHoverLine(e.id + ":" + i)}
                          onMouseLeave={() => setHoverLine(null)}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            const p = pt(ev);
                            if (ev.altKey) {
                              addCurveToSegment(e.id, key, p);
                              return;
                            }
                            openReachPicker(p.x, p.y, e.id);
                          }}
                        />
                        <line
                          x1={c1.screen.x}
                          y1={c1.screen.y}
                          x2={cs.x}
                          y2={cs.y}
                          stroke="var(--blue-700)"
                          strokeWidth={1}
                          strokeDasharray="3 3"
                          opacity={0.5}
                        />
                        <line
                          x1={c2.screen.x}
                          y1={c2.screen.y}
                          x2={cs.x}
                          y2={cs.y}
                          stroke="var(--blue-700)"
                          strokeWidth={1}
                          strokeDasharray="3 3"
                          opacity={0.5}
                        />
                        <circle
                          cx={cs.x}
                          cy={cs.y}
                          r={5}
                          fill="var(--blue-700)"
                          stroke="#fff"
                          strokeWidth={1.5}
                          style={{
                            pointerEvents: networkReadOnly ? "none" : "all",
                            cursor:
                              dragCurve?.key === key ? "grabbing" : "grab",
                          }}
                          onMouseDown={(ev) => curveDown(ev, e.id, key)}
                        />
                      </g>
                    );
                  }
                  const mx = (c1.screen.x + c2.screen.x) / 2,
                    my = (c1.screen.y + c2.screen.y) / 2;
                  const segKey = e.id + ":" + i;
                  const isHov = hoverSeg === segKey;
                  return (
                    <g key={i}>
                      <line
                        x1={c1.screen.x}
                        y1={c1.screen.y}
                        x2={c2.screen.x}
                        y2={c2.screen.y}
                        stroke={reachStroke}
                        strokeWidth={hoverLine === segKey ? 3.5 : 2.5}
                        strokeLinecap="round"
                        style={{ pointerEvents: networkReadOnly ? "none" : "stroke", cursor: "pointer" }}
                        onMouseEnter={() => setHoverLine(segKey)}
                        onMouseLeave={() => setHoverLine(null)}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          const p = pt(ev);
                          if (ev.altKey) {
                            addCurveToSegment(e.id, key, p);
                            return;
                          }
                          openReachPicker(p.x, p.y, e.id);
                        }}
                      />
                      <circle
                        cx={mx}
                        cy={my}
                        r={7}
                        fill="transparent"
                        style={{ pointerEvents: networkReadOnly ? "none" : "all", cursor: "copy" }}
                        onMouseEnter={() => setHoverSeg(segKey)}
                        onMouseLeave={() => setHoverSeg(null)}
                        onClick={(ev) => {
                          if (ev.altKey) {
                            addCurveToSegment(e.id, key, { x: mx, y: my });
                            return;
                          }
                          addVertex(e.id, i, toWorld(view, mx, my));
                        }}
                      />
                      {isHov && (
                        <g style={{ pointerEvents: "none" }}>
                          <circle
                            cx={mx}
                            cy={my}
                            r={6}
                            fill="var(--blue-700)"
                          />
                          <line
                            x1={mx - 3}
                            y1={my}
                            x2={mx + 3}
                            y2={my}
                            stroke="#fff"
                            strokeWidth={1.4}
                          />
                          <line
                            x1={mx}
                            y1={my - 3}
                            x2={mx}
                            y2={my + 3}
                            stroke="#fff"
                            strokeWidth={1.4}
                          />
                        </g>
                      )}
                    </g>
                  );
                })}
                {e.points.map((v) => {
                  const s = toScreen(view, v.x, v.y);
                  const isVertexSel =
                    selectedVertex?.edgeId === e.id &&
                    selectedVertex?.pid === v.id;
                  return (
                    <circle
                      key={v.id}
                      cx={s.x}
                      cy={s.y}
                      r={5}
                      fill={isVertexSel ? "var(--node-selected-fill)" : "#fff"}
                      stroke={
                        isVertexSel
                          ? "var(--node-selected-border)"
                          : reachStroke
                      }
                      strokeWidth={2}
                      style={{
                        pointerEvents: networkReadOnly ? "none" : "all",
                        cursor: dragVertex?.pid === v.id ? "grabbing" : "grab",
                      }}
                      onMouseDown={(ev) => vertexDown(ev, e.id, v.id)}
                      onDoubleClick={(ev) => vertexDouble(ev, e.id, v.id)}
                    />
                  );
                })}
              </g>
            );
          })}
          {/* Splice preview — while dragging a ribbon unit over a reach
              line, highlight that segment and mark where it'll be inserted. */}
          {hoverSplice &&
            (() => {
              const edge = edges.find((x) => x.id === hoverSplice.edgeId);
              if (!edge) return null;
              const fEnd = resolveEndpoint(edge.from),
                tEnd = resolveEndpoint(edge.to);
              if (!fEnd || !tEnd) return null;
              const chain = [
                fEnd.screen,
                ...edge.points.map((v) => toScreen(view, v.x, v.y)),
                tEnd.screen,
              ];
              const c1 = chain[hoverSplice.segIndex],
                c2 = chain[hoverSplice.segIndex + 1];
              if (!c1 || !c2) return null;
              return (
                <g style={{ pointerEvents: "none" }}>
                  <line
                    x1={c1.x}
                    y1={c1.y}
                    x2={c2.x}
                    y2={c2.y}
                    stroke="var(--blue-700)"
                    strokeWidth={5}
                    strokeLinecap="round"
                    opacity={0.35}
                  />
                  <circle
                    cx={hoverSplice.x}
                    cy={hoverSplice.y}
                    r={7}
                    fill="var(--blue-700)"
                    stroke="#fff"
                    strokeWidth={1.5}
                  />
                </g>
              );
            })()}
          {wire && (
            <line
              x1={wire.x1}
              y1={wire.y1}
              x2={wire.x2}
              y2={wire.y2}
              stroke="var(--blue-700)"
              strokeWidth={2}
              strokeDasharray="6 3"
              strokeLinecap="round"
            />
          )}
        </svg>

        {/* Flow Lines (View > Flow Lines): a travelling dash "pulse" per
            reach — speed maps to the edge's demo velocity, direction to
            flow direction — plus optional rate labels and a Flow Tracer
            glow along the selected node's upstream path. Built as one path
            per edge (M/L/Q, mirroring the main reach svg) so the pulse
            actually follows bezier-curved reaches instead of cutting a
            straight line across them. */}
        {(flowLinesOn || flowLabelsOn) && (
          <>
            <style>
              {"@keyframes fm-flow-dash-fwd { to { stroke-dashoffset: -20; } }" +
                "@keyframes fm-flow-dash-rev { to { stroke-dashoffset: 20; } }" +
                "@keyframes fm-wet-dash { to { stroke-dashoffset: -30; } }"}
            </style>
            <svg
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                pointerEvents: "none",
              }}
            >
              {edges.map((e) => {
                const fEnd = resolveEndpoint(e.from),
                  tEnd = resolveEndpoint(e.to);
                if (!fEnd || !tEnd) return null;
                if (fEnd.groupId && fEnd.groupId === tEnd.groupId) return null;
                const chain = [
                  { id: e.from, screen: fEnd.screen },
                  ...e.points.map((v) => ({
                    id: v.id,
                    screen: toScreen(view, v.x, v.y),
                  })),
                  { id: e.to, screen: tEnd.screen },
                ];
                const flow = flowByEdge?.[e.id];
                if (!flow) return null;
                const inRange =
                  flow.velocity >= velocityRange.min &&
                  flow.velocity <= velocityRange.max;
                const showPulse = flowLinesOn && (!clipOutOfRange || inRange);
                const traced = flowTracerOn && tracedEdgeIds?.has(e.id);
                const duration = Math.max(0.35, 1.8 - flow.velocity * 1.5);
                const reversed = flow.direction === "Upstream";

                // One path for the whole edge, following each segment's
                // bezier control point when it has one (same lookup the
                // main reach svg uses) instead of straight chords.
                let d = `M ${chain[0].screen.x} ${chain[0].screen.y}`;
                const midpoints = [];
                for (let i = 0; i < chain.length - 1; i++) {
                  const c1 = chain[i],
                    c2 = chain[i + 1];
                  const key = c1.id + "|" + c2.id;
                  const ctrl = e.curves?.[key];
                  if (ctrl) {
                    const cs = toScreen(view, ctrl.x, ctrl.y);
                    d += ` Q ${cs.x} ${cs.y} ${c2.screen.x} ${c2.screen.y}`;
                    midpoints.push(cs);
                  } else {
                    d += ` L ${c2.screen.x} ${c2.screen.y}`;
                    midpoints.push({
                      x: (c1.screen.x + c2.screen.x) / 2,
                      y: (c1.screen.y + c2.screen.y) / 2,
                    });
                  }
                }

                return (
                  <g key={e.id}>
                    {traced && (
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--node-selected-border)"
                        strokeWidth={6}
                        strokeLinecap="round"
                        opacity={0.35}
                      />
                    )}
                    {showPulse && (
                      <>
                        {/* Recessive base line — the "channel" stays visible between wave passes */}
                        <path
                          d={d}
                          fill="none"
                          stroke="var(--interface-blue-500, #55c7ff)"
                          strokeWidth={2}
                          strokeLinecap="round"
                          opacity={0.22}
                        />
                        {/* Several soft-edged dashes travelling together (not blurred — that bled outside the line) */}
                        <path
                          d={d}
                          fill="none"
                          stroke="var(--interface-blue-500, #55c7ff)"
                          strokeWidth={2.5}
                          strokeLinecap="round"
                          strokeDasharray="4 6"
                          style={{
                            animation: `${reversed ? "fm-flow-dash-rev" : "fm-flow-dash-fwd"} ${duration}s linear infinite`,
                          }}
                        />
                      </>
                    )}
                    {flowLabelsOn &&
                      (() => {
                        const metric =
                          FLOW_LABEL_METRICS.find(
                            (m) => m.id === flowLabelMetric,
                          ) || FLOW_LABEL_METRICS[0];
                        const text = metric.format(flow);
                        const labelW = Math.max(30, text.length * 6 + 8);
                        return midpoints.map((mp, i) => (
                          <g key={"label" + i}>
                            <rect
                              x={mp.x - labelW / 2}
                              y={mp.y - 9}
                              width={labelW}
                              height={14}
                              rx={2}
                              fill="rgba(255,255,255,0.9)"
                              stroke="var(--border-primary)"
                              strokeWidth={1}
                            />
                            <text
                              x={mp.x}
                              y={mp.y + 1}
                              textAnchor="middle"
                              fontSize={9}
                              fontWeight={500}
                              fill="var(--text-primary)"
                            >
                              {text}
                            </text>
                          </g>
                        ));
                      })()}
                  </g>
                );
              })}
            </svg>
          </>
        )}

        {/* Group-select marquee + measure/transect overlay — separate layer
            so it doesn't interfere with the reach-editing svg's hit testing. */}
        <svg
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            pointerEvents: "none",
          }}
        >
          {marquee && marquee.shape === "rect" && (Math.abs(marquee.x1 - marquee.x0) > MARQUEE_MIN || Math.abs(marquee.y1 - marquee.y0) > MARQUEE_MIN) && (
            <rect
              x={Math.min(marquee.x0, marquee.x1)}
              y={Math.min(marquee.y0, marquee.y1)}
              width={Math.abs(marquee.x1 - marquee.x0)}
              height={Math.abs(marquee.y1 - marquee.y0)}
              fill={
                marquee.mode === "subtract"
                  ? "rgba(225,69,91,0.1)"
                  : "rgba(70,138,243,0.1)"
              }
              stroke={
                marquee.mode === "subtract"
                  ? "var(--red-700)"
                  : "var(--blue-700)"
              }
              strokeWidth={1}
              strokeDasharray="4 3"
            />
          )}
          {toolDrag?.tool === "zoom" && toolDrag.viaCanvas && toolDrag.moved && (() => {
            const p0 = pt({ clientX: toolDrag.sx, clientY: toolDrag.sy });
            const p1 = pt({ clientX: toolDrag.curX ?? toolDrag.sx, clientY: toolDrag.curY ?? toolDrag.sy });
            const zoomOut = toolDrag.altKey || (p1.x < p0.x && p1.y < p0.y);
            return (
              <rect
                x={Math.min(p0.x, p1.x)}
                y={Math.min(p0.y, p1.y)}
                width={Math.abs(p1.x - p0.x)}
                height={Math.abs(p1.y - p0.y)}
                fill={zoomOut ? "rgba(225,69,91,0.1)" : "rgba(70,138,243,0.1)"}
                stroke={zoomOut ? "var(--red-700)" : "var(--blue-700)"}
                strokeWidth={1}
                strokeDasharray="4 3"
              />
            );
          })()}
          {marquee && marquee.shape === "ellipse" && (Math.abs(marquee.x1 - marquee.x0) > MARQUEE_MIN || Math.abs(marquee.y1 - marquee.y0) > MARQUEE_MIN) && (
            <ellipse
              cx={(marquee.x0 + marquee.x1) / 2}
              cy={(marquee.y0 + marquee.y1) / 2}
              rx={Math.abs(marquee.x1 - marquee.x0) / 2}
              ry={Math.abs(marquee.y1 - marquee.y0) / 2}
              fill={
                marquee.mode === "subtract"
                  ? "rgba(225,69,91,0.1)"
                  : "rgba(70,138,243,0.1)"
              }
              stroke={
                marquee.mode === "subtract"
                  ? "var(--red-700)"
                  : "var(--blue-700)"
              }
              strokeWidth={1}
              strokeDasharray="4 3"
            />
          )}
          {marquee && marquee.shape === "freeform" && marquee.path.length > 1 && (
            <polygon
              points={marquee.path.map((p) => `${p.x},${p.y}`).join(" ")}
              fill={
                marquee.mode === "subtract"
                  ? "rgba(225,69,91,0.1)"
                  : "rgba(70,138,243,0.1)"
              }
              stroke={
                marquee.mode === "subtract"
                  ? "var(--red-700)"
                  : "var(--blue-700)"
              }
              strokeWidth={1}
              strokeDasharray="4 3"
            />
          )}

          {/* In-progress measure/transect line — each drawn segment gets its
              own distance label, plus a live segment out to the cursor. */}
          {measure &&
            (() => {
              const screenPts = measure.points.map((w) =>
                toScreen(view, w.x, w.y),
              );
              const cursorScreen = toScreen(
                view,
                measure.cursor.x,
                measure.cursor.y,
              );
              const { segs, total } = measureDistances([
                ...measure.points,
                measure.cursor,
              ]);
              const color =
                measure.mode === "transect"
                  ? "var(--node-selected-border)"
                  : "var(--blue-700)";
              return (
                <g>
                  {screenPts.slice(0, -1).map((p1, i) => {
                    const p2 = screenPts[i + 1];
                    return (
                      <line
                        key={i}
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke={color}
                        strokeWidth={2}
                      />
                    );
                  })}
                  <line
                    x1={screenPts[screenPts.length - 1].x}
                    y1={screenPts[screenPts.length - 1].y}
                    x2={cursorScreen.x}
                    y2={cursorScreen.y}
                    stroke={color}
                    strokeWidth={2}
                    strokeDasharray="4 3"
                  />
                  {screenPts.map((p, i) => (
                    <circle key={i} cx={p.x} cy={p.y} r={3.5} fill={color} />
                  ))}
                  {segs.slice(0, -1).map((m, i) => {
                    const p1 = screenPts[i],
                      p2 = screenPts[i + 1];
                    return (
                      <text
                        key={i}
                        x={(p1.x + p2.x) / 2}
                        y={(p1.y + p2.y) / 2 - 6}
                        textAnchor="middle"
                        fontSize={10}
                        fill="var(--text-primary)"
                        style={{
                          paintOrder: "stroke",
                          stroke: "#fff",
                          strokeWidth: 3,
                        }}
                      >
                        {m.toFixed(1)}m
                      </text>
                    );
                  })}
                  <text
                    x={cursorScreen.x}
                    y={cursorScreen.y - 12}
                    textAnchor="middle"
                    fontSize={11}
                    fontWeight={600}
                    fill={color}
                    style={{
                      paintOrder: "stroke",
                      stroke: "#fff",
                      strokeWidth: 3,
                    }}
                  >
                    {segs[segs.length - 1].toFixed(1)}m · total{" "}
                    {total.toFixed(1)}m
                  </text>
                </g>
              );
            })()}

          {/* Finished measure line stays drawn (with its labels) until a new
              one starts or the tool changes. */}
          {finishedMeasure &&
            (() => {
              const screenPts = finishedMeasure.points.map((w) =>
                toScreen(view, w.x, w.y),
              );
              const { segs, total } = measureDistances(finishedMeasure.points);
              return (
                <g>
                  {screenPts.slice(0, -1).map((p1, i) => {
                    const p2 = screenPts[i + 1];
                    return (
                      <line
                        key={i}
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke="var(--blue-700)"
                        strokeWidth={2}
                      />
                    );
                  })}
                  {screenPts.map((p, i) => (
                    <circle
                      key={i}
                      cx={p.x}
                      cy={p.y}
                      r={3.5}
                      fill="var(--blue-700)"
                    />
                  ))}
                  {segs.map((m, i) => {
                    const p1 = screenPts[i],
                      p2 = screenPts[i + 1];
                    return (
                      <text
                        key={i}
                        x={(p1.x + p2.x) / 2}
                        y={(p1.y + p2.y) / 2 - 6}
                        textAnchor="middle"
                        fontSize={10}
                        fill="var(--text-primary)"
                        style={{
                          paintOrder: "stroke",
                          stroke: "#fff",
                          strokeWidth: 3,
                        }}
                      >
                        {m.toFixed(1)}m
                      </text>
                    );
                  })}
                  <text
                    x={screenPts[screenPts.length - 1].x}
                    y={screenPts[screenPts.length - 1].y - 12}
                    textAnchor="middle"
                    fontSize={11}
                    fontWeight={600}
                    fill="var(--blue-700)"
                    style={{
                      paintOrder: "stroke",
                      stroke: "#fff",
                      strokeWidth: 3,
                    }}
                  >
                    total {total.toFixed(1)}m
                  </text>
                </g>
              );
            })()}
        </svg>

        {/* Expanded groups' bounding boxes — sit beneath the node layer so
            member nodes visually read as "inside" the tinted box. */}
        {groups
          .filter((g) => !g.collapsed)
          .map((g) => {
            const members = nodes.filter((n) => g.memberIds.includes(n.id));
            if (!members.length) return null;
            const rects = members.map((n) => ({
              s: toScreen(view, n.x, n.y),
              sz: sizeOf(n),
            }));
            const left = Math.min(...rects.map((r) => r.s.x)) - GROUP_PAD;
            const top = Math.min(...rects.map((r) => r.s.y)) - GROUP_PAD;
            const right =
              Math.max(...rects.map((r) => r.s.x + r.sz)) + GROUP_PAD;
            const bottom =
              Math.max(...rects.map((r) => r.s.y + r.sz)) + GROUP_PAD;
            return (
              <div
                key={g.id}
                onMouseDown={(e) => groupBoxDown(e, g)}
                onContextMenu={(e) => onGroupContext(e, g)}
                style={{
                  position: "absolute",
                  left,
                  top,
                  width: right - left,
                  height: bottom - top,
                  cursor: dragNode?.ids?.includes(g.memberIds[0])
                    ? "grabbing"
                    : "grab",
                  ...GROUP_BOX_STYLE,
                  pointerEvents: networkReadOnly ? "none" : "auto",
                }}
              />
            );
          })}

        {/* Nodes */}
        {nodes.map((n) => {
          const memberGroup = groupOfNode[n.id];
          if (memberGroup && memberGroup.collapsed) return null; // rendered as the group's own representative box instead
          const s = toScreen(view, n.x, n.y);
          const sz = sizeOf(n);
          const isHov = hovered === n.id,
            isSel =
              selected.includes(n.id) ||
              Boolean(memberGroup && !memberGroup.collapsed),
            isSnap = snapTo === n.id;
          const isConfluence = (degree?.[n.id] || 0) >= 3;
          const showPorts =
            isHov && !dragNode && !dragVertex && !dragCurve && !panDrag;
          // "Wet": this unit sits on at least one reach currently showing a
          // flow pulse — the travelling ring around its icon is the same
          // "water is moving through here" cue as the line pulse itself.
          const isWet =
            flowLinesOn &&
            edges.some((ed) => {
              if (ed.from !== n.id && ed.to !== n.id) return false;
              const flow = flowByEdge?.[ed.id];
              if (!flow) return false;
              const inRange =
                flow.velocity >= velocityRange.min &&
                flow.velocity <= velocityRange.max;
              return !clipOutOfRange || inRange;
            });
          return (
            <div key={n.id}>
              {(isHov || isSel) && (
                <div
                  style={{
                    position: "absolute",
                    left: s.x + sz / 2,
                    top: s.y - 16,
                    transform: "translateX(-50%)",
                    fontSize: "var(--fs-xxs)",
                    color: "var(--text-secondary)",
                    whiteSpace: "nowrap",
                    pointerEvents: "none",
                  }}
                >
                  {n.label}
                </div>
              )}
              {/* Confluence/diverging-point ring — flags where 3+ reaches meet at this unit */}
              {isConfluence && (
                <div
                  title="Confluence: multiple reaches meet here"
                  style={{
                    position: "absolute",
                    left: s.x - 5,
                    top: s.y - 5,
                    width: sz + 10,
                    height: sz + 10,
                    borderRadius: "50%",
                    border: "1.5px dashed var(--text-tertiary)",
                    pointerEvents: "none",
                  }}
                />
              )}
              {isWet && (
                <svg
                  title="Wet: flow is currently moving through this unit"
                  style={{
                    position: "absolute",
                    left: s.x - 3,
                    top: s.y - 3,
                    width: sz + 6,
                    height: sz + 6,
                    pointerEvents: "none",
                    overflow: "visible",
                  }}
                >
                  <rect
                    x={1}
                    y={1}
                    width={sz + 4}
                    height={sz + 4}
                    rx={n.shape === "diamond" ? 3 : 6}
                    fill="none"
                    stroke="var(--interface-blue-500, #55c7ff)"
                    strokeWidth={2}
                    strokeDasharray="6 9"
                    strokeLinecap="round"
                    style={{ animation: "fm-wet-dash 1.4s linear infinite" }}
                    transform={
                      n.shape === "diamond"
                        ? `rotate(45 ${(sz + 6) / 2} ${(sz + 6) / 2})`
                        : undefined
                    }
                  />
                </svg>
              )}
              <div
                onMouseDown={(e) => nodeDown(e, n.id)}
                onContextMenu={(e) => onNodeContext(e, n.id)}
                onDoubleClick={
                  isWeirUnit(n)
                    ? (e) => {
                        e.stopPropagation();
                        onOpenWeirForm?.({
                          mode: "edit",
                          id: n.id,
                          label: n.label,
                          icon: n.icon,
                          shape: n.shape,
                          unitLabel: n.unitLabel,
                          weirData: n.weirData,
                          worldX: n.x + sizeOf(n) / 2,
                          worldY: n.y + sizeOf(n) / 2,
                          x: n.x,
                          y: n.y,
                        });
                      }
                    : undefined
                }
                title={
                  isWeirUnit(n)
                    ? "Shift/Ctrl-click to multi-select · Alt-click to deselect · double-click to edit"
                    : "Shift/Ctrl-click to multi-select · Alt-click to deselect"
                }
                style={{
                  position: "absolute",
                  left: s.x,
                  top: s.y,
                  cursor: dragNode?.ids?.includes(n.id) ? "grabbing" : "grab",
                  pointerEvents: networkReadOnly ? "none" : "auto",
                }}
              >
                <NodeBox
                  iconKey={n.icon}
                  shape={n.shape}
                  selected={isSel}
                  hovered={isHov}
                  snap={isSnap}
                  size={sz}
                />
              </div>
              {showPorts &&
                ports(n, view).map((p) => (
                  <div
                    key={p.d}
                    onMouseDown={(e) => portDown(e, n.id, p.x, p.y)}
                    style={{
                      position: "absolute",
                      left: p.x - (PR + 3),
                      top: p.y - (PR + 3),
                      width: (PR + 3) * 2,
                      height: (PR + 3) * 2,
                      cursor: "crosshair",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <div
                      style={{
                        width: PR * 2,
                        height: PR * 2,
                        borderRadius: "50%",
                        background: "var(--blue-700)",
                        border: "1.5px solid #fff",
                        pointerEvents: "none",
                      }}
                    />
                  </div>
                ))}
            </div>
          );
        })}

        {/* Flow Lines hover tooltip — the hydraulic data points a modeller
            actually reads a reach by: rate, velocity, stage, depth, and
            Froude number (with its sub/super/critical regime), plus a
            live-trace sparkline, matching fm-v8-1d-unit-tooltip. */}
        {flowLinesOn &&
          hovered &&
          !dragNode &&
          (() => {
            const n = nodes.find((x) => x.id === hovered);
            if (!n) return null;
            const edge = edges.find((e) => e.from === n.id || e.to === n.id);
            const flow = edge ? flowByEdge?.[edge.id] : null;
            const s = toScreen(view, n.x, n.y);
            const sparkPts = "0,8 8,3 16,6 24,1 32,5 40,2 48,7";
            const regimeColor =
              flow?.regime === "Subcritical"
                ? "var(--blue-700)"
                : flow?.regime === "Supercritical"
                  ? "var(--red-700)"
                  : "var(--text-tertiary)";
            const row = (label, value) => (
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <span style={{ fontSize: 10, color: "var(--text-tertiary)" }}>
                  {label}
                </span>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 500,
                    color: "var(--text-primary)",
                  }}
                >
                  {value}
                </span>
              </div>
            );
            return (
              <div
                style={{
                  position: "absolute",
                  left: s.x + sizeOf(n) + 8,
                  top: s.y - 8,
                  zIndex: 40,
                  pointerEvents: "none",
                  background: "var(--surface-1)",
                  border: "1px solid var(--border-primary)",
                  borderRadius: 4,
                  boxShadow:
                    "0 2px 4px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.1)",
                  padding: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  width: 168,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon src={A[n.icon]} size={14} />
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--text-primary)",
                    }}
                  >
                    {n.unitLabel || n.label}
                  </span>
                </div>
                {flow ? (
                  <>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                      }}
                    >
                      {row("Flow (Q)", `${flow.rateLps.toFixed(2)} l/s`)}
                      {row("Velocity", `${flow.velocity.toFixed(2)} m/s`)}
                      {row(
                        "Water level",
                        `${flow.waterLevelM.toFixed(2)} m AOD`,
                      )}
                      {row("Depth", `${flow.depthM.toFixed(2)} m`)}
                      {row("Direction", flow.direction)}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        paddingTop: 4,
                        borderTop: "1px solid var(--border-primary)",
                      }}
                    >
                      <span
                        style={{ fontSize: 10, color: "var(--text-tertiary)" }}
                      >
                        Froude {flow.froude.toFixed(2)}
                      </span>
                      <span
                        style={{
                          fontSize: 9,
                          fontWeight: 600,
                          color: "#fff",
                          background: regimeColor,
                          borderRadius: 2,
                          padding: "1px 5px",
                        }}
                      >
                        {flow.regime}
                      </span>
                    </div>
                  </>
                ) : (
                  <span style={{ fontSize: 10, color: "var(--text-tertiary)" }}>
                    No flow data
                  </span>
                )}
                <div
                  style={{
                    paddingTop: 2,
                    borderTop: "1px solid var(--border-primary)",
                  }}
                >
                  <span style={{ fontSize: 9, color: "var(--text-tertiary)" }}>
                    Live trace of WL
                  </span>
                  <svg
                    width="100%"
                    height="12"
                    viewBox="0 0 48 10"
                    preserveAspectRatio="none"
                    style={{ display: "block", marginTop: 2 }}
                  >
                    <polyline
                      points={sparkPts}
                      fill="none"
                      stroke="var(--blue-700)"
                      strokeWidth="1"
                    />
                  </svg>
                </div>
              </div>
            );
          })()}

        {/* Collapsed groups — a single representative box standing in for
            every hidden member, draggable/selectable as one unit. */}
        {groups
          .filter((g) => g.collapsed)
          .map((g) => {
            const c = groupCentroidWorld(g);
            const s = toScreen(view, c.x, c.y); // screen-space centre of the group
            const sz = OUTER;
            const half = (sz + GROUP_PAD) / 2;
            const rep = nodes.find((n) => g.memberIds.includes(n.id)) || {};
            return (
              <div
                key={g.id}
                onMouseDown={(e) => groupBoxDown(e, g)}
                onContextMenu={(e) => onGroupContext(e, g)}
                style={{
                  position: "absolute",
                  left: s.x - half,
                  top: s.y - half,
                  width: sz + GROUP_PAD,
                  height: sz + GROUP_PAD,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: dragNode?.ids?.includes(g.memberIds[0])
                    ? "grabbing"
                    : "grab",
                  ...GROUP_BOX_STYLE,
                }}
              >
                {rep.icon && <Icon src={A[rep.icon]} size={ICONSZ} />}
              </div>
            );
          })}

        {/* Group expand/collapse counter badges — "−N" collapses an
            expanded group, "+N" expands a collapsed one. */}
        {groups.map((g) => {
          let anchorX, anchorY;
          if (g.collapsed) {
            const c = groupCentroidWorld(g);
            const s = toScreen(view, c.x, c.y);
            const half = (OUTER + GROUP_PAD) / 2;
            anchorX = s.x + half;
            anchorY = s.y - half;
          } else {
            const members = nodes.filter((n) => g.memberIds.includes(n.id));
            if (!members.length) return null;
            const rects = members.map((n) => ({
              s: toScreen(view, n.x, n.y),
              sz: sizeOf(n),
            }));
            anchorX = Math.max(...rects.map((r) => r.s.x + r.sz)) + GROUP_PAD;
            anchorY = Math.min(...rects.map((r) => r.s.y)) - GROUP_PAD;
          }
          return (
            <div
              key={g.id}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                toggleGroupCollapsed(g.id);
              }}
              title={g.collapsed ? "Expand group" : "Collapse group"}
              style={{
                position: "absolute",
                left: anchorX,
                top: anchorY,
                transform: "translate(-50%, -50%)",
                zIndex: 13,
                background: "var(--node-selected-border)",
                color: "#fff",
                fontSize: 10,
                fontWeight: 700,
                lineHeight: "20px",
                borderRadius: 16,
                padding: "4.5px 5px",
                cursor: "pointer",
                userSelect: "none",
                boxShadow: "0 1px 4px rgba(0,0,0,0.2)",
              }}
            >
              {(g.collapsed ? "+" : "−") + g.memberIds.length}
            </div>
          );
        })}

        {/* Annotation layer (Home tab's Add Content tools) — sits above
            nodes/groups, persists across pan/zoom via world-space points
            like the measure tool. Marker = opaque ink; Highlighter = wide,
            translucent, multiply-blended so it reads like a real highlighter
            over whatever's underneath; Arrows get a filled arrowhead. */}
        <svg
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            pointerEvents: "none",
          }}
        >
          <defs>
            {annotations
              .filter((a) => a.type === "arrow")
              .map((a) => (
                <marker
                  key={a.id}
                  id={`arrowhead-${a.id}`}
                  markerWidth="8"
                  markerHeight="8"
                  refX="6"
                  refY="4"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M0,0 L8,4 L0,8 Z" fill={a.color} />
                </marker>
              ))}
            {annotateDraft?.type === "arrow" && (
              <marker
                id="arrowhead-draft"
                markerWidth="8"
                markerHeight="8"
                refX="6"
                refY="4"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path d="M0,0 L8,4 L0,8 Z" fill={annotationStyle.arrowColor} />
              </marker>
            )}
          </defs>
          {annotations.map((a) => {
            if (a.type === "marker" || a.type === "highlighter") {
              const pts = a.points.map((w) => toScreen(view, w.x, w.y));
              const d = pts
                .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`)
                .join(" ");
              return (
                <path
                  key={a.id}
                  d={d}
                  fill="none"
                  stroke={a.color}
                  strokeWidth={a.width}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={a.type === "highlighter" ? 0.35 : 1}
                  style={
                    a.type === "highlighter"
                      ? { mixBlendMode: "multiply" }
                      : undefined
                  }
                />
              );
            }
            if (a.type === "arrow") {
              const p1 = toScreen(view, a.from.x, a.from.y),
                p2 = toScreen(view, a.to.x, a.to.y);
              return (
                <line
                  key={a.id}
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke={a.color}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  markerEnd={`url(#arrowhead-${a.id})`}
                />
              );
            }
            return null;
          })}
          {annotateDraft &&
            annotateDraft.type !== "arrow" &&
            (() => {
              const pts = annotateDraft.points.map((w) =>
                toScreen(view, w.x, w.y),
              );
              const d = pts
                .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`)
                .join(" ");
              const color =
                annotateDraft.type === "marker"
                  ? annotationStyle.markerColor
                  : annotationStyle.highlighterColor;
              const width =
                annotateDraft.type === "marker"
                  ? annotationStyle.markerWidth
                  : annotationStyle.highlighterWidth;
              return (
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={width}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={annotateDraft.type === "highlighter" ? 0.35 : 1}
                  style={
                    annotateDraft.type === "highlighter"
                      ? { mixBlendMode: "multiply" }
                      : undefined
                  }
                />
              );
            })()}
          {annotateDraft?.type === "arrow" &&
            (() => {
              const p1 = toScreen(
                  view,
                  annotateDraft.from.x,
                  annotateDraft.from.y,
                ),
                p2 = toScreen(view, annotateDraft.to.x, annotateDraft.to.y);
              return (
                <line
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke={annotationStyle.arrowColor}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  markerEnd="url(#arrowhead-draft)"
                />
              );
            })()}
        </svg>

        {/* Text box annotations — plain HTML so they're editable in place
            (double-click to re-edit, small × to delete). */}
        {annotations
          .filter((a) => a.type === "text")
          .map((a) => {
            const s = toScreen(view, a.x, a.y);
            return (
              <div
                key={a.id}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setTextEditing({ id: a.id, x: a.x, y: a.y, value: a.value });
                  deleteAnnotation(a.id);
                }}
                onMouseDown={(e) => e.stopPropagation()}
                title="Double-click to edit"
                style={{
                  position: "absolute",
                  left: s.x,
                  top: s.y,
                  maxWidth: 220,
                  background: "rgba(255,255,255,0.92)",
                  border: "1.5px solid var(--blue-700)",
                  borderRadius: 3,
                  padding: "4px 6px",
                  fontSize: "var(--fs-xs)",
                  color: "var(--text-primary)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  cursor: "text",
                  boxShadow: "0 1px 4px rgba(0,0,0,0.1)",
                }}
              >
                {a.value}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteAnnotation(a.id);
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  title="Delete"
                  style={{
                    position: "absolute",
                    top: -8,
                    right: -8,
                    width: 16,
                    height: 16,
                    borderRadius: "50%",
                    border: "1px solid var(--border-primary)",
                    background: "#fff",
                    color: "var(--text-tertiary)",
                    fontSize: 10,
                    lineHeight: "14px",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}

        {/* In-progress text box being typed — commits (if non-empty) on
            blur or Escape, matching commitTextEditing. */}
        {textEditing &&
          (() => {
            const s = toScreen(view, textEditing.x, textEditing.y);
            return (
              <textarea
                autoFocus
                value={textEditing.value}
                onChange={(e) =>
                  setTextEditing((te) => te && { ...te, value: e.target.value })
                }
                onBlur={commitTextEditing}
                onMouseDown={(e) => e.stopPropagation()}
                placeholder="Type a note…"
                style={{
                  position: "absolute",
                  left: s.x,
                  top: s.y,
                  minWidth: 140,
                  maxWidth: 260,
                  minHeight: 28,
                  background: "#fff",
                  border: "1.5px solid var(--blue-700)",
                  borderRadius: 3,
                  padding: "4px 6px",
                  fontSize: "var(--fs-xs)",
                  fontFamily: "inherit",
                  color: "var(--text-primary)",
                  resize: "both",
                  zIndex: 20,
                  boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
                }}
              />
            );
          })()}

        {/* Right-click menu for the current selection (multi-select → Create
            Group; existing group → Collapse/Expand + Ungroup) */}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={contextMenu.items}
            onClose={() => setContextMenu(null)}
          />
        )}

        {/* Quick-add picker: opened on vertex double-click or a connector dropped on empty canvas */}
        {picker && (
          <NodePicker
            x={picker.x}
            y={picker.y}
            onPick={handlePick}
            onClose={() => setPicker(null)}
          />
        )}

        {/* Reach picker: opened by clicking a reach line, to reassign the whole clicked stretch */}
        {reachPicker && (
          <ReachPicker
            x={reachPicker.x}
            y={reachPicker.y}
            options={reachRegistry}
            currentKey={reachKeyOfEdge?.[reachPicker.edgeId]}
            onPick={(key) => {
              const currentKey = reachKeyOfEdge?.[reachPicker.edgeId];
              const groupEdgeIds = (currentKey &&
                edgesByReach?.[currentKey]) || [reachPicker.edgeId];
              pushNet(snapNet(nodes, edges));
              onReassignReach(groupEdgeIds, key);
              setReachPicker(null);
            }}
            onClose={() => setReachPicker(null)}
          />
        )}

        {/* Delete confirmation (replaces the old inline delete button) */}
        {confirmNode &&
          (() => {
            const s = toScreen(view, confirmNode.x, confirmNode.y);
            const sz = sizeOf(confirmNode);
            return (
              <div
                onMouseDown={(e) => e.stopPropagation()}
                style={{
                  position: "absolute",
                  left: Math.min(
                    s.x + sz + 8,
                    (wrapRef.current?.clientWidth || 800) - 220,
                  ),
                  top: Math.max(8, s.y - 8),
                  zIndex: 45,
                  background: "var(--surface-1)",
                  border: "1px solid var(--border-primary)",
                  borderRadius: 4,
                  boxShadow: "0 4px 16px rgba(0,0,0,0.16)",
                  padding: 10,
                  width: 208,
                }}
              >
                <div style={{ fontSize: "var(--fs-xs)", marginBottom: 8 }}>
                  {confirmIds.length > 1
                    ? `Delete ${confirmIds.length} selected units? This removes them and their connected reaches.`
                    : `Delete ${confirmNode.label}? This removes the unit and its connected reaches.`}
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: 6,
                  }}
                >
                  <button onClick={() => setConfirmIds(null)} style={btnStyle}>
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      delNodes(confirmIds);
                      setConfirmIds(null);
                    }}
                    style={{
                      ...btnStyle,
                      background: "var(--red-700)",
                      color: "#fff",
                      border: "1px solid var(--red-700)",
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })()}

        {/* Flow Lines velocity widget — bottom-right, matches
            fm-v8-flow-path-legend. Min/max are directly editable here (not
            just from the panel); clicking "Velocity" or the pulse preview
            jumps to the Flow Lines panel; × dismisses it without turning
            Flow Lines off. */}
        {flowLinesOn && flowWidgetOpen && (
          <div
            style={{
              position: "absolute",
              right: 12,
              bottom: 36,
              zIndex: 13,
              width: 260,
              background: "var(--surface-1)",
              border: "1px solid var(--border-primary)",
              borderRadius: 4,
              padding: "8px 10px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                onClick={onOpenFlowLinesPanel}
                title="Open Flow Lines panel"
                style={{
                  fontSize: "var(--fs-s)",
                  color: "var(--text-primary)",
                  flexShrink: 0,
                  cursor: "pointer",
                }}
              >
                Velocity
              </span>
              <span
                onClick={() =>
                  setVelocityRange((r) => ({ ...r, min: editValue(r.min) }))
                }
                title="Click to edit"
                style={{
                  fontSize: "var(--fs-s)",
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                {velocityRange.min.toFixed(2)} <Icon src={A.edit} size={12} />
              </span>
              <div style={{ flex: "1 0 0" }} />
              <span
                onClick={() =>
                  setVelocityRange((r) => ({ ...r, max: editValue(r.max) }))
                }
                title="Click to edit"
                style={{
                  fontSize: "var(--fs-s)",
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                {velocityRange.max.toFixed(2)} <Icon src={A.edit} size={12} />
              </span>
              <button
                onClick={() => setFlowWidgetOpen(false)}
                title="Dismiss"
                style={{
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                  padding: 0,
                  flexShrink: 0,
                  fontSize: 16,
                  lineHeight: 1,
                  color: "var(--text-tertiary)",
                  width: 16,
                  height: 16,
                }}
              >
                ×
              </button>
            </div>
            <div
              onClick={onOpenFlowLinesPanel}
              title="Open Flow Lines panel"
              style={{ display: "flex", gap: 16, cursor: "pointer" }}
            >
              <PulsePreview />
              <PulsePreview fast />
            </div>
          </div>
        )}

        {/* Edit toolbar — top-centre pill, shown only while Live Edit is
            active (Figma "FM-v8-GIS-toolbar", node 2045:151429). */}
        {liveEdit && (
          <EditToolbar
            dirty={editDirty} setDirty={setEditDirty}
            subTool={polySubTool} setSubTool={setPolySubTool}
            snapOn={snapOn} setSnapOn={setSnapOn}
            onUndo={undoPoly} onRedo={redoPoly}
            canUndo={polyPast.length > 0} canRedo={polyFuture.length > 0}
            onRevert={() => setRevertModalOpen(true)}
          />
        )}
        {saveModalOpen && (
          <SaveModal onSave={handleEditSave} onDiscard={handleEditDiscard} onCancel={handleEditCancel} />
        )}
        {revertModalOpen && (
          <ConfirmModal
            title="Revert to start?"
            message="This discards every change made since you started editing — added, moved, and deleted shapes alike. This can't be undone."
            confirmLabel="Revert to start"
            onConfirm={handleRevertConfirm}
            onCancel={() => setRevertModalOpen(false)}
          />
        )}

        {/* Scale bar + coordinate/guide status bar, pinned over the bottom
            of the map rather than reserving its own layout space. */}
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 12,
          }}
        >
          <MapFooter
            cursorWorld={cursorWorld}
            scale={view.scale}
            guideItems={guideItems}
            attribution={BASEMAP_SOURCES[basemap]?.attribution}
          />
        </div>

      </div>

      {/* Live-edit red ring — deliberately a SIBLING of the wrap above, not
          a child of it: the wrap has `overflow: hidden` (needed to clip the
          panned/zoomed map content), so a ring nested inside it would have
          its outer half clipped away the moment its inset needed to match
          the wrap's border-width (was invisible entirely at the wrap's
          current 2px border). Living in this outer div instead — which has
          no border/padding of its own and no overflow clipping — lets
          `inset: 0` sit it exactly flush with the wrap's real outer edge,
          since the wrap is this div's only flex child and fills it
          completely. Zero layout impact: purely an absolutely-positioned
          overlay, nothing here affects flow. */}
      {liveEdit && (
        <div
          style={{
            position: "absolute", inset: 0, border: "2px solid var(--red-700)",
            borderRadius: 4, pointerEvents: "none", zIndex: 13,
          }}
        />
      )}

      {transectPopup && (
        <TransectPopup
          lengthM={transectPopup.lengthM}
          onClose={() => setTransectPopup(null)}
        />
      )}
    </div>
  );
}
