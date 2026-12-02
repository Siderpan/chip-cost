/* 每日離峰預先篩選：由 GitHub Actions 在每個交易日收盤後執行（見 .github/workflows/screener.yml）
   做的事：讀網站本身（index.html）裡的籌碼模型，替「內建大型股」逐檔算出支撐、壓力、位置評分，寫成 screener.json。
   會員打開篩選器時直接讀這份檔案，不用再各自消耗 FinMind 的免費查詢額度。
   模型的程式碼不是另外複製一份，而是直接從 index.html 擷取，所以網站和這支腳本永遠是同一套算法。
   用法：node scripts/screener_job.js   （環境變數 FINMIND_TOKEN 選填；LIMIT=3 只跑前 3 檔，測試用） */

const FM = "https://api.finmindtrade.com/api/v4/data";
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 從 index.html 的原始碼裡，依名稱抓出一個 function（用大括號配對找結尾）
function grabFn(html, name) {
  const at = html.indexOf("\nfunction " + name + "(");
  if (at < 0) throw new Error("index.html 裡找不到 function " + name);
  let i = html.indexOf("{", html.indexOf(")", at)), depth = 0, j = i;
  for (; j < html.length; j++) {
    const ch = html[j];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) break;
  }
  return html.slice(at + 1, j + 1);
}
function grabLine(html, re, what) {
  const m = html.match(re);
  if (!m) throw new Error("index.html 裡找不到 " + what);
  return m[0];
}
function loadModel(html) {
  const src = [
    grabLine(html, /^const BIN = [^\n]*$/m, "BIN"),
    grabLine(html, /^const fmt = [^\n]*$/m, "fmt"),
    grabLine(html, /^const pct = [^\n]*$/m, "pct"),
    grabLine(html, /^const spct = [^\n]*$/m, "spct"),
    grabLine(html, /^const state = [^\n]*$/m, "state"),
    grabLine(html, /^const SCR_W = [^\n]*$/m, "SCR_W"), grabLine(html, /^const SCR_PRESETS = \{[\s\S]*?\n\};/m, "SCR_PRESETS"),
    grabLine(html, /^const techSma = [^\n]*$/m, "techSma"), grabLine(html, /^const techEma = [^\n]*$/m, "techEma"),
    ...["makeBins", "triCdf", "dayWeights", "runModel", "analyze", "superTrend", "stSummary", "verdictOf", "techRsi", "techKd", "techMacd", "techBoll", "techCalc", "techSnap", "techScoreOf", "riseSigs", "scrComb", "scrEval"].map(n => grabFn(html, n))
  ].join("\n");
  const api = new Function(src + "\nreturn { makeBins, runModel, analyze, superTrend, stSummary, verdictOf, techSnap, scrEval, SCR_PRESETS, state, BIN };")();
  const pool = JSON.parse(grabLine(html, /(?<=^const BIG_POOL = )\[[^\]]*\]/m, "BIG_POOL"));
  return { api, pool };
}

const dateBack = years => { const d = new Date(); d.setFullYear(d.getFullYear() - years); return d.toISOString().slice(0, 10); };

