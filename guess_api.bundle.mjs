// guess_api.ts
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

// constants.tsx
var PICK_COST = 2;
var ADDITIONAL_COST = 1;
var UPGRADE_POOL_THRESHOLD = 8e8;
var TIER_PROBABILITY = {
  "1": 1 / 21425712,
  "2": 20 / 21425712,
  "3": 195 / 21425712,
  "4": 3e3 / 21425712,
  "5": 11100 / 21425712,
  "6": 127600 / 21425712,
  "7": 1287281 / 21425712
};
var TOTAL_WIN_PROBABILITY = 1429197 / 21425712;
var UPGRADE_WINDOW_RATIO = 40 / 121;

// services/guessCore.ts
function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
var MARKET_CLOSED_DATES = /* @__PURE__ */ new Set([
  "2026-10-01",
  "2026-10-02",
  "2026-10-03",
  "2026-10-04"
]);
function isMarketClosed(dateStr) {
  return MARKET_CLOSED_DATES.has(dateStr);
}
function nextOpenDate(from = /* @__PURE__ */ new Date()) {
  const d = new Date(from);
  for (let i = 1; i <= 14; i++) {
    d.setDate(d.getDate() + 1);
    const day = d.getDay();
    if ((day === 1 || day === 3 || day === 6) && !isMarketClosed(fmtDate(d))) return fmtDate(d);
  }
  return fmtDate(d);
}
var DRAW_CUTOFF_MINUTES = 21 * 60 + 25;
function currentOpenDate(from = /* @__PURE__ */ new Date()) {
  const day = from.getDay();
  if ((day === 1 || day === 3 || day === 6) && !isMarketClosed(fmtDate(from)) && from.getHours() * 60 + from.getMinutes() < DRAW_CUTOFF_MINUTES) {
    return fmtDate(from);
  }
  return nextOpenDate(from);
}
function nextPeriodId(latestId) {
  const m = latestId.match(/^(\d{2})(\d{3})$/);
  if (!m) return String(parseInt(latestId) + 1);
  const year = parseInt(m[1]);
  const seq = parseInt(m[2]);
  if (seq >= 156) return `${String(year + 1).padStart(2, "0")}001`;
  return `${String(year).padStart(2, "0")}${String(seq + 1).padStart(3, "0")}`;
}
function latestDraw(history) {
  if (!history.length) return null;
  let best = history[0];
  for (const d of history) {
    if (d.date > best.date || d.date === best.date && parseInt(d.id) > parseInt(best.id)) best = d;
  }
  return best;
}
function isUpgradeWindow(history) {
  const latest = latestDraw(history);
  if (!latest) return false;
  return (latest.poolAfter ?? 0) >= UPGRADE_POOL_THRESHOLD;
}
function upgradeGap(history) {
  const latest = latestDraw(history);
  if (!latest || !latest.poolAfter) return void 0;
  return Math.max(0, UPGRADE_POOL_THRESHOLD - latest.poolAfter);
}
function buildGate(history, opts = {}) {
  const latest = latestDraw(history);
  const upgradeWindow = isUpgradeWindow(history);
  const windowPicks = opts.windowPicks ?? 2;
  const offWindowPicks = opts.offWindowPicks ?? 1;
  return {
    upgradeWindow,
    poolAfter: latest?.poolAfter,
    gapToUpgrade: upgradeGap(history),
    suggestedPicks: upgradeWindow ? windowPicks : offWindowPicks,
    skipped: false
  };
}
function buildCost(picks, additional = false, multiple = 1) {
  const perPick = PICK_COST + (additional ? ADDITIONAL_COST : 0);
  return { perPick, additional, multiple, total: picks * perPick * multiple };
}
function computePickFeatures(numbers, prevDraw) {
  const front = [...numbers.slice(0, 5)].sort((a, b) => a - b);
  const back = numbers.slice(5, 7);
  const sum = front.reduce((a, b) => a + b, 0);
  const range = front[front.length - 1] - front[0];
  const oddCount = front.filter((n) => n % 2 === 1).length;
  let consecutivePairs = 0;
  for (let i = 1; i < front.length; i++) if (front[i] - front[i - 1] === 1) consecutivePairs++;
  let tailRepeat = 0;
  for (let i = 0; i < front.length; i++)
    for (let j = i + 1; j < front.length; j++) if (front[i] % 10 === front[j] % 10) tailRepeat++;
  const birthdayCount = front.filter((n) => n <= 31).length;
  const bigCount = front.filter((n) => n >= 32).length;
  let crowding = 0;
  if (birthdayCount >= 5) crowding += 25;
  else if (birthdayCount === 4) crowding += 15;
  else if (birthdayCount === 3) crowding += 5;
  if (consecutivePairs >= 2) crowding += 20;
  else if (consecutivePairs === 1) crowding += 10;
  if (tailRepeat >= 2) crowding += 15;
  else if (tailRepeat === 1) crowding += 8;
  if (sum >= 80 && sum <= 100) crowding += 25;
  else if (sum >= 70 && sum < 80) crowding += 12;
  if (bigCount === 0) crowding += 15;
  if (prevDraw) {
    const repeat = front.filter((n) => prevDraw.front.includes(n)).length;
    if (repeat >= 2) crowding += 10;
  }
  const backOdd = back.filter((n) => n % 2 === 1).length;
  if (backOdd === 1) crowding += 2;
  return {
    sum,
    range,
    oddCount,
    consecutivePairs,
    birthdayCount,
    bigCount,
    tailRepeat,
    crowdingScore: Math.min(100, crowding)
  };
}
function isParamsCompliant(numbers, params) {
  const f = computePickFeatures(numbers);
  if (params.sumMin || params.sumMax) {
    if (f.sum < params.sumMin || f.sum > params.sumMax) return false;
  }
  if (params.rangeMin || params.rangeMax) {
    if (f.range < params.rangeMin || f.range > params.rangeMax) return false;
  }
  if (params.odd.length && !params.odd.includes(f.oddCount)) return false;
  if (params.consecutive.length && !params.consecutive.includes(f.consecutivePairs)) return false;
  return true;
}
function addPick(records, targetDate, numbers, params, now = /* @__PURE__ */ new Date()) {
  const existing = records.find((r) => r.targetDate === targetDate);
  if (existing?.status === "verified") {
    throw new Error("\u8BE5\u671F\u5DF2\u5F00\u5956,\u4E0D\u80FD\u4FEE\u6539");
  }
  if (existing) {
    const dup = existing.picks.findIndex((p) => JSON.stringify(p) === JSON.stringify(numbers));
    if (dup >= 0) return { records, pickIndex: -1, alreadyExists: true };
    return {
      records: records.map((r) => r.targetDate === targetDate ? { ...r, picks: [...r.picks, numbers] } : r),
      pickIndex: existing.picks.length,
      alreadyExists: false
    };
  }
  const rec = {
    targetDate,
    periodId: "",
    picks: [numbers],
    params,
    createdAt: now.toISOString(),
    status: "pending"
  };
  return { records: [...records, rec], pickIndex: 0, alreadyExists: false };
}
function removePick(records, targetDate, pickIndex) {
  const idx = records.findIndex((r) => r.targetDate === targetDate);
  if (idx < 0) return { records, removed: false };
  const rec = records[idx];
  if (rec.status === "verified") throw new Error("\u8BE5\u671F\u5DF2\u5F00\u5956,\u4E0D\u80FD\u4FEE\u6539");
  if (pickIndex < 0 || pickIndex >= rec.picks.length) return { records, removed: false };
  const picks = rec.picks.filter((_, i) => i !== pickIndex);
  const updated = picks.length === 0 ? records.filter((_, i) => i !== idx) : records.map((r, i) => i === idx ? { ...r, picks } : r);
  return { records: updated, removed: true };
}

