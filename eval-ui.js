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

function renderOverview(){
  const realN = realSamples().length;
  const exN = evalState.samples.length - realN;
  return '<div class="eval-page">' +
    '<div class="eval-kicker">评测全览</div>' +
    '<h2>理想评测体系</h2>' +
    '<p class="eval-lead">四块能力，两条闭环。评测体系迭代和 Agent 迭代在 Case 挖掘与归因处咬合，评测集是两边共用的资产。下面的数字来自本机 data 目录。' +
    (exN ? ('其中 ' + exN + ' 条样本标了示例，不计入「有没有在正常工作」。') : '') + '</p>' +
    '<p class="eval-caption">对应白皮书「理想评测体系 · 双闭环持续演进」。点节点会打开对应模块。</p>' +
    '<div class="loops">' +
      '<div class="ring eval"><div class="loop-title">评测体系迭代 Loop</div>' +
        '<div class="meta">让量具自己校准：线上信号进 Case，缺的样本补进评测集，判错的标准改 Rubric，再拿固定评测集回测。</div>' +
        '<button type="button" class="btn" data-act="go" data-go="online">线上评测与在线监控</button>' +
        '<button type="button" class="btn" data-act="go" data-go="cases">信号发现</button>' +
        '<button type="button" class="btn" data-act="go" data-go="offline">补充评测集</button>' +
        '<button type="button" class="btn" data-act="go" data-go="offline">修正 Rubric</button>' +
        '<button type="button" class="btn" data-act="go" data-go="offline">回测（离线评测）</button>' +
      '</div>' +
      '<div class="hub"><div class="loop-title">Case 挖掘与归因</div>' +
        '<div class="meta">两条环的枢纽。先确认问题是否成立，再决定修 Agent 还是修评测标准。</div>' +
        '<button type="button" class="btn primary" data-act="go" data-go="cases">打开 Case 池</button>' +
        '<div class="meta">本机 ' + (evalState.caseStats ? evalState.caseStats.caseCount : evalState.cases.length) + ' 条 · 待归因 ' + ((evalState.caseStats && evalState.caseStats.pendingCount) || 0) + '</div>' +
      '</div>' +
      '<div class="ring agent"><div class="loop-title">Agent 迭代 Loop</div>' +
        '<div class="meta">同一批样本定位到 Agent 本身：改提示、工具或策略，回测确认没有退步，再观察效果。</div>' +
        '<button type="button" class="btn" data-act="go" data-go="cases">Case 评测 / 确认问题成立</button>' +
        '<button type="button" class="btn" data-act="go" data-go="offline">修正流程 / 工具 / 策略</button>' +
        '<button type="button" class="btn" data-act="go" data-go="offline">版本回归</button>' +
        '<button type="button" class="btn" data-act="go" data-go="online">效果对照（本地双次调用）</button>' +
      '</div>' +
    '</div>' +
    '<div class="e-grid three" style="margin-top:14px">' +
      cap('发现问题', '哪里出了问题？什么时候出的？', '在线评测和在线监控', 'online') +
      cap('定位问题', '为什么出问题？是哪一层？', 'Case 挖掘与归因、观测基建', 'cases') +
      cap('驱动演进', '改完是不是真的变好了？', '离线评测，以及上线后的对照', 'offline') +
    '</div>' +
    '<div class="e-card" style="margin-top:12px"><h3>四个模块</h3>' +
    '<p class="eval-caption">对应白皮书模块表。导航顺序按本页约定：观测放在第一位，因为它是地基；文档示意图里它画在最下方。</p>' +
    '<div class="e-grid four">' +
      mod('1', 'Agent 观测基建', '看不看得见？能不能还原现场？', 'observe', 'purple') +
      mod('2', '离线评测 / 回测', '版本变更后有没有退化？', 'offline', 'blue') +
      mod('3', '在线评测和在线监控', '真实运行时表现如何？', 'online', 'teal') +
      mod('4', 'Case 挖掘 & 归因', '发现问题后怎样定位和分派？', 'cases', 'orange') +
    '</div></div>' +
    '<div class="e-card"><h3>沉淀层</h3><div class="sediment">' +
      '<span>可复用的评测标准 · Metrics 与二元 Rubric</span>' +
      '<span>可回流的 Case 资产 · 黄金集 / 挑战集 / 错题集</span>' +
      '<span>支撑版本决策的回归 · 固定样本、固定标准、固定环境</span>' +
    '</div>' +
    '<p class="eval-caption" style="margin-top:8px">评测集是第二条咬合点：体系迭代把它补厚，回测门禁用它挡住已知退化。</p></div>' +
    maturityHtml() +
    '<div class="e-actions"><button type="button" class="btn" data-act="delete-examples">删除全部示例数据</button>' +
    '<span class="meta">示例写在 data/*.json，方便看清结构。删掉之后，对话产生的样本仍会留下。</span></div>' +
    '</div>';
}
function cap(title, q, modName, view){
  return '<button type="button" class="cap" data-act="go" data-go="' + view + '"><b>' + ev(title) + '</b>' + ev(q) + '<div class="meta">' + ev(modName) + '</div></button>';
}
function mod(n, title, q, view, color){
  return '<button type="button" class="cap" data-act="go" data-go="' + view + '" style="border-top:3px solid ' +
    ({purple:'#7c3aed', blue:'#2563eb', teal:'#0f766e', orange:'#ea580c'}[color] || '#94a3b8') + '"><b>' + n + ' ' + ev(title) + '</b><div>' + ev(q) + '</div></button>';
}
function maturityHtml(){
  const rows = [
    ['观测', 'L1', '能查看一次任务的 span、模型输入输出和工具记录，可人工回放。没有环境快照，不能自动判定 outcome。'],
    ['评测集', 'L1', '可以按端到端 / 过程分层维护。示例集是种子，不是线上 Case 自动回流。'],
    ['评测标准', 'L1', 'Rubric 已拆成可回答是/否的必过、加分、一票否决。没有人人一致率、人机一致率统计。'],
    ['回测门禁', 'L1', '可在本页手工跑多次试验并给出放行或阻断。没有接入 CI，阻断也不会阻止真实发布。'],
    ['在线评测', 'L1', '巡检用固定 Query 打当前 BASE。AB 和影子只是调试页双次调用，不是网关分流。'],
    ['在线监控', 'L1', '只用未标示例的本机样本算成功率、耗时、Token 和工具分布。当前非示例样本 ' + realSamples().length + ' 条。'],
    ['Case 挖掘', 'L2 的形状', '四类来源都能送进本机 Case 池。没有线上流量自动挖掘。'],
    ['归因', 'L1', '人工按七层选择，规则建议只写在建议字段。不会自动改 Agent。'],
  ];
  return '<div class="e-card"><h3>成熟度自查 · 本页现状</h3>' +
    '<p class="eval-caption">对应白皮书 L0–L3 自查表。这里写的是这个调用页实际做到的水位，不是业务线的生产成熟度，也不因为载入了示例就升高。</p>' +
    '<table class="e-table"><thead><tr><th>维度</th><th>本页大约</th><th>依据</th></tr></thead><tbody>' +
    rows.map(function(r){ return '<tr><td>' + ev(r[0]) + '</td><td>' + ev(r[1]) + '</td><td>' + ev(r[2]) + '</td></tr>'; }).join('') +
    '</tbody></table>' +
    '<div class="e-grid three" style="margin-top:12px">' +
      '<div class="e-note"><b>只有离线</b><br>评测集回测能挡住已知问题，但线上新问法进不来。本页若只看离线，就会是这种形态。</div>' +
      '<div class="e-note"><b>只有线上</b><br>监控和反馈能看见异常，但没有错题集就不敢改。本页把失败样本送进 Case，再进错题集。</div>' +
      '<div class="e-note"><b>两头都有、中间断了</b><br>文档里最容易误以为完备的形态。本页用 Case 把观测、巡检和评测集接上，接的是本机数据。</div>' +
    '</div></div>';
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
  return '<div class="eval-page">' +
    '<div class="eval-kicker">模块 1 · 地基</div><h2>Agent 观测基建</h2>' +
    '<p class="eval-lead">一次任务要能还原：span 的耗时、状态、父子、输入输出和事件。检索要能按任务、上下文、约束、Rubric 和版本找到它。最小可归因是拿到模型调用的输入输出，以及 Skill / 工具调用记录。</p>' +
    '<p class="eval-caption">对应白皮书「全链路 Trace / Trace 检索」和「一次任务的完整执行链路」。真实轨迹来自已有接口 GET /api/agent/trace/{traceId}；带「示例」的瀑布是结构对照，不会拿这个 traceId 去请求接口。</p>' +
    '<div class="e-split">' +
      '<div class="e-card purple"><h3>Trace 检索</h3>' +
        '<div class="e-form"><label>关键词（问题 / 上下文 / 约束 / Rubric / 版本 / traceId）</label>' +
        '<input id="obsKeyword" type="text" value="' + ev(evalState.obsKeyword) + '" placeholder="过滤本机样本">' +
        '<label>状态</label><select id="obsStatus">' + opts([['','全部'],['success','成功'],['failure','失败'],['stopped','停止']], evalState.obsStatus) + '</select></div>' +
        '<ul class="e-list" id="obsList" style="margin-top:8px">' + obsListHtml() + '</ul></div>' +
      '<div class="e-card">' + waterfallHtml(s, spans, total) + '</div>' +
      '<div>' + spanDetailHtml(s, span, modelOk, toolOk) + '</div>' +
    '</div></div>';
}
function waterfallHtml(s, spans, total){
  if (!s) return '<h3>全链路 Trace</h3><div class="e-note">还没有样本。到对话页发一轮，或保留示例数据查看结构。</div>';
  const head = '<div class="wf-head"><div>SPAN / OBSERVATION</div><div>耗时</div><div>状态</div><div>0 → ' + (total / 1000).toFixed(1) + 's</div></div>';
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
  return '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><h3 style="margin:0">全链路 Trace</h3>' + exMark(s) +
    '<span class="meta">' + ev(s.traceId || '无 traceId') + '</span></div>' +
    '<p class="eval-caption">Trace = 一次任务。Span = 一个可归因步骤。缩进是父子。色条是时间轴。</p>' +
    head + rows +
    '<div class="legend"><span><i class="dot" style="background:#f87171"></i>对话</span><span><i class="dot" style="background:#2dd4bf"></i>模型调用</span><span><i class="dot" style="background:#a78bfa"></i>工具</span><span><i class="dot" style="background:#60a5fa"></i>子步骤</span><span><i class="dot" style="background:#fb923c"></i>事件</span></div>' +
    '<div class="e-actions"><button type="button" class="btn" data-act="pull-trace"' + (s.example || !s.traceId ? ' disabled' : '') + '>拉取完整轨迹</button>' +
    '<button type="button" class="btn" data-act="sample-to-case">进入 Case 池</button>' +
    '<button type="button" class="btn danger" data-act="delete-sample">删除这条样本</button></div>' +
    (s.example ? '<div class="e-note warn">这是示例轨迹，用来对照白皮书的瀑布结构。traceId 不会去请求轨迹接口。</div>' : '<div class="e-note">拉取轨迹会请求当前页面顶部的 BASE。模型输入输出和工具记录写入本机样本，供归因使用。</div>');
}
function spanDetailHtml(s, span, modelOk, toolOk){
  if (!s) return '';
  const attrs = span && span.attributes ? Object.keys(span.attributes).map(function(k){
    return '<div><span class="meta">' + ev(k) + '</span> ' + ev(typeof span.attributes[k] === 'string' ? span.attributes[k] : JSON.stringify(span.attributes[k])) + '</div>';
  }).join('') : '';
  const events = span && span.events && span.events.length ? span.events.map(function(evn){
    return '<div>' + badge('bad', evn.status || 'event') + ' ' + ev(evn.name || '') + ' ' + ev(evn.detail || '') + '</div>';
  }).join('') : '<div class="meta">无事件</div>';
  const parent = span && span.parentId ? (spansForSample(s).find(function(x){ return x.id === span.parentId; }) || {}).name : '';
  return '<div class="e-card purple"><h3>' + ev((span && span.name) || '步骤') + '</h3>' +
    '<div class="io"><div class="lbl">父步骤</div><div>' + ev(parent || '（根）') + '</div>' +
    '<div class="lbl">输入</div><pre>' + ev((span && span.input) || '（空）') + '</pre>' +
    '<div class="lbl">输出</div><pre>' + ev((span && span.output) || '（空）') + '</pre>' +
    '<div class="lbl">属性</div>' + (attrs || '<div class="meta">无</div>') +
    '<div class="lbl">事件</div>' + events + '</div></div>' +
    '<div class="e-card"><h3>最小可归因</h3>' +
    '<div>' + badge(modelOk ? 'ok' : 'wait', modelOk ? '已有模型输入输出' : '还没有完整模型输入输出') + '</div>' +
    '<div style="margin-top:6px">' + badge(toolOk ? 'ok' : 'wait', toolOk ? '已有工具调用记录' : '还没有工具调用记录') + '</div>' +
    '<p class="eval-caption">做不到这两条，Bad Case 只能看到用户说了什么和最后回复了什么。</p></div>' +
    '<div class="e-card"><h3>检索字段</h3><div class="e-form">' +
    '<label>上下文</label><textarea id="obsContext">' + ev(s.context || '') + '</textarea>' +
    '<label>约束</label><textarea id="obsConstraints">' + ev(s.constraints || '') + '</textarea>' +
    '<label>Rubric 备注</label><textarea id="obsRubric">' + ev(s.rubricNote || '') + '</textarea>' +
    '<label>版本</label><input id="obsVersion" type="text" value="' + ev(s.versionLabel || '') + '">' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="save-trace-meta">保存检索字段</button></div></div></div>';
}

