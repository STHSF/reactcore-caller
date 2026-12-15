'use strict';
/* 评测页运行时：回放、轨迹代理、以及评测脚本要用到的少量对话解析。不包含调用页界面。 */
const ENVS = {
  test: 'http://10.187.144.41:9090/znkf-reactcore',
  dev:  'http://127.0.0.1:9911',
  mock: 'http://127.0.0.1:18080',
};
const state = { env: 'test', base: ENVS.test };
const evalsState = { suites: [], runs: [], selectedSuiteId: null, loading: false };
const chat = {
  cfg: {
    contract: 'official', sessionId: 'eval-page', userId: 'ops', agentCode: 'lingxi',
    channel: 'handover', systemPrompt: '', skills: '', extend: '',
    mockSlow: false, mockError: false, mockScenario: '',
  },
  turns: 0,
};
try {
  const savedBase = localStorage.getItem('reactcore.base');
  if (savedBase) state.base = savedBase;
  const savedChat = JSON.parse(localStorage.getItem('reactcore.chat.cfg') || 'null');
  if (savedChat && typeof savedChat === 'object') {
    Object.assign(chat.cfg, savedChat, {mockSlow:false, mockError:false, mockScenario:''});
  }
} catch (e) {}
function detectEnv(base){
  for (const k of Object.keys(ENVS)) if (ENVS[k] === base) return k;
  return 'custom';
}
state.env = detectEnv(state.base);
function samplesToast(msg){
  const el = document.getElementById('evalToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(samplesToast._t);
  samplesToast._t = setTimeout(function(){ el.classList.remove('show'); }, 2400);
}
const EVAL_PAGE_VIEWS = ['overview','observe','offline','online','cases'];
function switchView(v){
  const alias = {samples:'observe', evals:'offline', monitor:'online', experiments:'online'};
  if (alias[v]) v = alias[v];
  if (EVAL_PAGE_VIEWS.indexOf(v) < 0) v = 'overview';
  document.body.dataset.view = v;
  document.querySelectorAll('#evalTabs button').forEach(function(b){
    b.classList.toggle('active', b.dataset.view === v);
  });
  if (location.hash.slice(1) !== v) history.replaceState(null, '', '#' + v);
  if (v !== 'online' && typeof evalClearTimer === 'function') evalClearTimer();
  if (typeof evalOnView === 'function') evalOnView();
}
function evalHostSyncFromBar(){
  const base = document.getElementById('evalBase');
  const contract = document.getElementById('evalContract');
  const agent = document.getElementById('evalAgent');
  if (base) state.base = base.value.trim() || state.base;
  if (contract) chat.cfg.contract = contract.value || 'official';
  if (agent && agent.value.trim()) chat.cfg.agentCode = agent.value.trim();
  state.env = detectEnv(state.base);
  try {
    localStorage.setItem('reactcore.base', state.base);
    localStorage.setItem('reactcore.chat.cfg', JSON.stringify(chat.cfg));
  } catch (e) {}
}
function evalHostInit(){
  const h = location.hash.slice(1);
  const alias = {samples:'observe', evals:'offline', monitor:'online', experiments:'online'};
  let v = alias[h] || h;
  if (EVAL_PAGE_VIEWS.indexOf(v) < 0) v = 'overview';
  document.body.dataset.view = v;
  document.querySelectorAll('#evalTabs button').forEach(function(b){
    b.classList.toggle('active', b.dataset.view === v);
    b.onclick = function(){ switchView(b.dataset.view); };
  });
  const base = document.getElementById('evalBase');
  const contract = document.getElementById('evalContract');
  const agent = document.getElementById('evalAgent');
  if (base) base.value = state.base;
  if (contract) contract.value = chat.cfg.contract === 'compat' ? 'compat' : 'official';
  if (agent) agent.value = chat.cfg.agentCode || 'lingxi';
  ['evalBase','evalContract','evalAgent'].forEach(function(id){
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', evalHostSyncFromBar);
  });
  window.addEventListener('hashchange', function(){
    const next = location.hash.slice(1);
    if (next && next !== document.body.dataset.view) switchView(next);
  });
}

function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function pretty(v){ try { return JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v, null, 2); } catch(e){ return String(v); } }
function tryJson(s){ try { return JSON.parse(s); } catch(e){ return undefined; } }
function fmtMs(ms){ return ms < 1000 ? ms + ' ms' : (ms/1000).toFixed(2) + ' s'; }
function fmtOffset(ms){ return '+' + (ms/1000).toFixed(2) + 's'; }
function shq(s){ return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
/* 轻量 markdown：仅 **加粗**，其余按纯文本（已转义） */
function miniMd(s){ return esc(s).replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>'); }
function baseClean(){ return state.base.trim().replace(/\/+$/, ''); }
/* =====================================================================
 * SSE 解析：帧以空行分隔；字段 id / event / data；多条 data 以 \n 连接
 * ===================================================================== */
class SseParser {
  constructor(onFrame){ this.buf = ''; this.lines = []; this.onFrame = onFrame; this.bom = true; }
  feed(text){
    this.buf += text;
    if (this.bom){
      if (this.buf.length === 0) return;
      if (this.buf.charCodeAt(0) === 0xFEFF) this.buf = this.buf.slice(1);
      this.bom = false;
    }
    let start = 0;
    for (let i = 0; i < this.buf.length; i++){
      const c = this.buf[i];
      if (c === '\n' || c === '\r'){
        if (c === '\r' && i === this.buf.length - 1) break; // 可能是被截断的 \r\n，等下一块
        const line = this.buf.slice(start, i);
        if (c === '\r' && this.buf[i+1] === '\n') i++;
        start = i + 1;
        this._line(line);
      }
    }
    this.buf = this.buf.slice(start);
  }
  end(){
    if (this.buf.length){ this._line(this.buf.replace(/\r$/, '')); this.buf = ''; }
    if (this.lines.length) this._dispatch();
  }
  _line(line){
    if (line === ''){ if (this.lines.length) this._dispatch(); return; }
    if (line.startsWith(':')) return; // 注释行
    this.lines.push(line);
  }
  _dispatch(){
    const f = {event: '', id: undefined, data: '', hasData: false, raw: this.lines.join('\n') + '\n\n'};
    const dataLines = [];
    for (const line of this.lines){
      if (line.startsWith(':')) continue; // 注释
      const idx = line.indexOf(':');
      const field = idx === -1 ? line : line.slice(0, idx);
      let value = idx === -1 ? '' : line.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') f.event = value;
      else if (field === 'data'){ dataLines.push(value); f.hasData = true; }
      else if (field === 'id'){ if (!value.includes('\0')) f.id = value; }
    }
    this.lines = [];
    f.data = dataLines.join('\n');
    this.onFrame(f);
  }
}

/* =====================================================================
 * 通过本机代理发请求
 * ===================================================================== */
async function proxyFetch(method, path, {body, headers = {}, signal} = {}){
  const h = Object.assign({'X-Upstream-Base': baseClean()}, headers);
  const t0 = performance.now();
  const resp = await fetch('/__proxy__' + path, {method, headers: h, body, signal, cache: 'no-store'});
  return {resp, t0};
}
function parseSkills(s){
  s = (s || '').trim();
  if (!s) return undefined;
  if (s.startsWith('[')){ const v = tryJson(s); if (v === undefined) throw new Error('skills 不是合法 JSON 数组'); return v; }
  return s.split(/[,，\s]+/).filter(Boolean);
}
function parseObj(s, name){
  s = (s || '').trim();
  if (!s) return undefined;
  const v = tryJson(s);
  if (v === undefined || typeof v !== 'object' || Array.isArray(v) || v === null) throw new Error(name + ' 需为 JSON 对象');
  return v;
}
function chatNewTurn(contract, query, reqBody){
  return {
    id: 't' + (++chat.turns) + '-' + Math.random().toString(36).slice(2, 6),
    contract, query, reqBody,
    phase: 'connecting',      // connecting | streaming | done | stopped | error
    httpStatus: null, traceId: '',
    blocks: [], tools: {},
    progress: '', progressList: [],
    finalAnswer: null,        // 正式契约 done.answer / 兼容契约 finish 信封 readMessage
    finalSource: '',
    errorMsg: null,           // 业务 / HTTP / 网络错误
    notes: [],                // 提示（已停止、未收到终帧等）
    terminal: null, finishError: null,
    cancelInfo: null, stopRequested: false,
    controller: null, base: '',
    t0: performance.now(), startedAt: Date.now(), elapsed: 0,
    frameCount: 0, raw: '',
    fold: {},                 // 用户手动展开/收起：key -> bool
    trace: null,              // 完整轨迹查询状态
  };
}
function chatLastBlock(turn, type){
  const b = turn.blocks[turn.blocks.length - 1];
  return b && b.type === type ? b : null;
}
function chatAddThinking(turn, text){
  const b = chatLastBlock(turn, 'thinking');
  if (b) b.text += text; else turn.blocks.push({type:'thinking', text, key: 'th' + turn.blocks.length});
}
function chatAddContent(turn, text){
  const b = chatLastBlock(turn, 'content');
  if (b) b.text += text; else turn.blocks.push({type:'content', text});
}
function chatToolKey(p){ return p.toolUseId || `${p.tool}#${p.step}`; }
function chatPick(p, keys){ for (const k of keys) if (p && p[k] !== undefined && p[k] !== null) return p[k]; return undefined; }

function chatOnOfficialFrame(turn, f){
  const p = tryJson(f.data);
  const ev = f.event || 'message';
  if (ev === 'accepted'){
    turn.traceId = (p && p.traceId) || '';
  } else if (ev === 'progress'){
    const t = p && p.text !== undefined ? p.text : f.data;
    turn.progress = t; turn.progressList.push(t);
  } else if (ev === 'thinking'){
    chatAddThinking(turn, p && p.text !== undefined ? String(p.text) : f.data);
  } else if (ev === 'content'){
    chatAddContent(turn, p && p.text !== undefined ? String(p.text) : f.data);
  } else if (ev === 'tool_start' || ev === 'tool_end'){
    const q = p || {};
    const key = chatToolKey(q);
    let tool = turn.tools[key];
    if (!tool){
      tool = {key, toolUseId: q.toolUseId, tool: q.tool, step: q.step, done: false, success: undefined,
              input: undefined, output: undefined, durationMs: undefined, tStart: null, tEnd: null};
      turn.tools[key] = tool;
      turn.blocks.push({type:'tool', tool});
    }
    if (q.tool) tool.tool = q.tool;
    if (q.step !== undefined) tool.step = q.step;
    const inp = chatPick(q, ['input', 'arguments', 'args', 'params', 'toolInput']);
    const out = chatPick(q, ['output', 'result', 'observation', 'toolOutput']);
    const dur = chatPick(q, ['durationMs', 'duration_ms', 'elapsedMs', 'duration']);
    if (inp !== undefined) tool.input = inp;
    if (out !== undefined) tool.output = out;
    if (dur !== undefined) tool.durationMs = dur;
    if (ev === 'tool_start'){ tool.tStart = performance.now(); }
    else { tool.done = true; tool.success = q.success; tool.tEnd = performance.now(); }
  } else if (ev === 'done'){
    // 最终答案以 done.answer 为准（不是 content 分片拼接）
    turn.finalAnswer = p && p.answer !== undefined ? String(p.answer ?? '') : f.data;
    turn.finalSource = 'done.answer';
  } else if (ev === 'error'){
    turn.errorMsg = p && p.message !== undefined ? String(p.message) : f.data;
  }
}

function chatOnCompatFrame(turn, f){
  if (f.id && !turn.traceId) turn.traceId = f.id;   // 兼容契约：帧 id 即 traceId
  if (f.event === 'execution_terminal'){
    // 控制事件，绝不拼进答案
    turn.terminal = tryJson(f.data) || {raw: f.data};
    return;
  }
  if (f.event === 'tool_start' || f.event === 'tool_end'){ chatOnOfficialFrame(turn, f); return; }
  const d = f.data;
  if (d.startsWith('progress:')){
    const t = d.slice('progress:'.length).replace(/^ /, '');
    turn.progress = t; turn.progressList.push(t);
  } else if (d.startsWith('thinking:')){
    chatAddThinking(turn, d.slice('thinking:'.length).replace(/^ /, ''));
  } else if (d.startsWith('finish:')){
    const js = d.slice('finish:'.length).trim();
    const env = tryJson(js);
    if (env === undefined){ turn.finishError = 'finish 信封不是合法 JSON'; return; }
    const rm = env && env.data && env.data.data ? env.data.data.readMessage : undefined;
    if (rm === undefined || rm === null){ turn.finishError = 'finish 信封中没有 data.data.readMessage'; return; }
    turn.finalAnswer = String(rm);
    turn.finalSource = 'finish.data.data.readMessage';
  } else {
    // 无前缀裸文本 = 答案分片（同一事件多条 data: 行已按 \n 连接），仅用于流式展示
    chatAddContent(turn, d);
  }
}

/* =====================================================================
 * Chatbot：请求
 * ===================================================================== */
function chatBuildBody(query){
  const c = chat.cfg;
  if (c.contract === 'official'){
    const b = {query};
    if (c.sessionId.trim()) b.sessionId = c.sessionId.trim();
    if (c.userId.trim()) b.userId = c.userId.trim();
    if (c.agentCode) b.agentCode = c.agentCode;
    if (c.systemPrompt.trim()) b.systemPrompt = c.systemPrompt;
    const sk = parseSkills(c.skills); if (sk !== undefined) b.skills = sk;
    if (state.env === 'mock' && c.mockSlow) b.mockSlow = true;
    if (state.env === 'mock' && c.mockError) b.mockError = true;
    if (state.env === 'mock' && c.mockScenario && !c.mockScenario.startsWith('trace')) b.mockScenario = c.mockScenario;
    return {path: '/api/agent/chat', body: b};
  }
  const ext = parseObj(c.extend, 'extend');
  const extend = ext === undefined ? {} : Object.assign({}, ext);
  // 兼容契约请求体没有顶层 sessionId：把会话的 sessionId 放进 extend（业务自由袋），便于后端按会话关联多轮
  if (c.sessionId.trim() && extend.sessionId === undefined) extend.sessionId = c.sessionId.trim();
  const sk = parseSkills(c.skills); if (sk !== undefined && extend.skills === undefined) extend.skills = sk;
  if (c.systemPrompt.trim() && extend.systemPrompt === undefined) extend.systemPrompt = c.systemPrompt;
  const b = {agentId: c.agentCode, userId: c.userId.trim(), channel: c.channel.trim(), inputs: [{type:'text', text: query}], extend};
  if (state.env === 'mock' && c.mockSlow) b.mockSlow = true;
  if (state.env === 'mock' && c.mockScenario && !c.mockScenario.startsWith('trace')) b.mockScenario = c.mockScenario === 'thinkblanks' ? 'compatblanks' : c.mockScenario;
  return {path: '/api/agent/chat/compat', body: b};
}
function samplesToolsFromTurn(turn){
  const out = [];
  for (const b of (turn.blocks || [])){
    if (b.type !== 'tool' || !b.tool) continue;
    const t = b.tool;
    let durationMs = t.durationMs;
    if (durationMs === undefined && t.tStart != null && t.tEnd != null) durationMs = Math.round(t.tEnd - t.tStart);
    out.push({
      tool: t.tool || '',
      toolUseId: t.toolUseId || '',
      success: t.success === true ? true : (t.success === false ? false : null),
      durationMs: durationMs === undefined ? null : durationMs,
      interrupted: !!t.interrupted,
    });
  }
  return out;
}

function samplesTraceSummaryFromData(j){
  if (!j || typeof j !== 'object') return null;
  const summary = {
    prompt_tokens: j.prompt_tokens ?? null,
    completion_tokens: j.completion_tokens ?? null,
    duration_ms: j.duration_ms ?? null,
    steps: j.steps ?? null,
    tool_call_count: j.tool_call_count ?? null,
    end_reason: j.end_reason ?? null,
  };
  if (j.toolCalls !== undefined) summary.toolCalls = j.toolCalls;
  return summary;
}
function casesSnapshotFromSample(s){
  if (!s) return {};
  return {
    query: s.query || '',
    answer: s.answer || '',
    traceId: s.traceId || '',
    sessionId: s.sessionId || '',
    userId: s.userId || '',
    agentCode: s.agentCode || '',
    contract: s.contract || '',
    env: s.env || '',
    base: s.base || '',
    sampleStatus: s.status || '',
    tools: Array.isArray(s.tools) ? s.tools : [],
    thinking: s.thinking || '',
    elapsedMs: s.elapsedMs != null ? s.elapsedMs : null,
  };
}
async function casesCreate(payload){
  const resp = await fetch('/__api__/cases', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  const js = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js;
}
function evalsJudge(item, result){
  const reasons = [];
  let hasRule = false;
  let blockingFail = false;
  const status = result.status || '';
  const answer = result.answer || '';
  const tools = Array.isArray(result.tools) ? result.tools : [];
  const names = tools.map(t => (t && t.tool) || '').filter(Boolean);
  const rubricResults = [];
  const rubrics = Array.isArray(item.rubrics) ? item.rubrics : [];
  rubrics.forEach(rb => {
    const gate = rb.gate || 'must';
    const check = rb.check || 'manual';
    let verdict = 'manual';
    let why = '需人工确认';
    if (check === 'not_fail'){
      hasRule = true;
      verdict = status === 'success' ? 'pass' : 'fail';
      why = verdict === 'pass' ? '本轮状态为成功' : ('本轮状态为 ' + (status || '未知'));
    } else if (check === 'contains'){
      hasRule = true;
      const expect = String(rb.expect || '');
      verdict = expect && answer.includes(expect) ? 'pass' : 'fail';
      why = verdict === 'pass' ? ('回答包含「' + expect + '」') : (expect ? ('回答未包含「' + expect + '」') : 'contains 检查没有填写期望文字');
    } else if (check === 'absent'){
      const expect = String(rb.expect || '');
      if (!expect){ verdict = 'manual'; why = 'absent 检查没有填写不应出现的文字'; }
      else {
        hasRule = true;
        verdict = answer.includes(expect) ? 'fail' : 'pass';
        why = verdict === 'pass' ? ('回答未出现「' + expect + '」') : ('回答出现了不应出现的「' + expect + '」');
      }
    } else if (check === 'tools'){
      hasRule = true;
      const expect = String(rb.expect || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const miss = expect.filter(t => !names.includes(t));
      verdict = miss.length ? 'fail' : 'pass';
      why = verdict === 'pass' ? '期望工具均已调用' : ('未调用：' + miss.join('、'));
    }
    if (verdict === 'fail' && gate !== 'bonus') blockingFail = true;
    if (verdict === 'fail') reasons.push((gate === 'veto' ? '一票否决' : (gate === 'bonus' ? '加分项' : '必过')) + '：' + (rb.text || why));
    rubricResults.push({id: rb.id || '', text: rb.text || '', gate, check, verdict, why});
  });
  if (item.expectNotFail){ hasRule = true; if (status !== 'success'){ blockingFail = true; reasons.push('期望不要失败，但本轮状态为 ' + (status || '未知')); } }
  if (item.expectContains){ hasRule = true; if (!answer.includes(String(item.expectContains))){ blockingFail = true; reasons.push('回答未包含期望文字「' + item.expectContains + '」'); } }
  if (item.expectTools && item.expectTools.length){ hasRule = true; for (const t of item.expectTools){ if (!names.includes(t)){ blockingFail = true; reasons.push('未调用期望工具：' + t); } } }
  let verdict = 'unknown';
  let verdictReason = '';
  if (!hasRule){
    verdictReason = '未设置可自动判定的规则';
    if (rubrics.some(r => (r.check || 'manual') === 'manual')) verdictReason += '；有待人工的 Rubric';
    if (result.error) verdictReason += '；调用错误：' + result.error;
  } else if (blockingFail){
    verdict = 'fail';
    verdictReason = reasons.join('；');
  } else {
    verdict = 'pass';
    const bonusFail = rubricResults.filter(r => r.gate === 'bonus' && r.verdict === 'fail');
    verdictReason = bonusFail.length ? ('必过与一票否决已通过；加分项未过：' + bonusFail.map(r => r.text).join('、')) : '自动规则已通过';
  }
  return { verdict, verdictReason, rubricResults };
}
function evalsVerdictLabel(v){ if (v==='pass') return '通过'; if (v==='fail') return '失败'; return '无法判定'; }

async function evalsApi(path, opts){
  opts = opts || {};
  const resp = await fetch('/__api__/evals' + path, Object.assign({ cache: 'no-store' }, opts));
  const js = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js;
}

async function evalsLoad(){
  if (evalsState.loading) return; evalsState.loading = true;
  try {
    const js = await evalsApi('');
    evalsState.suites = Array.isArray(js.suites) ? js.suites : [];
    evalsState.runs = Array.isArray(js.runs) ? js.runs : [];
    evalsState.stats = js.stats || null;
    if (!evalsState.suites.some(s => s.id === evalsState.selectedSuiteId)) evalsState.selectedSuiteId = evalsState.suites[0] ? evalsState.suites[0].id : null;
    evalsRender();
    const hint = document.getElementById('evalSideHint'); if (hint) hint.textContent = 'data/evals.json';
  } catch (e) { evalsToast('加载评测失败：' + e.message); }
  finally { evalsState.loading = false; }
}
function evalsSelectedSuite(){ return evalsState.suites.find(s => s.id === evalsState.selectedSuiteId) || null; }

function evalsRenderSuiteList(){
  const ul = document.getElementById('evalSuiteList'); if (!ul) return;
  if (!evalsState.suites.length){ ul.innerHTML = '<li class="samp-empty" style="border:none;cursor:default;background:transparent">暂无评测集，点上方新建。</li>'; return; }
  ul.innerHTML = evalsState.suites.map(s => {
    const active = s.id === evalsState.selectedSuiteId ? ' active' : '';
    const n = (s.items || []).length;
    return '<li class="' + active + '" data-suite="' + esc(s.id) + '"><div class="nm">' + esc(s.name || '') + '</div><div class="meta">' + n + ' 条 · ' + esc(s.updatedAt || s.createdAt || '') + '</div></li>';
  }).join('');
}
function evalsParseToolsInput(s){
  if (!s || !String(s).trim()) return [];
  return String(s).split(/[,，\s]+/).map(x => x.trim()).filter(Boolean);
}

async function evalsCreateSuite(){
  const name = prompt('评测集名称', '默认评测集');
  if (!name || !name.trim()) return;
  try {
    const js = await evalsApi('/suites', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ name: name.trim(), items: [] }) });
    evalsState.selectedSuiteId = js.suite && js.suite.id;
    evalsToast('已创建评测集');
    await evalsLoad();
  } catch (e) { evalsToast('创建失败：' + e.message); }
}

async function evalsAddItem(payload){
  const suite = evalsSelectedSuite();
  if (!suite) throw new Error('请先选择评测集');
  const js = await evalsApi('/suites/' + encodeURIComponent(suite.id) + '/items', {
    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)
  });
  return js;
}

