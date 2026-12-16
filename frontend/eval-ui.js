'use strict';
/* 评测体系界面。数据仍走 /__api__/samples|cases|evals|monitor|experiments。
   示例记录带 example:true，不当成线上指标。 */

const EVAL_VIEWS = ['overview', 'observe', 'offline', 'online', 'cases'];
const LAYERS = [
  {id:'intent', loop:'agent', name:'意图理解', symptom:'用户要的是字段或口径，回答跑到了别的问题上', fix:'调整 Prompt、补充 few-shot、澄清追问策略', owner:'Agent 研发'},
  {id:'planning', loop:'agent', name:'规划与路由', symptom:'该调的工具只调了一个，或步骤顺序颠倒', fix:'优化任务拆解策略、修正 Skill 描述', owner:'Agent 研发'},
  {id:'tool', loop:'agent', name:'工具/Skill 执行', symptom:'参数传错、返回解析失败、工具报错', fix:'修 Skill 实现、补充参数校验', owner:'Skill 开发者'},
  {id:'context', loop:'agent', name:'上下文与记忆', symptom:'多轮之后忘了用户最初的约束', fix:'优化上下文压缩、引入结构化状态', owner:'Agent 研发'},
  {id:'knowledge', loop:'agent', name:'知识与数据', symptom:'口径理解错误，或检索到过期说明', fix:'更新知识库、修正检索策略', owner:'知识运营'},
  {id:'model', loop:'agent', name:'基座模型能力', symptom:'换一个模型之后，同类错误消失', fix:'升级模型、任务降维、引入专家知识', owner:'算法'},
  {id:'rubric', loop:'eval', name:'评测标准本身', symptom:'Agent 的做法合理，是 Rubric 把对的判成了错', fix:'修正 Rubric、更新评测集', owner:'评测负责人'},
];
const LAYER_META = [
  {id:'e2e', title:'端到端', ownerHint:'产品 / 业务', focus:'用户最终拿到的回答能不能用'},
  {id:'planning', title:'过程 · 规划层', ownerHint:'Agent 研发', focus:'是否识别步骤、顺序是否合理'},
  {id:'capability', title:'过程 · 能力层', ownerHint:'Skill 开发者', focus:'工具参数、返回是否完整'},
  {id:'knowledge', title:'过程 · 知识层', ownerHint:'知识运营', focus:'口径是否说得准'},
];
const GATE_LABEL = {must:'必过', bonus:'加分', veto:'一票否决'};
const DECISION_LABEL = {release:'放行', block:'阻断', pending:'待人工'};
const SOURCE_LABEL = {sample:'观测样本', feedback:'线上反馈', monitor:'在线监控和巡检', rule:'业务规则挖掘', random:'随机真实样本'};
const POOL_LABEL = {good:'Good Case', bad:'Bad Case'};
const ASSET_LABEL = {golden:'黄金集', challenge:'挑战集', error:'错题集', mixed:'混合', '': '未沉淀'};

const evalState = {
  gen: 0,
  samples: [], cases: [], caseStats: null, suites: [], runs: [],
  queries: [], monRuns: [], settings: {intervalSec:0, autoEnabled:false}, alerts: [], experiments: [],
  selectedSampleId: null, selectedSpan: 0, obsKeyword: '', obsStatus: '',
  selectedSuiteId: null, selectedItemId: null, pendingRubrics: null,
  selectedRunId: null, compareRunId: null, runVersion: '', runTrials: '1',
  selectedCaseId: null, layerPick: '',
  ruleKeyword: '', ruleToolFail: true, ruleHits: null,
  onlineTab: 'patrol',
  caseSource: '', casePool: '', caseStatus: '',
  suiteLayer: '', suiteAsset: '',
  readOnly: false,
  busy: '', statusLine: '', timer: null,
  pContract: '', vContract: '',
};

function evalToast(msg){ if (typeof samplesToast === 'function') samplesToast(msg); }
function ev(s){ return (typeof esc === 'function') ? esc(s) : String(s ?? ''); }
function badge(cls, text){ return '<span class="eb ' + cls + '">' + ev(text) + '</span>'; }
function exMark(o){ return o && o.example ? badge('ex', '示例') : ''; }
function pct(x){ if (x == null || !isFinite(Number(x))) return '—'; return Math.round(Number(x) * 100) + '%'; }
function opts(pairs, cur){
  return pairs.map(function(p){
    return '<option value="' + ev(p[0]) + '"' + (String(p[0]) === String(cur) ? ' selected' : '') + '>' + ev(p[1]) + '</option>';
  }).join('');
}
function selectedOf(list, id, key){
  key = key || 'id';
  return (list || []).find(function(x){ return x && x[key] === id; }) || null;
}

function layerOf(c){
  if (c && c.layer) return LAYERS.find(function(x){ return x.id === c.layer; }) || null;
  return null;
}
function layerToCategory(layer){
  if (layer === 'intent') return 'intent';
  if (layer === 'tool') return 'tool_failure';
  if (layer === 'context') return 'context';
  if (layer === 'planning' || layer === 'knowledge' || layer === 'model') return 'harness';
  return '';
}
function displayLayer(c){
  const hit = layerOf(c);
  if (hit) return hit.name;
  const cat = (c && c.category) || '';
  if (cat === 'intent') return '意图理解（旧分类）';
  if (cat === 'tool_failure') return '工具/Skill 执行（旧分类）';
  if (cat === 'context') return '上下文与记忆（旧分类）';
  if (cat === 'harness') return '其他 Harness 异常（旧分类）';
  return '未归因';
}

async function evalJson(url, opts){
  const resp = await fetch(url, Object.assign({cache:'no-store'}, opts || {}));
  const js = await resp.json().catch(function(){ return null; });
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js;
}

function ensureSelection(){
  const samples = evalState.samples;
  if (!selectedOf(samples, evalState.selectedSampleId)){
    const ex = samples.find(function(s){ return s.example && s.traceDetail; });
    evalState.selectedSampleId = (ex || samples[0] || {}).id || null;
    evalState.selectedSpan = 0;
  }
  if (!selectedOf(evalState.suites, evalState.selectedSuiteId)){
    evalState.selectedSuiteId = (evalState.suites.find(function(s){ return s.id === 'ex-suite-e2e'; }) || evalState.suites[0] || {}).id || null;
    evalState.pendingRubrics = null;
  }
  const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
  const items = (suite && suite.items) || [];
  if (!selectedOf(items, evalState.selectedItemId)) evalState.selectedItemId = (items[0] || {}).id || null;
  if (!selectedOf(evalState.runs, evalState.selectedRunId)){
    evalState.selectedRunId = (evalState.runs.find(function(r){ return r.id === 'ex-run-v2'; }) || evalState.runs[0] || {}).id || null;
  }
  if (!evalState.compareRunId || !selectedOf(evalState.runs, evalState.compareRunId)){
    const other = evalState.runs.find(function(r){ return r.id !== evalState.selectedRunId; });
    evalState.compareRunId = other ? other.id : '';
  }
  if (!selectedOf(evalState.cases, evalState.selectedCaseId)){
    evalState.selectedCaseId = (evalState.cases.find(function(c){ return c.id === 'ex-case-monitor'; }) || evalState.cases[0] || {}).id || null;
  }
}

function caseStatsFromList(cases){
  const byPool = {good:0, bad:0, unset:0};
  const byAsset = {golden:0, challenge:0, error:0, unset:0};
  let pending = 0;
  (cases || []).forEach(function(c){
    if (c.pool === 'good' || c.pool === 'bad') byPool[c.pool]++; else byPool.unset++;
    if (byAsset[c.asset] != null) byAsset[c.asset]++; else byAsset.unset++;
    if ((c.status || 'pending') === 'pending') pending++;
  });
  return {caseCount: (cases || []).length, pendingCount: pending, byPool: byPool, byAsset: byAsset};
}
async function evalLoadStatic(){
  const names = ['samples','cases','evals','monitor','experiments'];
  const files = await Promise.all(names.map(function(n){
    return fetch('data/' + n + '.json', {cache:'no-store'}).then(function(r){
      if (!r.ok) throw new Error('data/' + n + '.json');
      return r.json();
    });
  }));
  return {
    samples: files[0].samples || [],
    cases: files[1].cases || [],
    caseStats: caseStatsFromList(files[1].cases || []),
    suites: files[2].suites || [],
    runs: files[2].runs || [],
    queries: files[3].queries || [],
    monRuns: files[3].runs || [],
    settings: files[3].settings || {intervalSec:0, autoEnabled:false},
    alerts: files[3].alerts || [],
    experiments: files[4].experiments || [],
  };
}
function evalApplyStore(pack){
  evalState.samples = pack.samples;
  evalState.cases = pack.cases;
  evalState.caseStats = pack.caseStats;
  evalState.suites = pack.suites;
  evalState.runs = pack.runs;
  evalState.queries = pack.queries;
  evalState.monRuns = pack.monRuns;
  evalState.settings = pack.settings;
  evalState.alerts = pack.alerts;
  evalState.experiments = pack.experiments;
  ensureSelection();
}
async function evalReload(){
  const gen = ++evalState.gen;
  let pack = null;
  let readOnly = false;
  try {
    const results = await Promise.all([
      evalJson('/__api__/samples'),
      evalJson('/__api__/cases'),
      evalJson('/__api__/evals'),
      evalJson('/__api__/monitor'),
      evalJson('/__api__/experiments'),
    ]);
    pack = {
      samples: results[0].samples || [],
      cases: results[1].cases || [],
      caseStats: results[1].stats || caseStatsFromList(results[1].cases || []),
      suites: results[2].suites || [],
      runs: results[2].runs || [],
      queries: results[3].queries || [],
      monRuns: results[3].runs || [],
      settings: results[3].settings || {intervalSec:0, autoEnabled:false},
      alerts: results[3].alerts || [],
      experiments: results[4].experiments || [],
    };
  } catch (e) {
    pack = await evalLoadStatic();
    readOnly = true;
  }
  if (gen !== evalState.gen) return;
  evalState.readOnly = readOnly;
  evalApplyStore(pack);
  if (typeof evalsState !== 'undefined'){
    evalsState.suites = evalState.suites;
    evalsState.runs = evalState.runs;
    evalsState.selectedSuiteId = evalState.selectedSuiteId;
  }
  evalRender();
  evalSyncTimer();
}

function evalOnView(){ evalReload().catch(function(e){ evalToast('加载失败：' + e.message); }); }
function evalMaybeRefresh(){
  if (EVAL_VIEWS.indexOf(document.body.dataset.view) >= 0) evalOnView();
}

function normCalls(raw){
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') return Object.keys(raw).map(function(k){ return Object.assign({toolUseId:k}, raw[k]); });
  return [];
}
function firstText(obj, keys){
  if (!obj || typeof obj !== 'object') return '';
  for (let i = 0; i < keys.length; i++){
    const v = obj[keys[i]];
    if (v == null || v === '') continue;
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
  }
  return '';
}
function spansForSample(sample){
  const detail = (sample && sample.traceDetail) || {};
  if (Array.isArray(detail.spans) && detail.spans.length) return detail.spans;
  if ((detail.modelCalls && normCalls(detail.modelCalls).length) || normCalls(detail.toolCalls).length) return spansFromParts(sample, detail);
  return spansFromTools(sample);
}
function spansFromParts(sample, detail){
  const dur = Number((sample.traceSummary && sample.traceSummary.duration_ms) || sample.elapsedMs || 0);
  const mcs = Array.isArray(detail.modelCalls) ? detail.modelCalls : [];
  const tcs = normCalls(detail.toolCalls);
  const n = Math.max(1, mcs.length + tcs.length);
  const slot = dur > 0 ? Math.max(200, Math.round(dur / n)) : 1000;
  const spans = [{
    id:'root', parentId:'', depth:0, kind:'agent', name:'一轮对话',
    durationMs: dur || slot * n, offsetMs:0,
    status: sample.status === 'success' ? 'ok' : 'error',
    input: sample.query || '', output: detail.reply || sample.answer || '',
    attributes:{traceId: sample.traceId || '', sessionId: sample.sessionId || '', agentCode: sample.agentCode || ''},
    events:[],
  }];
  let cursor = 0;
  mcs.forEach(function(mc, i){
    spans.push({
      id:'mc' + i, parentId:'root', depth:1, kind:'generation',
      name:'模型调用 ' + (mc.turn || (i + 1)) + (mc.model ? (' · ' + mc.model) : ''),
      durationMs: slot, offsetMs: cursor, status:'ok',
      input: firstText(mc, ['input','prompt','request','messages']),
      output: firstText(mc, ['output','content','reasoning_content','response']),
      attributes:{model: mc.model || '', turn: mc.turn || i + 1},
      events:[],
    });
    cursor += slot;
  });
  tcs.forEach(function(tc, i){
    const ok = tc.success !== false && tc.is_error !== true;
    spans.push({
      id:'tc' + i, parentId:'root', depth:1, kind:'tool',
      name: tc.tool || tc.name || tc.tool_name || ('工具 ' + (i + 1)),
      durationMs: slot, offsetMs: cursor, status: ok ? 'ok' : 'error',
      input: firstText(tc, ['input','arguments','args','params']),
      output: firstText(tc, ['output','result','content','response']),
      attributes:{tool: tc.tool || tc.name || '', success: tc.success},
      events: ok ? [] : [{name:'工具失败', status:'error', detail: String(tc.error || tc.message || '')}],
    });
    cursor += slot;
  });
  return spans;
}
function spansFromTools(sample){
  const tools = Array.isArray(sample.tools) ? sample.tools : [];
  const dur = Number(sample.elapsedMs || 0);
  const n = Math.max(1, tools.length + (sample.thinking ? 1 : 0));
  const slot = dur > 0 ? Math.max(200, Math.round(dur / n)) : 800;
  const spans = [{
    id:'root', parentId:'', depth:0, kind:'agent', name:'一轮对话（样本摘要）',
    durationMs: dur || slot * n, offsetMs:0,
    status: sample.status === 'success' ? 'ok' : 'error',
    input: sample.query || '', output: sample.answer || '',
    attributes:{traceId: sample.traceId || '', note:'还没有轨迹接口返回的 modelCalls / toolCalls'},
    events:[],
  }];
  let cursor = 0;
  if (sample.thinking){
    spans.push({id:'th', parentId:'root', depth:1, kind:'generation', name:'思考过程', durationMs:slot, offsetMs:cursor, status:'ok', input:sample.query || '', output:sample.thinking, attributes:{}, events:[]});
    cursor += slot;
  }
  tools.forEach(function(t, i){
    const ok = t.success !== false;
    spans.push({
      id:'tool' + i, parentId:'root', depth:1, kind:'tool', name:t.tool || ('工具 ' + (i + 1)),
      durationMs: Number(t.durationMs || slot), offsetMs: cursor, status: ok ? 'ok' : 'error',
      input: t.toolUseId ? ('toolUseId ' + t.toolUseId) : '',
      output: t.success === false ? '失败' : (t.success === true ? '成功' : '未知'),
      attributes:{tool: t.tool || '', success: t.success},
      events: ok ? [] : [{name:'工具失败', status:'error', detail:''}],
    });
    cursor += Number(t.durationMs || slot);
  });
  return spans;
}

