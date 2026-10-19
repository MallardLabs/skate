import { MARK } from "../components/brand";
import type { ShareData } from "../components/ShareSheet";
import { tokenIconBadged, tokenIconUrl } from "../components/ui";
import { fmtPrice } from "./format";
import { isFlatPnl } from "./pnl";

/**
 * The 1200×630 P&L card, drawn on a canvas. Layout from docs/skate.pen ("Share card", a 960×504 frame scaled ×1.25).
 * Nothing here runs until a share sheet opens.
 */
export const CARD_W = 1200;
export const CARD_H = 630;

export interface CardContent {
  /** Row above the headline: token icon and a label like "3× NVDA long". */
  title?: { symbol?: string; text: string };
  headline: { lines: string[]; tone: "up" | "down" | "ink"; size?: number };
  stats: { label: string; value: string }[];
  footer: string;
}

const DISPLAY = '"Unbounded Variable", "Geist Variable", ui-sans-serif, sans-serif';
const SANS = '"Geist Variable", ui-sans-serif, system-ui, sans-serif';
const INK = "#ffffff";
const INK_3 = "#7c7c85";
const TONES = {
  up: { fill: "#5be49b", glow: "rgb(91 228 155 / 0.35)" },
  down: { fill: "#ff6b6b", glow: "rgb(255 107 107 / 0.35)" },
  ink: { fill: INK, glow: "rgb(255 255 255 / 0.28)" },
} as const;