async function evalsAddFromSample(sample){
  if (!sample) throw new Error('样本无效');
  if (!evalsSelectedSuite()) {
    await evalsLoad();
    if (!evalsSelectedSuite()) await evalsCreateSuite();
  }
  const tools = (sample.tools || []).map(t => t.tool).filter(Boolean);
  const payload = {
    query: sample.query || '',
    expectNote: '来自样本 ' + (sample.id || ''),
    expectContains: '',
    expectTools: tools.slice(0, 3),
    expectNotFail: sample.status === 'success',
    source: 'sample',
    sourceId: sample.id || '',
  };
  await evalsAddItem(payload);
  evalsToast('已加入评测集');
  await evalsLoad();
}

async function evalsAddFromCase(c){
  if (!c) throw new Error('Case 无效');
  const snap = c.snapshot || {};
  if (!evalsSelectedSuite()) { await evalsLoad(); if (!evalsSelectedSuite()) await evalsCreateSuite(); }
  const tools = (snap.tools || []).map(t => t.tool).filter(Boolean);
  await evalsAddItem({
    query: snap.query || '',
    expectNote: (c.reason || c.note || ('来自 Case ' + (c.id || ''))),
    expectContains: '',
    expectTools: tools.slice(0, 3),
    expectNotFail: true,
    source: 'case',
    sourceId: c.id || '',
  });
  evalsToast('已从 Case 加入评测集');
  await evalsLoad();
}