function filteredSamples(){
  const kw = (evalState.obsKeyword || '').trim().toLowerCase();
  const st = evalState.obsStatus || '';
  return evalState.samples.filter(function(s){
    if (st && s.status !== st) return false;
    if (!kw) return true;
    const blob = [s.query, s.answer, s.context, s.constraints, s.rubricNote, s.versionLabel, s.traceId, s.sessionId].join('\n').toLowerCase();
    return blob.indexOf(kw) >= 0;
  });
}

function realSamples(){ return evalState.samples.filter(function(s){ return !s.example; }); }

function behaviorStats(samples){
  const tools = {};
  const contracts = {};
  let withTool = 0, noTool = 0, steps = 0, stepN = 0, slow = 0;
  samples.forEach(function(s){
    const ts = Array.isArray(s.tools) ? s.tools : [];
    if (ts.length) withTool++; else noTool++;
    if (Number(s.elapsedMs) > 60000) slow++;
    const c = s.contract || 'unknown';
    contracts[c] = (contracts[c] || 0) + 1;
    ts.forEach(function(t){ const n = t.tool || '（未命名）'; tools[n] = (tools[n] || 0) + 1; });
    const st = s.traceSummary;
    if (st && st.steps != null && isFinite(Number(st.steps))){ steps += Number(st.steps); stepN++; }
  });
  return {tools: tools, contracts: contracts, withTool: withTool, noTool: noTool, slow: slow, avgSteps: stepN ? (steps / stepN) : null};
}

function obsListHtml(){
  const items = filteredSamples();
  if (!items.length) return '<li class="meta">没有匹配的样本。对话页每轮结束会写入本机样本。</li>';
  return items.map(function(s){
    const on = s.id === evalState.selectedSampleId ? ' on' : '';
    return '<li class="' + on + '" data-act="select-sample" data-id="' + ev(s.id) + '">' +
      exMark(s) + ' ' + badge(s.status === 'success' ? 'ok' : 'bad', s.status === 'success' ? '成功' : (s.status === 'stopped' ? '停止' : '失败')) +
      '<div class="q">' + ev((s.query || '（无问题）').slice(0, 80)) + '</div>' +
      '<div class="meta">' + ev(s.versionLabel || s.agentCode || '') + (s.traceId ? (' · ' + ev(s.traceId)) : '') + '</div></li>';
  }).join('');
}

function filteredCases(){
  return evalState.cases.filter(function(c){
    if (evalState.caseSource && c.source !== evalState.caseSource) return false;
    if (evalState.casePool === 'unset'){
      if (c.pool === 'good' || c.pool === 'bad') return false;
    } else if (evalState.casePool && c.pool !== evalState.casePool) return false;
    if (evalState.caseStatus && (c.status || 'pending') !== evalState.caseStatus) return false;
    return true;
  });
}
function filteredSuites(){
  return evalState.suites.filter(function(s){
    if (evalState.suiteLayer && (s.layer || 'e2e') !== evalState.suiteLayer) return false;
    if (evalState.suiteAsset && (s.asset || '') !== evalState.suiteAsset) return false;
    return true;
  });
}
function sortBy(list, key){
  return (list || []).slice().sort(function(a, b){ return String(b[key] || '').localeCompare(String(a[key] || '')); });
}
function when(s){ return s ? String(s).replace('T', ' ').slice(0, 16) : ''; }
function clip(s, n){ s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }
function caseStatusLabel(st){
  if (st === 'attributed') return '已归因';
  if (st === 'ignored') return '已忽略';
  return '待归因';
}
function sampleStatusLabel(st){
  if (st === 'success') return '成功';
  if (st === 'stopped') return '停止';
  return '失败';
}
function openAlerts(){ return (evalState.alerts || []).filter(function(a){ return a && a.status !== 'acked'; }); }
function pendingCases(){
  return evalState.cases.filter(function(c){ return (c.status || 'pending') === 'pending'; });
}
function layerMeta(id){ return LAYER_META.find(function(x){ return x.id === (id || 'e2e'); }) || LAYER_META[0]; }

function renderOverview(){
  const pending = pendingCases();
  const alerts = openAlerts();
  const runs = sortBy(evalState.runs, 'startedAt').slice(0, 6);
  const realRuns = evalState.monRuns.filter(function(r){ return !r.example && r.status === 'done'; });
  const patrolRuns = sortBy(realRuns.length ? realRuns : evalState.monRuns.filter(function(r){ return r.status === 'done'; }), 'startedAt');
  const latestPatrol = patrolRuns[0] || null;
  const patrolFails = latestPatrol ? (latestPatrol.results || []).filter(function(r){ return r.verdict === 'fail' || r.status === 'failure' || r.status === 'error'; }) : [];
  const failedSamples = realSamples().filter(function(s){ return s.status && s.status !== 'success'; });
  const realPatrolFails = realRuns.length ? patrolFails.length : 0;
  const anomalyCount = alerts.length + realPatrolFails + failedSamples.length;
  let html = '<div class="wb">';
  html += '<div class="stats">';
  html += statBtn('cases', pending.length, '待归因', '还没写明问题出在哪一层', '');
  html += statBtn('offline', runs.length ? (DECISION_LABEL[(runs[0].decision)] || '回测') : '—', '最近回测', runs[0] ? (when(runs[0].startedAt) + ' · ' + (runs[0].versionLabel || '')) : '还没有回测记录', '');
  html += statBtn('online', anomalyCount, '监控异常', '告警、巡检失败、失败样本', 'data-tab="patrol"');
  html += statBtn('observe', evalState.samples.length, '可检索轨迹', '本机样本，含示例 ' + (evalState.samples.length - realSamples().length) + ' 条', '');
  html += '</div>';
  html += '<div class="queues">';
  html += '<section class="pane"><h2>待归因 <span>' + pending.length + '</span></h2><div class="body">';
  if (!pending.length) html += '<div class="empty">没有待归因的 Case。</div>';
  else html += pending.slice(0, 6).map(function(c){
    const snap = c.snapshot || {};
    return qItem('data-go="cases" data-case="' + ev(c.id) + '"',
      exMark(c) + ' ' + badge('wait', SOURCE_LABEL[c.source] || c.source),
      clip(snap.query || c.note || c.id, 72),
      (POOL_LABEL[c.pool] || '未分池') + ' · ' + when(c.createdAt));
  }).join('');
  if (pending.length) html += '<button type="button" class="btn small" data-act="go" data-go="cases">打开 Case 池</button>';
  html += '</div></section>';
  html += '<section class="pane"><h2>最近回测 <span>' + evalState.runs.length + '</span></h2><div class="body">';
  if (!runs.length) html += '<div class="empty">还没有回测。到离线评测选一个评测集再跑。</div>';
  else html += runs.map(function(r){
    const d = r.decision || 'pending';
    return qItem('data-go="offline" data-run="' + ev(r.id) + '"',
      exMark(r) + ' ' + badge(d === 'release' ? 'ok' : (d === 'block' ? 'bad' : 'wait'), DECISION_LABEL[d] || d),
      (r.versionLabel || r.id) + ' · ' + (r.suiteName || ''),
      when(r.startedAt) + ' · 通过率 ' + pct(r.summary && r.summary.passRate));
  }).join('');
  if (runs.length) html += '<button type="button" class="btn small" data-act="go" data-go="offline">打开离线评测</button>';
  html += '</div></section>';
  html += '<section class="pane"><h2>监控异常</h2><div class="body">';
  if (!alerts.length && !patrolFails.length && !failedSamples.length){
    html += '<div class="empty">没有未确认告警，最近一次巡检也没有失败样本。</div>';
  }
  alerts.slice(0, 4).forEach(function(a){
    html += qItem('data-go="online" data-tab="metrics"', badge('bad', '告警'), a.message || '告警', when(a.createdAt || a.at || ''));
  });
  if (latestPatrol && patrolFails.length){
    html += '<div class="meta">' + (latestPatrol.example ? '示例巡检，不是已经发生的线上报警。' : '最近一次本机巡检。') + '</div>';
    patrolFails.slice(0, 4).forEach(function(one){
      html += qItem('data-go="online" data-tab="patrol"',
        exMark(latestPatrol) + ' ' + badge('bad', '巡检失败'),
        clip(one.query || '', 72),
        clip(one.verdictReason || '', 80));
    });
  }
  if (failedSamples.length){
    html += qItem('data-go="observe"', badge('bad', '失败样本'), failedSamples.length + ' 条未标示例的失败或停止样本', '在观测里按状态筛「失败」');
  }
  html += '<button type="button" class="btn small" data-act="jump" data-go="online" data-tab="patrol">打开在线评测</button>';
  html += '</div></section>';
  html += '<section class="pane"><h2>进入模块</h2><div class="body mods">';
  html += modLink('observe', '观测基建', '检索并还原一次任务的轨迹', evalState.samples.length + ' 条');
  html += modLink('offline', '离线评测 / 回测', '维护评测集和标准，跑回测，对比版本', evalState.suites.length + ' 个集');
  html += modLink('online', '在线评测和在线监控', '巡检、运行指标、告警、本地两次调用', evalState.queries.length + ' 条巡检');
  html += modLink('cases', 'Case 挖掘与归因', '从来源入池，归因，再回流到评测集', evalState.cases.length + ' 条');
  html += '</div></section>';
  html += '</div>';
  html += '<div class="foot-row"><button type="button" class="btn small danger" data-act="delete-examples">删除全部示例数据</button>';
  html += '<span class="limit">只删除标了「示例」的记录。对话写进来的样本会留下。</span></div>';
  html += '</div>';
  return html;
}
function statBtn(view, n, label, sub, extra){
  return '<button type="button" class="stat" data-act="jump" data-go="' + view + '" ' + (extra || '') + '>' +
    '<div class="n">' + ev(String(n)) + '</div><div class="l">' + ev(label) + '</div><div class="s">' + ev(sub) + '</div></button>';
}
function qItem(attrs, badges, title, meta){
  return '<button type="button" class="q-item" data-act="jump" ' + attrs + '>' + badges +
    '<div class="q">' + ev(title) + '</div><div class="meta">' + ev(meta) + '</div></button>';
}
function modLink(view, title, desc, count){
  return '<button type="button" class="mod-link" data-act="go" data-go="' + view + '"><b>' + ev(title) + '</b><span>' + ev(desc) + '</span><em>' + ev(count) + '</em></button>';
}

