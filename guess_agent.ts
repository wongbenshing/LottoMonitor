// 竞猜定时智能体（**只做定时，不再监听端口**）
// 每日 10:00:下期竞猜序列为空 → AI 选号(默认 2 组)写入 guess_records.json
// 每 5 分钟:history.csv 有新开奖 → 验证 pending 序列并回填奖金
//
// 2026-11-30 拆分（用户要求减少常驻服务）：
//   - 定时部分 → crontab 单次执行（带 --once，跑完即退，不占常驻内存）
//   - 写入 API → 独立成 guess_api.ts（不 import LLM，常驻仅 ~20MB）
//   crontab 用法：
//     0 10 * * *  cd /Projects/lottomonitor && flock -n /tmp/guess.lock node --import tsx guess_agent.ts --once --pick
//     */5 * * * * cd /Projects/lottomonitor && flock -n /tmp/guess.lock node --import tsx guess_agent.ts --once --verify
import { readFileSync, writeFileSync } from 'node:fs';

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GuessRecord, GuessParams, LottoDraw } from './types';
import { nextOpenDate, nextPeriodId, verifyRecord, computeBestParams, addPick, removePick, currentOpenDate, isDrawDay, resolveDailyTarget, isMarketClosed, buildGate, buildCost, computePickFeatures, isParamsCompliant } from './services/guessCore';
import { parseCSV } from './services/lottoService';