// 和網站的 fetchStock 一樣：抓價量、除權息還原、股本。
// 股本和除權息很少變，存在 screener.json 的 cache 裡，每檔大約 7 天才重抓一次（每晚只抓一次價量），省下查詢額度給更多股票。
// spend()：還有沒有額度可以重抓；沒有快取又沒額度的股票，這次先跳過，下次再補。
const TODAY = () => new Date().toISOString().slice(0, 10);
const daysSince = d => d ? (Date.parse(TODAY()) - Date.parse(d)) / 864e5 : Infinity;
async function fetchStock(getJson, code, cache = {}, spend = () => true) {
  const c = cache[code] || (cache[code] = {});
  const needDv = !c.dvAt || daysSince(c.dvAt) >= 7, needSh = !c.sh || daysSince(c.shAt) >= 7;
  if ((!c.dvAt || !c.sh) && !spend((!c.dvAt ? 1 : 0) + (!c.sh ? 1 : 0), true)) throw new Error("這次額度不夠，股本／除權息下次再補");
  const doDv = needDv && (!c.dvAt || spend(1)), doSh = needSh && (!c.sh || spend(1));
  const [px, dv, sh] = await Promise.all([
    getJson("TaiwanStockPrice", { data_id: code, start_date: dateBack(6) }),
    doDv ? getJson("TaiwanStockDividendResult", { data_id: code, start_date: dateBack(12) }).catch(() => null) : null,
    doSh ? getJson("TaiwanStockShareholding", { data_id: code, start_date: new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10) }).catch(() => null) : null
  ]);
  if (dv) { c.dv = dv.filter(e => e.before_price > 0 && e.reference_price > 0).map(e => [e.date, e.reference_price / e.before_price]).filter(e => e[1] > 0 && e[1] <= 2); c.dvAt = TODAY(); }
  if (sh && sh.length) { const n = +sh[sh.length - 1].NumberOfSharesIssued; if (n > 0) { c.sh = n; c.shAt = TODAY(); } }
  const rows = px.filter(r => r.Trading_Volume > 0 && r.max > 0 && r.min > 0 && r.close > 0).sort((a, b) => a.date < b.date ? -1 : 1);
  if (rows.length < 60) throw new Error(`${code} 只有 ${rows.length} 天資料`);
  const ev = (c.dv || []).map(e => ({ d: e[0], f: e[1] }));
  const st = { code, shares: null, d: [], o: [], h: [], l: [], c: [], v: [] };
  for (const r of rows) {
    let f = 1;
    for (const e of ev) if (e.d > r.date) f *= e.f;
    st.d.push(r.date); st.o.push(r.open * f); st.h.push(r.max * f); st.l.push(r.min * f); st.c.push(r.close * f); st.v.push(r.Trading_Volume / 1000);
  }
  if (c.sh) st.shares = c.sh;
  return st;
}

// 和網站的 scrMetrics 一樣
function metricsOf(M, st, name) {
  if (!st.shares) return null;
  const { api } = M, rows = st.d.map((d, i) => ({ d, o: st.o[i], h: st.h[i], l: st.l[i], c: st.c[i], v: st.v[i] * 1000 })), price = rows[rows.length - 1].c;
  let lo = price, hi = price;
  for (const r of rows) { if (r.l < lo) lo = r.l; if (r.h > hi) hi = r.h; }
  const { edges, centers } = api.makeBins(lo, hi, api.BIN), m = api.runModel(rows, edges, st.shares, api.state.decay), a = api.analyze(centers, m.p, price, api.state.gap, m.vol);
  const sf = api.superTrend(rows, api.state.stN, api.state.stM), S = api.stSummary(rows, sf, price);
  return { code: st.code, name, price, date: st.d[st.d.length - 1], cov: m.coverage, s1: a.sup[0] || null, r1: a.res[0] || null, bull: !!S && S.dir > 0, stDays: S ? S.days : 0, v: api.verdictOf({ a, price, m }), tech: api.techSnap(st) };
}

// 主流程。old = 上一次的 screener.json 內容（抓不到的股票沿用舊資料）
async function buildData({ html, getJson, log = () => {}, old = null, limit = 0, gap = 700 }) {
  const M = loadModel(html);
  const pool = limit ? M.pool.slice(0, limit) : M.pool;
  let names = new Map();
  try { names = new Map((await getJson("TaiwanStockInfo", {})).map(r => [r.stock_id, r.stock_name])); } catch (e) { log("股票名稱清單讀取失敗：" + e.message); }
  const metrics = {}, failed = [], stocks = new Map(), cache = (old && old.cache) || {};
  // 重抓股本／除權息的額度：有 token 寬鬆；沒有 token 時，價量每檔 1 次＋這裡的上限，總數壓在每小時 300 次以內
  let budget = +process.env.CACHE_BUDGET || (process.env.FINMIND_TOKEN ? 400 : Math.max(20, 290 - pool.length - 4));
  const spend = (n, must) => { if (budget >= n) { budget -= n; return true; } return false; };
  for (const code of pool) {
    try {
      const st = await fetchStock(getJson, code, cache, spend);
      stocks.set(code, st);
      const m = metricsOf(M, st, names.get(code) || (old && old.metrics[code] && old.metrics[code].name) || "");
      if (m) { metrics[code] = m;  log(`${code} ${m.name} 位置評分 ${m.v.score}`); } else throw new Error("沒有股本資料");
    } catch (e) {
      failed.push(code); log(`${code} 失敗：${e.message}`);
      if (old && old.metrics && old.metrics[code]) metrics[code] = old.metrics[code];     // 這次抓不到就沿用上次的
      if (/limit|上限/i.test(e.message)) { log("查詢額度用完，停止；剩下的沿用上次資料。"); for (const c of pool) if (!(c in metrics) && old && old.metrics && old.metrics[c]) metrics[c] = old.metrics[c]; break; }
    }
    if (gap) await sleep(gap);
  }
  const asOf = Object.values(metrics).reduce((mx, m) => m.date > mx ? m.date : mx, "");
  const out = { v: 1, updated: new Date().toISOString(), asOf, pool: M.pool, failed, metrics, cache };
  Object.defineProperty(out, "ctx", { value: { M, stocks, names }, enumerable: false });      // 不會寫進 screener.json
  return out;
}