function renderObserve(){
  const s = selectedOf(evalState.samples, evalState.selectedSampleId);
  const spans = s ? spansForSample(s) : [];
  const span = spans[evalState.selectedSpan] || spans[0] || null;
  const total = spans.reduce(function(m, sp){ return Math.max(m, Number(sp.offsetMs || 0) + Number(sp.durationMs || 0)); }, 1);
  const detail = (s && s.traceDetail) || {};
  const mcs = Array.isArray(detail.modelCalls) ? detail.modelCalls : [];
  const tcs = normCalls(detail.toolCalls);
  const modelOk = mcs.some(function(mc){ return firstText(mc, ['input','prompt','request']) && firstText(mc, ['output','content','reasoning_content','response']); });
  const toolOk = tcs.length > 0 || (s && Array.isArray(s.tools) && s.tools.length > 0);
  return '<div class="wb">' +
    '<div class="page-head"><h2>观测基建</h2><p>按问题、上下文、约束、版本或 traceId 找到一次任务，看模型输入输出和工具调用。</p></div>' +
    '<div class="bench obs">' +
      '<aside class="pane"><h2>轨迹 <span>' + filteredSamples().length + '</span></h2><div class="body">' +
        '<div class="e-form tight"><input id="obsKeyword" type="text" value="' + ev(evalState.obsKeyword) + '" placeholder="问题 / 上下文 / 约束 / 版本 / traceId">' +
        '<select id="obsStatus">' + opts([['','全部状态'],['success','成功'],['failure','失败'],['stopped','停止']], evalState.obsStatus) + '</select></div>' +
        '<ul class="list" id="obsList">' + obsListHtml() + '</ul>' +
      '</div></aside>' +
      '<section class="pane">' + waterfallHtml(s, spans, total) + '</section>' +
      '<aside class="pane stack">' + spanDetailHtml(s, span, modelOk, toolOk) + '</aside>' +
    '</div></div>';
}
function waterfallHtml(s, spans, total){
  if (!s) return '<h2>轨迹</h2><div class="body"><div class="empty">还没有样本。到对话页发一轮，结束后会写入这里。</div></div>';
  const head = '<div class="wf-head"><div>步骤</div><div>耗时</div><div>状态</div><div>0 → ' + (total / 1000).toFixed(1) + 's</div></div>';
  const rows = spans.map(function(sp, i){
    const left = (Number(sp.offsetMs || 0) / total) * 100;
    const width = Math.max(1.2, (Number(sp.durationMs || 0) / total) * 100);
    const kind = sp.kind || 'span';
    return '<div class="wf-row' + (i === evalState.selectedSpan ? ' on' : '') + '" data-act="select-span" data-i="' + i + '">' +
      '<div class="wf-name" style="padding-left:' + ((sp.depth || 0) * 14) + 'px">' + ev(sp.name || kind) + '</div>' +
      '<div>' + (sp.durationMs ? (Number(sp.durationMs) / 1000).toFixed(1) + 's' : '—') + '</div>' +
      '<div>' + badge(sp.status === 'ok' ? 'ok' : 'bad', sp.status === 'ok' ? 'OK' : 'ERROR') + '</div>' +
      '<div class="track"><div class="bar ' + ev(kind) + '" style="left:' + left + '%;width:' + (kind === 'event' ? 8 : width) + (kind === 'event' ? 'px' : '%') + '"></div></div></div>';
  }).join('');
  return '<h2>一次任务 ' + exMark(s) + ' <span class="sub">' + ev(s.traceId || '无 traceId') + '</span></h2><div class="body">' +
    '<div class="task-q">' + ev(s.query || '（无问题）') + '</div>' +
    '<div class="meta">' + ev(sampleStatusLabel(s.status)) + ' · ' + ev(s.versionLabel || s.agentCode || '') +
      (s.elapsedMs != null ? (' · ' + ev(String(s.elapsedMs)) + ' ms') : '') + '</div>' +
    head + rows +
    '<div class="legend"><span><i class="dot" style="background:#f87171"></i>对话</span><span><i class="dot" style="background:#2dd4bf"></i>模型</span><span><i class="dot" style="background:#a78bfa"></i>工具</span><span><i class="dot" style="background:#60a5fa"></i>子步骤</span></div>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="pull-trace"' + (s.example || !s.traceId ? ' disabled' : '') + '>拉取完整轨迹</button>' +
    '<button type="button" class="btn" data-act="sample-to-case">进入 Case 池</button>' +
    '<button type="button" class="btn danger" data-act="delete-sample">删除</button></div>' +
    '<p class="limit">' + (s.example ? '示例轨迹不请求轨迹接口。' : '拉取会请求顶部 BASE 的轨迹接口，把模型输入输出和工具记录写回这条样本。') + '</p>' +
    '</div>';
}
function spanDetailHtml(s, span, modelOk, toolOk){
  if (!s) return '<h2>步骤</h2><div class="body"><div class="empty">选左侧一条样本。</div></div>';
  const attrs = span && span.attributes ? Object.keys(span.attributes).map(function(k){
    return '<div class="kv"><span>' + ev(k) + '</span> ' + ev(typeof span.attributes[k] === 'string' ? span.attributes[k] : JSON.stringify(span.attributes[k])) + '</div>';
  }).join('') : '';
  const events = span && span.events && span.events.length ? span.events.map(function(evn){
    return '<div>' + badge(evn.status === 'error' ? 'bad' : 'wait', evn.name || '事件') + ' ' + ev(evn.detail || '') + '</div>';
  }).join('') : '<div class="meta">无事件</div>';
  const parent = span && span.parentId ? (spansForSample(s).find(function(x){ return x.id === span.parentId; }) || {}).name : '';
  return '<h2>' + ev((span && span.name) || '步骤') + '</h2><div class="body">' +
    '<div class="io"><div class="lbl">父步骤</div><div>' + ev(parent || '（根）') + '</div>' +
    '<div class="lbl">输入</div><pre>' + ev((span && span.input) || '（空）') + '</pre>' +
    '<div class="lbl">输出</div><pre>' + ev((span && span.output) || '（空）') + '</pre>' +
    '<div class="lbl">属性</div>' + (attrs || '<div class="meta">无</div>') +
    '<div class="lbl">事件</div>' + events + '</div>' +
    '<div class="checkline">' + badge(modelOk ? 'ok' : 'wait', modelOk ? '已有模型输入输出' : '还没有完整模型输入输出') +
    ' ' + badge(toolOk ? 'ok' : 'wait', toolOk ? '已有工具记录' : '还没有工具记录') + '</div>' +
    '<div class="e-form"><label>上下文</label><textarea id="obsContext">' + ev(s.context || '') + '</textarea>' +
    '<label>约束</label><textarea id="obsConstraints">' + ev(s.constraints || '') + '</textarea>' +
    '<label>评测备注</label><textarea id="obsRubric">' + ev(s.rubricNote || '') + '</textarea>' +
    '<label>版本</label><input id="obsVersion" type="text" value="' + ev(s.versionLabel || '') + '">' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="save-trace-meta">保存检索字段</button></div>' +
    '<p class="limit">这些字段只用于在本页检索和归因，不会改 Agent。</p></div></div>';
}

function renderOffline(){
  const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
  const items = (suite && suite.items) || [];
  const item = selectedOf(items, evalState.selectedItemId);
  const runs = sortBy(evalState.runs.filter(function(r){ return !suite || r.suiteId === suite.id; }), 'startedAt');
  const run = selectedOf(evalState.runs, evalState.selectedRunId);
  return '<div class="wb">' +
    '<div class="page-head"><h2>离线评测 / 回测</h2><p>评测集是固定的问题和标准。回测只改版本，用来看有没有退步。</p></div>' +
    '<div class="bench off">' +
      '<aside class="pane">' + suiteListHtml() + '</aside>' +
      '<div class="off-main">' +
        '<section class="pane">' + taskHtml(suite, item) + '</section>' +
        '<section class="pane">' + runHtml(suite, runs, run) + '</section>' +
      '</div>' +
    '</div></div>';
}
function suiteListHtml(){
  const suites = filteredSuites();
  let html = '<h2>评测集 <span>' + suites.length + '</span></h2><div class="body">';
  html += '<div class="e-form tight"><select id="suiteLayer">' + opts([['','全部层级']].concat(LAYER_META.map(function(x){ return [x.id, x.title]; })), evalState.suiteLayer) + '</select>' +
    '<select id="suiteAsset">' + opts([['','全部资产'],['golden','黄金集'],['challenge','挑战集'],['error','错题集'],['mixed','混合']], evalState.suiteAsset) + '</select></div>';
  if (!suites.length) html += '<div class="empty">这一层没有评测集。</div>';
  html += '<ul class="list">' + suites.map(function(s){
    const layer = layerMeta(s.layer);
    return '<li class="' + (s.id === evalState.selectedSuiteId ? 'on' : '') + '" data-act="select-suite" data-id="' + ev(s.id) + '">' +
      '<div>' + exMark(s) + ' ' + badge('', ASSET_LABEL[s.asset] || '未分') + ' ' + badge('', layer.title) + '</div>' +
      '<div class="q">' + ev(s.name) + '</div>' +
      '<div class="meta">' + ((s.items || []).length) + ' 个 Task · ' + ev(s.owner || '未填维护方') + '</div></li>';
  }).join('') + '</ul>';
  html += '<div class="e-form"><label>新建评测集</label><input id="newSuiteName" type="text" placeholder="名称">' +
    '<label>层级</label><select id="newSuiteLayer">' + opts(LAYER_META.map(function(x){ return [x.id, x.title + ' · ' + x.focus]; }), 'e2e') + '</select>' +
    '<label>维护方</label><input id="newSuiteOwner" type="text" placeholder="谁对这一层的分数负责">' +
    '<label>资产</label><select id="newSuiteAsset">' + opts([['golden','黄金集'],['challenge','挑战集'],['error','错题集'],['mixed','混合'],['','未指定']], 'golden') + '</select>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="create-suite">创建</button></div>' +
    '<p class="limit">端到端看最终回答能不能用。过程集看规划、工具或口径。挑战集不挡发布，错题集要回归。</p></div></div>';
  return html;
}
function taskHtml(suite, item){
  if (!suite) return '<h2>Task</h2><div class="body"><div class="empty">先在左侧选一个评测集。</div></div>';
  const items = suite.items || [];
  const rubrics = evalState.pendingRubrics || (item && item.rubrics) || [];
  const layer = layerMeta(suite.layer);
  let html = '<h2>' + ev(suite.name) + ' ' + exMark(suite) + ' ' + badge('', suite.kind === 'process' ? '过程' : '端到端') + '</h2><div class="body">';
  html += '<div class="meta">' + ev(layer.title) + ' · ' + ev(suite.owner || '') + ' · ' + ev(ASSET_LABEL[suite.asset] || '未分资产') + '</div>';
  if (suite.note) html += '<p class="limit">' + ev(suite.note) + '</p>';
  if (!items.length) html += '<div class="empty">这个集还没有 Task。</div>';
  else {
    html += '<ul class="list short">' + items.map(function(it){
      return '<li class="' + (item && it.id === item.id ? 'on' : '') + '" data-act="select-item" data-id="' + ev(it.id) + '"><div class="q">' + ev(clip(it.query || it.id, 80)) + '</div></li>';
    }).join('') + '</ul>';
  }
  if (item){
    html += '<div class="e-form"><label>问题 / 输入</label><textarea id="taskQuery">' + ev(item.query || '') + '</textarea>' +
      '<label>初始环境</label><textarea id="taskEnv">' + ev(item.initialEnv || '') + '</textarea>' +
      '<label>参考答案或期望行为</label><textarea id="taskBehavior">' + ev(item.expectedBehavior || item.expectNote || '') + '</textarea>' +
      '<p class="limit">短问题可以写要出现的字段。多步任务写成应调用什么、顺序如何、最终要达成什么。</p>' +
      '<label>自动检查：回答需包含</label><input id="taskContains" type="text" value="' + ev(item.expectContains || '') + '">' +
      '<label>自动检查：期望工具，逗号分隔</label><input id="taskTools" type="text" value="' + ev((item.expectTools || []).join(', ')) + '">' +
      '<label class="check"><input id="taskNotFail" type="checkbox"' + (item.expectNotFail ? ' checked' : '') + '> 期望不要失败</label></div>' +
      '<h3>是/否检查项</h3>' +
      '<p class="limit">每条只回答是或否。必过不过就阻断；一票否决任一条不过就阻断；加分不影响放行。</p>' +
      rubrics.map(function(rb, i){ return rubricEditor(rb, i); }).join('') +
      '<div class="e-actions"><button type="button" class="btn" data-act="add-rubric">加一条</button>' +
      '<button type="button" class="btn primary" data-act="save-item">保存 Task</button>' +
      '<button type="button" class="btn danger" data-act="delete-item">删除 Task</button></div>';
  }
  html += '<div class="e-form"><label>新增 Task</label><textarea id="newTaskQuery" placeholder="问题 / 输入"></textarea>' +
    '<div class="e-actions"><button type="button" class="btn" data-act="create-item">加入这个评测集</button></div></div></div>';
  return html;
}
function rubricEditor(rb, i){
  return '<div class="rubric-row" data-rubric="' + i + '">' +
    '<input data-f="text" type="text" value="' + ev(rb.text || '') + '" placeholder="可以回答是/否的检查项">' +
    '<select data-f="gate">' + opts([['must','必过'],['bonus','加分'],['veto','一票否决']], rb.gate || 'must') + '</select>' +
    '<select data-f="check">' + opts([['manual','人工'],['not_fail','不要失败'],['contains','需包含'],['absent','不应出现'],['tools','需调用工具']], rb.check || 'manual') + '</select>' +
    '<input data-f="expect" type="text" value="' + ev(rb.expect || '') + '" placeholder="期望文字或工具名">' +
    '<button type="button" class="btn small" data-act="drop-rubric" data-i="' + i + '">去掉</button></div>';
}
function runHtml(suite, runs, run){
  const base = (typeof baseClean === 'function') ? baseClean() : '';
  const contract = (chat && chat.cfg && chat.cfg.contract) || 'official';
  const agent = (chat && chat.cfg && chat.cfg.agentCode) || '';
  let html = '<h2>回测</h2><div class="body">';
  if (!suite){ html += '<div class="empty">先选择评测集。</div></div>'; return html; }
  html += '<div class="meta">固定样本：这个集里的 Task。固定标准：开始时快照检查项。固定环境：' + ev(base || '（未填 BASE）') + ' · ' + ev(contract) + ' · ' + ev(agent) + '</div>';
  html += '<div class="e-form"><label>版本标签</label><input id="runVersion" type="text" value="' + ev(evalState.runVersion) + '" placeholder="例如 prompt-v3">' +
    '<label>每个 Task 的试验次数</label><select id="runTrials">' + opts([['1','1 次'],['2','2 次'],['3','3 次']], evalState.runTrials || '1') + '</select></div>';
  html += '<div class="e-actions"><button type="button" class="btn primary" data-act="start-run"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'run' ? '回测进行中…' : '开始回测') + '</button>' +
    '<span class="meta" id="runStatus">' + ev(evalState.statusLine && evalState.busy === 'run' ? evalState.statusLine : '') + '</span></div>';
  html += '<p class="limit">会按 Task 请求当前 BASE。同一题可跑多次，结论用通过率。没有接入发布流程，阻断不会阻止真实上线。挑战集只观察，不当作门禁。</p>';
  html += runBody(runs, run, suite);
  html += '</div>';
  return html;
}
function runBody(runs, run, suite){
  if (!runs.length) return '<div class="empty">这个集还没有回测记录。</div>';
  let html = '<h3>记录与版本对比</h3><div class="e-form tight row2"><div><label>当前</label><select id="pickRun">' + runs.map(function(r){
    return '<option value="' + ev(r.id) + '"' + (run && r.id === run.id ? ' selected' : '') + '>' + ev((r.example ? '示例 · ' : '') + (r.versionLabel || r.id)) + '</option>';
  }).join('') + '</select></div><div><label>对比</label><select id="pickCompare"><option value="">（不对比）</option>' + runs.map(function(r){
    return '<option value="' + ev(r.id) + '"' + (r.id === evalState.compareRunId ? ' selected' : '') + '>' + ev((r.example ? '示例 · ' : '') + (r.versionLabel || r.id)) + '</option>';
  }).join('') + '</select></div></div>';
  if (run) html += decisionHtml(run, suite) + resultTable(run);
  const other = selectedOf(runs, evalState.compareRunId);
  if (run && other && other.id !== run.id) html += compareHtml(other, run);
  return html;
}
function decisionHtml(run, suite){
  const d = run.decision || 'pending';
  const cls = d === 'release' ? 'release' : (d === 'block' ? 'block' : 'pending');
  return '<div class="gate-box ' + cls + '">' + (run.example ? '示例结论 · ' : '') + (DECISION_LABEL[d] || d) +
    '<div class="why">' + ev(run.decisionReason || '') + '</div>' +
    (suite && suite.asset === 'challenge' ? '<div class="why">挑战集不作为发布门禁。</div>' : '') +
    '<div class="why">试验 ' + ev(String(run.trials || 1)) + ' 次 · 通过率 ' + pct(run.summary && run.summary.passRate) + '</div></div>' +
    '<div class="meta">环境记录：' + ev((run.fixed && run.fixed.env) || run.base || '未记录') + '</div>';
}
function resultTable(run){
  const rows = run.results || [];
  if (!rows.length) return '';
  return '<table class="e-table"><thead><tr><th>Task</th><th>通过率</th><th>检查项</th></tr></thead><tbody>' +
    rows.map(function(r){
      const rub = (r.rubricResults || []).map(function(rb){
        return badge(rb.verdict === 'pass' ? 'ok' : (rb.verdict === 'fail' ? 'bad' : 'wait'), (GATE_LABEL[rb.gate] || rb.gate) + ' ' + (rb.verdict === 'pass' ? '是' : (rb.verdict === 'fail' ? '否' : '待人工'))) + ' ' + ev(rb.text || '');
      }).join('<br>');
      const rate = r.passRate != null ? pct(r.passRate) : (r.verdict || '');
      const count = (r.passCount != null && r.trialCount) ? (' ' + r.passCount + '/' + r.trialCount) : '';
      return '<tr><td>' + ev(clip(r.query || '', 80)) + '</td><td>' + ev(rate + count) + '</td><td>' + rub + '</td></tr>';
    }).join('') + '</tbody></table>';
}
function compareHtml(a, b){
  const mapA = {};
  (a.results || []).forEach(function(r){ mapA[r.itemId] = r; });
  return '<h3>对比 ' + ev(a.versionLabel || a.id) + ' → ' + ev(b.versionLabel || b.id) + '</h3>' +
    (a.example && b.example ? '<p class="limit">两次都是示例时，差异只说明记录长什么样。</p>' : '') +
    '<table class="e-table"><thead><tr><th>Task</th><th>' + ev(a.versionLabel || 'A') + '</th><th>' + ev(b.versionLabel || 'B') + '</th></tr></thead><tbody>' +
    (b.results || []).map(function(r){
      const prev = mapA[r.itemId];
      return '<tr><td>' + ev(clip(r.query || '', 48)) + '</td><td>' + pct(prev && prev.passRate) + '</td><td>' + pct(r.passRate) + '</td></tr>';
    }).join('') + '</tbody></table>';
}

