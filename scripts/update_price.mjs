#!/usr/bin/env node
/**
 * PI Network (PI/USDT) Automated Market Data & Quantitative Hypothesis Engine
 * Zero external dependencies — requires Node.js v20+ (native fetch).
 *
 * Primary source: OKX Public API v5 (no API key required)
 * Fallback 1:     CoinGecko Public API v3
 * Fallback 2:     Preserve existing ./data/pi_market_data.json or seed $0.0480 baseline
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT_DIR, 'data', 'pi_market_data.json');

const OKX_TICKER_URL = 'https://www.okx.com/api/v5/market/ticker?instId=PI-USDT';
const OKX_CANDLES_URL = 'https://www.okx.com/api/v5/market/candles?instId=PI-USDT&bar=1D&limit=100';
const CG_PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=pi-network&vs_currencies=usd&include_24hr_change=true';
const CG_CHART_URL = 'https://api.coingecko.com/api/v3/coins/pi-network/market_chart?vs_currency=usd&days=90&interval=daily';

const BASELINE_PRICE = 0.0480;
const FETCH_TIMEOUT_MS = 12_000;

function roundPrice(value) {
  if (!Number.isFinite(value) || value <= 0) return 0.0001;
  return Number(value.toFixed(4));
}

function roundPct(value) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(2));
}

function toIsoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(isoDate, months) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

async function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'PIndicator-QuantBot/1.0',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Primary Data Source: OKX Spot Ticker & Daily Candles
 */