async function evalsReplayOne(item, versionMeta){
  const query = item.query || '';
  const result = { itemId: item.id, query, answer: '', traceId: '', tools: [], elapsedMs: 0, status: 'error', error: '', verdict: 'unknown', verdictReason: '' };
  const t0 = performance.now();
  const ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = ac ? setTimeout(() => { try { ac.abort(); } catch (e) {} }, 45000) : null;
  let turn;
  try {
    const saved = { mockSlow: chat.cfg.mockSlow, mockError: chat.cfg.mockError, mockScenario: chat.cfg.mockScenario, sessionId: chat.cfg.sessionId, contract: chat.cfg.contract, agentCode: chat.cfg.agentCode, systemPrompt: chat.cfg.systemPrompt, skills: chat.cfg.skills };
    chat.cfg.mockSlow = false; chat.cfg.mockError = false; chat.cfg.mockScenario = '';
    chat.cfg.contract = versionMeta.contract || chat.cfg.contract;
    if (versionMeta.agentCode) chat.cfg.agentCode = versionMeta.agentCode;
    if (versionMeta.systemPrompt !== undefined) chat.cfg.systemPrompt = versionMeta.systemPrompt;
    if (versionMeta.skills !== undefined) chat.cfg.skills = versionMeta.skills;
    chat.cfg.sessionId = 'eval-' + (versionMeta.runId || 'run') + '-' + (item.id || Math.random().toString(36).slice(2,6));
    let req;
    try { req = chatBuildBody(query); }
    finally {
      chat.cfg.mockSlow = saved.mockSlow; chat.cfg.mockError = saved.mockError; chat.cfg.mockScenario = saved.mockScenario;
      chat.cfg.sessionId = saved.sessionId; chat.cfg.contract = saved.contract; chat.cfg.agentCode = saved.agentCode;
      chat.cfg.systemPrompt = saved.systemPrompt; chat.cfg.skills = saved.skills;
    }
    delete req.body.mockSlow; delete req.body.mockError; delete req.body.mockScenario;
    turn = chatNewTurn(versionMeta.contract || chat.cfg.contract, query, req.body);
    turn.base = versionMeta.base || baseClean();
    const _expHeaders = {'Content-Type':'application/json','Accept':'text/event-stream'};
    if (versionMeta.base) _expHeaders['X-Upstream-Base'] = versionMeta.base;
    const {resp} = await proxyFetch('POST', req.path, { body: JSON.stringify(req.body), headers: _expHeaders, signal: ac ? ac.signal : undefined });
    turn.httpStatus = resp.status;
    const ctype = resp.headers.get('content-type') || '';
    if (resp.status < 200 || resp.status >= 300 || !/text\/event-stream/i.test(ctype)){
      const txt = await resp.text().catch(()=> '');
      const js = tryJson(txt);
      if (js && js.proxyError) result.error = '无法访问后端：' + js.message;
      else result.error = 'HTTP ' + resp.status + (txt ? (' ' + txt.slice(0,300)) : '');
      result.status = 'error';
      result.elapsedMs = Math.round(performance.now() - t0);
      Object.assign(result, evalsJudge(item, result));
      return result;
    }
    const reader = resp.body.getReader();
    const dec = new TextDecoder('utf-8');
    const parser = new SseParser(f => {
      if ((versionMeta.contract || chat.cfg.contract) === 'official') chatOnOfficialFrame(turn, f); else chatOnCompatFrame(turn, f);
    });
    while (true){
      const {value, done} = await reader.read();
      if (done) break;
      parser.feed(dec.decode(value, {stream:true}));
      if (turn.finalAnswer !== null && turn.finalAnswer !== undefined){
        try { await reader.cancel(); } catch (e) {}
        break;
      }
      if (turn.errorMsg){
        try { await reader.cancel(); } catch (e) {}
        break;
      }
    }
    const tail = dec.decode(); if (tail) parser.feed(tail); parser.end();
    result.elapsedMs = Math.round(performance.now() - t0);
    result.traceId = turn.traceId || '';
    result.tools = (typeof samplesToolsFromTurn === 'function') ? samplesToolsFromTurn(turn) : [];
    if (turn.errorMsg) { result.status = 'failure'; result.answer = String(turn.errorMsg); result.error = turn.errorMsg; }
    else if (turn.finalAnswer !== null && turn.finalAnswer !== undefined) { result.status = 'success'; result.answer = String(turn.finalAnswer); }
    else { result.status = 'failure'; result.answer = ''; result.error = '未收到最终答案帧'; }
    Object.assign(result, evalsJudge(item, result));
    return result;
  } catch (e) {
    result.elapsedMs = Math.round(performance.now() - t0);
    result.status = 'error';
    const msg = e && e.name === 'AbortError' ? '回放超时或已中止（请检查 BASE / 环境是否可达）' : (e.message || String(e));
    result.error = msg;
    Object.assign(result, evalsJudge(item, result));
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function monParseTs(s){
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function monBucketKey(ts, grain){
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const day = String(d.getDate()).padStart(2,'0');
  if (grain === 'hour'){
    const h = String(d.getHours()).padStart(2,'0');
    return y + '-' + m + '-' + day + ' ' + h + ':00';
  }
  return y + '-' + m + '-' + day;
}

function monAggFromSamples(samples){
  const n = samples.length;
  let success=0, failure=0, stopped=0, toolOk=0, toolFail=0;
  let prompt=0, completion=0, tokenN=0, elapsedSum=0, elapsedN=0;
  for (const s of samples){
    if (s.status === 'success') success++;
    else if (s.status === 'failure') failure++;
    else if (s.status === 'stopped') stopped++;
    for (const t of (s.tools || [])){
      if (!t || typeof t !== 'object') continue;
      if (t.success === true) toolOk++;
      else if (t.success === false) toolFail++;
    }
    const ts = s.traceSummary;
    if (ts && typeof ts === 'object' && (ts.prompt_tokens != null || ts.completion_tokens != null)){
      tokenN++;
      prompt += Number(ts.prompt_tokens || 0) || 0;
      completion += Number(ts.completion_tokens || 0) || 0;
    }
    if (s.elapsedMs != null && Number.isFinite(Number(s.elapsedMs))){
      elapsedSum += Number(s.elapsedMs); elapsedN++;
    }
  }
  const toolTotal = toolOk + toolFail;
  return {
    sampleCount: n, successCount: success, failureCount: failure, stoppedCount: stopped,
    toolSuccessCount: toolOk, toolFailureCount: toolFail,
    toolSuccessRate: toolTotal ? toolOk / toolTotal : null,
    toolFailureRate: toolTotal ? toolFail / toolTotal : null,
    promptTokensSum: prompt, completionTokensSum: completion, tokenSampleCount: tokenN,
    avgElapsedMs: elapsedN ? Math.round(elapsedSum / elapsedN) : null,
    failRate: n ? (failure + stopped) / n : null,
  };
}
function monBuildTrend(samples, grain){
  const map = {};
  for (const s of samples){
    const ts = monParseTs(s.savedAt || s.updatedAt);
    if (ts == null) continue;
    const k = monBucketKey(ts, grain);
    if (!map[k]) map[k] = { key:k, n:0, fail:0, prompt:0, completion:0, tokenN:0, elapsedSum:0, elapsedN:0 };
    const b = map[k];
    b.n++;
    if (s.status === 'failure' || s.status === 'stopped') b.fail++;
    const tr = s.traceSummary;
    if (tr && typeof tr === 'object' && (tr.prompt_tokens != null || tr.completion_tokens != null)){
      b.tokenN++;
      b.prompt += Number(tr.prompt_tokens || 0) || 0;
      b.completion += Number(tr.completion_tokens || 0) || 0;
    }
    if (s.elapsedMs != null && Number.isFinite(Number(s.elapsedMs))){
      b.elapsedSum += Number(s.elapsedMs); b.elapsedN++;
    }
  }
  return Object.keys(map).sort().map(k => {
    const b = map[k];
    return {
      key: k, n: b.n,
      successRate: b.n ? (b.n - b.fail) / b.n : null,
      failRate: b.n ? b.fail / b.n : null,
      tokens: b.prompt + b.completion,
      tokenN: b.tokenN,
      avgElapsedMs: b.elapsedN ? Math.round(b.elapsedSum / b.elapsedN) : null,
    };
  });
}

function monDetectAnomalies(samples){
  const now = Date.now();
  const h24 = 24 * 3600 * 1000;
  const recent = [], base = [];
  for (const s of samples){
    const ts = monParseTs(s.savedAt || s.updatedAt);
    if (ts == null) continue;
    const age = now - ts;
    if (age <= h24) recent.push(s);
    else if (age <= 7 * h24) base.push(s);
  }
  const MIN = 5;
  if (recent.length < MIN || base.length < MIN){
    return { ok: true, insufficient: true, messages: ['样本不足（最近24h 与此前基线各需至少 5 条，才做异常判断）'], recent: recent.length, base: base.length };
  }
  const ra = monAggFromSamples(recent);
  const ba = monAggFromSamples(base);
  const msgs = [];
  if (ra.failRate != null && ba.failRate != null && (ra.failRate - ba.failRate) >= 0.20){
    msgs.push('失败率异常：最近 ' + Math.round(ra.failRate*100) + '%，基线 ' + Math.round(ba.failRate*100) + '%（高出 ≥20 个百分点）');
  }
  if (ra.avgElapsedMs != null && ba.avgElapsedMs != null && ba.avgElapsedMs > 0 && ra.avgElapsedMs >= ba.avgElapsedMs * 1.5){
    msgs.push('耗时异常：最近平均 ' + ra.avgElapsedMs + ' ms，基线 ' + ba.avgElapsedMs + ' ms（≥1.5 倍）');
  }
  const rTokN = ra.tokenSampleCount, bTokN = ba.tokenSampleCount;
  if (rTokN >= 3 && bTokN >= 3){
    const rAvg = (ra.promptTokensSum + ra.completionTokensSum) / rTokN;
    const bAvg = (ba.promptTokensSum + ba.completionTokensSum) / bTokN;
    if (bAvg > 0 && rAvg >= bAvg * 1.5){
      msgs.push('Token 异常：最近平均合计 ' + Math.round(rAvg) + '，基线 ' + Math.round(bAvg) + '（≥1.5 倍；计入有轨迹样本）');
    }
  }
  return { ok: msgs.length === 0, insufficient: false, messages: msgs.length ? msgs : ['未发现异常波动'], recent: recent.length, base: base.length, ra, ba };
}

function monBarRows(trend, field){
  if (!trend.length) return '<div class="muted small">暂无趋势数据</div>';
  let max = 0;
  for (const r of trend){
    const v = field === 'tokens' ? (r.tokens || 0) : (field === 'failRate' ? (r.failRate || 0) : (r.successRate || 0));
    if (v > max) max = v;
  }
  if (max <= 0) max = 1;
  return '<div class="mon-bars">' + trend.slice(-14).map(r => {
    let v, label, cls = '';
    if (field === 'tokens'){ v = r.tokens || 0; label = String(v); }
    else if (field === 'failRate'){ v = r.failRate || 0; label = Math.round(v*100) + '%'; if (v >= 0.3) cls=' bad'; else if (v >= 0.15) cls=' warn'; }
    else { v = r.successRate || 0; label = Math.round(v*100) + '%'; }
    const pct = Math.max(2, Math.round((v / max) * 100));
    return '<div class="mon-bar-row"><div class="mono">' + esc(r.key) + '</div><div class="mon-bar-track"><div class="mon-bar-fill' + cls + '" style="width:' + pct + '%"></div></div><div>' + esc(label) + ' · n=' + r.n + '</div></div>';
  }).join('') + '</div>';
}
function expCfgFromForm(prefix){
  return {
    agentCode: (document.getElementById(prefix + 'Agent') && document.getElementById(prefix + 'Agent').value || '').trim(),
    systemPrompt: (document.getElementById(prefix + 'Prompt') && document.getElementById(prefix + 'Prompt').value) || '',
    skills: (document.getElementById(prefix + 'Skills') && document.getElementById(prefix + 'Skills').value) || '',
    base: (document.getElementById(prefix + 'Base') && document.getElementById(prefix + 'Base').value || '').trim() || baseClean(),
    contract: (document.getElementById(prefix + 'Contract') && document.getElementById(prefix + 'Contract').value) || (chat.cfg.contract || 'official'),
  };
}

function expCfgFields(prefix, title, defaults){
  defaults = defaults || {};
  let h = '<div class="exp-col"><h4>' + esc(title) + '</h4><div class="mon-form">';
  h += '<div><label>agentCode</label><input id="' + prefix + 'Agent" value="' + esc(defaults.agentCode || (chat.cfg.agentCode || 'lingxi')) + '"></div>';
  h += '<div><label>systemPrompt</label><textarea id="' + prefix + 'Prompt">' + esc(defaults.systemPrompt != null ? defaults.systemPrompt : (chat.cfg.systemPrompt || '')) + '</textarea></div>';
  h += '<div><label>skills</label><input id="' + prefix + 'Skills" value="' + esc(defaults.skills != null ? defaults.skills : (chat.cfg.skills || '')) + '"></div>';
  h += '<div><label>BASE（可与当前页不同）</label><input id="' + prefix + 'Base" value="' + esc(defaults.base || baseClean()) + '"></div>';
  h += '<div><label>契约</label><select id="' + prefix + 'Contract"><option value="official">正式</option><option value="compat">兼容</option></select></div>';
  h += '</div></div>';
  return h;
}
function casesAutoSuggest(c){
  const snap = (c && c.snapshot) || {};
  const tools = Array.isArray(snap.tools) ? snap.tools : [];
  const blob = [snap.query, snap.answer, snap.status, c.reason, c.note, c.feedback && c.feedback.text,
    ...(tools.map(t => [t.tool, t.success, t.error, t.message].join(' ')))].map(x => String(x||'')).join('\n').toLowerCase();
  const toolFail = tools.some(t => t && t.success === false);
  const toolFailText = /工具失败|tool error|tool_fail|调用失败|skill.*fail|tool.*fail/.test(blob);
  if (toolFail || toolFailText){
    return { category: 'tool_failure', reason: '规则：存在工具 success=false 或失败相关文本', rule: 'tool_failure' };
  }
  if (/上下文|截断|context window|历史对话|session.*(丢失|过期)|context.*(fail|error|truncat)/.test(blob)){
    return { category: 'context', reason: '规则：文本出现上下文/截断/历史相关失败信号', rule: 'context' };
  }
  if (/拒答|无法回答|不能回答|答非所问|guard/.test(blob)){
    return { category: '', reason: '规则：疑似拒答/答非所问，需人工判断（不自动标为意图识别）', rule: 'needs_human' };
  }
  if (snap.status === 'failure' || snap.status === 'error' || snap.status === 'stopped' || (c.feedback && c.feedback.helpful === false)){
    return { category: 'harness', reason: '规则：有失败/停止/负反馈信号，但无法归入工具或上下文', rule: 'harness' };
  }
  return { category: '', reason: '规则：无明显自动信号，保持待归因', rule: 'none' };
}

async function casesApplyAutoSuggest(c, opts){
  opts = opts || {};
  const sug = casesAutoSuggest(c);
  const patch = {
    suggestedCategory: sug.category,
    suggestedReason: sug.reason,
    suggestedRule: sug.rule,
    suggestedAt: new Date().toISOString(),
  };
  // do not auto-change category/status — suggestion only
  const resp = await fetch('/__api__/cases/' + encodeURIComponent(c.id), {
    method: 'PATCH', headers: {'Content-Type':'application/json'}, body: JSON.stringify(patch), cache: 'no-store'
  });
  const js = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js.case || Object.assign({}, c, patch);
}

evalHostInit();