function renderOnline(){
  const tab = evalState.onlineTab || 'patrol';
  return '<div class="wb">' +
    '<div class="page-head"><h2>在线评测和在线监控</h2><p>巡检看已知能力有没有退步。监控看调用是否正常、花了多少、任务结构有没有变。</p></div>' +
    '<div class="subtabs">' +
      '<button type="button" data-act="online-tab" data-tab="patrol" class="' + (tab === 'patrol' ? 'on' : '') + '">巡检</button>' +
      '<button type="button" data-act="online-tab" data-tab="metrics" class="' + (tab === 'metrics' ? 'on' : '') + '">监控与告警</button>' +
      '<button type="button" data-act="online-tab" data-tab="compare" class="' + (tab === 'compare' ? 'on' : '') + '">本地对照</button>' +
    '</div>' +
    (tab === 'metrics' ? monitorPane() : tab === 'compare' ? experimentPane() : patrolPane()) +
    '</div>';
}
function patrolPane(){
  const freq = {daily:'每日', hourly:'每小时', manual:'手动'};
  const kind = {core:'核心任务', skill:'Skill 可用性', safety:'安全红线', custom:'自定义'};
  const realRuns = sortBy(evalState.monRuns.filter(function(r){ return !r.example && r.status === 'done'; }), 'startedAt');
  const exRuns = sortBy(evalState.monRuns.filter(function(r){ return r.example; }), 'startedAt');
  let html = '<section class="pane"><h2>固定 Query <span>' + evalState.queries.length + '</span></h2><div class="body">';
  html += '<table class="e-table"><thead><tr><th>巡检项</th><th>频次</th><th>最近结果</th><th></th></tr></thead><tbody>';
  if (!evalState.queries.length) html += '<tr><td colspan="4">还没有固定 Query。</td></tr>';
  evalState.queries.forEach(function(q){
    const last = lastQueryResult(q);
    const verdict = last ? (last.one.verdict || last.one.status || '') : '';
    html += '<tr><td>' + exMark(q) + ' ' + ev(kind[q.patrolKind] || '巡检') +
      '<div class="meta">' + ev(clip(q.query || '', 90)) + '</div>' +
      (q.alertRule ? '<div class="meta">报警条件：' + ev(q.alertRule) + '</div>' : '') +
      '</td><td>' + ev(freq[q.frequency] || q.frequency || '手动') + '</td><td>' +
      (last ? (badge(verdict === 'pass' ? 'ok' : (verdict === 'fail' ? 'bad' : 'wait'), verdict === 'pass' ? '通过' : (verdict === 'fail' ? '失败' : (verdict || '未知'))) + (last.run.example ? ' 示例' : '')) : '—') +
      '</td><td>' +
      (last && verdict === 'fail' ? '<button type="button" class="btn small" data-act="patrol-to-case" data-run="' + ev(last.run.id) + '" data-qid="' + ev(q.id) + '">入池</button> ' : '') +
      '<button type="button" class="btn small danger" data-act="delete-query" data-id="' + ev(q.id) + '">删除</button></td></tr>';
  });
  html += '</tbody></table>';
  html += '<div class="split-form"><div class="e-form"><label>新增固定 Query</label><textarea id="pqQuery" placeholder="固定问题"></textarea>' +
    '<div class="row3"><div><label>类型</label><select id="pqKind">' + opts([['core','核心任务'],['skill','Skill 可用性'],['safety','安全红线'],['custom','自定义']], 'custom') + '</select></div>' +
    '<div><label>频次</label><select id="pqFreq">' + opts([['daily','每日'],['hourly','每小时'],['manual','手动']], 'daily') + '</select></div>' +
    '<div><label>期望包含</label><input id="pqContains" type="text"></div></div>' +
    '<label>样本说明</label><input id="pqSample" type="text" placeholder="这批问题覆盖什么">' +
    '<label>报警条件</label><input id="pqAlert" type="text" placeholder="例如通过率低于 85%">' +
    '<div class="e-actions"><button type="button" class="btn" data-act="add-query">添加</button></div></div>';
  html += '<div class="e-form"><label>立刻跑一遍</label>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="start-patrol"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'patrol' ? '巡检中…' : '立即巡检') + '</button>' +
    '<span id="patrolStatus" class="meta">' + ev(evalState.busy === 'patrol' ? evalState.statusLine : '') + '</span></div>' +
    '<label class="check"><input id="pqAuto" type="checkbox"' + (evalState.settings.autoEnabled ? ' checked' : '') + '> 本页打开时按间隔自动巡检</label>' +
    '<label>间隔秒</label><input id="pqInterval" type="number" value="' + ev(String(evalState.settings.intervalSec || 0)) + '">' +
    '<div class="e-actions"><button type="button" class="btn" data-act="save-settings">保存周期</button></div>' +
    '<p class="limit">周期由这个浏览器页面触发，间隔少于 30 秒不会自动跑。没有服务端任务，告警也不外发。固定问题只能发现已经写进来的退化。</p></div></div>';
  html += patrolBlock('本机巡检记录', realRuns, false);
  if (!realRuns.length) html += '<div class="empty">还没有实测巡检。点「立即巡检」才会请求当前 BASE。</div>';
  if (exRuns.length) html += patrolBlock('示例记录', exRuns, true);
  html += '</div></section>';
  return html;
}
function lastQueryResult(q){
  const runs = sortBy(evalState.monRuns, 'startedAt');
  for (let i = 0; i < runs.length; i++){
    const one = (runs[i].results || []).find(function(r){ return (r.queryId || r.itemId) === q.id; });
    if (one) return {run: runs[i], one: one};
  }
  return null;
}
function patrolBlock(title, runs, example){
  if (!runs.length) return '';
  const run = runs[0];
  const sum = run.summary || {};
  let html = '<h3>' + ev(title) + '</h3><div class="meta">' + when(run.startedAt) + ' · 通过 ' + ev(String(sum.pass || 0)) + ' / 失败 ' + ev(String(sum.fail || 0)) + (example ? ' · 示例' : '') + '</div>';
  const trend = runs.slice().reverse().map(function(r){
    const s = r.summary || {};
    const total = s.total || (r.results || []).length || 1;
    return {key: (r.startedAt || r.id || '').slice(0, 16), n: total, successRate: (s.pass || 0) / total};
  });
  html += (typeof monBarRows === 'function') ? monBarRows(trend, 'successRate') : '';
  html += (run.results || []).map(function(one){
    const bad = one.verdict === 'fail' || one.status === 'failure' || one.status === 'error';
    return '<div class="result-line">' + badge(one.verdict === 'pass' ? 'ok' : (bad ? 'bad' : 'wait'), one.verdict === 'pass' ? '通过' : (bad ? '失败' : (one.verdict || one.status || ''))) +
      ' ' + ev(clip(one.query || '', 100)) +
      '<div class="meta">' + ev(one.verdictReason || '') + '</div>' +
      (bad ? '<button type="button" class="btn small" data-act="patrol-to-case" data-run="' + ev(run.id) + '" data-qid="' + ev(one.queryId || one.itemId || '') + '">失败样本进入 Case 池</button>' : '') +
      '</div>';
  }).join('');
  return html;
}
function monitorPane(){
  const real = realSamples();
  const agg = (typeof monAggFromSamples === 'function') ? monAggFromSamples(real) : {sampleCount: real.length};
  const beh = behaviorStats(real);
  let html = '<section class="pane"><h2>运行指标</h2><div class="body">';
  html += '<p class="limit">只统计没有标示例的本机样本（' + real.length + ' 条）。这不是线上可用性，也不是账单。</p>';
  if (!real.length){
    html += '<div class="empty">还没有实测样本。到对话页跑一轮后再看。不会用示例轨迹填这些数字。</div>';
  } else {
    const toolTotal = (agg.toolSuccessCount || 0) + (agg.toolFailureCount || 0);
    const toolRows = Object.keys(beh.tools).sort(function(a, b){ return beh.tools[b] - beh.tools[a]; }).slice(0, 8);
    html += '<div class="metric-grid">';
    html += metricCol('可用性', [
      [real.length, '样本'], [agg.successCount, '成功'], [agg.failureCount, '失败'],
      [toolTotal ? pct(agg.toolSuccessRate) : '—', '工具成功率'], [beh.slow, '超过 60 秒'],
    ], '超过 60 秒只是本页的展示口径。');
    html += metricCol('成本', [
      [(agg.promptTokensSum || 0) + (agg.completionTokensSum || 0), 'Token 合计'],
      [agg.avgElapsedMs == null ? '—' : agg.avgElapsedMs, '平均耗时 ms'],
      [beh.avgSteps == null ? '—' : beh.avgSteps.toFixed(1), '平均步数'],
    ], 'Token 只来自轨迹里已经写明的 prompt / completion。');
    html += metricCol('行为', [
      [beh.withTool, '有工具调用'], [beh.noTool, '无工具调用'],
    ], toolRows.length ? toolRows.map(function(n){ return n + ' · ' + beh.tools[n]; }).join('，') : '用有没有调工具看任务结构有没有变。');
    html += '</div>';
  }
  const anom = real.length && typeof monDetectAnomalies === 'function' ? monDetectAnomalies(real) : null;
  html += '<div class="e-actions"><button type="button" class="btn" data-act="check-alerts"' + (real.length ? '' : ' disabled') + '>用这些样本检查告警</button>';
  html += '<span class="limit">' + (anom ? ev((anom.messages || []).join('；')) : '告警只写在本机，不外发。样本不够时不会生成。') + '</span></div>';
  html += alertList();
  html += '</div></section>';
  return html;
}
function metricCol(title, pairs, note){
  return '<div class="metric-col"><h3>' + ev(title) + '</h3><div class="mini-metrics">' +
    pairs.map(function(p){ return stat(p[0], p[1]); }).join('') + '</div><p class="limit">' + ev(note) + '</p></div>';
}
function stat(n, l){ return '<div><div class="n">' + ev(String(n)) + '</div><div class="l">' + ev(l) + '</div></div>'; }
function alertList(){
  const alerts = evalState.alerts || [];
  if (!alerts.length) return '<div class="empty">本机还没有告警记录。</div>';
  return '<h3>告警</h3>' + alerts.slice(0, 12).map(function(a){
    return '<div class="result-line">' + ev(a.message || '') + ' ' + badge(a.status === 'acked' ? 'ok' : 'bad', a.status === 'acked' ? '已确认' : '未确认') +
      (a.status === 'acked' ? '' : ' <button type="button" class="btn small" data-act="ack-alert" data-id="' + ev(a.id) + '">确认</button>') + '</div>';
  }).join('');
}
function experimentPane(){
  const list = sortBy(evalState.experiments || [], 'startedAt');
  return '<section class="pane"><h2>同一问题调用两次</h2><div class="body">' +
    '<p class="limit">不是网关分流。AB 是两次结果都展示；影子是第二路只记在这里，不写进对话页。没有流量复制，也没有沙箱隔离。</p>' +
    '<div class="e-form"><label>模式</label><select id="evMode"><option value="ab">AB：两次结果都展示</option><option value="shadow">影子：第二路只记录</option></select>' +
    '<label>名称</label><input id="evName" type="text" placeholder="例如 终答提示对照">' +
    '<label>同一个问题</label><textarea id="evQuery"></textarea>' +
    '<label>期望包含</label><input id="evContains" type="text">' +
    '<label class="check"><input id="evNotFail" type="checkbox" checked> 期望不要失败</label></div>' +
    '<div class="pair">' +
      (typeof expCfgFields === 'function' ? expCfgFields('evP', '主配置') : '') +
      (typeof expCfgFields === 'function' ? expCfgFields('evV', '对照配置') : '') +
    '</div>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="start-exp"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'exp' ? '调用中…' : '开始两次调用') + '</button>' +
    '<span class="meta" id="expStatus">' + ev(evalState.busy === 'exp' ? evalState.statusLine : '') + '</span></div>' +
    (list.length ? '<h3>记录</h3>' + list.slice(0, 8).map(function(e){
      return '<div class="result-line">' + exMark(e) + ' ' + badge('', e.mode === 'shadow' ? '影子' : 'AB') + ' ' + ev(e.name || e.query || '') +
        '<div class="meta">' + ev(e.note || '') + '</div>' +
        '<div class="pair answers"><div><b>主</b><div>' + ev((e.primaryResult && e.primaryResult.answer) || '（无）') + '</div>' +
        '<div class="meta">' + ev((e.primaryResult && e.primaryResult.verdict) || '') + '</div></div>' +
        '<div><b>' + (e.mode === 'shadow' ? '影子（仅记录）' : '对照') + '</b><div>' + ev((e.variantResult && e.variantResult.answer) || '（无）') + '</div>' +
        '<div class="meta">' + ev((e.variantResult && e.variantResult.verdict) || '') + '</div></div></div></div>';
    }).join('') : '<div class="empty">还没有对照记录。</div>') +
    '</div></section>';
}