/** Same seeded starfield as the app background (brand.tsx), on its 1440×900 field. */
function stars() {
  let s = 7;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
  const out: { x: number; y: number; r: number; o: number; big: boolean }[] = [];
  for (let i = 0; i < 170; i++) {
    const big = rnd() < 0.06;
    const r = big ? 1.3 : rnd() < 0.5 ? 0.5 : 0.8;
    const o = big ? 0.9 : 0.15 + rnd() * 0.55;
    out.push({ x: Math.round(rnd() * 1440), y: Math.round(rnd() * 900), r, o, big });
  }
  return out;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function fontsReady() {
  try {
    await Promise.all([
      document.fonts.load(`500 160px ${DISPLAY}`, "+−0123456789.,%×skate9"),
      document.fonts.load(`600 40px ${SANS}`, "3× NVDA long"),
      document.fonts.load(`500 18px ${SANS}`, "Leverage P&L $"),
    ]);
    await document.fonts.ready;
  } catch {
    /* Draw with fallbacks rather than not at all. */
  }
}

function setSpacing(ctx: CanvasRenderingContext2D, px: number) {
  if ("letterSpacing" in ctx) ctx.letterSpacing = `${px}px`;
}

function drawSpace(ctx: CanvasRenderingContext2D) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  // The app's 1440×900 field sits at (-240, -330) behind the 960×504 design frame; ×1.25 for the export.
  const k = 1.25;
  for (const st of stars()) {
    const x = (st.x - 240) * k;
    const y = (st.y - 330) * k;
    if (x < -4 || y < -4 || x > CARD_W + 4 || y > CARD_H + 4) continue;
    ctx.save();
    ctx.globalAlpha = st.o;
    if (st.big) {
      ctx.shadowColor = "rgb(255 255 255 / 0.67)";
      ctx.shadowBlur = 10;
    }
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(x, y, st.r * k, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Planet horizon: an atmosphere ring, then the black planet with a lit rim and a faint inner glow.
  const cx = 600;
  const cy = 2050;
  const atmosphere = ctx.createRadialGradient(cx, cy, 0, cx, cy, 1600);
  atmosphere.addColorStop(0, "rgb(255 255 255 / 0)");
  atmosphere.addColorStop(0.86, "rgb(255 255 255 / 0)");
  atmosphere.addColorStop(0.94, "rgb(255 255 255 / 0.14)");
  atmosphere.addColorStop(1, "rgb(255 255 255 / 0)");
  ctx.fillStyle = atmosphere;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  const r = 1500;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = "#000";
  ctx.fill();
  ctx.clip();
  const inner = ctx.createRadialGradient(cx, cy + 12, r - 90, cx, cy + 12, r + 12);
  inner.addColorStop(0, "rgb(255 255 255 / 0)");
  inner.addColorStop(1, "rgb(255 255 255 / 0.12)");
  ctx.fillStyle = inner;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  ctx.restore();

  const rim = ctx.createLinearGradient(cx - r, 0, cx + r, 0);
  rim.addColorStop(0, "rgb(255 255 255 / 0)");
  rim.addColorStop(0.5, "rgb(255 255 255 / 0.7)");
  rim.addColorStop(1, "rgb(255 255 255 / 0)");
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1.9;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
}

function drawLogo(ctx: CanvasRenderingContext2D) {
  const h = 27.5;
  const s = h / 50.2;
  ctx.save();
  ctx.translate(70, 65 + 4.2 * s);
  ctx.scale(s, s);
  ctx.fillStyle = INK;
  ctx.beginPath();
  ctx.arc(MARK.planet.cx, MARK.planet.cy, MARK.planet.r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fill(new Path2D(MARK.blade));
  ctx.restore();

  ctx.fillStyle = INK;
  ctx.font = `500 26.25px ${DISPLAY}`;
  setSpacing(ctx, -0.65);
  ctx.textBaseline = "middle";
  ctx.fillText("skate9", 126, 79);
}

function drawToken(ctx: CanvasRenderingContext2D, img: HTMLImageElement | null, symbol: string, x: number, y: number, d: number) {
  if (img && tokenIconBadged(symbol)) {
    // Whole, like AssetMark: a round crop would cut the badge off.
    const k = Math.min(d / img.naturalWidth, d / img.naturalHeight);
    ctx.drawImage(img, x + (d - img.naturalWidth * k) / 2, y + (d - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k);
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = img ? "#fff" : "#232327";
  ctx.fillRect(x, y, d, d);
  if (img) {
    // object-fit: cover
    const k = Math.max(d / img.naturalWidth, d / img.naturalHeight);
    const w = img.naturalWidth * k;
    const h = img.naturalHeight * k;
    ctx.drawImage(img, x + (d - w) / 2, y + (d - h) / 2, w, h);
  } else {
    ctx.fillStyle = INK;
    ctx.font = `700 ${Math.round(d * 0.4)}px ${SANS}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(symbol.replace(/^(cb|w|W)/, "").slice(0, 1).toUpperCase(), x + d / 2, y + d / 2 + 1);
  }
  ctx.restore();
}

/** Draws any card content. Fonts and the token icon are loaded first, so the result is complete. */
export async function renderCard(c: CardContent): Promise<HTMLCanvasElement> {
  const iconUrl = c.title?.symbol ? tokenIconUrl(c.title.symbol) : null;
  const [img] = await Promise.all([iconUrl ? loadImage(iconUrl) : Promise.resolve(null), fontsReady()]);

  const canvas = document.createElement("canvas");
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is unavailable");

  drawSpace(ctx);
  drawLogo(ctx);

  // Title row: icon + "3× NVDA long".
  let headTop = 200;
  if (c.title) {
    let x = 70;
    if (c.title.symbol) {
      drawToken(ctx, img, c.title.symbol, 70, 170, 55);
      x = 140;
    }
    ctx.fillStyle = INK;
    ctx.font = `600 40px ${SANS}`;
    setSpacing(ctx, -1.25);
    ctx.textBaseline = "middle";
    ctx.fillText(c.title.text, x, 199);
    headTop = 245;
  }

  // Headline: shrinks to fit the width.
  const tone = TONES[c.headline.tone];
  const maxW = CARD_W - 62 - 70;
  let size = c.headline.size ?? 160;
  const font = (px: number) => `500 ${px}px ${DISPLAY}`;
  for (;;) {
    ctx.font = font(size);
    setSpacing(ctx, -size * 0.047);
    const widest = Math.max(...c.headline.lines.map((l) => ctx.measureText(l).width));
    if (widest <= maxW || size <= 40) break;
    size = Math.floor(size * (maxW / widest));
  }
  ctx.fillStyle = tone.fill;
  ctx.textBaseline = "middle";
  ctx.save();
  ctx.shadowColor = tone.glow;
  ctx.shadowBlur = 75;
  const lh = size * 1.06;
  c.headline.lines.forEach((line, i) => ctx.fillText(line, 62, headTop + size / 2 + i * lh));
  ctx.restore();

  // Stats: label over value, in columns.
  let x = 70;
  setSpacing(ctx, 0);
  for (const st of c.stats) {
    ctx.font = `500 17.5px ${SANS}`;
    const lw = ctx.measureText(st.label).width;
    ctx.fillStyle = INK_3;
    ctx.fillText(st.label, x, 471);
    ctx.font = `600 25px ${SANS}`;
    const vw = ctx.measureText(st.value).width;
    ctx.fillStyle = INK;
    ctx.fillText(st.value, x, 504);
    x += Math.max(lw, vw) + 35;
  }

  ctx.font = `500 18.75px ${SANS}`;
  ctx.fillStyle = INK_3;
  ctx.fillText(c.footer, 70, 577);
  return canvas;
}

export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode the card"))), "image/png"),
  );
}

/* ---------- P&L card ---------- */

/** 3 → "3×", 2.46 → "2.5×". */
export const fmtLeverageShort = (l: number) =>
  !Number.isFinite(l) ? "∞×" : Math.abs(l - Math.round(l)) < 0.05 ? `${Math.round(l)}×` : `${l.toFixed(1)}×`;

const sign = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "");
/** "+15.9%" / "−9.5%"; a change that rounds to 0.0% has no sign. */
export const fmtPnlPct = (p: number) => {
  const digits = Math.abs(p * 100).toFixed(1);
  return `${digits === "0.0" ? "" : sign(p)}${digits}%`;
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtSignedUsd = (n: number) => `${sign(n)}${usd.format(Math.abs(n))}`;
const dateFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

const hasPnl = (d: ShareData): d is ShareData & { pnlPct: number } => d.pnlPct !== null && Number.isFinite(d.pnlPct);

/** The P&L as shown: flat P&L (lib/pnl's isFlatPnl) is "0.0%" and "$0.00", in ink rather than red or green. */
const shownPnl = (d: ShareData & { pnlPct: number }) => {
  const flat = isFlatPnl(d.pnlUsd ?? 0, d.pnlPct);
  return { pct: flat ? 0 : d.pnlPct, usd: flat ? 0 : d.pnlUsd, tone: flat ? "ink" : d.pnlPct < 0 ? "down" : "up" } as const;
};

export function shareContent(d: ShareData, opts: { showUsd: boolean }): CardContent {
  const lev = fmtLeverageShort(d.leverage);
  const stats: CardContent["stats"] = [];
  const pnl = hasPnl(d) ? shownPnl(d) : null;
  if (pnl && opts.showUsd && pnl.usd !== null && Number.isFinite(pnl.usd)) stats.push({ label: "P&L", value: fmtSignedUsd(pnl.usd) });
  if (Number.isFinite(d.price) && d.price > 0) stats.push({ label: "Price", value: fmtPrice(d.price) });
  if (d.openedAt) stats.push({ label: "Opened", value: dateFmt.format(d.openedAt) });
  return pnl
    ? {
        title: { symbol: d.symbol, text: `${lev} ${d.symbol} long` },
        headline: { lines: [fmtPnlPct(pnl.pct)], tone: pnl.tone },
        stats,
        footer: "Leverage for less than perp funding",
      }
    : {
        // P&L unknown: just the position.
        title: { symbol: d.symbol, text: `${d.symbol} long` },
        headline: { lines: [lev], tone: "ink" },
        stats,
        footer: "Leverage for less than perp funding",
      };
}

export async function renderShareCard(d: ShareData, opts: { showUsd: boolean }): Promise<Blob> {
  return canvasToBlob(await renderCard(shareContent(d, opts)));
}

export const shareText = (d: ShareData) =>
  hasPnl(d)
    ? `${fmtLeverageShort(d.leverage)} ${d.symbol} long, ${fmtPnlPct(shownPnl(d).pct)} on skate9`
    : `${fmtLeverageShort(d.leverage)} ${d.symbol} long on skate9`;

export const shareFileName = (d: ShareData) => `skate9-${d.symbol}-${fmtLeverageShort(d.leverage).replace("×", "x")}.png`;
