// 排程前的檢查：FinMind 已經有比目前資料更新的收盤，才跑完整的計算。
// 收盤後會排好幾次，每次只花 1～2 次 FinMind 呼叫來檢查；資料已是最新、或 FinMind 還沒更新，就直接結束。
// 輸出 run=true / false 給 GitHub Actions（$GITHUB_OUTPUT）。手動執行（FORCE=1）一律跑。
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const out = v => { console.log("run=" + v); if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `run=${v}\n`); };

function asOfOf(f) { try { return JSON.parse(fs.readFileSync(path.join(root, f), "utf8")).asOf || ""; } catch (e) { return ""; } }

async function latest(id) {
  const start = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
  const q = new URLSearchParams({ dataset: "TaiwanStockPrice", data_id: id, start_date: start });
  if (process.env.FINMIND_TOKEN) q.set("token", process.env.FINMIND_TOKEN);
  const r = await fetch("https://api.finmindtrade.com/api/v4/data?" + q);
  const j = await r.json();
  if (!j.data) throw new Error(j.msg || "FinMind 沒有回應");
  return j.data.map(x => x.date).sort().pop() || "";
}

(async () => {
  if (process.env.FORCE === "1") { console.log("手動執行：直接跑"); return out(true); }
  const have = [asOfOf("strategy.json"), asOfOf("screener.json")].sort()[0];      // 取比較舊的那份，兩份都更新完才算完成
  let a, b;
  try { [a, b] = await Promise.all([latest("TAIEX"), latest("2330")]); }
  catch (e) { console.log("檢查失敗，照跑一次：" + e.message); return out(true); }
  const ready = a < b ? a : b;                                                     // 加權指數和台積電都有今天的收盤，才算 FinMind 已更新
  console.log(`目前資料到 ${have || "（沒有）"}，FinMind 最新收盤 ${ready}`);
  out(ready > have);
})();