function renderCases(){
  const list = filteredCases();
  if (!list.some(function(c){ return c.id === evalState.selectedCaseId; })){
    evalState.selectedCaseId = list.length ? list[0].id : null;
    evalState.layerPick = '';
  }
  const c = selectedOf(evalState.cases, evalState.selectedCaseId);
  return '<div class="wb">' +
    '<div class="page-head"><h2>Case 挖掘与归因</h2><p>把反馈、巡检、规则和抽样收进池子，写明问题在哪一层，再决定回流到评测集还是送去回测。</p></div>' +
    '<div class="bench cases">' +
      '<aside class="pane"><h2>Case 池 <span>' + list.length + '</span></h2><div class="body">' +
        '<div class="e-form tight"><select id="fltSource">' + opts([['','全部来源'],['feedback','线上反馈'],['monitor','巡检 / 监控'],['rule','规则'],['random','随机抽样'],['sample','观测样本']], evalState.caseSource) + '</select>' +
        '<select id="fltPool">' + opts([['','全部池'],['bad','Bad Case'],['good','Good Case'],['unset','未分']], evalState.casePool) + '</select>' +
        '<select id="fltStatus">' + opts([['','全部状态'],['pending','待归因'],['attributed','已归因'],['ignored','已忽略']], evalState.caseStatus) + '</select></div>' +
        caseListHtml(list) +
      '</div></aside>' +
      '<section class="pane">' + caseDetailHtml(c) + '</section>' +
      '<aside class="pane">' + intakeHtml() + '</aside>' +
    '</div></div>';
}
function caseListHtml(items){
  if (!items.length) return '<div class="empty">没有符合筛选的 Case。</div>';
  return '<ul class="list">' + items.map(function(c){
    const snap = c.snapshot || {};
    return '<li class="' + (c.id === evalState.selectedCaseId ? 'on' : '') + '" data-act="select-case" data-id="' + ev(c.id) + '">' +
      exMark(c) + ' ' + badge(c.pool === 'good' ? 'good' : (c.pool === 'bad' ? 'poolbad' : ''), POOL_LABEL[c.pool] || '未分') +
      ' ' + badge(c.status === 'attributed' ? 'ok' : (c.status === 'ignored' ? '' : 'wait'), caseStatusLabel(c.status)) +
      '<div class="q">' + ev(clip(snap.query || c.note || c.id, 72)) + '</div>' +
      '<div class="meta">' + ev(SOURCE_LABEL[c.source] || c.source) + ' · ' + ev(displayLayer(c)) + '</div></li>';
  }).join('') + '</ul>';
}
function caseDetailHtml(c){
  if (!c) return '<h2>归因</h2><div class="body"><div class="empty">选择一条 Case。</div></div>';
  const snap = c.snapshot || {};
  const picked = evalState.layerPick || c.layer || '';
  const L = LAYERS.find(function(x){ return x.id === picked; });
  const tools = Array.isArray(snap.tools) ? snap.tools : [];
  let html = '<h2>归因 ' + exMark(c) + '</h2><div class="body">';
  html += '<div class="task-q">' + ev(snap.query || '（无问题）') + '</div>';
  html += '<div class="ans"><b>回答</b> ' + ev(clip(snap.answer || '', 500)) + '</div>';
  html += '<div class="meta">' + ev(SOURCE_LABEL[c.source] || c.source) +
    (snap.traceId ? (' · ' + ev(snap.traceId)) : '') +
    (c.note ? (' · ' + ev(c.note)) : '') + '</div>';
  if (tools.length){
    html += '<div class="meta">工具：' + tools.map(function(t){
      return ev(t.tool || '工具') + (t.success === false ? ' 失败' : (t.success === true ? ' 成功' : ''));
    }).join('，') + '</div>';
  }
  if (c.sampleId || snap.traceId){
    html += '<div class="e-actions"><button type="button" class="btn small" data-act="open-trace">打开轨迹</button></div>';
  }
  html += '<div class="e-form"><label>问题出在哪一层</label><select id="caseLayer">' +
    opts([['','选择一层']].concat(LAYERS.map(function(x){ return [x.id, (x.loop === 'eval' ? '评测标准 · ' : 'Agent · ') + x.name]; })), picked) +
    '</select>';
  html += '<p class="limit" id="layerHint">' + (L ? (ev(L.symptom) + ' 常见处理：' + ev(L.fix) + '。责任方：' + ev(L.owner) + '。') : '先选一层。选好后仍要点保存，规则建议不会自动改这一层。') + '</p>';
  html += '<label>池</label><select id="casePool">' + opts([['','未分'],['good','Good Case'],['bad','Bad Case']], c.pool || '') + '</select>' +
    '<label>回流去向</label><select id="caseAsset">' + opts([['','暂不回流'],['golden','黄金集'],['challenge','挑战集'],['error','错题集']], c.asset || '') + '</select>' +
    '<p class="limit">好案例进黄金集或挑战集，用来标定怎样算好。坏案例进错题集，避免同一错误再出现。</p>' +
    '<label>原因</label><textarea id="caseReason">' + ev(c.reason || '') + '</textarea>' +
    '<label>修复动作</label><textarea id="caseFix">' + ev(c.fixAction || (L && L.fix) || '') + '</textarea>' +
    '<label>责任方</label><input id="caseOwner" type="text" value="' + ev(c.owner || (L && L.owner) || '') + '">' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="save-attr">保存归因</button>' +
    '<button type="button" class="btn" data-act="suggest">写入规则建议</button>' +
    '<button type="button" class="btn" data-act="ignore-case">忽略</button></div>' +
    (c.suggestedReason ? '<p class="limit">规则建议：' + ev(c.suggestedReason) + '。建议只写在建议字段里。</p>' : '') +
    '</div>';
  html += pathsHtml(c);
  html += '</div>';
  return html;
}
function pathsHtml(c){
  if (!c || c.status !== 'attributed') return '<div class="empty">保存归因之后，可以把这条 Case 送去回测，或写进评测集。</div>';
  const step = c.loopStep || '';
  return '<h3>下一步</h3>' +
    '<p class="limit">问题在 Agent 上，就记下修复再送去回测。问题在标准上，就改检查项并把样本补进评测集。回流是手动写入，不会自动发布。</p>' +
    '<div class="e-actions">' +
      '<button type="button" class="btn' + (step === 'fix' ? ' primary' : '') + '" data-act="loop" data-step="fix">记下修复</button>' +
      '<button type="button" class="btn' + (step === 'retest' ? ' primary' : '') + '" data-act="loop" data-step="retest">送去回测</button>' +
      '<button type="button" class="btn' + (step === 'ship' ? ' primary' : '') + '" data-act="loop" data-step="ship">标记待观察</button>' +
      '<button type="button" class="btn' + (step === 'add_sample' ? ' primary' : '') + '" data-act="loop" data-step="add_sample">补进评测集</button>' +
      '<button type="button" class="btn' + (step === 'fix_rubric' ? ' primary' : '') + '" data-act="loop" data-step="fix_rubric">去改检查项</button>' +
      '<button type="button" class="btn' + (step === 'rerun' ? ' primary' : '') + '" data-act="loop" data-step="rerun">去重跑</button>' +
    '</div>' +
    '<div class="meta">当前：' + ev(c.loop === 'eval' ? '改评测' : (c.loop === 'agent' ? '改 Agent' : '未选')) + (step ? (' · ' + ev(step)) : '') + '</div>';
}
function intakeHtml(){
  return '<h2>入池</h2><div class="body">' +
    '<div class="e-form"><label>记下一条反馈</label><textarea id="fbQuery" placeholder="用户原话或问题"></textarea>' +
    '<label>补充</label><textarea id="fbNote"></textarea>' +
    '<div class="e-actions"><button type="button" class="btn" data-act="add-feedback" data-helpful="false">没帮助</button>' +
    '<button type="button" class="btn" data-act="add-feedback" data-helpful="true">有帮助</button></div>' +
    '<p class="limit">反馈只能看到愿意说出来的问题。</p></div>' +
    '<div class="e-form"><label>按规则筛本机样本</label><input id="ruleKeyword" type="text" value="' + ev(evalState.ruleKeyword) + '" placeholder="问题或回答包含">' +
    '<label class="check"><input id="ruleToolFail" type="checkbox"' + (evalState.ruleToolFail ? ' checked' : '') + '> 工具调用失败</label>' +
    '<div class="e-actions"><button type="button" class="btn" data-act="run-rule">筛选</button>' +
    '<button type="button" class="btn" data-act="random-sample">随机抽 1 条</button></div>' +
    '<p class="limit">规则只能命中已经写明的风险。随机抽的是本机样本，不是线上流量。</p>' +
    ruleHitsHtml() + '</div>' +
    '<p class="limit">巡检失败在「在线评测」里入池。观测里的任务用「进入 Case 池」。</p></div>';
}
function ruleHitsHtml(){
  const hits = evalState.ruleHits;
  if (!hits) return '';
  if (!hits.length) return '<div class="empty">没有命中。</div>';
  return hits.slice(0, 8).map(function(s){
    return '<div class="result-line">' + exMark(s) + ' ' + ev(clip(s.query || '', 80)) +
      ' <button type="button" class="btn small" data-act="rule-to-case" data-id="' + ev(s.id) + '">入池</button></div>';
  }).join('');
}