async function fetchFromOkx() {
  const [tickerRes, candlesRes] = await Promise.all([
    fetchJson(OKX_TICKER_URL),
    fetchJson(OKX_CANDLES_URL),
  ]);

  if (tickerRes?.code !== '0' || !Array.isArray(tickerRes?.data) || tickerRes.data.length === 0) {
    throw new Error(`OKX ticker invalid response: ${tickerRes?.msg || 'empty'}`);
  }
  if (candlesRes?.code !== '0' || !Array.isArray(candlesRes?.data) || candlesRes.data.length === 0) {
    throw new Error(`OKX candles invalid response: ${candlesRes?.msg || 'empty'}`);
  }

  const t = tickerRes.data[0];
  const latestPrice = Number(t.last);
  const open24h = Number(t.open24h);
  const high24h = Number(t.high24h);
  const low24h = Number(t.low24h);
  const volume24h = Number(t.volCcy24h || t.vol24h || 0);

  if (!Number.isFinite(latestPrice) || latestPrice <= 0) {
    throw new Error('OKX returned invalid latestPrice');
  }

  const change24hPct = open24h > 0 ? ((latestPrice - open24h) / open24h) * 100 : 0;

  // OKX returns newest-first: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
  const rawCandles = candlesRes.data
    .map((row) => ({
      ts: Number(row[0]),
      date: toIsoDate(Number(row[0])),
      open: roundPrice(Number(row[1])),
      high: roundPrice(Number(row[2])),
      low: roundPrice(Number(row[3])),
      close: roundPrice(Number(row[4])),
      volume: Number(Number(row[5] || 0).toFixed(2)),
    }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.ts - b.ts);

  // Deduplicate by date keeping latest entry
  const byDate = new Map();
  for (const c of rawCandles) {
    byDate.set(c.date, c);
  }
  const candles = Array.from(byDate.values()).map(({ ts, ...rest }) => rest);

  // Sync final candle with live ticker price
  const todayUtc = toIsoDate(Date.now());
  const lastCandle = candles[candles.length - 1];
  if (lastCandle && lastCandle.date === todayUtc) {
    lastCandle.close = roundPrice(latestPrice);
    lastCandle.high = roundPrice(Math.max(lastCandle.high, latestPrice));
    lastCandle.low = roundPrice(Math.min(lastCandle.low, latestPrice));
  } else {
    candles.push({
      date: todayUtc,
      open: lastCandle ? lastCandle.close : roundPrice(latestPrice),
      high: roundPrice(Math.max(latestPrice, high24h || latestPrice)),
      low: roundPrice(Math.min(latestPrice, low24h || latestPrice)),
      close: roundPrice(latestPrice),
      volume: Number(volume24h.toFixed(2)),
    });
  }

  return {
    dataSource: 'okx',
    latestPrice: roundPrice(latestPrice),
    change24hPct: roundPct(change24hPct),
    high24h: roundPrice(high24h || latestPrice),
    low24h: roundPrice(low24h || latestPrice),
    volume24h: Number(volume24h.toFixed(2)),
    candles,
  };
}

/**
 * Fallback 1: CoinGecko Public API
 */
async function fetchFromCoinGecko() {
  const [priceRes, chartRes] = await Promise.all([
    fetchJson(CG_PRICE_URL),
    fetchJson(CG_CHART_URL),
  ]);

  const pi = priceRes?.['pi-network'];
  const latestPrice = Number(pi?.usd);
  if (!Number.isFinite(latestPrice) || latestPrice <= 0) {
    throw new Error('CoinGecko returned invalid pi-network price');
  }

  const change24hPct = Number(pi?.usd_24h_change ?? 0);
  const prices = Array.isArray(chartRes?.prices) ? chartRes.prices : [];
  if (prices.length < 5) {
    throw new Error('CoinGecko returned insufficient historical prices');
  }

  const byDate = new Map();
  for (const [ts, price] of prices) {
    const p = Number(price);
    if (!Number.isFinite(p) || p <= 0) continue;
    const date = toIsoDate(ts);
    byDate.set(date, p);
  }

  const entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const candles = entries.map(([date, close], idx) => {
    const prevClose = idx > 0 ? entries[idx - 1][1] : close;
    const high = Math.max(prevClose, close) * 1.018;
    const low = Math.min(prevClose, close) * 0.982;
    return {
      date,
      open: roundPrice(prevClose),
      high: roundPrice(high),
      low: roundPrice(low),
      close: roundPrice(close),
      volume: 0,
    };
  });

  const todayUtc = toIsoDate(Date.now());
  const last = candles[candles.length - 1];
  if (last && last.date === todayUtc) {
    last.close = roundPrice(latestPrice);
    last.high = roundPrice(Math.max(last.high, latestPrice));
    last.low = roundPrice(Math.min(last.low, latestPrice));
  } else {
    candles.push({
      date: todayUtc,
      open: last ? last.close : roundPrice(latestPrice),
      high: roundPrice(latestPrice * 1.015),
      low: roundPrice(latestPrice * 0.985),
      close: roundPrice(latestPrice),
      volume: 0,
    });
  }

  return {
    dataSource: 'coingecko',
    latestPrice: roundPrice(latestPrice),
    change24hPct: roundPct(change24hPct),
    high24h: roundPrice(latestPrice * 1.02),
    low24h: roundPrice(latestPrice * 0.98),
    volume24h: 0,
    candles,
  };
}

/**
 * Fallback 2: Deterministic Baseline Dataset ($0.0480)
 * Used only on first run if both OKX and CoinGecko are unreachable.
 */
function buildBaselineMarketData() {
  const totalDays = 90;
  const todayUtc = toIsoDate(Date.now());
  const startDate = addDays(todayUtc, -(totalDays - 1));

  // Deterministic structural path descending from ~$0.0991 swing high through $0.0667 & $0.0584
  // into consolidation around $0.0460–$0.0480 support zone
  const anchors = [
    { day: 0, price: 0.0880 },
    { day: 10, price: 0.0991 },
    { day: 24, price: 0.0725 },
    { day: 36, price: 0.0667 },
    { day: 50, price: 0.0540 },
    { day: 62, price: 0.0584 },
    { day: 74, price: 0.0495 },
    { day: 82, price: 0.0460 },
    { day: 86, price: 0.0473 },
    { day: 89, price: BASELINE_PRICE },
  ];

  function interpolateAnchor(day) {
    for (let i = 0; i < anchors.length - 1; i++) {
      const a = anchors[i];
      const b = anchors[i + 1];
      if (day >= a.day && day <= b.day) {
        const t = (day - a.day) / (b.day - a.day);
        // Smooth cosine interpolation + small deterministic micro-oscillation
        const smooth = (1 - Math.cos(t * Math.PI)) / 2;
        const base = a.price + (b.price - a.price) * smooth;
        const ripple = Math.sin(day * 1.35) * 0.0009 * (1 - t * 0.4);
        return Math.max(0.0445, base + ripple);
      }
    }
    return BASELINE_PRICE;
  }

  const candles = [];
  for (let i = 0; i < totalDays; i++) {
    const date = addDays(startDate, i);
    const close = i === totalDays - 1 ? BASELINE_PRICE : roundPrice(interpolateAnchor(i));
    const prevClose = i === 0 ? close * 0.99 : candles[i - 1].close;
    const spread = 0.018 + (Math.abs(Math.sin(i * 0.9)) * 0.015);
    const high = roundPrice(Math.max(prevClose, close) * (1 + spread * 0.55));
    const low = roundPrice(Math.min(prevClose, close) * (1 - spread * 0.45));
    candles.push({
      date,
      open: roundPrice(prevClose),
      high,
      low,
      close,
      volume: Number((18_500_000 + Math.sin(i * 0.7) * 4_200_000).toFixed(2)),
    });
  }

  const prevClose = candles[candles.length - 2].close;
  const change24hPct = ((BASELINE_PRICE - prevClose) / prevClose) * 100;

  return {
    dataSource: 'baseline-fallback',
    latestPrice: BASELINE_PRICE,
    change24hPct: roundPct(change24hPct),
    high24h: roundPrice(Math.max(BASELINE_PRICE * 1.022, candles[candles.length - 1].high)),
    low24h: roundPrice(Math.min(BASELINE_PRICE * 0.978, candles[candles.length - 1].low)),
    volume24h: candles[candles.length - 1].volume,
    candles,
  };
}

/**
 * Technical Indicator: 14-Period Wilder RSI
 */
function computeRSI(closes, period = 14) {
  if (closes.length < 2) return 50;
  const effectivePeriod = Math.min(period, closes.length - 1);

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= effectivePeriod; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / effectivePeriod;
  let avgLoss = lossSum / effectivePeriod;

  for (let i = effectivePeriod + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (effectivePeriod - 1) + gain) / effectivePeriod;
    avgLoss = (avgLoss * (effectivePeriod - 1) + loss) / effectivePeriod;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return roundPct(100 - 100 / (1 + rs));
}

/**
 * Technical Indicator: Exponential Moving Average (EMA)
 * Gracefully handles series shorter than `period`.
 */
function computeEMA(closes, period) {
  if (!closes.length) return 0;
  if (closes.length === 1) return roundPrice(closes[0]);

  const seedCount = Math.min(period, closes.length);
  let ema = closes.slice(0, seedCount).reduce((sum, v) => sum + v, 0) / seedCount;
  const k = 2 / (period + 1);

  for (let i = seedCount; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return roundPrice(ema);
}

/**
 * Realized Daily Volatility (standard deviation of daily log returns)
 */
function computeDailyVolatility(closes) {
  if (closes.length < 5) return 0.045;
  const lookback = closes.slice(-Math.min(30, closes.length));
  const returns = [];
  for (let i = 1; i < lookback.length; i++) {
    if (lookback[i] > 0 && lookback[i - 1] > 0) {
      returns.push(Math.log(lookback[i] / lookback[i - 1]));
    }
  }
  if (returns.length < 2) return 0.045;
  const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
  const std = Math.sqrt(variance);
  // Clamp to sensible crypto daily vol range (2.0% to 10.5%)
  return Math.min(0.105, Math.max(0.02, std));
}

/**
 * Dynamic Support & Resistance Detection
 * Uses recent swing lows/highs and seeds canonical PI levels when operating near baseline.
 */
function computeSupportResistance(candles, latestPrice, isBaseline) {
  if (isBaseline && Math.abs(latestPrice - BASELINE_PRICE) / BASELINE_PRICE < 0.08) {
    return {
      supportLevels: [
        { label: 'S1 (Immediate)', price: 0.0473 },
        { label: 'S2 (Major Base)', price: 0.0460 },
      ],
      resistanceLevels: [
        { label: 'R1 (Near-Term)', price: 0.0584 },
        { label: 'R2 (Mid-Range)', price: 0.0667 },
        { label: 'R3 (Macro Swing)', price: 0.0991 },
      ],
    };
  }

  const swingLows = [];
  const swingHighs = [];
  const window = 3;

  for (let i = window; i < candles.length - window; i++) {
    const low = candles[i].low;
    const high = candles[i].high;
    let isLow = true;
    let isHigh = true;
    for (let j = i - window; j <= i + window; j++) {
      if (j === i) continue;
      if (candles[j].low < low) isLow = false;
      if (candles[j].high > high) isHigh = false;
    }
    if (isLow) swingLows.push(low);
    if (isHigh) swingHighs.push(high);
  }

  // Also include recent 30D absolute low/high
  const recent = candles.slice(-30);
  const minLow = Math.min(...recent.map((c) => c.low));
  const maxHigh = Math.max(...recent.map((c) => c.high));
  swingLows.push(minLow);
  swingHighs.push(maxHigh);

  const clusterLevels = (values, minGapPct = 0.025) => {
    const sorted = [...values].sort((a, b) => a - b);
    const out = [];
    for (const v of sorted) {
      if (!out.length || Math.abs(v - out[out.length - 1]) / out[out.length - 1] >= minGapPct) {
        out.push(v);
      }
    }
    return out;
  };

  // Supports below latestPrice (nearest first)
  const below = clusterLevels(swingLows.filter((v) => v < latestPrice * 0.992), 0.02).reverse();
  const s1 = below[0] ?? latestPrice * 0.965;
  const s2 = below[1] ?? Math.min(s1 * 0.94, latestPrice * 0.91);

  // Resistances above latestPrice (nearest first)
  const above = clusterLevels(swingHighs.filter((v) => v > latestPrice * 1.015), 0.035);
  const r1 = above[0] ?? latestPrice * 1.14;
  const r2 = above[1] ?? Math.max(r1 * 1.15, latestPrice * 1.32);
  const r3 = above[2] ?? Math.max(r2 * 1.30, latestPrice * 1.75);

  return {
    supportLevels: [
      { label: 'S1 (Immediate)', price: roundPrice(s1) },
      { label: 'S2 (Major Base)', price: roundPrice(s2) },
    ],
    resistanceLevels: [
      { label: 'R1 (Near-Term)', price: roundPrice(r1) },
      { label: 'R2 (Mid-Range)', price: roundPrice(r2) },
      { label: 'R3 (Macro Swing)', price: roundPrice(r3) },
    ],
  };
}

/**
 * Downsample daily candles to weekly or monthly history points for clean charting
 */
function buildHistoricalSeries(candles, mode) {
  if (mode === 'days') {
    return candles.slice(-21).map((c) => ({ date: c.date, price: c.close }));
  }

  if (mode === 'weeks') {
    const slice = candles.slice(-84); // ~12 weeks
    const points = [];
    for (let i = 0; i < slice.length; i += 7) {
      const chunk = slice.slice(i, i + 7);
      const last = chunk[chunk.length - 1];
      points.push({ date: last.date, price: last.close });
    }
    const finalCandle = candles[candles.length - 1];
    if (!points.length || points[points.length - 1].date !== finalCandle.date) {
      points.push({ date: finalCandle.date, price: finalCandle.close });
    }
    return points;
  }

  // months: group by YYYY-MM keeping month-end close, plus final latest date
  const byMonth = new Map();
  for (const c of candles) {
    byMonth.set(c.date.slice(0, 7), { date: c.date, price: c.close });
  }
  const points = Array.from(byMonth.values());
  const finalCandle = candles[candles.length - 1];
  if (!points.length || points[points.length - 1].date !== finalCandle.date) {
    points.push({ date: finalCandle.date, price: finalCandle.close });
  }
  return points;
}

/**
 * Build smooth curved trajectory from anchor price to target price over N steps
 */
function buildCurve(anchorPrice, targetPrice, dates, curvature = 1.0, waveAmp = 0.0) {
  const n = dates.length;
  return dates.map((date, idx) => {
    const t = (idx + 1) / n;
    const progress = Math.pow(t, curvature);
    const wave = Math.sin(t * Math.PI) * waveAmp * anchorPrice;
    const price = Math.max(0.0001, anchorPrice + (targetPrice - anchorPrice) * progress + wave);
    return { date, price: roundPrice(price) };
  });
}

/**
 * Quantitative Hypothesis Prediction Engine
 * Generates Bullish, Base/Neutral, and Bearish paths branching from exact latestPrice.
 */
function computeHypotheses({
  latestPrice,
  latestDate,
  rsi14,
  ema50,
  ema200,
  dailyVol,
  supportLevels,
  resistanceLevels,
  candles,
}) {
  const s1 = supportLevels[0]?.price ?? latestPrice * 0.965;
  const s2 = supportLevels[1]?.price ?? latestPrice * 0.92;
  const r1 = resistanceLevels[0]?.price ?? latestPrice * 1.15;
  const r2 = resistanceLevels[1]?.price ?? latestPrice * 1.35;
  const r3 = resistanceLevels[2]?.price ?? latestPrice * 1.85;

  // RSI mean-reversion factor: oversold boosts rebound bias, overbought tempers upside
  const rsiBias = rsi14 < 35 ? 1.12 : rsi14 > 68 ? 0.88 : 1.0;
  const trendRatio = ema50 > 0 ? (latestPrice - ema50) / ema50 : 0;
  const emaPull = Math.max(-0.08, Math.min(0.08, -trendRatio * 0.35));

  // --- 1. DAYS (7D Daily) ---
  const dayDates = Array.from({ length: 7 }, (_, i) => addDays(latestDate, i + 1));
  const dayVolMove = latestPrice * dailyVol * Math.sqrt(7);
  const dayBullTarget = Math.max(latestPrice * 1.07, Math.min(r1 * 1.02, latestPrice + dayVolMove * 1.35 * rsiBias));
  const dayBaseTarget = latestPrice * (1 + emaPull * 0.25 + (rsi14 < 35 ? 0.015 : -0.005));
  const dayBearTarget = Math.min(latestPrice * 0.93, Math.max(s2 * 0.93, latestPrice - dayVolMove * 1.25));

  const days = {
    label: 'Days (7D)',
    horizon: '7 Days',
    historical: buildHistoricalSeries(candles, 'days'),
    bullish: buildCurve(latestPrice, dayBullTarget, dayDates, 0.88, 0.008),
    base: buildCurve(latestPrice, dayBaseTarget, dayDates, 1.0, 0.006),
    bearish: buildCurve(latestPrice, dayBearTarget, dayDates, 0.92, -0.006),
  };
  days.targetRange = {
    low: roundPrice(days.bearish[days.bearish.length - 1].price),
    high: roundPrice(days.bullish[days.bullish.length - 1].price),
  };

  // --- 2. WEEKS (4W Weekly) ---
  const weekDates = Array.from({ length: 4 }, (_, i) => addDays(latestDate, (i + 1) * 7));
  const weekVolMove = latestPrice * dailyVol * Math.sqrt(28);
  const weekBullTarget = Math.max(r1, Math.min(r2 * 1.04, latestPrice + weekVolMove * 1.45 * rsiBias));
  const weekBaseTarget = latestPrice * (1 + emaPull * 0.55 + 0.02);
  const weekBearTarget = Math.min(s2 * 0.94, Math.max(latestPrice * 0.72, latestPrice - weekVolMove * 1.15));

  const weeks = {
    label: 'Weeks (4W)',
    horizon: '4 Weeks',
    historical: buildHistoricalSeries(candles, 'weeks'),
    bullish: buildCurve(latestPrice, weekBullTarget, weekDates, 0.9, 0.015),
    base: buildCurve(latestPrice, weekBaseTarget, weekDates, 1.05, 0.012),
    bearish: buildCurve(latestPrice, weekBearTarget, weekDates, 0.95, -0.012),
  };
  weeks.targetRange = {
    low: roundPrice(weeks.bearish[weeks.bearish.length - 1].price),
    high: roundPrice(weeks.bullish[weeks.bullish.length - 1].price),
  };

  // --- 3. MONTHS (6M & 1Y Monthly — 12 monthly points) ---
  const monthDates = Array.from({ length: 12 }, (_, i) => addMonths(latestDate, i + 1));
  const monthBull1Y = Math.max(r3, latestPrice * (1.85 * rsiBias));
  const monthBase1Y = Math.max(r1 * 0.96, latestPrice * (1.16 + emaPull * 0.5));
  const monthBear1Y = Math.max(0.005, Math.min(s2 * 0.76, latestPrice * 0.62));

  const months = {
    label: 'Months (6M / 1Y)',
    horizon: '6M / 1Y',
    historical: buildHistoricalSeries(candles, 'months'),
    bullish: buildCurve(latestPrice, monthBull1Y, monthDates, 0.85, 0.045),
    base: buildCurve(latestPrice, monthBase1Y, monthDates, 0.95, 0.025),
    bearish: buildCurve(latestPrice, monthBear1Y, monthDates, 0.82, -0.025),
  };
  months.milestone6m = {
    date: months.base[5].date,
    bullish: months.bullish[5].price,
    base: months.base[5].price,
    bearish: months.bearish[5].price,
  };
  months.milestone1y = {
    date: months.base[11].date,
    bullish: months.bullish[11].price,
    base: months.base[11].price,
    bearish: months.bearish[11].price,
  };
  months.targetRange = {
    low: roundPrice(months.bearish[11].price),
    high: roundPrice(months.bullish[11].price),
  };

  return { days, weeks, months };
}

/**
 * Dynamic Trader's Hypothesis Briefs per Timeframe
 */
function buildTraderBriefs({
  latestPrice,
  rsi14,
  rsiStatus,
  ema50,
  ema200,
  trendBias,
  supportLevels,
  resistanceLevels,
  timeframes,
}) {
  const fmt = (v) => `$${Number(v).toFixed(4)}`;
  const s1 = supportLevels[0]?.price ?? latestPrice * 0.96;
  const s2 = supportLevels[1]?.price ?? latestPrice * 0.92;
  const r1 = resistanceLevels[0]?.price ?? latestPrice * 1.15;
  const r2 = resistanceLevels[1]?.price ?? latestPrice * 1.35;
  const r3 = resistanceLevels[2]?.price ?? latestPrice * 1.85;

  return {
    days: {
      headline: `7-Day Short-Term Structure: ${trendBias}`,
      summary: `PI/USDT is trading at ${fmt(latestPrice)} with 14D RSI at ${rsi14} (${rsiStatus}). Immediate demand sits between ${fmt(s2)} and ${fmt(s1)}, while overhead supply caps initial rebounds near ${fmt(r1)}.`,
      bullishCase: `Support at ${fmt(s1)} holds and short-term momentum triggers a relief rally toward ${fmt(timeframes.days.targetRange.high)} (testing R1 zone).`,
      baseCase: `Range-bound compression between ${fmt(s1)} and ${fmt(r1)} as volatility cools near ${fmt(timeframes.days.base[6].price)}.`,
      bearishCase: `Daily close below ${fmt(s2)} invalidates the base and opens liquidity discovery down to ${fmt(timeframes.days.targetRange.low)}.`,
      keyInvalidation: `Bullish thesis weakens on a confirmed daily close below ${fmt(s2)}.`,
    },
    weeks: {
      headline: `4-Week Swing Outlook: Mean Reversion vs. Breakdown`,
      summary: `Price relative to the 50D EMA (${fmt(ema50)}) defines medium-term trend control. Reclaiming ${fmt(r1)} on rising volume shifts structure from defensive accumulation to swing expansion.`,
      bullishCase: `Sustained bid above ${fmt(r1)} unlocks a 4-week rotation toward ${fmt(timeframes.weeks.targetRange.high)} near the ${fmt(r2)} mid-range resistance.`,
      baseCase: `Sideways base-building around ${fmt(timeframes.weeks.base[3].price)} as the 50D EMA flattens and absorbs supply.`,
      bearishCase: `Rejection under ${fmt(ema50)} and loss of ${fmt(s2)} extends the markdown cycle toward ${fmt(timeframes.weeks.targetRange.low)}.`,
      keyInvalidation: `Swing bearish pressure eases only after a weekly close back above ${fmt(r1)}.`,
    },
    months: {
      headline: `6M / 1Y Macro Hypothesis: Structural Regime Trajectory`,
      summary: `Longer-horizon positioning tracks whether PI/USDT can reclaim both the 50D EMA (${fmt(ema50)}) and 200D EMA proxy (${fmt(ema200)}). 6-month scenario band spans ${fmt(timeframes.months.milestone6m.bearish)}–${fmt(timeframes.months.milestone6m.bullish)}, expanding to ${fmt(timeframes.months.targetRange.low)}–${fmt(timeframes.months.targetRange.high)} at 1Y.`,
      bullishCase: `Macro accumulation completes and momentum clears ${fmt(r2)}, targeting ${fmt(timeframes.months.milestone6m.bullish)} (6M) and ${fmt(timeframes.months.milestone1y.bullish)} (1Y) near the ${fmt(r3)} swing zone.`,
      baseCase: `Gradual multi-quarter mean reversion toward ${fmt(timeframes.months.milestone6m.base)} (6M) and ${fmt(timeframes.months.milestone1y.base)} (1Y) with periodic range rotations.`,
      bearishCase: `Prolonged macro risk-off and breakdown below ${fmt(s2)} suppresses price toward ${fmt(timeframes.months.milestone6m.bearish)} (6M) and ${fmt(timeframes.months.milestone1y.bearish)} (1Y).`,
      keyInvalidation: `Macro trend reversal requires sustained acceptance above ${fmt(ema200)} and ${fmt(r2)}.`,
    },
  };
}

async function readExistingData() {
  try {
    const raw = await readFile(OUTPUT_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.latestPrice === 'number' && Array.isArray(parsed.historicalCandles)) {
      return parsed;
    }
  } catch {
    // File does not exist or is invalid
  }
  return null;
}

async function main() {
  let market = null;

  // 1. Try OKX
  try {
    console.log('[update_price] Fetching live PI/USDT data from OKX...');
    market = await fetchFromOkx();
    console.log(`[update_price] OKX sync succeeded: $${market.latestPrice.toFixed(4)} (${market.candles.length} daily candles)`);
  } catch (err) {
    console.warn(`[update_price] OKX fetch failed: ${err.message}`);
  }

  // 2. Fallback to CoinGecko
  if (!market) {
    try {
      console.log('[update_price] Falling back to CoinGecko public API...');
      market = await fetchFromCoinGecko();
      console.log(`[update_price] CoinGecko sync succeeded: $${market.latestPrice.toFixed(4)} (${market.candles.length} daily candles)`);
    } catch (err) {
      console.warn(`[update_price] CoinGecko fetch failed: ${err.message}`);
    }
  }

  // 3. Fallback to existing cached JSON or baseline $0.0480
  if (!market) {
    const existing = await readExistingData();
    if (existing) {
      console.warn('[update_price] Both APIs unavailable — preserving existing ./data/pi_market_data.json so build remains healthy.');
      return;
    }
    console.warn(`[update_price] Both APIs unavailable & no existing data — initializing baseline dataset at $${BASELINE_PRICE.toFixed(4)}.`);
    market = buildBaselineMarketData();
  }

  const candles = market.candles;
  const closes = candles.map((c) => c.close);
  const latestDate = candles[candles.length - 1].date;
  const latestPrice = market.latestPrice;

  const rsi14 = computeRSI(closes, 14);
  const rsiStatus = rsi14 > 70 ? 'Overbought' : rsi14 < 30 ? 'Oversold' : 'Neutral';
  const ema50 = computeEMA(closes, 50);
  const ema200 = computeEMA(closes, 200);
  const ema200Partial = closes.length < 200;
  const dailyVol = computeDailyVolatility(closes);

  let trendBias = 'Neutral Consolidation';
  if (latestPrice > ema50 && latestPrice > ema200) {
    trendBias = 'Bullish Above EMA50 & EMA200';
  } else if (latestPrice > ema50 && latestPrice <= ema200) {
    trendBias = 'Short-Term Recovery (Above EMA50, Below EMA200)';
  } else if (latestPrice < ema50 && latestPrice >= ema200) {
    trendBias = 'Pullback Within Macro Uptrend (Below EMA50)';
  } else {
    trendBias = 'Bearish Below EMA50 & EMA200';
  }

  const { supportLevels, resistanceLevels } = computeSupportResistance(
    candles,
    latestPrice,
    market.dataSource === 'baseline-fallback'
  );

  const timeframes = computeHypotheses({
    latestPrice,
    latestDate,
    rsi14,
    ema50,
    ema200,
    dailyVol,
    supportLevels,
    resistanceLevels,
    candles,
  });

  const traderBriefs = buildTraderBriefs({
    latestPrice,
    rsi14,
    rsiStatus,
    ema50,
    ema200,
    trendBias,
    supportLevels,
    resistanceLevels,
    timeframes,
  });

  const payload = {
    symbol: 'PI/USDT',
    lastUpdatedUtc: new Date().toISOString(),
    dataSource: market.dataSource,
    latestDate,
    latestPrice,
    change24hPct: market.change24hPct,
    high24h: market.high24h,
    low24h: market.low24h,
    volume24h: market.volume24h,
    rsi14,
    rsiStatus,
    ema50,
    ema200,
    ema200Partial,
    candlesAnalyzed: candles.length,
    trendBias,
    volatilityDailyPct: roundPct(dailyVol * 100),
    supportLevels,
    resistanceLevels,
    traderBriefs,
    timeframes,
    historicalCandles: candles,
  };

  await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[update_price] Wrote ${OUTPUT_PATH} successfully (source=${payload.dataSource}, price=$${payload.latestPrice.toFixed(4)}, RSI=${payload.rsi14}).`);
}

main().catch((err) => {
  console.error('[update_price] Fatal error:', err);
  process.exit(1);
});
