// GET /api/screener[?screen=4146275/high-growth-companies]
// Stocks that pass a saved, public screener.in screen, with live prices.
// - The stock list and fundamentals come from the screen's public page (every results page),
//   refreshed every few minutes: fundamentals only change when companies report results.
// - Prices are live Yahoo quotes (NSE; BSE for BSE-only companies), fetched on every request.

import { dayPrevClose } from "../../lib/yahoo.mjs";

const DEFAULT_SCREEN = "4146275/high-growth-companies";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
const LIST_TTL = 5 * 60e3;
const MAX_PAGES = 10;
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

const decode = (s) => s.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const num = (s) => { const x = parseFloat(String(s).replace(/[,%₹\s]/g, "")); return Number.isFinite(x) ? x : null; };

// Short keys for the columns the dashboard knows; others are passed through by their label.
const KEYS = {
  "Current Price": "cmp", "Price to Earning": "pe", "Market Capitalization": "mcap", "Dividend yield": "divYield",
  "Net Profit latest quarter": "npQtr", "YOY Quarterly profit growth": "qtrProfitVar", "Sales latest quarter": "salesQtr",
  "YOY Quarterly sales growth": "qtrSalesVar", "Return on capital employed": "roce", "Profit growth": "profitGrowth",
  "Sales growth": "salesGrowth", "OPM": "opm", "Promoter holding": "promoter", "Piotroski score": "piotroski",
};

async function fetchPage(screen, page) {
  const res = await fetch(`https://www.screener.in/screens/${screen}/?page=${page}`, { headers: { "User-Agent": UA, Accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`screener.in HTTP ${res.status}`);
  if (/\/(login|register)\//.test(res.url)) throw new Error("This screen isn't public on screener.in.");
  return res.text();
}

function parsePage(html) {
  const tbody = html.slice(html.indexOf("<tbody"), html.indexOf("</tbody>") + 8);
  const head = tbody.match(/<tr>([\s\S]*?)<\/tr>/)?.[1] || "";
  const cols = [...head.matchAll(/<th\b([^>]*)>/g)].map((m) => m[1].match(/data-tooltip="([^"]+)"/)?.[1] || null);
  const rows = [];
  for (const m of tbody.matchAll(/<tr[^>]*data-row-company-id[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
    const link = m[1].match(/href="\/company\/([^/"]+)\/(consolidated\/)?"/);
    if (!link) continue;
    const code = link[1];
    const row = { name: decode(m[1].match(/<a[^>]*href="\/company\/[^"]*"[^>]*>([\s\S]*?)<\/a>/)?.[1] || code), code, url: `https://www.screener.in/company/${code}/${link[2] || ""}`, values: {} };
    cells.forEach((c, i) => { const label = cols[i]; if (label) row.values[KEYS[label] || label] = num(decode(c)); });
    // NSE symbols are letters; BSE-only companies are listed by their numeric BSE code.
    row.symbol = /^\d+$/.test(code) ? null : code;
    row.yahoo = row.symbol ? `${code}.NS` : `${code}.BO`;
    rows.push(row);
  }
  const columns = cols.filter(Boolean).map((label) => ({ key: KEYS[label] || label, label }));
  const total = num(html.match(/([\d,]+)\s+results? found/)?.[1]);
  const title = decode(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] || "");
  const query = decode(html.match(/<textarea[^>]*name="query"[^>]*>([\s\S]*?)<\/textarea>/)?.[1] || "");
  return { rows, columns, total, title, query };
}

const lists = new Map(); // screen -> { at, data } (warm-instance cache)
const bseTickers = new Map(); // BSE code -> BSE ticker
async function screenList(screen) {
  const hit = lists.get(screen);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.data;
  const first = parsePage(await fetchPage(screen, 1));
  const rows = [...first.rows];
  const pages = first.total && first.rows.length ? Math.min(Math.ceil(first.total / first.rows.length), MAX_PAGES) : 1;
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => fetchPage(screen, i + 2).then(parsePage).catch(() => null)));
  for (const p of rest) if (p) rows.push(...p.rows);
  // Yahoo lists BSE-only stocks by their BSE ticker (e.g. ASMTEC.BO), not the numeric code: read it from the company page.
  await Promise.all(rows.filter((r) => !r.symbol).map(async (r) => {
    const t = bseTickers.get(r.code) || await fetch(r.url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) })
      .then((x) => (x.ok ? x.text() : "")).then((h) => h.match(/bseindia\.com\/stock-share-price\/[^/"]+\/([A-Z0-9&-]+)\/\d+\//)?.[1]).catch(() => null);
    if (t) { bseTickers.set(r.code, t); r.yahoo = `${t}.BO`; r.bse = t; }
  }));
  const seen = new Set();
  const data = { ...first, rows: rows.filter((r) => !seen.has(r.code) && seen.add(r.code)), fetchedAt: new Date().toISOString() };
  lists.set(screen, { at: Date.now(), data });
  return data;
}

async function liveQuotes(tickers) {
  const out = {};
  const batches = [];
  for (let i = 0; i < tickers.length; i += 20) batches.push(tickers.slice(i, i + 20));
  await Promise.all(batches.map(async (b) => {
    const url = `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${b.map(encodeURIComponent).join(",")}&range=1d&interval=1d`;
    for (const host of ["query1", "query2"]) {
      try {
        const res = await fetch(url.replace("query1", host), { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) continue;
        const data = await res.json();
        for (const r of data.spark?.result || []) {
          const m = r.response?.[0]?.meta;
          if (!m?.regularMarketPrice) continue;
          const prev = dayPrevClose(m);
          out[r.symbol] = { ltp: m.regularMarketPrice, chg: prev ? ((m.regularMarketPrice - prev) / prev) * 100 : null, high: m.regularMarketDayHigh, low: m.regularMarketDayLow, volume: m.regularMarketVolume, time: m.regularMarketTime || 0 };
        }
        break;
      } catch {}
    }
  }));
  return out;
}

export default async (req) => {
  const p = new URL(req.url).searchParams;
  const screen = (p.get("screen") || DEFAULT_SCREEN).replace(/^\/+|\/+$/g, "");
  if (!/^\d{1,10}\/[a-z0-9-]{1,100}$/i.test(screen)) return Response.json({ error: "Use a screener.in screen link like https://www.screener.in/screens/4146275/high-growth-companies/" }, { status: 400 });
  try {
    const list = await screenList(screen);
    const q = await liveQuotes(list.rows.map((r) => r.yahoo));
    let latest = 0;
    const stocks = list.rows.map((r) => {
      const x = q[r.yahoo];
      if (x) latest = Math.max(latest, x.time);
      return { ...r, exchange: r.symbol ? "NSE" : "BSE", ltp: r2(x?.ltp ?? r.values.cmp), chg: r2(x?.chg), dayHigh: r2(x?.high), dayLow: r2(x?.low), volume: x?.volume ?? null, live: !!x };
    });
    return Response.json({
      screen, url: `https://www.screener.in/screens/${screen}/`, title: list.title, query: list.query, total: list.total,
      columns: list.columns, stocks, listFetchedAt: list.fetchedAt, asOf: latest ? new Date(latest * 1000).toISOString() : null,
      updatedAt: new Date().toISOString(),
    }, { headers: { "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "public, max-age=5, stale-while-revalidate=5" } });
  } catch (e) {
    return Response.json({ error: e.message?.includes("public") ? e.message : "Couldn't load the screener.in screen right now. Try again in a minute." }, { status: 502 });
  }
};

export const config = { path: "/api/screener" };