// node 运行时 process.env.API_KEY 需手动从 .env.local 加载(与 vite define 行为一致: ← GEMINI_API_KEY)
// ⚠ 必须在 import deepseekService 之前执行:其模块顶层 const API_KEY = process.env.API_KEY 在 import 时求值
try {
  const envRaw = readFileSync('.env.local', 'utf8');
  const env: Record<string, string> = {};
  for (const line of envRaw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  process.env.API_KEY = env.GEMINI_API_KEY ?? env.API_KEY ?? process.env.API_KEY ?? '';
} catch {
  console.warn('[guess] 未找到 .env.local,API_KEY 可能为空');
}

// 动态导入:确保 API_KEY 已注入
const { getSmartAnalysis } = await import('./services/deepseekService');

const RECORDS_FILE = 'guess_records.json'; // 项目根,nginx alias 直读
const CSV_FILE = 'history.csv';            // 项目根(nginx alias 直读的就是它)

let lastDailyRunDate = '';

function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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

/** 每日 10:00:按 resolveDailyTarget 决定是否生成、生成哪一期("今天不是开奖日"才生成) */
async function dailyPick(now: Date): Promise<void> {
  const today = fmtDate(now);
  if (lastDailyRunDate === today) return;
  const records = loadRecords();
  const targetDate = resolveDailyTarget(now, records.map(r => r.targetDate));
  if (!targetDate) {
    lastDailyRunDate = today; // 今天不生成:先记账,避免 30s 轮询重复判定
    if (isDrawDay(now) && !records.some(r => r.targetDate === today)) {
      console.warn(`[guess] ${today} 是开奖日且今晚这期没有自动号(按规则不补生成,等非开奖日为下一期选号)`);
    }
    return;
  }
  lastDailyRunDate = today; // 先记账防并发重入

  const history = loadHistory();
  if (history.length === 0) throw new Error('history 为空');
  const params = computeBestParams(history);
  // v1.4 奖池闸门(软建议):升档窗口 2 组,非窗口降为 1 组
  const gate = buildGate(history, { windowPicks: 2, offWindowPicks: 1 });
  const pickCount = gate.suggestedPicks;
  const poolText = gate.poolAfter ? `${(gate.poolAfter / 1e8).toFixed(3)}亿` : '未知';
  console.log(`[guess] ${today} 奖池闸门: ${gate.upgradeWindow
    ? `升档窗口(上期奖池 ${poolText} ≥8亿,本期三至七等奖升档)→ 建议 ${pickCount} 组`
    : `非升档窗口(上期奖池 ${poolText},距 8 亿差 ${gate.gapToUpgrade ? (gate.gapToUpgrade / 1e4).toFixed(0) + '万' : '未知'})→ 建议 ${pickCount} 组(降注控制绝对亏损)`}`);

  const res = await getSmartAnalysis(
    history, params.sumMin, params.sumMax, params.rangeMin, params.rangeMax,
    params.consecutive, params.frontRepeat, params.backRepeat, params.odd,
    pickCount, // v1.4: 由奖池闸门决定的注数
  );
  const picks = (res.recommendations ?? []).filter(r => Array.isArray(r) && r.length === 7);
  if (picks.length === 0) { lastDailyRunDate = ''; throw new Error('AI 返回空选号'); }

  const rec: GuessRecord = {
    targetDate,
    periodId: nextPeriodId(history[0].id),
    picks,
    params,
    createdAt: now.toISOString(),
    status: 'pending',
    // ===== v1.3 数据项:成本口径 / 号码特征 / 建议参数合规 / 闸门决策 / 策略标签 =====
    cost: buildCost(picks.length),
    pickFeatures: picks.map(p => computePickFeatures(p, history[0])),
    paramsCompliance: picks.map(p => isParamsCompliant(p, params)),
    gate,
    strategy: 'ai',
  };
  saveRecords([...loadRecords(), rec]);
  console.log(`[guess] ${today} 10:00 竞猜已生成:${targetDate}(${rec.periodId}) ${picks.length}组: ${JSON.stringify(picks)}`);
  console.log(`[guess] 特征: ${rec.pickFeatures!.map(f => `和值${f.sum}/极差${f.range}/奇${f.oddCount}/拥挤度${f.crowdingScore}`).join(' | ')};建议参数合规: ${JSON.stringify(rec.paramsCompliance)}`);
}

/** 每 5 分钟:新开奖验证(history.csv 中 targetDate 已开奖的 pending → verified);休市目标期 → failed */
function verifyPending(history: LottoDraw[]): void {
  const records = loadRecords();
  let changed = false;
  const today = fmtDate(new Date());
  const updated = records.map(r => {
    if (r.status !== 'pending') return r;
    const draw = history.find(d => d.date === r.targetDate);
    if (!draw) {
      // 休市日不开奖:该目标期永远不会有开奖数据 → 直接作废,否则「目标开奖日」会被这条永久 pending 挡住
      if (isMarketClosed(r.targetDate)) {
        changed = true;
        console.log(`[guess] 作废 ${r.targetDate}: 该日彩票休市无开奖(2026 国庆休市 10-01~10-04),标记 failed`);
        return { ...r, status: 'failed' as const };
      }
      // 非休市却迟迟等不到开奖数据:只告警(可能是爬虫漏抓,别自作主张作废)
      if (r.targetDate < today) {
        const lagDays = Math.round((Date.parse(today) - Date.parse(r.targetDate)) / 86400000);
        if (lagDays >= 3) console.warn(`[guess] ${r.targetDate} 已过 ${lagDays} 天仍无开奖数据,保持 pending(检查 history.csv/爬虫)`);
      }
      return r;
    }
    changed = true;
    const v = verifyRecord(r, draw);
    console.log(`[guess] 验证 ${r.targetDate}: 开奖${draw.id}, 中奖${v.results?.filter(x => x.tier).length ?? 0}/${v.picks.length}组, 奖金¥${v.totalPrize ?? 0}`);
    if (v.dataIncomplete) {
      // v1.3: 缺字段不再静默按默认档结算,显式告警(固定奖缺失=数据问题,浮动奖缺失=可能无人中奖)
      const missingFixed = ['prize3', 'prize4', 'prize5', 'prize6', 'prize7']
        .filter(k => !((draw as unknown as Record<string, number>)[k] ?? 0));
      const missingFloat = ['prize1', 'prize2']
        .filter(k => !((draw as unknown as Record<string, number>)[k] ?? 0));
      console.warn(`[guess] ⚠ ${r.targetDate}(第${draw.id}期)开奖奖金字段缺失: `
        + `固定奖[${missingFixed.join(',') || '无'}] 浮动奖[${missingFloat.join(',') || '无'}] `
        + `→ 记录已标 dataIncomplete,金额可能不完整(检查 history.csv / lotto-update 抓取)`);
    }
    return v;
  });
  if (changed) saveRecords(updated);
}

// ============ 运行模式 ============
// --once --pick    : 只跑一次选号后退出（crontab 10:00 用）
// --once --verify  : 只跑一次开奖验证后退出（crontab 每 5 分钟用）
// --once           : 两个都跑一次后退出
// 无参数            : 旧行为，常驻 30s 轮询（保留以便回滚；线上已不用）
const ARGV = process.argv.slice(2);
const ONCE = ARGV.includes('--once');
const ONLY_PICK = ARGV.includes('--pick');
const ONLY_VERIFY = ARGV.includes('--verify');

async function runOnce(): Promise<void> {
  const now = new Date();
  const doPick = ONLY_PICK || (!ONLY_PICK && !ONLY_VERIFY);
  const doVerify = ONLY_VERIFY || (!ONLY_PICK && !ONLY_VERIFY);
  if (doPick) {
    console.log(`[guess] 选号开始 ${now.toISOString()}`);
    await dailyPick(now).catch(e => console.error('[guess] 选号失败(等下次重试):', e));
    console.log('[guess] 选号结束');
  }
  if (doVerify) {
    try {
      verifyPending(loadHistory());
      console.log('[guess] 开奖验证结束');
    } catch (e) {
      console.error('[guess] 验证失败:', e);
    }
  }
}

if (ONCE) {
  runOnce().then(() => process.exit(0)).catch(e => {
    console.error('[guess] --once 执行异常:', e);
    process.exit(1);
  });
} else {
  setInterval(() => {
    const now = new Date();
    if (now.getHours() === 10 && now.getMinutes() < 2) {
      dailyPick(now).catch(e => console.error('[guess] 选号失败(下次轮询重试):', e));
    }
    if (now.getMinutes() % 5 === 0) {
      try { verifyPending(loadHistory()); } catch (e) { console.error('[guess] 验证失败:', e); }
    }
  }, 30_000);
  console.log(`[guess] 轮询模式已启动 ${new Date().toISOString()}：每日10:00选号、每5分钟验证开奖，数据文件=${RECORDS_FILE}`);
  console.log('[guess] 提示：写入 API 已拆到 guess_api.ts（:3012），本进程不监听端口');
}