// services/lottoService.ts
var parseCSV = (csvText) => {
  if (!csvText) return [];
  const lines = csvText.split("\n").filter((line) => line.trim() && !line.startsWith("id"));
  return lines.map((line) => {
    const parts = line.split(",");
    if (parts.length < 9) return null;
    const row = {
      id: parts[0],
      date: parts[1],
      front: parts.slice(2, 7).map((n) => parseInt(n)),
      back: parts.slice(7, 9).map((n) => parseInt(n))
    };
    if (parts.length >= 11) {
      row.prize1 = parseInt(parts[9]) || 0;
      row.prize2 = parseInt(parts[10]) || 0;
    }
    const numOrUndef = (s) => {
      if (s === void 0 || s.trim() === "") return void 0;
      const v = parseInt(s);
      return isNaN(v) ? void 0 : v;
    };
    if (parts.length >= 12) {
      row.poolAfter = numOrUndef(parts[11]);
    }
    if (parts.length >= 17) {
      row.prize3 = numOrUndef(parts[12]) ?? 0;
      row.prize4 = numOrUndef(parts[13]) ?? 0;
      row.prize5 = numOrUndef(parts[14]) ?? 0;
      row.prize6 = numOrUndef(parts[15]) ?? 0;
      row.prize7 = numOrUndef(parts[16]) ?? 0;
    }
    return row;
  }).filter((d) => d !== null);
};

