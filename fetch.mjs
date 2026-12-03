// 抓取行情 → 计算红绿灯分数 → 写入 docs/data.json
// 运行：node fetch.mjs   （Node 18+，无需安装依赖）
import { writeFileSync, mkdirSync } from "node:fs";

const SYMBOLS = {
  spx: "^GSPC",     // 标普500
  ndx: "^NDX",      // 纳指100
  vix: "^VIX",      // VIX 恐慌指数
  tnx: "^TNX",      // 10年期美债收益率
  dxy: "DX-Y.NYB",  // 美元指数
};

const WEIGHTS = { trend: 0.4, vix: 0.2, tnx: 0.2, dxy: 0.2 };
const HISTORY_DAYS = 120;

const clamp = (x) => Math.max(0, Math.min(100, x));
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

// ---- 打分规则（分数越高 = 越贵/越热/越有压力；越低 = 越便宜/越适合加码）----
// 趋势：距200日线每 +1% 加 8 分，正好在均线上 = 50 分
const scoreTrend = (distPct) => clamp(50 + 8 * distPct);
// VIX：10 及以下(极度乐观) = 100 分，30 及以上(恐慌) = 0 分
const scoreVix = (v) => clamp(((30 - v) / 20) * 100);
// 10年美债：2.5% = 0 分，6.0% = 100 分
const scoreTnx = (y) => clamp(((y - 2.5) / 3.5) * 100);
// 美元指数：96 = 0 分，118 = 100 分
const scoreDxy = (d) => clamp(((d - 96) / 22) * 100);

async function fetchSeries(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const r = json.chart.result[0];
      const closes = r.indicators.quote[0].close;
      const points = [];
      r.timestamp.forEach((t, i) => {
        if (closes[i] == null) return;
        // 按交易所本地时区取日期
        const date = new Date((t + r.meta.gmtoffset) * 1000).toISOString().slice(0, 10);
        points.push({ date, close: closes[i] });
      });
      // 去重（同一天保留最后一条）
      const byDate = new Map(points.map((p) => [p.date, p.close]));
      return { meta: r.meta, byDate, dates: [...byDate.keys()] };
    } catch (e) {
      console.warn(`${symbol} 第 ${attempt} 次失败：${e.message}`);
      if (attempt === 3) throw e;
      await new Promise((s) => setTimeout(s, 2000 * attempt));
    }
  }
}

// 某天或之前最近一个有效值（不同市场休市日不一样）
function valueOn(series, date) {
  let v = null;
  for (const d of series.dates) {
    if (d > date) break;
    v = series.byDate.get(d);
  }
  return v;
}

function label(score, [low, mid, high]) {
  return score < 35 ? low : score <= 65 ? mid : high;
}

function lightOf(total) {
  if (total < 40) return { color: "green", name: "绿灯", action: "可以加码", zone: "重仓区" };
  if (total <= 70) return { color: "yellow", name: "黄灯", action: "保持定投", zone: "保持定投" };
  return { color: "red", name: "红灯", action: "谨慎追高", zone: "警示区" };
}