function evalHtml(view){
  const banner = evalState.readOnly
    ? '<div class="readonly">当前没有本机数据接口，只读展示仓库里的示例数据，不能保存或重跑。请运行 python3 server.py 后打开本页。</div>'
    : '';
  if (view === 'overview') return banner + renderOverview();
  if (view === 'observe') return banner + renderObserve();
  if (view === 'offline') return banner + renderOffline();
  if (view === 'online') return banner + renderOnline();
  if (view === 'cases') return banner + renderCases();
  return '';
}
function evalRender(){
  const view = document.body.dataset.view;
  if (EVAL_VIEWS.indexOf(view) < 0) return;
  const root = document.getElementById(view === 'overview' ? 'overviewView' : view === 'observe' ? 'observeView' : view === 'offline' ? 'offlineView' : view === 'online' ? 'onlineView' : 'casesView');
  if (!root) return;
  const active = document.activeElement;
  const aid = active && active.id;
  const pos = active && typeof active.selectionStart === 'number' ? active.selectionStart : null;
  root.innerHTML = evalHtml(view);
  if (aid){
    const el = document.getElementById(aid);
    if (el){
      try { el.focus(); if (pos != null && el.setSelectionRange) el.setSelectionRange(pos, pos); } catch (e) {}
    }
  }
  const pc = document.getElementById('evPContract');
  if (pc) pc.value = evalState.pContract || ((chat && chat.cfg && chat.cfg.contract) || 'official');
  const vc = document.getElementById('evVContract');
  if (vc) vc.value = evalState.vContract || ((chat && chat.cfg && chat.cfg.contract) || 'official');
}

function readRubrics(){
  return Array.from(document.querySelectorAll('[data-rubric]')).map(function(row, i){
    const val = function(name){ const n = row.querySelector('[data-f="' + name + '"]'); return n ? n.value : ''; };
    return {id: 'rb-' + i, text: val('text').trim(), gate: val('gate') || 'must', check: val('check') || 'manual', expect: val('expect') || '', metricId: ''};
  });
}

function aggregateTrials(item, trialResults){
  const passCount = trialResults.filter(function(t){ return t.verdict === 'pass'; }).length;
  const n = trialResults.length;
  const rubrics = item.rubrics || [];
  const rubricResults = rubrics.map(function(rb, idx){
    const cells = trialResults.map(function(t){ return (t.rubricResults || [])[idx] || {verdict:'manual', why:''}; });
    let verdict = 'pass';
    if (cells.some(function(c){ return c.verdict === 'fail'; })) verdict = 'fail';
    else if (cells.some(function(c){ return c.verdict === 'manual'; })) verdict = 'manual';
    return {id: rb.id || '', text: rb.text || '', gate: rb.gate || 'must', verdict: verdict, why: cells.map(function(c){ return c.why; }).filter(Boolean).join(' / ')};
  });
  let verdict = 'unknown';
  if (n && passCount === n) verdict = 'pass';
  else if (trialResults.some(function(t){ return t.verdict === 'fail'; })) verdict = 'fail';
  return {
    itemId: item.id, query: item.query, verdict: verdict, passCount: passCount, trialCount: n,
    passRate: n ? passCount / n : 0,
    verdictReason: (trialResults.find(function(t){ return t.verdictReason; }) || {}).verdictReason || '',
    rubricResults: rubricResults,
  };
}
function decideRuns(results){
  let block = false, pending = false;
  const reasons = [];
  results.forEach(function(res){
    const rubrics = res.rubricResults || [];
    if (!rubrics.length){
      if (res.verdict === 'fail'){ block = true; reasons.push('未通过：' + (res.query || '').slice(0, 40)); }
      else if (res.verdict !== 'pass'){ pending = true; reasons.push('待判定：' + (res.query || '').slice(0, 40)); }
      return;
    }
    rubrics.forEach(function(rb){
      if (rb.gate === 'bonus') return;
      if (rb.verdict === 'fail'){ block = true; reasons.push((rb.gate === 'veto' ? '一票否决' : '必过') + '未过：' + rb.text); }
      else if (rb.verdict === 'manual'){ pending = true; reasons.push((rb.gate === 'veto' ? '一票否决' : '必过') + '待人工：' + rb.text); }
    });
    if (res.verdict === 'fail' && !rubrics.some(function(rb){ return rb.gate !== 'bonus' && rb.verdict === 'fail'; })){
      block = true; reasons.push('自动规则未全部通过：' + (res.query || '').slice(0, 40));
    }
  });
  const decision = block ? 'block' : (pending ? 'pending' : 'release');
  const decisionReason = decision === 'release' ? '必过与一票否决均已通过。加分项不挡发布。' : reasons.slice(0, 6).join('；');
  return {decision: decision, decisionReason: decisionReason};
}

async function patchSample(id, body){
  return evalJson('/__api__/samples/' + encodeURIComponent(id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)});
}
async function patchCase(id, body){
  return evalJson('/__api__/cases/' + encodeURIComponent(id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)});
}

async function startRun(){
  if (evalState.busy) return;
  const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
  if (!suite || !(suite.items || []).length) throw new Error('当前评测集没有 Task');
  const version = (document.getElementById('runVersion') && document.getElementById('runVersion').value || '').trim();
  if (!version) throw new Error('先写版本标签。回测要能看出比的是哪一版。');
  const trials = Math.max(1, Math.min(3, parseInt((document.getElementById('runTrials') && document.getElementById('runTrials').value) || '1', 10) || 1));
  evalState.runVersion = version;
  evalState.runTrials = String(trials);
  if (typeof evalsReplayOne !== 'function') throw new Error('缺少回放函数');
  evalState.busy = 'run';
  evalState.statusLine = '准备回测…';
  evalRender();
  const contract = (chat && chat.cfg && chat.cfg.contract) || 'official';
  const meta = {
    suiteId: suite.id, suiteName: suite.name, versionLabel: version, trials: trials,
    env: state.env || '', base: (typeof baseClean === 'function' ? baseClean() : ''),
    agentCode: chat.cfg.agentCode || '', systemPrompt: chat.cfg.systemPrompt || '', skills: chat.cfg.skills || '',
    contract: contract, status: 'running', example: false,
    fixed: {samples: true, criteria: true, env: (typeof baseClean === 'function' ? baseClean() : '') + ' · ' + contract + ' · ' + (chat.cfg.agentCode || '')},
    criteriaSnapshot: (suite.items || []).map(function(it){ return {id: it.id, query: it.query, rubrics: it.rubrics || [], expectContains: it.expectContains || '', expectTools: it.expectTools || [], expectNotFail: !!it.expectNotFail}; }),
    results: [],
  };
  const created = await evalJson('/__api__/evals/runs', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(meta)});
  const run = created.run;
  const results = [];
  let failed = null;
  try {
    for (let i = 0; i < suite.items.length; i++){
      const item = suite.items[i];
      const trialResults = [];
      for (let t = 0; t < trials; t++){
        evalState.statusLine = 'Task ' + (i + 1) + '/' + suite.items.length + ' · 试验 ' + (t + 1) + '/' + trials;
        const el = document.getElementById('runStatus');
        if (el) el.textContent = evalState.statusLine;
        trialResults.push(await evalsReplayOne(item, {runId: run.id + '-' + i + '-' + t, contract: contract, base: meta.base, agentCode: meta.agentCode, systemPrompt: meta.systemPrompt, skills: meta.skills}));
      }
      results.push(aggregateTrials(item, trialResults));
    }
  } catch (e) {
    failed = e;
  }
  const gate = failed ? {decision:'block', decisionReason: failed.message || String(failed)} : decideRuns(results);
  const pass = results.filter(function(r){ return r.verdict === 'pass'; }).length;
  await evalJson('/__api__/evals/runs/' + encodeURIComponent(run.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    status: failed ? 'error' : 'done', finishedAt: new Date().toISOString(), results: results,
    decision: gate.decision, decisionReason: gate.decisionReason, error: failed ? (failed.message || String(failed)) : '',
    summary: {trials: trials, total: results.length, itemPass: pass, passRate: results.length ? pass / results.length : 0},
  })});
  evalState.busy = '';
  evalState.statusLine = '';
  evalState.selectedRunId = run.id;
  await evalReload();
  if (failed) throw failed;
  evalToast('回测结束：' + (DECISION_LABEL[gate.decision] || gate.decision));
}

async function startPatrol(trigger){
  if (evalState.busy) return;
  if (!evalState.queries.length) throw new Error('先添加固定 Query');
  if (typeof evalsReplayOne !== 'function') throw new Error('缺少回放函数');
  evalState.busy = 'patrol';
  evalState.statusLine = '准备巡检…';
  evalRender();
  const contract = (chat && chat.cfg && chat.cfg.contract) || 'official';
  const meta = {
    trigger: trigger === 'interval' ? 'interval' : 'manual', status: 'running', example: false,
    env: state.env || '', base: (typeof baseClean === 'function' ? baseClean() : ''),
    agentCode: chat.cfg.agentCode || '', systemPrompt: chat.cfg.systemPrompt || '', skills: chat.cfg.skills || '',
    contract: contract, note: '本机巡检，不是网关流量', results: [],
  };
  const created = await evalJson('/__api__/monitor/runs', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(meta)});
  const run = created.run;
  const results = [];
  try {
    for (let i = 0; i < evalState.queries.length; i++){
      const q = evalState.queries[i];
      evalState.statusLine = '巡检 ' + (i + 1) + '/' + evalState.queries.length;
      const el = document.getElementById('patrolStatus');
      if (el) el.textContent = evalState.statusLine;
      const item = {id: q.id, query: q.query, expectContains: q.expectContains || '', expectTools: q.expectTools || [], expectNotFail: q.expectNotFail !== false};
      const one = await evalsReplayOne(item, {runId: run.id, contract: contract, base: meta.base, agentCode: meta.agentCode});
      one.queryId = q.id;
      results.push(one);
    }
  } finally {
    const summary = {
      total: results.length,
      pass: results.filter(function(r){ return r.verdict === 'pass'; }).length,
      fail: results.filter(function(r){ return r.verdict === 'fail'; }).length,
      unknown: results.filter(function(r){ return r.verdict === 'unknown'; }).length,
    };
    summary.score = summary.total ? summary.pass / summary.total : 0;
    await evalJson('/__api__/monitor/runs/' + encodeURIComponent(run.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status:'done', finishedAt: new Date().toISOString(), results: results, summary: summary})});
    evalState.busy = '';
    evalState.statusLine = '';
    await evalReload();
    evalToast('巡检结束：通过 ' + summary.pass + ' / 失败 ' + summary.fail);
  }
}