function suiteGroups(){
  return LAYER_META.map(function(layer){
    return {layer: layer, suites: evalState.suites.filter(function(s){ return (s.layer || 'e2e') === layer.id; })};
  });
}
function renderOffline(){
  const suite = selectedOf(evalState.suites, evalState.selectedSuiteId);
  const items = (suite && suite.items) || [];
  const item = selectedOf(items, evalState.selectedItemId);
  const runs = evalState.runs.filter(function(r){ return !suite || r.suiteId === suite.id; });
  const run = selectedOf(evalState.runs, evalState.selectedRunId);
  return '<div class="eval-page"><div class="eval-kicker">模块 2 · 变更的门控</div><h2>离线评测 / 回测</h2>' +
    '<p class="eval-lead">评测集由 Task 组成。每个 Task 是三元组：问题、参考答案或 expected behavior、评价标准。评价标准再拆成 Metric，以及可以回答是/否的 Rubric。回测只让版本变化，样本、标准和环境保持不动。</p>' +
    structureHtml() +
    '<div class="e-card blue"><h3>分层与维护方</h3>' +
    '<p class="eval-caption">对应白皮书「端到端与过程」以及商家场景那棵分层树。这里换成 ReactCore 调用页：端到端看最终回答，过程层看规划、工具和口径。挑战集不挡发布，错题集必须回归。</p>' +
    layerTable() + '</div>' +
    '<div class="e-split two"><div class="e-card">' + suiteListHtml() + '</div><div>' + taskHtml(suite, item) + '</div></div>' +
    runHtml(suite, runs, run) +
    '</div>';
}
function structureHtml(){
  return '<div class="e-card blue"><h3>评测集结构</h3>' +
    '<p class="eval-caption">对应白皮书评测集结构图，以及问答 Agent / 长程 Agent 的三元组迁移。本页短问题用「参考答案里要出现的字段」；多步工具调用用 expected behavior，评的是路径而不只是最后一句话。</p>' +
    '<div class="e-grid three">' +
      '<div class="cap"><b>问题</b>用户的提法或任务。短程是一句问话，长程是带步骤的任务。</div>' +
      '<div class="cap"><b>参考答案 / expected behavior</b>短程可以是要包含的句子。长程写成应调用什么、顺序如何、最终环境要达成什么。</div>' +
      '<div class="cap"><b>评价标准</b>先是 Metric，再拆成 Rubric。每条 Rubric 只回答是或否，并标成必过、加分或一票否决。</div>' +
    '</div>' +
    '<table class="e-table" style="margin-top:10px"><thead><tr><th>类型</th><th>回答的问题</th><th>在本项目里</th></tr></thead><tbody>' +
      '<tr><td>端到端评测集</td><td>事有没有办成</td><td>用户是否拿到可用的最终回答（正式契约看 done.answer）</td></tr>' +
      '<tr><td>过程评测集</td><td>中间哪一步出了问题</td><td>规划是否分步、工具参数是否正确、口径是否来自检索</td></tr>' +
    '</tbody></table></div>';
}
function layerTable(){
  if (!evalState.suites.length) return '<div class="e-note">还没有评测集。</div>';
  return '<table class="e-table"><thead><tr><th>层级</th><th>评测集</th><th>关注点</th><th>谁来维护</th><th>资产</th></tr></thead><tbody>' +
    evalState.suites.map(function(s){
      const layer = LAYER_META.find(function(x){ return x.id === (s.layer || 'e2e'); });
      const on = s.id === evalState.selectedSuiteId ? ' class="on click"' : ' class="click"';
      return '<tr' + on + ' data-act="select-suite" data-id="' + ev(s.id) + '"><td>' + ev(layer ? layer.title : s.layer) + '</td><td>' + exMark(s) + ' ' + ev(s.name) + '</td><td>' + ev(s.note || '') + '</td><td>' + ev(s.owner || '') + '</td><td>' + ev(ASSET_LABEL[s.asset] || s.asset || '') + '</td></tr>';
    }).join('') + '</tbody></table>';
}
function suiteListHtml(){
  const groups = suiteGroups();
  let html = '<h3>评测集</h3>';
  groups.forEach(function(g){
    html += '<div class="meta" style="margin-top:8px">' + ev(g.layer.title) + ' · ' + ev(g.layer.ownerHint) + '</div>';
    if (!g.suites.length) html += '<div class="meta">这一层还没有集</div>';
    html += '<ul class="e-list">' + g.suites.map(function(s){
      return '<li class="' + (s.id === evalState.selectedSuiteId ? 'on' : '') + '" data-act="select-suite" data-id="' + ev(s.id) + '"><div>' + exMark(s) + ' ' + badge('', ASSET_LABEL[s.asset] || '未分') + '</div><div class="q">' + ev(s.name) + '</div><div class="meta">' + ((s.items || []).length) + ' 个 Task · ' + ev(s.owner || '') + '</div></li>';
    }).join('') + '</ul>';
  });
  html += '<div class="e-form"><label>新建评测集</label><input id="newSuiteName" type="text" placeholder="名称">' +
    '<label>层级</label><select id="newSuiteLayer">' + opts(LAYER_META.map(function(x){ return [x.id, x.title]; }), 'e2e') + '</select>' +
    '<label>维护方</label><input id="newSuiteOwner" type="text" placeholder="产品 / 业务、Agent 研发、Skill 开发者、知识运营">' +
    '<label>资产</label><select id="newSuiteAsset">' + opts([['', '未指定'],['golden','黄金集'],['challenge','挑战集'],['error','错题集'],['mixed','混合']], 'golden') + '</select>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="create-suite">创建</button></div></div>';
  return html;
}
function taskHtml(suite, item){
  if (!suite) return '<div class="e-card">选择左侧一个评测集。</div>';
  const items = suite.items || [];
  const rubrics = evalState.pendingRubrics || (item && item.rubrics) || [];
  let html = '<div class="e-card blue"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><h3 style="margin:0">' + ev(suite.name) + '</h3>' + exMark(suite) + badge('', suite.kind === 'process' ? '过程' : '端到端') + '</div>' +
    '<p class="eval-caption">' + ev(suite.fixedEnv || '') + '</p>' +
    '<div class="e-actions">' + items.map(function(it){
      return '<button type="button" class="btn small' + (item && it.id === item.id ? ' primary' : '') + '" data-act="select-item" data-id="' + ev(it.id) + '">' + ev((it.query || '').slice(0, 18) || it.id) + '</button>';
    }).join('') + '</div>';
  if (!item){
    html += '<div class="e-note">这个集还没有 Task。</div>';
  } else {
    html += '<div class="e-form"><label>问题 / 输入</label><textarea id="taskQuery">' + ev(item.query || '') + '</textarea>' +
      '<label>初始环境</label><textarea id="taskEnv">' + ev(item.initialEnv || '') + '</textarea>' +
      '<label>参考答案或 expected behavior</label><textarea id="taskBehavior">' + ev(item.expectedBehavior || item.expectNote || '') + '</textarea>' +
      '<label>自动检查：回答需包含（可空）</label><input id="taskContains" type="text" value="' + ev(item.expectContains || '') + '">' +
      '<label>自动检查：期望工具，逗号分隔（可空）</label><input id="taskTools" type="text" value="' + ev((item.expectTools || []).join(', ')) + '">' +
      '<label style="display:flex;gap:6px;align-items:center"><input id="taskNotFail" type="checkbox"' + (item.expectNotFail ? ' checked' : '') + '> 期望不要失败</label></div>' +
      '<h3 style="margin-top:12px">Metric 与 Rubric</h3>' +
      '<div class="meta">必过不过就阻断；一票否决任一条不过就阻断；加分不影响放行。</div>' +
      ((item.metrics || []).length ? '<ul class="meta">' + item.metrics.map(function(m){ return '<li><b>' + ev(m.name) + '</b> ' + ev(m.note || '') + '</li>'; }).join('') + '</ul>' : '<div class="meta">还没有 Metric 名称。保存 Rubric 时会按门禁归到默认指标。</div>') +
      rubrics.map(function(rb, i){ return rubricEditor(rb, i); }).join('') +
      '<div class="e-actions"><button type="button" class="btn" data-act="add-rubric">加一条 Rubric</button>' +
      '<button type="button" class="btn primary" data-act="save-item">保存 Task</button>' +
      '<button type="button" class="btn danger" data-act="delete-item">删除 Task</button></div>';
  }
  html += '<div class="e-form"><label>新增 Task 的问题</label><textarea id="newTaskQuery" placeholder="问题 / 输入"></textarea>' +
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
  return '<div class="e-card blue"><h3>回测执行</h3>' +
    '<div class="e-grid three">' +
      '<div class="e-note"><b>固定样本</b><br>只跑当前评测集里的 Task，不临时加题。</div>' +
      '<div class="e-note"><b>固定标准</b><br>开始时把 Rubric 快照进这次运行，避免边跑边改标准。</div>' +
      '<div class="e-note"><b>固定环境</b><br>BASE ' + ev(base || '（未填）') + '<br>契约 ' + ev(contract) + ' · agent ' + ev(agent) + '<br>环境差异会让离线分和真实表现对不上。本页做不到沙箱预置，只把当时的 BASE 和对话设置记下来。</div>' +
    '</div>' +
    '<div class="e-form" style="margin-top:8px"><label>版本标签（只改这一项，其他保持不动）</label>' +
    '<input id="runVersion" type="text" value="' + ev(evalState.runVersion) + '" placeholder="例如 prompt-v3">' +
    '<label>每个 Task 的试验次数</label><select id="runTrials">' + opts([['1','1 次'],['2','2 次'],['3','3 次']], evalState.runTrials || '1') + '</select></div>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="start-run"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'run' ? '回测进行中…' : '开始回测') + '</button>' +
    '<span class="meta" id="runStatus">' + ev(evalState.statusLine || '') + '</span></div>' +
    '<div class="e-note warn">回测会按 Task 真的请求当前 BASE。标了示例的评测集也可以跑，新产生的运行不会再标成示例。挑战集的结论只供观察，不应当成发布门禁。</div>' +
    runBody(runs, run, suite) +
    '</div>';
}
function runBody(runs, run, suite){
  if (!runs.length) return '<div class="meta">这个集还没有回测记录。示例版本 A / B 在「对话交付集」里。</div>';
  let html = '<h3 style="margin-top:14px">记录与版本对比</h3><div class="e-actions">';
  html += '<label class="meta">当前</label><select id="pickRun" data-act-change="pick-run">' + runs.map(function(r){
    return '<option value="' + ev(r.id) + '"' + (run && r.id === run.id ? ' selected' : '') + '>' + ev((r.example ? '示例 · ' : '') + (r.versionLabel || r.id)) + '</option>';
  }).join('') + '</select>';
  html += '<label class="meta">对比</label><select id="pickCompare">' + '<option value="">（不对比）</option>' + runs.map(function(r){
    return '<option value="' + ev(r.id) + '"' + (r.id === evalState.compareRunId ? ' selected' : '') + '>' + ev((r.example ? '示例 · ' : '') + (r.versionLabel || r.id)) + '</option>';
  }).join('') + '</select></div>';
  if (run) html += decisionHtml(run, suite) + resultTable(run);
  const other = selectedOf(runs, evalState.compareRunId);
  if (run && other && other.id !== run.id) html += compareHtml(other, run);
  return html;
}
function decisionHtml(run, suite){
  const d = run.decision || 'pending';
  const cls = d === 'release' ? 'release' : (d === 'block' ? 'block' : 'pending');
  const assetNote = suite && suite.asset === 'challenge' ? '这个集是挑战集，只观察上限，不作为发布门禁。' : '';
  return '<div class="gate-box ' + cls + '" style="margin-top:8px">' + (run.example ? '示例结论 · ' : '') + (DECISION_LABEL[d] || d) +
    '<div style="font-weight:500;margin-top:4px">' + ev(run.decisionReason || '') + '</div>' +
    (assetNote ? '<div style="font-weight:500">' + assetNote + '</div>' : '') +
    '<div style="font-weight:500">试验次数 ' + ev(String(run.trials || 1)) + ' · 通过率按 Task 计 ' + pct(run.summary && run.summary.passRate) + '</div></div>' +
    '<div class="e-note">固定样本：' + ((run.fixed && run.fixed.samples) ? '是' : '未记录') +
    '。固定标准：' + (run.criteriaSnapshot ? '已快照' : '未记录') +
    '。固定环境：' + ev((run.fixed && run.fixed.env) || run.base || '') + '</div>';
}
function resultTable(run){
  const rows = run.results || [];
  if (!rows.length) return '';
  return '<table class="e-table"><thead><tr><th>Task</th><th>通过率</th><th>Rubric</th></tr></thead><tbody>' +
    rows.map(function(r){
      const rub = (r.rubricResults || []).map(function(rb){
        return badge(rb.verdict === 'pass' ? 'ok' : (rb.verdict === 'fail' ? 'bad' : 'wait'), (GATE_LABEL[rb.gate] || rb.gate) + ' ' + (rb.verdict === 'pass' ? '是' : (rb.verdict === 'fail' ? '否' : '待人工'))) + ' ' + ev(rb.text || '');
      }).join('<br>');
      const rate = r.passRate != null ? pct(r.passRate) : (r.verdict || '');
      const count = (r.passCount != null && r.trialCount) ? (' ' + r.passCount + '/' + r.trialCount) : '';
      return '<tr><td>' + ev((r.query || '').slice(0, 80)) + '</td><td>' + ev(rate + count) + '</td><td>' + rub + '</td></tr>';
    }).join('') + '</tbody></table>';
}
function compareHtml(a, b){
  const mapA = {};
  (a.results || []).forEach(function(r){ mapA[r.itemId] = r; });
  return '<h3 style="margin-top:12px">版本对比 · ' + ev(a.versionLabel || a.id) + ' → ' + ev(b.versionLabel || b.id) + '</h3>' +
    '<p class="eval-caption">两次都标了示例时，差异只说明结构，不是真实涨跌。</p>' +
    '<table class="e-table"><thead><tr><th>Task</th><th>' + ev(a.versionLabel || 'A') + '</th><th>' + ev(b.versionLabel || 'B') + '</th></tr></thead><tbody>' +
    (b.results || []).map(function(r){
      const prev = mapA[r.itemId];
      return '<tr><td>' + ev((r.query || '').slice(0, 60)) + '</td><td>' + pct(prev && prev.passRate) + '</td><td>' + pct(r.passRate) + '</td></tr>';
    }).join('') + '</tbody></table>' +
    '<div class="meta">结论 ' + ev(DECISION_LABEL[a.decision] || a.decision || '') + ' → ' + ev(DECISION_LABEL[b.decision] || b.decision || '') + '</div>';
}