function buildIndex(key, name, idx, macro) {
  const dates = idx.dates;
  const closes = dates.map((d) => idx.byDate.get(d));
  const n = closes.length;

  const ma200At = (i) => {
    if (i < 199) return null;
    let s = 0;
    for (let j = i - 199; j <= i; j++) s += closes[j];
    return s / 200;
  };

  const scoreAt = (i) => {
    const ma = ma200At(i);
    if (ma == null) return null;
    const d = dates[i];
    const v = valueOn(macro.vix, d), y = valueOn(macro.tnx, d), x = valueOn(macro.dxy, d);
    if (v == null || y == null || x == null) return null;
    const dist = ((closes[i] - ma) / ma) * 100;
    const s = { trend: scoreTrend(dist), vix: scoreVix(v), tnx: scoreTnx(y), dxy: scoreDxy(x) };
    const total = Object.keys(WEIGHTS).reduce((a, k) => a + s[k] * WEIGHTS[k], 0);
    return { date: d, total: Math.round(total), dist, s, v, y, x };
  };

  const last = n - 1;
  const now = scoreAt(last);
  const ma200 = ma200At(last);

  const history = [];
  for (let i = Math.max(199, n - HISTORY_DAYS); i < n; i++) {
    const h = scoreAt(i);
    if (h) history.push({ date: h.date, score: h.total, close: round(closes[i]) });
  }

  const prevClose = closes[last - 1];
  const light = lightOf(now.total);

  const cards = {
    trend: {
      score: Math.round(now.s.trend),
      tag: label(now.s.trend, ["趋势偏弱", "趋势中性", "趋势偏强"]),
      value: round(closes[last]),
      change: round(closes[last] - prevClose),
      changePct: round(((closes[last] - prevClose) / prevClose) * 100),
      ma200: round(ma200),
      distPct: round(now.dist),
      note:
        now.dist < 0
          ? `距200日线 ${round(now.dist)}%，价格位于长期均线下方，趋势偏弱`
          : `距200日线 +${round(now.dist)}%，价格位于长期均线上方` + (now.dist > 6 ? "，偏离较大、短期偏热" : ""),
    },
  };

  // 风险/机会解读
  const risks = [], chances = [];
  if (now.dist < 0) risks.push(`${name}位于200日线下方，趋势偏弱`);
  if (now.dist > 6) risks.push(`${name}高出200日线 ${round(now.dist, 1)}%，短期偏热`);
  if (now.s.tnx > 65) risks.push("美债收益率仍处高位，对股市估值有压制");
  if (now.s.dxy > 65) risks.push("美元偏强，对美股和外资流入有压制");
  if (now.s.vix > 75) risks.push("VIX 很低，市场情绪偏乐观，警惕追高");
  if (now.s.vix < 35) chances.push("VIX 偏高，市场恐慌，往往是分批加码的时机");
  if (now.s.tnx < 35) chances.push("美债收益率偏低，对股市估值友好");
  if (now.s.dxy < 35) chances.push("美元偏弱，对美股较友好");
  if (now.dist >= 0 && now.dist <= 6) chances.push(`${name}站上200日线，长期趋势健康`);

  const strongest = Object.entries(now.s)
    .map(([k, v]) => [k, Math.abs(v - 50) * WEIGHTS[k]])
    .sort((a, b) => b[1] - a[1])[0][0];

  return {
    key, name, symbol: SYMBOLS[key],
    date: now.date,
    total: now.total,
    light,
    summary:
      light.color === "green" ? "读数偏低，价格相对便宜" :
      light.color === "yellow" ? "读数适中，不贵也不便宜" : "读数偏高，价格相对偏贵",
    guide:
      light.color === "green" ? "绿灯加码 —— 在原定投基础上可以适当多投一些，分批进，不梭哈" :
      light.color === "yellow" ? "黄灯拿住 —— 按原节奏加入即可，不折腾、不临时追加、不中断" :
      "红灯放缓 —— 定投照常但不额外加仓，不追高、不恐慌卖出",
    mainDriver: strongest,
    cards,
    risks, chances,
    history,
  };
}

const series = {};
for (const [k, s] of Object.entries(SYMBOLS)) series[k] = await fetchSeries(s);

const lastOf = (ser) => {
  const d = ser.dates;
  return { cur: ser.byDate.get(d.at(-1)), prev: ser.byDate.get(d.at(-2)), date: d.at(-1) };
};
const vix = lastOf(series.vix), tnx = lastOf(series.tnx), dxy = lastOf(series.dxy);
const sv = scoreVix(vix.cur), st = scoreTnx(tnx.cur), sd = scoreDxy(dxy.cur);

const macro = {
  vix: {
    score: Math.round(sv), tag: label(sv, ["情绪恐慌", "情绪中性", "情绪乐观"]),
    value: round(vix.cur), changePct: round(((vix.cur - vix.prev) / vix.prev) * 100), date: vix.date,
    note: sv < 35 ? "波动读数偏高，市场恐慌" : sv > 65 ? "波动读数偏低，市场乐观" : "波动读数处于中性区域",
  },
  tnx: {
    score: Math.round(st), tag: label(st, ["利率偏低", "利率中性", "利率偏高"]),
    value: round(tnx.cur, 3), change: round(tnx.cur - tnx.prev, 3), date: tnx.date,
    note: st > 65 ? "长端读数仍处高位，对科技股有压制" : st < 35 ? "长端读数偏低，对估值友好" : "长端读数处于中性区域",
  },
  dxy: {
    score: Math.round(sd), tag: label(sd, ["美元偏弱", "美元中性", "美元偏强"]),
    value: round(dxy.cur), changePct: round(((dxy.cur - dxy.prev) / dxy.prev) * 100), date: dxy.date,
    note: sd > 65 ? "美元偏强，对美股有压制" : sd < 35 ? "美元偏弱，对美股友好" : "美元处于中性区域",
  },
};

const out = {
  updatedAt: new Date().toISOString(),
  weights: WEIGHTS,
  macro,
  indices: [
    buildIndex("spx", "标普500", series.spx, series),
    buildIndex("ndx", "纳指100", series.ndx, series),
  ],
};

mkdirSync("docs", { recursive: true });
writeFileSync("docs/data.json", JSON.stringify(out, null, 1));
for (const i of out.indices) {
  console.log(`${i.name} ${i.date}: ${i.cards.trend.value}  总分 ${i.total} ${i.light.name}  (趋势 ${i.cards.trend.score})`);
}
console.log(`VIX ${macro.vix.value}→${macro.vix.score}  10Y ${macro.tnx.value}→${macro.tnx.score}  DXY ${macro.dxy.value}→${macro.dxy.score}`);
