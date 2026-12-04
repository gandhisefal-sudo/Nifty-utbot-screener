import { getCandles, TIMEFRAMES } from "../../lib/candles.mjs";
import { utBot, imba } from "../../lib/indicators.mjs";

// Multi-timeframe live signals: UT Bot and [IMBA] ALGO buy/sell state for each symbol on each timeframe.
// GET /api/mtf?symbols=NIFTY,RELIANCE&tfs=5m,15m,1h&live=1&keyValue=2&atrPeriod=14&sens=18

const MAX_SYMBOLS = 8, MAX_TFS = 7;
// Longer history where the default isn't enough for IMBA's 180-candle channel (Yahoo keeps ~60 days of 15m).
const RANGE = { "15m": "59d", "30m": "59d", "45m": "59d", "75m": "59d" };

const side = (d) => (d === 1 ? "BUY" : d === -1 ? "SELL" : null);
const round = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 100) / 100);

function lastChange(arr, last) {
  for (let i = last; i > 0; i--) if (arr[i] && arr[i] !== arr[i - 1]) return i;
  return arr[last] ? 0 : -1;
}

function analyse(k, opts) {
  const n = k.c.length, last = n - 1;
  if (n < 30) return { error: "Not enough candles" };
  const formingNow = k.e[last] > Math.floor(Date.now() / 1000);
  const ut = utBot(k.h, k.l, k.c, opts.keyValue, opts.atrPeriod);
  const uf = lastChange(ut.dir, last);
  const out = {
    close: round(k.c[last]),
    lastTime: k.t[last],
    forming: formingNow,
    ut: {
      side: side(ut.dir[last]),
      time: uf >= 0 ? k.t[uf] : null,
      barsAgo: uf >= 0 ? last - uf : null,
      stop: round(ut.stop[last]),
    },
    imba: null,
  };
  const im = imba(k.h, k.l, k.c, opts.sens);
  if (n >= im.len) {
    let sf = -1;
    for (let i = last; i >= 0; i--) if (im.signal[i]) { sf = i; break; }
    out.imba = {
      side: side(im.dir[last]),
      time: sf >= 0 ? k.t[sf] : null,
      barsAgo: sf >= 0 ? last - sf : null,
      trend: round(im.trend[last]),
      fib236: round(im.fib236[last]),
      fib786: round(im.fib786[last]),
    };
  } else {
    out.imba = { error: `Needs ${im.len} candles, only ${n} available on this timeframe. Lower the sensitivity.` };
  }
  return out;
}

export default async (req) => {
  const p = new URL(req.url).searchParams;
  const confirmedOnly = p.get("live") !== "1";
  const keyValue = Math.min(Math.max(parseFloat(p.get("keyValue")) || 2, 0.1), 10);
  const atrPeriod = Math.min(Math.max(parseInt(p.get("atrPeriod"), 10) || 14, 1), 100);
  const sens = Math.min(Math.max(parseFloat(p.get("sens")) || 18, 0.5), 50);
  const tfs = [...new Set((p.get("tfs") || "5m,15m,1h").split(","))].filter((t) => TIMEFRAMES[t]).slice(0, MAX_TFS);
  const symbols = [...new Set((p.get("symbols") || "").split(",").map((s) => s.trim().toUpperCase()))]
    .filter((s) => /^[A-Z0-9&\-]{1,20}$/.test(s)).slice(0, MAX_SYMBOLS);
  if (!symbols.length || !tfs.length) return Response.json({ error: "Pass ?symbols=NIFTY,RELIANCE&tfs=5m,15m" }, { status: 400 });

  const results = {};
  await Promise.all(symbols.map(async (symbol) => {
    const cache = new Map();
    const row = { tf: {} };
    await Promise.all(tfs.map(async (tf) => {
      try {
        let k;
        try {
          k = await getCandles(symbol, tf, { confirmedOnly, range: RANGE[tf], cache });
        } catch {
          k = await getCandles(symbol, tf, { confirmedOnly, cache });
        }
        if (k.quote && !row.quote) row.quote = k.quote;
        row.tf[tf] = analyse(k, { keyValue, atrPeriod, sens });
      } catch {
        row.tf[tf] = { error: "No data" };
      }
    }));
    results[symbol] = row;
  }));

  return Response.json(
    { updatedAt: new Date().toISOString(), confirmedOnly, tfs, settings: { keyValue, atrPeriod, sens }, results },
    { headers: { "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "public, max-age=10" } }
  );
};

export const config = { path: "/api/mtf" };