async function startExp(){
  if (evalState.busy) return;
  const query = (document.getElementById('evQuery').value || '').trim();
  if (!query) throw new Error('先写问题');
  const mode = document.getElementById('evMode').value || 'ab';
  const primary = (typeof expCfgFromForm === 'function') ? expCfgFromForm('evP') : {};
  const variant = (typeof expCfgFromForm === 'function') ? expCfgFromForm('evV') : {};
  if (!primary.agentCode || !variant.agentCode) throw new Error('两组都要填 agentCode');
  const item = {
    id: 'exp-item', query: query,
    expectContains: (document.getElementById('evContains').value || '').trim(),
    expectTools: [],
    expectNotFail: !!(document.getElementById('evNotFail') && document.getElementById('evNotFail').checked),
  };
  evalState.busy = 'exp';
  evalState.pContract = primary.contract;
  evalState.vContract = variant.contract;
  evalRender();
  const created = await evalJson('/__api__/experiments', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    mode: mode, name: (document.getElementById('evName').value || '').trim(), query: query,
    primary: primary, variant: variant, expectContains: item.expectContains, expectNotFail: item.expectNotFail,
    status: 'running', example: false, localOnly: true,
    note: mode === 'shadow' ? '第二路只记录，没有流量复制。' : '两次调用都展示，没有按比例分流。',
  })});
  const exp = created.experiment;
  try {
    evalState.statusLine = mode === 'shadow' ? '先跑主配置…' : '跑第一路…';
    const primaryResult = await evalsReplayOne(item, Object.assign({runId: exp.id + '-p'}, primary));
    evalState.statusLine = mode === 'shadow' ? '再跑影子配置，只记录…' : '跑第二路…';
    const variantResult = await evalsReplayOne(item, Object.assign({runId: exp.id + '-v'}, variant));
    await evalJson('/__api__/experiments/' + encodeURIComponent(exp.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({primaryResult: primaryResult, variantResult: variantResult, status:'done', finishedAt: new Date().toISOString()})});
  } catch (e) {
    await evalJson('/__api__/experiments/' + encodeURIComponent(exp.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status:'error', error: e.message || String(e), finishedAt: new Date().toISOString()})});
    throw e;
  } finally {
    evalState.busy = '';
    evalState.statusLine = '';
    await evalReload();
  }
}

async function ensureAssetSuite(asset, example){
  const found = evalState.suites.find(function(s){ return s.asset === asset && !!s.example === !!example; });
  if (found) return found;
  const names = {golden:'黄金集', challenge:'挑战集', error:'错题集'};
  const created = await evalJson('/__api__/evals/suites', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    name: (example ? '示例' : '回流') + (names[asset] || '评测集'),
    asset: asset, kind: 'e2e', layer: 'e2e', owner: '评测负责人', example: !!example, items: [],
    note: example ? '示例回流' : '从 Case 回流',
  })});
  return created.suite;
}
async function pushCaseToSuite(c, asset){
  const suite = await ensureAssetSuite(asset, !!c.example);
  const snap = c.snapshot || {};
  const created = await evalJson('/__api__/evals/suites/' + encodeURIComponent(suite.id) + '/items', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
    query: snap.query || c.note || '（无问题）',
    expectedBehavior: c.reason || c.note || '',
    expectNote: c.fixAction || '',
    source: 'case', sourceId: c.id, example: !!c.example, expectNotFail: true,
    rubrics: [{id:'', text: c.reason || '修复后不应再出现该问题', gate: c.layer === 'rubric' ? 'must' : 'must', check:'manual', expect:'', metricId:''}],
    metrics: [{id:'', name: c.layer === 'rubric' ? '标准是否判对' : '问题是否复发', note:''}],
  })});
  return {suite: suite, item: created.item};
}

async function evalAct(act, btn){
  try { await evalActInner(act, btn); }
  catch (e) {
    evalState.busy = '';
    evalState.statusLine = '';
    evalToast(e.message || String(e));
    if (document.body && EVAL_VIEWS.indexOf(document.body.dataset.view) >= 0) evalRender();
  }
}
async function evalActInner(act, btn){
  const localAct = {go:1,jump:1,'online-tab':1,'open-trace':1,'select-sample':1,'select-span':1,'select-suite':1,'select-item':1,'select-case':1,'pick-layer':1,'add-rubric':1,'drop-rubric':1,'run-rule':1};
  if (evalState.readOnly && !localAct[act]) throw new Error('当前以静态文件打开，只能查看。写入、回测和巡检需要 python3 server.py。');
  if (act === 'go') { switchView(btn.dataset.go); return; }
  if (act === 'jump') {
    if (btn.dataset.case) evalState.selectedCaseId = btn.dataset.case;
    if (btn.dataset.sample) { evalState.selectedSampleId = btn.dataset.sample; evalState.selectedSpan = 0; }
    if (btn.dataset.run) {
      const run = selectedOf(evalState.runs, btn.dataset.run);
      evalState.selectedRunId = btn.dataset.run;
      if (run && run.suiteId) evalState.selectedSuiteId = run.suiteId;
      evalState.pendingRubrics = null;
    }
    if (btn.dataset.tab) evalState.onlineTab = btn.dataset.tab;
    switchView(btn.dataset.go || 'overview');
    return;
  }
  if (act === 'online-tab') { evalState.onlineTab = btn.dataset.tab || 'patrol'; evalRender(); return; }
  if (act === 'open-trace') {
    const c = selectedOf(evalState.cases, evalState.selectedCaseId);
    if (!c) return;
    let sid = c.sampleId || '';
    const traceId = c.snapshot && c.snapshot.traceId;
    if (!sid && traceId) {
      const hit = evalState.samples.find(function(s){ return s.traceId && s.traceId === traceId; });
      if (hit) sid = hit.id;
    }
    if (sid) { evalState.selectedSampleId = sid; evalState.selectedSpan = 0; }
    switchView('observe');
    return;
  }
  if (act === 'select-sample') { evalState.selectedSampleId = btn.dataset.id; evalState.selectedSpan = 0; evalRender(); return; }
  if (act === 'select-span') { evalState.selectedSpan = Number(btn.dataset.i || 0); evalRender(); return; }
  if (act === 'select-suite') { evalState.selectedSuiteId = btn.dataset.id; evalState.pendingRubrics = null; evalState.selectedItemId = null; ensureSelection(); evalRender(); return; }
  if (act === 'select-item') { evalState.selectedItemId = btn.dataset.id; evalState.pendingRubrics = null; evalRender(); return; }
  if (act === 'select-case') { evalState.selectedCaseId = btn.dataset.id; evalState.layerPick = ''; evalRender(); return; }
  if (act === 'pick-layer') { evalState.layerPick = btn.dataset.layer; evalRender(); return; }
  if (act === 'save-trace-meta') {
    const s = selectedOf(evalState.samples, evalState.selectedSampleId);
    if (!s) return;
    await patchSample(s.id, {
      context: document.getElementById('obsContext').value,
      constraints: document.getElementById('obsConstraints').value,
      rubricNote: document.getElementById('obsRubric').value,
      versionLabel: document.getElementById('obsVersion').value,
    });
    evalToast('检索字段已保存');
    await evalReload();
    return;
  }
  if (act === 'pull-trace') {
    const s = selectedOf(evalState.samples, evalState.selectedSampleId);
    if (!s || !s.traceId || s.example) throw new Error('示例轨迹不请求接口');
    const out = await proxyFetch('GET', '/api/agent/trace/' + encodeURIComponent(s.traceId));
    const text = await out.resp.text();
    const js = (typeof tryJson === 'function' ? tryJson(text) : null) || {};
    if (out.resp.status < 200 || out.resp.status >= 300) throw new Error('轨迹 HTTP ' + out.resp.status);
    const summary = (typeof samplesTraceSummaryFromData === 'function') ? samplesTraceSummaryFromData(js) : null;
    await patchSample(s.id, {
      traceId: js.traceId || s.traceId,
      traceSummary: summary,
      traceDetail: {source:'trace-api', modelCalls: js.modelCalls || [], toolCalls: js.toolCalls || [], messages: js.messages || [], reply: js.reply || ''},
    });
    evalToast('已写入模型调用和工具记录');
    await evalReload();
    return;
  }
  if (act === 'sample-to-case') {
    const s = selectedOf(evalState.samples, evalState.selectedSampleId);
    if (!s) return;
    const js = await casesCreate({
      source:'sample', sampleId:s.id, turnId:s.turnId || '', category:'', status:'pending', pool: s.status === 'success' ? '' : 'bad',
      example: !!s.example, note: s.example ? '来自示例 Trace' : '来自观测基建的 Trace',
      snapshot: (typeof casesSnapshotFromSample === 'function') ? casesSnapshotFromSample(s) : {query:s.query, answer:s.answer, traceId:s.traceId},
    });
    evalToast(js && js.deduped ? '这条样本已经在 Case 池' : '已进入 Case 池');
    if (js && js.case) evalState.selectedCaseId = js.case.id;
    switchView('cases');
    return;
  }
  if (act === 'delete-sample') {
    const s = selectedOf(evalState.samples, evalState.selectedSampleId);
    if (!s) return;
    if (!confirm(s.example ? '删除这条示例样本？' : '删除这条本机样本？')) return;
    await evalJson('/__api__/samples/' + encodeURIComponent(s.id), {method:'DELETE'});
    evalState.selectedSampleId = null;
    await evalReload();
    return;
  }
  if (act === 'add-rubric') {
    evalState.pendingRubrics = readRubrics().concat([{text:'', gate:'must', check:'manual', expect:''}]);
    evalRender();
    return;
  }
  if (act === 'drop-rubric') {
    const all = readRubrics();
    const i = Number(btn.dataset.i);
    all.splice(i, 1);
    evalState.pendingRubrics = all;
    evalRender();
    return;
  }
  if (act === 'save-item') {
    const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
    const item = selectedOf((suite && suite.items) || [], evalState.selectedItemId);
    if (!suite || !item) return;
    const tools = (document.getElementById('taskTools').value || '').split(/[,，]/).map(function(x){ return x.trim(); }).filter(Boolean);
    await evalJson('/__api__/evals/suites/' + encodeURIComponent(suite.id) + '/items/' + encodeURIComponent(item.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      query: document.getElementById('taskQuery').value,
      initialEnv: document.getElementById('taskEnv').value,
      expectedBehavior: document.getElementById('taskBehavior').value,
      expectNote: document.getElementById('taskBehavior').value,
      expectContains: document.getElementById('taskContains').value,
      expectTools: tools,
      expectNotFail: !!document.getElementById('taskNotFail').checked,
      rubrics: readRubrics().filter(function(rb){ return rb.text; }),
      metrics: item.metrics || [],
    })});
    evalState.pendingRubrics = null;
    evalToast('Task 已保存');
    await evalReload();
    return;
  }
  if (act === 'delete-item') {
    const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
    if (!suite || !evalState.selectedItemId) return;
    if (!confirm('删除这个 Task？')) return;
    await evalJson('/__api__/evals/suites/' + encodeURIComponent(suite.id) + '/items/' + encodeURIComponent(evalState.selectedItemId), {method:'DELETE'});
    evalState.selectedItemId = null;
    await evalReload();
    return;
  }
  if (act === 'create-suite') {
    const name = (document.getElementById('newSuiteName').value || '').trim();
    if (!name) throw new Error('先写评测集名称');
    const layer = document.getElementById('newSuiteLayer').value;
    const created = await evalJson('/__api__/evals/suites', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      name: name, layer: layer, kind: layer === 'e2e' ? 'e2e' : 'process',
      owner: document.getElementById('newSuiteOwner').value, asset: document.getElementById('newSuiteAsset').value,
      example: false, items: [],
    })});
    if (created.suite && created.suite.id) evalState.selectedSuiteId = created.suite.id;
    evalToast('已创建评测集');
    await evalReload();
    return;
  }
  if (act === 'create-item') {
    const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
    const query = (document.getElementById('newTaskQuery').value || '').trim();
    if (!suite || !query) throw new Error('先选评测集并填写问题');
    const created = await evalJson('/__api__/evals/suites/' + encodeURIComponent(suite.id) + '/items', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      query: query, expectedBehavior: '', source: 'manual', example: false, expectNotFail: true,
      rubrics: [{text:'本轮没有失败', gate:'must', check:'not_fail', expect:'', metricId:''}],
      metrics: [{name:'是否完成', note:''}],
    })});
    evalState.selectedItemId = created.item && created.item.id;
    await evalReload();
    return;
  }
  if (act === 'start-run') { await startRun(); return; }
  if (act === 'add-query') {
    const query = (document.getElementById('pqQuery').value || '').trim();
    if (!query) throw new Error('先写固定 Query');
    await evalJson('/__api__/monitor/queries', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      query: query, patrolKind: document.getElementById('pqKind').value, frequency: document.getElementById('pqFreq').value,
      sampleDesc: document.getElementById('pqSample').value, alertRule: document.getElementById('pqAlert').value,
      expectContains: document.getElementById('pqContains').value, expectNotFail: true, example: false,
    })});
    evalToast('已添加巡检 Query');
    await evalReload();
    return;
  }
  if (act === 'delete-query') {
    if (!confirm('删除这条固定 Query？')) return;
    await evalJson('/__api__/monitor/queries/' + encodeURIComponent(btn.dataset.id), {method:'DELETE'});
    await evalReload();
    return;
  }
  if (act === 'start-patrol') { await startPatrol('manual'); return; }
  if (act === 'save-settings') {
    const intervalSec = Math.max(0, parseInt(document.getElementById('pqInterval').value || '0', 10) || 0);
    const autoEnabled = !!document.getElementById('pqAuto').checked;
    const js = await evalJson('/__api__/monitor/settings', {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({intervalSec: intervalSec, autoEnabled: autoEnabled})});
    evalState.settings = js.settings || {intervalSec: intervalSec, autoEnabled: autoEnabled};
    evalToast(autoEnabled && intervalSec < 30 ? '已保存。间隔小于 30 秒不会自动跑。' : '周期已保存');
    evalSyncTimer();
    evalRender();
    return;
  }
  if (act === 'patrol-to-case') {
    const run = selectedOf(evalState.monRuns, btn.dataset.run);
    const one = run && (run.results || []).find(function(x){ return (x.queryId || x.itemId) === btn.dataset.qid; });
    if (!one) throw new Error('找不到失败样本');
    const js = await casesCreate({
      source:'monitor', status:'pending', category:'', pool:'bad', example: !!(run.example || one.example),
      note: (run.example ? '来自示例巡检' : '来自本机巡检') + ' ' + (run.startedAt || ''),
      reason: one.verdictReason || '', signalRef: run.id,
      snapshot: {query: one.query || '', answer: one.answer || '', traceId: one.traceId || '', sampleStatus: one.status || '', tools: one.tools || []},
    });
    if (js && js.case) evalState.selectedCaseId = js.case.id;
    evalToast('失败样本已进入 Case 池');
    switchView('cases');
    return;
  }
  if (act === 'check-alerts') {
    const real = realSamples();
    if (typeof monDetectAnomalies !== 'function') return;
    const anom = monDetectAnomalies(real);
    if (anom.insufficient) { evalToast(anom.messages[0]); return; }
    if (anom.ok) { evalToast('未发现异常'); return; }
    await evalJson('/__api__/monitor/alerts', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({alerts: anom.messages.map(function(m){ return {type:'anomaly', message:m, status:'open', source:'manual'}; })})});
    await evalReload();
    return;
  }
  if (act === 'ack-alert') {
    await evalJson('/__api__/monitor/alerts/' + encodeURIComponent(btn.dataset.id), {method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status:'acked'})});
    await evalReload();
    return;
  }
  if (act === 'start-exp') { await startExp(); return; }
  if (act === 'add-feedback') {
    const query = (document.getElementById('fbQuery').value || '').trim();
    if (!query) throw new Error('先写反馈内容');
    const helpful = btn.dataset.helpful === 'true';
    const note = document.getElementById('fbNote').value || '';
    const js = await casesCreate({
      source:'feedback', status:'pending', category:'', pool: helpful ? 'good' : 'bad', example:false,
      note: note || (helpful ? '用户反馈：有帮助' : '用户反馈：没帮助'),
      feedback: {helpful: helpful, text: note},
      snapshot: {query: query, answer: ''},
    });
    if (js && js.case) evalState.selectedCaseId = js.case.id;
    evalToast('反馈已进入 Case 池');
    await evalReload();
    return;
  }
  if (act === 'run-rule') {
    evalState.ruleKeyword = document.getElementById('ruleKeyword').value || '';
    evalState.ruleToolFail = !!document.getElementById('ruleToolFail').checked;
    const kw = evalState.ruleKeyword.trim().toLowerCase();
    evalState.ruleHits = evalState.samples.filter(function(s){
      const blob = ((s.query || '') + '\n' + (s.answer || '')).toLowerCase();
      const toolBad = (s.tools || []).some(function(t){ return t && t.success === false; });
      if (evalState.ruleToolFail && toolBad) return true;
      if (kw && blob.indexOf(kw) >= 0) return true;
      return false;
    });
    evalRender();
    return;
  }
  if (act === 'rule-to-case') {
    const s = selectedOf(evalState.samples, btn.dataset.id);
    if (!s) return;
    const js = await casesCreate({
      source:'rule', sampleId:s.id, status:'pending', category:'', pool:'bad', example: !!s.example,
      note: '本机规则命中' + (evalState.ruleKeyword ? ('：' + evalState.ruleKeyword) : '：工具失败'),
      snapshot: (typeof casesSnapshotFromSample === 'function') ? casesSnapshotFromSample(s) : {query:s.query, answer:s.answer},
    });
    if (js && js.case) evalState.selectedCaseId = js.case.id;
    evalToast('已按规则入池');
    switchView('cases');
    return;
  }
  if (act === 'random-sample') {
    const pool = evalState.samples.filter(function(s){
      return !evalState.cases.some(function(c){ return c.sampleId && c.sampleId === s.id && c.source === 'random'; });
    });
    if (!pool.length) throw new Error('没有可抽的本机样本');
    const s = pool[Math.floor(Math.random() * pool.length)];
    const js = await casesCreate({
      source:'random', sampleId:s.id, status:'pending', category:'', example: !!s.example,
      note: '从本机样本随机抽取。不是线上每周 50 条。',
      snapshot: (typeof casesSnapshotFromSample === 'function') ? casesSnapshotFromSample(s) : {query:s.query},
    });
    if (js && js.case) evalState.selectedCaseId = js.case.id;
    evalToast(s.example ? '抽到的是示例样本，Case 也标成示例' : '已随机入池');
    switchView('cases');
    return;
  }
  if (act === 'save-attr') {
    const c = selectedOf(evalState.cases, evalState.selectedCaseId);
    if (!c) return;
    const layerEl = document.getElementById('caseLayer');
    const layer = (layerEl && layerEl.value) || evalState.layerPick || c.layer || '';
    if (!layer) throw new Error('先选择问题出在哪一层');
    const L = LAYERS.find(function(x){ return x.id === layer; });
    await patchCase(c.id, {
      layer: layer, category: layerToCategory(layer), status:'attributed',
      pool: document.getElementById('casePool').value,
      asset: document.getElementById('caseAsset').value,
      reason: document.getElementById('caseReason').value,
      fixAction: document.getElementById('caseFix').value,
      owner: document.getElementById('caseOwner').value,
      loop: L && L.loop === 'eval' ? 'eval' : 'agent',
    });
    evalToast('归因已保存');
    await evalReload();
    return;
  }
  if (act === 'suggest') {
    const c = selectedOf(evalState.cases, evalState.selectedCaseId);
    if (!c || typeof casesApplyAutoSuggest !== 'function') return;
    await casesApplyAutoSuggest(c);
    evalToast('已写入规则建议，层级没有自动改');
    await evalReload();
    return;
  }
  if (act === 'ignore-case') {
    const c = selectedOf(evalState.cases, evalState.selectedCaseId);
    if (!c) return;
    await patchCase(c.id, {status:'ignored'});
    await evalReload();
    return;
  }
  if (act === 'loop') {
    const c = selectedOf(evalState.cases, evalState.selectedCaseId);
    if (!c) return;
    const step = btn.dataset.step;
    if (step === 'fix' || step === 'ship') {
      await patchCase(c.id, {loop:'agent', loopStep: step, status:'attributed'});
      evalToast(step === 'ship' ? '已标记待观察。本页不能发布到环境，也不能发到 GitHub Pages。' : '已记下修复动作');
      await evalReload();
      return;
    }
    if ((step === 'retest' || step === 'rerun' || step === 'fix_rubric') && c.suiteId) {
      await patchCase(c.id, {loop: step === 'retest' ? 'agent' : 'eval', loopStep: step, status:'attributed'});
      evalState.selectedSuiteId = c.suiteId;
      if (c.itemId) evalState.selectedItemId = c.itemId;
      switchView('offline');
      return;
    }
    const asset = document.getElementById('caseAsset') ? document.getElementById('caseAsset').value : (c.asset || '');
    const useAsset = asset || (c.pool === 'good' ? 'golden' : 'error');
    if (step === 'fix_rubric' && c.suiteId) {
      await patchCase(c.id, {loop:'eval', loopStep: step});
      evalState.selectedSuiteId = c.suiteId;
      evalState.selectedItemId = c.itemId || null;
      switchView('offline');
      return;
    }
    const pushed = await pushCaseToSuite(c, useAsset === 'mixed' ? 'error' : (useAsset || 'error'));
    await patchCase(c.id, {
      loop: step === 'retest' ? 'agent' : 'eval',
      loopStep: step, asset: useAsset, status:'attributed',
      suiteId: pushed.suite.id, itemId: pushed.item.id,
    });
    evalState.selectedSuiteId = pushed.suite.id;
    evalState.selectedItemId = pushed.item.id;
    evalToast('已写入评测集');
    switchView('offline');
  }
  if (act === 'delete-examples') {
    if (!confirm('删除本机数据里所有标了示例的样本、Case、评测集、回测、巡检和实验？对话产生的未标示例数据会留下。')) return;
    const jobs = [];
    evalState.runs.filter(function(r){ return r.example; }).forEach(function(r){ jobs.push(evalJson('/__api__/evals/runs/' + encodeURIComponent(r.id), {method:'DELETE'})); });
    evalState.suites.filter(function(s){ return s.example; }).forEach(function(s){ jobs.push(evalJson('/__api__/evals/suites/' + encodeURIComponent(s.id), {method:'DELETE'})); });
    evalState.queries.filter(function(q){ return q.example; }).forEach(function(q){ jobs.push(evalJson('/__api__/monitor/queries/' + encodeURIComponent(q.id), {method:'DELETE'})); });
    evalState.monRuns.filter(function(r){ return r.example; }).forEach(function(r){ jobs.push(evalJson('/__api__/monitor/runs/' + encodeURIComponent(r.id), {method:'DELETE'})); });
    evalState.experiments.filter(function(e){ return e.example; }).forEach(function(e){ jobs.push(evalJson('/__api__/experiments/' + encodeURIComponent(e.id), {method:'DELETE'})); });
    evalState.cases.filter(function(c){ return c.example; }).forEach(function(c){ jobs.push(evalJson('/__api__/cases/' + encodeURIComponent(c.id), {method:'DELETE'})); });
    evalState.samples.filter(function(s){ return s.example; }).forEach(function(s){ jobs.push(evalJson('/__api__/samples/' + encodeURIComponent(s.id), {method:'DELETE'})); });
    await Promise.all(jobs);
    evalToast('示例已删除');
    await evalReload();
  }
}