// 股票 → 產業別（交易所、櫃買中心的公司基本資料，每檔只有一個產業別，比 FinMind 的更準）。網頁的資金輪動「查股票屬於哪個類股」會用到
const IND_NAMES = { "01": "水泥工業", "02": "食品工業", "03": "塑膠工業", "04": "紡織纖維", "05": "電機機械", "06": "電器電纜", "08": "玻璃陶瓷", "09": "造紙工業", "10": "鋼鐵工業", "11": "橡膠工業", "12": "汽車工業", "14": "建材營造業", "15": "航運業", "16": "觀光餐旅", "17": "金融保險業", "18": "貿易百貨業", "20": "其他業", "21": "化學工業", "22": "生技醫療業", "23": "油電燃氣業", "24": "半導體業", "25": "電腦及週邊設備業", "26": "光電業", "27": "通信網路業", "28": "電子零組件業", "29": "電子通路業", "30": "資訊服務業", "31": "其他電子業", "32": "文化創意業", "33": "農業科技業", "34": "電子商務", "35": "綠能環保", "36": "數位雲端", "37": "運動休閒", "38": "居家生活", "91": "存託憑證" };
async function fetchIndustry() {
  const m = {};
  for (const [url, mk, fc, fk, fn] of [["https://openapi.twse.com.tw/v1/opendata/t187ap03_L", "L", "公司代號", "產業別", "公司簡稱"], ["https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O", "O", "SecuritiesCompanyCode", "SecuritiesIndustryCode", "CompanyAbbreviation"]]) {
    const res = await fetch(url); if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
    for (const r of await res.json()) { const c = String(r[fc] || "").trim(), k = String(r[fk] || "").trim(); if (c && IND_NAMES[k]) m[c] = [IND_NAMES[k], mk, String(r[fn] || "").trim()]; }
  }
  return m;
}