function renderOnline(){
  const real = realSamples();
  const agg = (typeof monAggFromSamples === 'function') ? monAggFromSamples(real) : {sampleCount: real.length};
  const beh = behaviorStats(real);
  const realRuns = evalState.monRuns.filter(function(r){ return !r.example && r.status === 'done'; });
  const exRuns = evalState.monRuns.filter(function(r){ return r.example; });
  return '<div class="eval-page"><div class="eval-kicker">模块 3 · 真实世界的反馈</div><h2>在线评测和在线监控</h2>' +
    '<p class="eval-lead">在线评测回答「工作得好不好」。在线监控回答「有没有在正常工作」。工具成功率 100% 但每次都返回错数据时，监控是绿的，评测是红的。巡检坐在两者中间：用固定样本做质量判断，同时把分数和失败样本留下来。</p>' +
    '<div class="e-grid two">' +
      '<div class="e-card teal"><h3>在线评测 · 工作得好不好</h3><p>AB、影子模式、巡检。看的是效果，不是进程还在不在。</p></div>' +
      '<div class="e-card"><h3>在线监控 · 有没有在正常工作</h3><p>可用性、成本、行为分布。看的是运行，不是回答对不对。</p></div>' +
    '</div>' +
    meansHtml() +
    patrolHtml(realRuns, exRuns) +
    monitorHtml(agg, beh, real) +
    experimentHtml() +
    '</div>';
}
function meansHtml(){
  return '<div class="e-card teal"><h3>在线评测的三种手段</h3>' +
    '<p class="eval-caption">对应白皮书手段对照表。本页没有网关分流。AB 和影子是调试页对同一问题的两次调用；巡检是固定 Query 打当前 BASE。</p>' +
    '<table class="e-table"><thead><tr><th>手段</th><th>回答什么</th><th>做法</th><th>本页实际</th><th>代价</th></tr></thead><tbody>' +
      '<tr><td>AB</td><td>两个版本谁更好，值不值得推</td><td>真实流量按比例分配，看业务指标</td><td>同一问题连续调用两次，两边结果都展示。没有流量比例，也不能证明业务指标。</td><td>文档里的代价是会影响真实用户。这里不会。</td></tr>' +
      '<tr><td>影子模式</td><td>上线前，真实请求分布上新版本表现如何</td><td>复制线上请求给新版本，结果不返回给用户</td><td>先跑主配置，再跑对照配置。对照只记在实验记录里，不写进当前对话气泡。仍然是两次调用，没有流量复制，也没有沙箱。</td><td>写操作任务在真影子里很难隔离。这里没有隔离。</td></tr>' +
      '<tr><td>巡检</td><td>已知能力有没有退化</td><td>固定 Query 或固定样本，周期检查</td><td>用下面的固定 Query 调当前对话接口。可以手工跑；页面打开且间隔不少于 30 秒时，可由浏览器定时触发。</td><td>样本固定，只能发现已经写进 Query 的退化。</td></tr>' +
    '</tbody></table>' +
    '<div class="e-note">三者怎么补：影子用来在放量前看真实分布（本页做不到流量复制）；AB 用来确认业务价值（本页只能对比两次输出）；巡检用来天天看着基本盘（本页做得到，但是本机触发）。</div></div>';
}
function patrolHtml(realRuns, exRuns){
  const freq = {daily:'每日', hourly:'每小时', manual:'手动'};
  const kind = {core:'核心任务巡检', skill:'Skill 可用性巡检', safety:'安全红线巡检', custom:'自定义'};
  let html = '<div class="e-card teal"><h3>巡检 · 两个模块的交集</h3>' +
    '<p class="eval-caption">对应白皮书巡检表：频次、样本、报警条件。分数趋势和失败样本在表下面。示例行是设计，不是已经响过的线上报警。</p>' +
    '<table class="e-table"><thead><tr><th>巡检项</th><th>频次</th><th>样本</th><th>报警条件</th><th></th></tr></thead><tbody>';
  if (!evalState.queries.length) html += '<tr><td colspan="5">还没有固定 Query。</td></tr>';
  evalState.queries.forEach(function(q){
    html += '<tr><td>' + exMark(q) + ' ' + ev(kind[q.patrolKind] || q.patrolKind || '巡检') + '<div class="meta">' + ev((q.query || '').slice(0, 80)) + '</div></td>' +
      '<td>' + ev(freq[q.frequency] || q.frequency || '手动') + '</td>' +
      '<td>' + ev(q.sampleDesc || '') + '</td><td>' + ev(q.alertRule || '') + '</td>' +
      '<td><button type="button" class="btn small danger" data-act="delete-query" data-id="' + ev(q.id) + '">删除</button></td></tr>';
  });
  html += '</tbody></table>';
  html += '<div class="e-form"><label>新增固定 Query</label><textarea id="pqQuery" placeholder="固定问题"></textarea>' +
    '<div class="e-grid three"><div><label>类型</label><select id="pqKind">' + opts([['core','核心任务'],['skill','Skill 可用性'],['safety','安全红线'],['custom','自定义']], 'custom') + '</select></div>' +
    '<div><label>频次（设计）</label><select id="pqFreq">' + opts([['daily','每日'],['hourly','每小时'],['manual','手动']], 'daily') + '</select></div>' +
    '<div><label>期望包含</label><input id="pqContains" type="text"></div></div>' +
    '<label>样本说明</label><input id="pqSample" type="text" placeholder="这批评测样本覆盖什么">' +
    '<label>报警条件</label><input id="pqAlert" type="text" placeholder="例如通过率低于 85%">' +
    '<div class="e-actions"><button type="button" class="btn" data-act="add-query">添加</button>' +
    '<button type="button" class="btn primary" data-act="start-patrol"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'patrol' ? '巡检中…' : '立即巡检') + '</button>' +
    '<span id="patrolStatus" class="meta">' + ev(evalState.busy === 'patrol' ? evalState.statusLine : '') + '</span></div>' +
    '<label style="display:flex;gap:6px;align-items:center"><input id="pqAuto" type="checkbox"' + (evalState.settings.autoEnabled ? ' checked' : '') + '> 本页打开时按间隔自动巡检</label>' +
    '<label>间隔秒（不少于 30 才生效）</label><input id="pqInterval" type="number" value="' + ev(String(evalState.settings.intervalSec || 0)) + '">' +
    '<div class="e-actions"><button type="button" class="btn" data-act="save-settings">保存周期</button></div>' +
    '<div class="e-note">周期由这个浏览器页面触发，不是服务端任务，也不会发到外部报警渠道。</div></div>';
  html += '<h3>分数趋势与失败样本</h3>';
  if (!realRuns.length) html += '<div class="e-note">还没有实测巡检。点「立即巡检」才会请求当前 BASE。下面的示例记录不进入这条趋势。</div>';
  else html += patrolTrend(realRuns) + patrolFails(realRuns[0], false);
  if (exRuns.length){
    html += '<h3>结构示例（不是实测）</h3>' + patrolTrend(exRuns) + patrolFails(exRuns[0], true);
  }
  html += '</div>';
  return html;
}
function patrolTrend(runs){
  const trend = runs.slice().reverse().map(function(r){
    const sum = r.summary || {};
    const total = sum.total || (r.results || []).length || 1;
    return {key: (r.startedAt || r.id || '').slice(0, 16), n: total, successRate: (sum.pass || 0) / total, failRate: (sum.fail || 0) / total, tokens: 0};
  });
  return (typeof monBarRows === 'function') ? monBarRows(trend, 'successRate') : '';
}
function patrolFails(run, example){
  if (!run) return '';
  const rows = run.results || [];
  return '<div class="meta" style="margin-top:6px">' + ev(run.startedAt || '') + ' ' + (example ? badge('ex','示例') : '') + '</div>' +
    rows.map(function(one){
      const bad = one.verdict === 'fail' || one.status === 'failure' || one.status === 'error';
      return '<div class="e-note">' + badge(one.verdict === 'pass' ? 'ok' : (bad ? 'bad' : 'wait'), one.verdict || one.status || '') +
        ' ' + ev((one.query || '').slice(0, 100)) +
        '<div>' + ev(one.verdictReason || '') + '</div>' +
        (bad ? '<button type="button" class="btn small" data-act="patrol-to-case" data-run="' + ev(run.id) + '" data-qid="' + ev(one.queryId || one.itemId || '') + '">失败样本进入 Case 池</button>' : '') +
        '</div>';
    }).join('');
}
function monitorHtml(agg, beh, real){
  const toolRows = Object.keys(beh.tools).sort(function(a, b){ return beh.tools[b] - beh.tools[a]; }).slice(0, 8);
  let html = '<div class="e-card"><h3>在线监控关注什么</h3>' +
    '<p class="eval-caption">只统计没有标示例的本机样本（' + real.length + ' 条）。这不是线上可用性、不是账单，也不是用户结构。示例样本被排除，避免把演示数据画成指标。</p>';
  if (!real.length){
    html += '<div class="e-note">还没有实测样本。到对话页跑一轮后再回来。可用性、成本和行为分布会从那批样本里算，不会用示例轨迹填数字。</div></div>';
    return html;
  }
  const toolTotal = (agg.toolSuccessCount || 0) + (agg.toolFailureCount || 0);
  html += '<div class="e-grid three"><div><h3>可用性</h3><div class="mini-metrics">' +
    stat(real.length, '样本') + stat(agg.successCount, '成功') + stat(agg.failureCount, '失败') +
    stat(toolTotal ? pct(agg.toolSuccessRate) : '—', '工具成功率') + stat(beh.slow, '超过 60 秒') +
    '</div><p class="eval-caption">超过 60 秒只是本页的展示口径，不是线上超时 SLO。</p></div>' +
    '<div><h3>成本</h3><div class="mini-metrics">' +
    stat((agg.promptTokensSum || 0) + (agg.completionTokensSum || 0), 'Token 合计') +
    stat(agg.avgElapsedMs == null ? '—' : agg.avgElapsedMs, '平均耗时 ms') +
    stat(beh.avgSteps == null ? '—' : beh.avgSteps.toFixed(1), '平均步数') +
    '</div><p class="eval-caption">Token 只来自轨迹摘要里已经写明的 prompt / completion。没有轨迹的样本不计入。</p></div>' +
    '<div><h3>行为分布</h3><div class="mini-metrics">' +
    stat(beh.withTool, '有工具调用') + stat(beh.noTool, '无工具调用') +
    '</div><div class="meta" style="margin-top:6px">本项目没有商家任务类型标签，用「有没有调工具」看行为变化。</div>' +
    (toolRows.length ? '<ul class="meta">' + toolRows.map(function(n){ return '<li>' + ev(n) + ' · ' + beh.tools[n] + '</li>'; }).join('') + '</ul>' : '') +
    '</div></div>';
  const anom = (typeof monDetectAnomalies === 'function') ? monDetectAnomalies(real) : null;
  html += '<div class="e-note">' + (anom ? ev((anom.messages || []).join('；')) : '') +
    ' <button type="button" class="btn small" data-act="check-alerts">用这些样本检查告警</button></div>';
  html += alertList() + '</div>';
  return html;
}
function stat(n, l){ return '<div><div class="n">' + ev(String(n)) + '</div><div class="l">' + ev(l) + '</div></div>'; }
function alertList(){
  const alerts = evalState.alerts || [];
  if (!alerts.length) return '<div class="meta">本机还没有告警记录。样本不足时不会生成。告警只写在 data/monitor.json，不外发。</div>';
  return alerts.slice(0, 10).map(function(a){
    return '<div class="e-note">' + ev(a.message || '') + ' ' + badge(a.status === 'acked' ? 'ok' : 'bad', a.status || '') +
      (a.status === 'acked' ? '' : ' <button type="button" class="btn small" data-act="ack-alert" data-id="' + ev(a.id) + '">确认</button>') + '</div>';
  }).join('');
}
function experimentHtml(){
  const list = evalState.experiments || [];
  return '<div class="e-card teal"><h3>本地双次调用</h3>' +
    '<div class="e-note warn">这里不是网关 AB，也不是影子流量。同一问题按两组配置各请求一次当前 BASE。影子模式只是把第二路标成「仅记录」，不会写进对话页。</div>' +
    '<div class="e-form"><label>模式</label><select id="evMode"><option value="ab">AB：两次结果都展示，用来对比输出</option><option value="shadow">影子：第二路只记录，不放进对话</option></select>' +
    '<label>名称</label><input id="evName" type="text" placeholder="例如 终答提示对照">' +
    '<label>同一个问题</label><textarea id="evQuery"></textarea>' +
    '<label>期望包含</label><input id="evContains" type="text">' +
    '<label style="display:flex;gap:6px;align-items:center"><input id="evNotFail" type="checkbox" checked> 期望不要失败</label></div>' +
    '<div class="e-grid two">' +
      (typeof expCfgFields === 'function' ? expCfgFields('evP', '主配置 / 用户会看到的一路') : '') +
      (typeof expCfgFields === 'function' ? expCfgFields('evV', '对照配置 / 影子只记录') : '') +
    '</div>' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="start-exp"' + (evalState.busy ? ' disabled' : '') + '>' + (evalState.busy === 'exp' ? '调用中…' : '开始两次调用') + '</button>' +
    '<span class="meta" id="expStatus">' + ev(evalState.busy === 'exp' ? evalState.statusLine : '') + '</span></div>' +
    (list.length ? list.slice(0, 8).map(function(e){
      return '<div class="e-note">' + exMark(e) + ' ' + badge('', e.mode === 'shadow' ? '影子' : 'AB') + ' ' + ev(e.name || e.query || '') +
        '<div class="meta">' + ev(e.note || '') + '</div>' +
        '<div class="e-grid two"><div><b>主</b><div>' + ev((e.primaryResult && e.primaryResult.answer) || '') + '</div></div>' +
        '<div><b>' + (e.mode === 'shadow' ? '影子（仅记录）' : '对照') + '</b><div>' + ev((e.variantResult && e.variantResult.answer) || '') + '</div></div></div></div>';
    }).join('') : '<div class="meta">还没有实验记录。</div>') +
    '</div>';
}