function evalSyncTimer(){
  if (evalState.timer){ clearInterval(evalState.timer); evalState.timer = null; }
  if (!document.body || document.body.dataset.view !== 'online') return;
  const sec = Number(evalState.settings.intervalSec || 0);
  if (!evalState.settings.autoEnabled || !(sec >= 30)) return;
  evalState.timer = setInterval(function(){
    if (document.body.dataset.view !== 'online') { evalSyncTimer(); return; }
    if (evalState.busy) return;
    startPatrol('interval').catch(function(e){ evalToast(e.message || String(e)); });
  }, sec * 1000);
}
function evalClearTimer(){ if (evalState.timer){ clearInterval(evalState.timer); evalState.timer = null; } }

function evalBoot(){
  document.body.addEventListener('click', function(e){
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    if (!btn.closest('.eval-shell')) return;
    evalAct(btn.getAttribute('data-act'), btn);
  });
  document.body.addEventListener('input', function(e){
    if (e.target && e.target.id === 'obsKeyword'){
      evalState.obsKeyword = e.target.value;
      const ul = document.getElementById('obsList');
      if (ul) ul.innerHTML = obsListHtml();
    }
  });
  document.body.addEventListener('change', function(e){
    if (!e.target) return;
    if (e.target.id === 'obsStatus'){ evalState.obsStatus = e.target.value; const ul = document.getElementById('obsList'); if (ul) ul.innerHTML = obsListHtml(); }
    if (e.target.id === 'fltSource'){ evalState.caseSource = e.target.value; evalRender(); }
    if (e.target.id === 'fltPool'){ evalState.casePool = e.target.value; evalRender(); }
    if (e.target.id === 'fltStatus'){ evalState.caseStatus = e.target.value; evalRender(); }
    if (e.target.id === 'suiteLayer'){ evalState.suiteLayer = e.target.value; evalRender(); }
    if (e.target.id === 'suiteAsset'){ evalState.suiteAsset = e.target.value; evalRender(); }
    if (e.target.id === 'caseLayer'){
      evalState.layerPick = e.target.value;
      const L = LAYERS.find(function(x){ return x.id === e.target.value; });
      const hint = document.getElementById('layerHint');
      if (hint) hint.textContent = L ? (L.symptom + ' 常见处理：' + L.fix + '。责任方：' + L.owner + '。') : '先选一层。选好后仍要点保存，规则建议不会自动改这一层。';
      const fix = document.getElementById('caseFix');
      const owner = document.getElementById('caseOwner');
      if (L && fix && !fix.value.trim()) fix.value = L.fix;
      if (L && owner && !owner.value.trim()) owner.value = L.owner;
    }
    if (e.target.id === 'pickRun'){ evalState.selectedRunId = e.target.value; evalRender(); }
    if (e.target.id === 'pickCompare'){ evalState.compareRunId = e.target.value; evalRender(); }
    if (e.target.id === 'evPContract') evalState.pContract = e.target.value;
    if (e.target.id === 'evVContract') evalState.vContract = e.target.value;
    if (e.target.id === 'runVersion') evalState.runVersion = e.target.value;
    if (e.target.id === 'runTrials') evalState.runTrials = e.target.value;
  });
  if (EVAL_VIEWS.indexOf(document.body.dataset.view) >= 0) evalOnView();
}

if (window.pageStateReady && window.pageStateReady.then) window.pageStateReady.then(function(){ evalBoot(); });
else evalBoot();