async function main() {
  const fs = require("fs"), path = require("path");
  const root = path.join(__dirname, ".."), out = path.join(root, "screener.json");
  const token = process.env.FINMIND_TOKEN || "";
  const getJson = async (dataset, params, tries = 0) => {
    const q = new URLSearchParams({ dataset, ...params }); if (token) q.set("token", token);
    const res = await fetch(`${FM}?${q}`), j = await res.json().catch(() => ({}));
    if (j.status === 402 || res.status === 402 || /upper limit|limit/i.test(String(j.msg || ""))) {
      if (tries < 1) { console.log("FinMind 查詢額度已滿，等 15 分鐘後重試…"); await sleep(15 * 60e3); return getJson(dataset, params, tries + 1); }
      throw new Error("FinMind 查詢額度已用完 (limit)");
    }
    if (!res.ok || (j.status && j.status !== 200)) throw new Error(`FinMind ${dataset} 失敗：${j.msg || res.status}`);
    return j.data || [];
  };
  let old = null;
  try { old = JSON.parse(fs.readFileSync(out, "utf8")); } catch (e) {}
  const data = await buildData({ html: fs.readFileSync(path.join(root, "index.html"), "utf8"), getJson, log: s => console.log(s), old, limit: +process.env.LIMIT || 0 });
  if (!Object.keys(data.metrics).length) { console.error("沒有任何股票算成功，不更新。"); process.exit(1); }
  try {
    const fwPath = path.join(root, "forward.json"), extPath = path.join(root, "forward_ext.json"), stPath = path.join(root, "strategy.json"), paperPath = path.join(root, "paper.json"); let prevFw = null, prevExt = null, prevSt = null, prevPaper = null;
    try { prevFw = JSON.parse(fs.readFileSync(fwPath, "utf8")); } catch (e) {}
    try { prevExt = JSON.parse(fs.readFileSync(extPath, "utf8")); } catch (e) {}
    try { prevSt = JSON.parse(fs.readFileSync(stPath, "utf8")); } catch (e) {}
    try { prevPaper = JSON.parse(fs.readFileSync(paperPath, "utf8")).recs; } catch (e) {}
    const { M, stocks, names } = data.ctx;
    if (stocks.size >= 30) {
      const fw = require("./forward_job.js").update({ metricsOf: (st, nm) => metricsOf(M, st, nm), scrEval: M.api.scrEval, presets: M.api.SCR_PRESETS, stocks, names, prev: prevFw, prevExt, log: s => console.log(s) });
      fs.writeFileSync(fwPath, JSON.stringify(fw));
      console.log(`已寫入 forward.json：資料到 ${fw.asOf}，追蹤起點 ${fw.liveFrom}，${Object.keys(fw.days).length} 個交易日。`);
      fs.writeFileSync(extPath, JSON.stringify(fw.ctx.ext));
      try {   // 自動最佳策略：失敗也不影響其他資料
        let mkt = [];
        try { mkt = (await getJson("TaiwanStockPrice", { data_id: "TAIEX", start_date: dateBack(6) })).map(r => [r.date, r.close]); } catch (e) { console.log("加權指數讀取失敗（這次不用大盤濾網）：" + e.message); }
        let ind = {};                       // 股票 → 產業（類股輪動用）：用上一次存的 industry.json
        try { ind = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(root, "industry.json"), "utf8")).m).map(([c, v]) => [c, v[0]])); } catch (e) { console.log("讀不到 industry.json，這次不做類股輪動"); }
        // mode：reg＝一律用盤勢切換（使用者指定）；改成 "auto" 就讓回測決定
        const t0 = Date.now(), st = require("./optimizer_job.js").run({ ...fw.ctx, prev: prevSt, prevPaper, opts: { cmpFrom: fw.startDay, mkt, ind, mode: process.env.OPT_MODE || "reg" } });
        fs.writeFileSync(stPath, JSON.stringify(st));
        fs.writeFileSync(paperPath, JSON.stringify({ recs: st.paperRecs }));
        console.log(`已寫入 strategy.json：${st.config ? st.config.label : "目前建議空手"}（過去 ${st.lookback} 日，${((Date.now() - t0) / 1000).toFixed(0)} 秒）。`);
      } catch (e) { console.error("自動最佳策略更新失敗（不影響其他資料）：", e); }
    } else console.log("這次成功抓到的股票不到 30 檔，選股驗證先跳過。");
  } catch (e) { console.error("選股驗證更新失敗（不影響篩選資料）：", e); }
  try {      // 產業別對照表：抓得到、而且數量合理才更新（抓不到就沿用上一份）
    const m = await fetchIndustry(), n = Object.keys(m).length;
    if (n >= 1500) { fs.writeFileSync(path.join(root, "industry.json"), JSON.stringify({ v: 1, updated: new Date().toISOString(), m })); console.log(`已寫入 industry.json：${n} 檔。`); }
    else console.log(`產業別對照表只抓到 ${n} 檔，不更新。`);
  } catch (e) { console.error("產業別對照表更新失敗（不影響其他資料）：", e.message); }
  const round = (k, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v;
  const same = old && JSON.stringify(old.metrics) === JSON.stringify(JSON.parse(JSON.stringify(data.metrics, round))) && JSON.stringify(old.cache || {}) === JSON.stringify(data.cache);
  if (same) { console.log("資料和上次相同（可能是休市日），不更新。"); return; }
  fs.writeFileSync(out, JSON.stringify(data, round));
  console.log(`已寫入 screener.json：${Object.keys(data.metrics).length} 檔，資料到 ${data.asOf}，失敗 ${data.failed.length} 檔。`);
}

if (typeof module !== "undefined") {
  module.exports = { buildData, metricsOf };
  if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
}