// guess_api.ts
var RECORDS_FILE = "guess_records.json";
var CSV_FILE = "history.csv";
var API_PORT = 3012;
var EMPTY_PARAMS = {
  sumMin: 0,
  sumMax: 0,
  rangeMin: 0,
  rangeMax: 0,
  consecutive: [],
  frontRepeat: [],
  backRepeat: [],
  odd: []
};
function loadRecords() {
  try {
    return JSON.parse(readFileSync(RECORDS_FILE, "utf8"));
  } catch {
    return [];
  }
}
function saveRecords(records) {
  writeFileSync(RECORDS_FILE, JSON.stringify(records, null, 2), "utf8");
}
function loadHistory() {
  try {
    return parseCSV(readFileSync(CSV_FILE, "utf8"));
  } catch {
    return [];
  }
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}
function send(res, code, data) {
  const payload = JSON.stringify(data);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}
function fillPeriodId(records) {
  const missing = records.find((r) => r.periodId === "" && r.status === "pending");
  if (!missing) return records;
  const hist = loadHistory();
  if (hist.length === 0) return records;
  return records.map((r) => r.targetDate === missing.targetDate ? { ...r, periodId: nextPeriodId(hist[0].id) } : r);
}
var server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname === "/api/guess/add") {
      const body = await readJson(req);
      const targetDate = typeof body.targetDate === "string" && body.targetDate ? body.targetDate : currentOpenDate();
      const numbers = Array.isArray(body.numbers) ? body.numbers.map(Number) : null;
      if (!numbers || numbers.length !== 7) {
        return send(res, 400, { ok: false, error: "numbers \u5FC5\u987B\u4E3A 7 \u4E2A\u6570\u5B57" });
      }
      try {
        const params = body.params && typeof body.params === "object" ? body.params : EMPTY_PARAMS;
        const { records: next, pickIndex, alreadyExists } = addPick(loadRecords(), targetDate, numbers, params);
        const filled = fillPeriodId(next);
        const hist = loadHistory();
        const enriched = hist.length === 0 ? filled : filled.map((r) => r.targetDate === targetDate ? {
          ...r,
          gate: r.gate ?? buildGate(hist, { windowPicks: 2, offWindowPicks: 1 }),
          cost: buildCost(r.picks.length),
          pickFeatures: r.picks.map((p) => computePickFeatures(p, hist[0])),
          paramsCompliance: r.picks.map((p) => isParamsCompliant(p, r.params))
        } : r);
        saveRecords(enriched);
        const rec = enriched.find((r) => r.targetDate === targetDate);
        return send(res, 200, {
          ok: true,
          targetDate,
          pickIndex,
          picks: rec?.picks.length ?? 0,
          alreadyExists
        });
      } catch (e) {
        return send(res, 409, { ok: false, error: e.message });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/guess/remove") {
      const body = await readJson(req);
      const targetDate = String(body.targetDate ?? "");
      const pickIndex = Number(body.pickIndex);
      if (!targetDate || Number.isNaN(pickIndex)) {
        return send(res, 400, { ok: false, error: "targetDate/pickIndex \u5FC5\u586B" });
      }
      try {
        const { records: next, removed } = removePick(loadRecords(), targetDate, pickIndex);
        saveRecords(next);
        const rec = next.find((r) => r.targetDate === targetDate);
        return send(res, 200, { ok: true, removed, picks: rec?.picks.length ?? 0 });
      } catch (e) {
        return send(res, 409, { ok: false, error: e.message });
      }
    }
    if (url.pathname === "/health") {
      const recs = loadRecords();
      return send(res, 200, { ok: true, records: recs.length, file: RECORDS_FILE });
    }
    return send(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    return send(res, 400, { ok: false, error: e.message });
  }
});
server.listen(API_PORT, () => {
  console.log(`[guess-api] \u5DF2\u542F\u52A8 :${API_PORT} (/api/guess/add, /api/guess/remove, /health)`);
});
