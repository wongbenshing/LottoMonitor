// 竞猜写入 API（前端【加入竞猜】/【移出竞猜】的唯一写入通道）
// 2026-11-30 从 guess_agent.ts 拆出：定时任务改由 crontab 跑（选号/验证），
// 这里只保留 HTTP API 常驻。拆分的意义是**不再 import deepseekService(LLM)**——
// 常驻进程内存从 46MB 降到 20MB 上下，且 LLM 依赖只在 crontab 执行选号时加载、跑完即退。
// 运行：pm2 start guess_api.ts --interpreter node --node-args "--import tsx"  （cwd = 项目根）
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GuessRecord, GuessParams, LottoDraw } from './types';
import { nextPeriodId, currentOpenDate, addPick, removePick, buildGate, buildCost, computePickFeatures, isParamsCompliant } from './services/guessCore';
import { parseCSV } from './services/lottoService';

const RECORDS_FILE = 'guess_records.json'; // 项目根,nginx alias 直读
const CSV_FILE = 'history.csv';            // 项目根
const API_PORT = 3012;

const EMPTY_PARAMS: GuessParams = {
  sumMin: 0, sumMax: 0, rangeMin: 0, rangeMax: 0,
  consecutive: [], frontRepeat: [], backRepeat: [], odd: [],
};

function loadRecords(): GuessRecord[] {
  try { return JSON.parse(readFileSync(RECORDS_FILE, 'utf8')) as GuessRecord[]; }
  catch { return []; }
}

function saveRecords(records: GuessRecord[]): void {
  writeFileSync(RECORDS_FILE, JSON.stringify(records, null, 2), 'utf8');
}

function loadHistory(): LottoDraw[] {
  try { return parseCSV(readFileSync(CSV_FILE, 'utf8')); }
  catch { return []; }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) as Record<string, unknown> : {}); }
      catch (e) { reject(e); }
    });
  });
}

function send(res: ServerResponse, code: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

/** 创建时回填 periodId(从 history 最新期号推算),返回最新记录数组 */
function fillPeriodId(records: GuessRecord[]): GuessRecord[] {
  const missing = records.find(r => r.periodId === '' && r.status === 'pending');
  if (!missing) return records;
  const hist = loadHistory();
  if (hist.length === 0) return records;
  return records.map(r => r.targetDate === missing.targetDate
    ? { ...r, periodId: nextPeriodId(hist[0].id) } : r);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/guess/add') {
      const body = await readJson(req);
      const targetDate = typeof body.targetDate === 'string' && body.targetDate
        ? body.targetDate : currentOpenDate();   // v1.1.1: 开奖日当天未开奖 → 今天
      const numbers = Array.isArray(body.numbers) ? (body.numbers as unknown[]).map(Number) : null;
      if (!numbers || numbers.length !== 7) {
        return send(res, 400, { ok: false, error: 'numbers 必须为 7 个数字' });
      }
      try {
        const params = (body.params && typeof body.params === 'object')
          ? body.params as GuessParams : EMPTY_PARAMS;
        const { records: next, pickIndex, alreadyExists } =
          addPick(loadRecords(), targetDate, numbers, params);
        const filled = fillPeriodId(next);
        // v1.3: 手动加入的组同样补特征/成本/闸门,保证归因口径一致
        const hist = loadHistory();
        const enriched = hist.length === 0 ? filled : filled.map(r => r.targetDate === targetDate ? {
          ...r,
          gate: r.gate ?? buildGate(hist, { windowPicks: 2, offWindowPicks: 1 }),
          cost: buildCost(r.picks.length),
          pickFeatures: r.picks.map(p => computePickFeatures(p, hist[0])),
          paramsCompliance: r.picks.map(p => isParamsCompliant(p, r.params)),
        } : r);
        saveRecords(enriched);
        const rec = enriched.find(r => r.targetDate === targetDate);
        return send(res, 200, {
          ok: true, targetDate, pickIndex,
          picks: rec?.picks.length ?? 0, alreadyExists,
        });
      } catch (e) {
        return send(res, 409, { ok: false, error: (e as Error).message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/guess/remove') {
      const body = await readJson(req);
      const targetDate = String(body.targetDate ?? '');
      const pickIndex = Number(body.pickIndex);
      if (!targetDate || Number.isNaN(pickIndex)) {
        return send(res, 400, { ok: false, error: 'targetDate/pickIndex 必填' });
      }
      try {
        const { records: next, removed } = removePick(loadRecords(), targetDate, pickIndex);
        saveRecords(next);
        const rec = next.find(r => r.targetDate === targetDate);
        return send(res, 200, { ok: true, removed, picks: rec?.picks.length ?? 0 });
      } catch (e) {
        return send(res, 409, { ok: false, error: (e as Error).message });
      }
    }
    // 健康检查：crontab 与运维都用它确认进程与数据文件都在
    if (url.pathname === '/health') {
      const recs = loadRecords();
      return send(res, 200, { ok: true, records: recs.length, file: RECORDS_FILE });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, 400, { ok: false, error: (e as Error).message });
  }
});

server.listen(API_PORT, () => {
  console.log(`[guess-api] 已启动 :${API_PORT} (/api/guess/add, /api/guess/remove, /health)`);
});