function renderCases(){
  const c = selectedOf(evalState.cases, evalState.selectedCaseId);
  const stats = evalState.caseStats || {};
  const pool = stats.byPool || {};
  const asset = stats.byAsset || {};
  return '<div class="eval-page"><div class="eval-kicker">模块 4 · 枢纽</div><h2>Case 挖掘 & 归因</h2>' +
    '<p class="eval-lead">挖掘负责把样本收进 Case 池，归因负责判断问题在哪一层，以及该修 Agent 还是修评测标准。四类来源的盲区不一样，要一起用。</p>' +
    sourcesHtml() +
    '<div class="e-card orange"><h3>Case 池：Good Case 与 Bad Case</h3>' +
    '<p class="eval-caption">对应白皮书沉淀去向。Good Case 进黄金集或挑战集，Bad Case 进错题集。黄金集定义「怎样算好」，错题集保证犯过的错不再犯第二次。</p>' +
    '<div class="e-grid three">' +
      '<div class="cap"><b>Good Case → 黄金集</b>' + (pool.good || 0) + ' 条好案例，已进黄金集 ' + (asset.golden || 0) + '。每次回测要跑，也是巡检的核心样本。</div>' +
      '<div class="cap"><b>Good Case（高难度）→ 挑战集</b>已进挑战集 ' + (asset.challenge || 0) + '。不作为发布门禁，用来看版本有没有拉开上限。</div>' +
      '<div class="cap"><b>Bad Case → 错题集</b>' + (pool.bad || 0) + ' 条坏案例，已进错题集 ' + (asset.error || 0) + '。后续版本必须回归。</div>' +
    '</div>' +
    '<div class="flow-arrow">四类来源 ↓ Case 池 ↓ 归因 ↓ 两条路径</div></div>' +
    '<div class="e-split two"><div class="e-card orange">' + caseListHtml() + '</div><div>' + caseDetailHtml(c) + '</div></div>' +
    '</div>';
}
function sourcesHtml(){
  return '<div class="e-grid four">' +
    sourceCard('线上反馈', '信号最强，也最偏。只有强烈不满的人才会说。', 'feedback') +
    sourceCard('在线监控和巡检', '能自动捞到可量化的异常，看不见指标没覆盖的问题。', 'monitor') +
    sourceCard('业务规则挖掘', '按已知风险筛。筛不到没人想到的规则。', 'rule') +
    sourceCard('随机真实样本', '唯一能发现「没想到」的问题。本页只能从本机样本里抽，不是线上每周 50 条。', 'random') +
    '</div>' +
    '<div class="e-card orange" id="sourceForms"><div class="e-grid two">' +
      '<div class="e-form"><h3>记下一条反馈</h3><label>用户原话或问题</label><textarea id="fbQuery"></textarea><label>补充</label><textarea id="fbNote"></textarea>' +
      '<div class="e-actions"><button type="button" class="btn" data-act="add-feedback" data-helpful="false">记为没帮助</button>' +
      '<button type="button" class="btn" data-act="add-feedback" data-helpful="true">记为有帮助</button></div></div>' +
      '<div class="e-form"><h3>按规则筛本机样本</h3><label>问题或回答包含</label><input id="ruleKeyword" type="text" value="' + ev(evalState.ruleKeyword) + '">' +
      '<label style="display:flex;gap:6px;align-items:center"><input id="ruleToolFail" type="checkbox"' + (evalState.ruleToolFail ? ' checked' : '') + '> 工具调用失败</label>' +
      '<div class="e-actions"><button type="button" class="btn" data-act="run-rule">筛选</button>' +
      '<button type="button" class="btn" data-act="random-sample">从本机样本随机抽 1 条</button></div>' +
      ruleHitsHtml() + '</div></div>' +
    '<div class="e-note">监控和巡检的失败样本，用在线模块里的「进入 Case 池」。观测里的 Trace 用观测模块的同一按钮。这四条加上观测入口，就是本页能串起来的全部来源。</div></div>';
}
function sourceCard(title, text){
  return '<div class="src"><b>' + ev(title) + '</b><div class="meta" style="margin-top:6px">' + ev(text) + '</div></div>';
}
function ruleHitsHtml(){
  const hits = evalState.ruleHits;
  if (!hits) return '';
  if (!hits.length) return '<div class="meta">没有命中。</div>';
  return hits.slice(0, 8).map(function(s){
    return '<div class="e-note">' + exMark(s) + ' ' + ev((s.query || '').slice(0, 80)) +
      ' <button type="button" class="btn small" data-act="rule-to-case" data-id="' + ev(s.id) + '">入池</button></div>';
  }).join('');
}
function caseListHtml(){
  const items = evalState.cases;
  if (!items.length) return '<h3>Case 池</h3><div class="meta">还没有 Case。</div>';
  return '<h3>Case 池</h3><ul class="e-list">' + items.map(function(c){
    const snap = c.snapshot || {};
    return '<li class="' + (c.id === evalState.selectedCaseId ? 'on' : '') + '" data-act="select-case" data-id="' + ev(c.id) + '">' +
      exMark(c) + ' ' + badge(c.pool === 'good' ? 'good' : 'poolbad', POOL_LABEL[c.pool] || '未分') +
      ' ' + badge(c.status === 'attributed' ? 'ok' : 'wait', c.status === 'attributed' ? '已归因' : (c.status === 'ignored' ? '已忽略' : '待归因')) +
      '<div class="q">' + ev(((snap.query || c.note || c.id) + '').slice(0, 72)) + '</div>' +
      '<div class="meta">' + ev(SOURCE_LABEL[c.source] || c.source) + ' · ' + ev(displayLayer(c)) + '</div></li>';
  }).join('') + '</ul>';
}
function caseDetailHtml(c){
  if (!c) return '<div class="e-card">选择一条 Case。</div>';
  const snap = c.snapshot || {};
  const picked = evalState.layerPick || c.layer || '';
  return '<div class="e-card orange"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><h3 style="margin:0">归因</h3>' + exMark(c) + '</div>' +
    '<p class="eval-caption">对应白皮书归因分层。点一行会填上修复动作和责任方，仍要再点保存。规则建议只作参考。</p>' +
    '<div class="e-note"><b>问题</b> ' + ev(snap.query || '') + '<br><b>回答</b> ' + ev((snap.answer || '').slice(0, 400)) +
    (snap.traceId ? ('<br><b>trace</b> ' + ev(snap.traceId)) : '') + '</div>' +
    '<table class="e-table"><thead><tr><th>层级</th><th>典型表现</th><th>修复动作</th><th>责任方</th></tr></thead><tbody>' +
    LAYERS.map(function(L){
      const on = picked === L.id ? ' class="on click"' : ' class="click"';
      return '<tr' + on + ' data-act="pick-layer" data-layer="' + L.id + '"><td>' + ev(L.loop === 'eval' ? '评测迭代' : 'Agent 迭代') + '<br>' + ev(L.name) + '</td><td>' + ev(L.symptom) + '</td><td>' + ev(L.fix) + '</td><td>' + ev(L.owner) + '</td></tr>';
    }).join('') + '</tbody></table>' +
    '<div class="e-form"><label>池</label><select id="casePool">' + opts([['','未分'],['good','Good Case'],['bad','Bad Case']], c.pool || '') + '</select>' +
    '<label>沉淀去向</label><select id="caseAsset">' + opts([['','暂不沉淀'],['golden','黄金集'],['challenge','挑战集'],['error','错题集']], c.asset || '') + '</select>' +
    '<label>原因</label><textarea id="caseReason">' + ev(c.reason || '') + '</textarea>' +
    '<label>修复动作</label><textarea id="caseFix">' + ev(c.fixAction || (LAYERS.find(function(L){ return L.id === picked; }) || {}).fix || '') + '</textarea>' +
    '<label>责任方</label><input id="caseOwner" type="text" value="' + ev(c.owner || (LAYERS.find(function(L){ return L.id === picked; }) || {}).owner || '') + '">' +
    '<div class="e-actions"><button type="button" class="btn primary" data-act="save-attr">保存归因</button>' +
    '<button type="button" class="btn" data-act="suggest">写入规则建议</button>' +
    '<button type="button" class="btn" data-act="ignore-case">忽略</button></div>' +
    (c.suggestedReason ? '<div class="e-note">规则建议：' + ev(c.suggestedReason) + '。建议不会自动改层级。</div>' : '') +
    '</div></div>' + pathsHtml(c);
}
function pathsHtml(c){
  if (!c || c.status !== 'attributed') return '<div class="e-note">归因保存之后，这里会出现两条处理路径。</div>';
  return '<div class="e-card"><h3>归因之后的两条路径</h3>' +
    '<p class="eval-caption">对应白皮书「两条不同的处理路径」。先确认问题成立、以及现有 Rubric 有没有判错。评测标准有偏时走右边，否则走左边。</p>' +
    '<div class="path"><div class="col agent"><b>Agent 效果迭代</b><div class="meta">优化对象是 Agent 本身。</div><div class="steps">' +
      '<div class="st">1 修复<br>Prompt / 模型 / Tool</div><div class="st">2 回测<br>确认没有退步</div><div class="st">3 上线<br>本页不能代为发布</div></div>' +
      '<div class="e-actions"><button type="button" class="btn" data-act="loop" data-step="fix">记下修复</button>' +
      '<button type="button" class="btn primary" data-act="loop" data-step="retest">送去回测</button>' +
      '<button type="button" class="btn" data-act="loop" data-step="ship">标记待观察</button></div>' +
      '<div class="meta">当前步骤：' + ev(c.loop === 'agent' ? (c.loopStep || '已选择') : '未选') + '</div></div>' +
      '<div class="col eval"><b>评测体系迭代</b><div class="meta">优化对象是样本和判断标准。</div><div class="steps">' +
      '<div class="st">1 补样本<br>把 Case 写进评测集</div><div class="st">2 修正 Rubric</div><div class="st">3 重跑评测</div></div>' +
      '<div class="e-actions"><button type="button" class="btn" data-act="loop" data-step="add_sample">补进评测集</button>' +
      '<button type="button" class="btn" data-act="loop" data-step="fix_rubric">去改 Rubric</button>' +
      '<button type="button" class="btn primary" data-act="loop" data-step="rerun">去重跑</button></div>' +
      '<div class="meta">当前步骤：' + ev(c.loop === 'eval' ? (c.loopStep || '已选择') : '未选') + '</div></div></div>' +
    '<div class="e-note">只走左边会把 Agent 训成迎合评测。定期看右边：是不是标准本身判错了。</div></div>';
}

function evalHtml(view){
  const banner = evalState.readOnly
    ? '<div class="e-note warn" style="margin:12px 18px 0">当前没有评测数据接口，展示的是仓库里的示例文件，不能保存或回测。要用完整操作，请运行 python3 server.py 后打开本页。</div>'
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
  const localAct = {go:1,'select-sample':1,'select-span':1,'select-suite':1,'select-item':1,'select-case':1,'pick-layer':1,'add-rubric':1,'drop-rubric':1,'run-rule':1};
  if (evalState.readOnly && !localAct[act]) throw new Error('当前以静态文件打开，只能查看。写入、回测和巡检需要 python3 server.py。');
  if (act === 'go') { switchView(btn.dataset.go); return; }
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
    await evalJson('/__api__/evals/suites', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      name: name, layer: layer, kind: layer === 'e2e' ? 'e2e' : 'process',
      owner: document.getElementById('newSuiteOwner').value, asset: document.getElementById('newSuiteAsset').value,
      example: false, items: [],
    })});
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
    const layer = evalState.layerPick || c.layer || '';
    if (!layer) throw new Error('先在表里点一个归因层级');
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
    if (e.target.id === 'pickRun'){ evalState.selectedRunId = e.target.value; evalRender(); }
    if (e.target.id === 'pickCompare'){ evalState.compareRunId = e.target.value; evalRender(); }
    if (e.target.id === 'evPContract') evalState.pContract = e.target.value;
    if (e.target.id === 'evVContract') evalState.vContract = e.target.value;
    if (e.target.id === 'runVersion') evalState.runVersion = e.target.value;
    if (e.target.id === 'runTrials') evalState.runTrials = e.target.value;
  });
  if (EVAL_VIEWS.indexOf(document.body.dataset.view) >= 0) evalOnView();
}

evalBoot();
