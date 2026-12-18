'use strict';
/* =====================================================================
 * 常量与接口定义
 * ===================================================================== */
const ENVS = {
  test: 'http://10.187.144.41:9090/znkf-reactcore',
  dev:  'http://127.0.0.1:9911',
  mock: 'http://127.0.0.1:18080',
};
const ENDPOINTS = [
  {id:'official', n:1,  method:'POST',     path:'/api/agent/chat',              title:'正式契约（SSE）',   desc:'主入口。请求体含 query，以及可选的 sessionId、userId、agentCode、systemPrompt、skills、extensions、profile（maxSteps / modelId / showThinking / thinking / historyMode / historyTurns）。首帧 accepted 给出 traceId；终帧 done.answer 为完整答案。'},
  {id:'compat',   n:2,  method:'POST',     path:'/api/agent/chat/compat',       title:'兼容契约（SSE）',   desc:'旧前端格式。只有 event: message，data 为裸文本按前缀区分；最终答案取 finish 信封的 data.data.readMessage。extend.max_rounds 映射为 profile.maxSteps。'},
  {id:'cancel',   n:3,  method:'POST',     path:'/api/agent/chat/cancel',       title:'取消活跃请求',     desc:'前端「停止生成」时调用。只有状态码、无响应体：204 已接受 / 400 traceId 缺失 / 404 未命中活跃请求。'},
  {id:'trace',    n:4,  method:'GET',      path:'/api/agent/trace/{traceId}',   title:'完整轨迹（只读）', desc:'一轮 run 的会话快照、消息链、模型调用与工具调用明细。extras=keep|drop；full=true 追加 rounds[]。需数据源，否则 503。'},
  {id:'sft',      n:5,  method:'GET',      path:'/api/agent/trace/{traceId}/sft', title:'微调样本 JSONL', desc:'服务端权威的微调样本导出。200 为 text/plain JSONL 附件。无配对行 404；未配数据源时文档写 503 空体。'},
  {id:'preview',  n:6,  method:'GET',      path:'/internal/prompt/preview',     title:'提示词组装预览',   desc:'干跑：不读历史、不调 LLM。需开关 reactcore.prompt-preview.enabled=true（默认关），当前测试环境未开启。'},
  {id:'metrics',  n:7,  method:'GET',      path:'/internal/react-metrics',      title:'运行时指标快照',   desc:'键为指标名、值为计数。当前仅 reactcore.trace.written。开关 reactcore.metrics.endpoint.enabled=true（dev 已开）。'},
  {id:'sessions', n:8,  method:'GET',      path:'/internal/sessions',           title:'会话目录',         desc:'服务端会话目录（debug-ui 会话列表）。需数据源，否则 503。只读、零鉴权（网关限源）。'},
  {id:'agents',   n:9,  method:'GET',      path:'/internal/agents',             title:'agent 目录',       desc:'agent 编码与展示名，供 debug-ui 下拉。需数据源，否则 503。文档正文没有请求参数和响应样例。'},
  {id:'feedback', n:10, method:'POST/GET', path:'/internal/feedback',           title:'调试台反馈',       desc:'赞/踩/问题，写入 agent_feedback。需数据源，否则 503。文档正文没有请求体和响应字段。'},
  {id:'mcp',      n:11, method:'POST',     path:'/mcp/{group}',                 title:'MCP 自环端点',     desc:'四域 refer/data/aux/methods。仅本机（127.0.0.1）可达；经网关对外调用返回 403 是安全设计，不是故障。'},
];

const SAMPLE = {
  query: '一句话:水在标准大气压下多少度沸腾?',
  officialTrace: '01M9C9XKZMYK0CJAMDV903XN1N',
};

/* 每个接口的表单值（预填文档样例） */
const SFT_TRACE = '01M9CV8JBY78330VX0NY1W4V7M';
const forms = {
  official: {query: SAMPLE.query, sessionId: 'deploy-check-1', userId: 'ops', agentCode: 'lingxi', systemPrompt: '', skills: '', extensions: '', maxSteps:'', modelId:'', showThinking:'', thinking:'', historyMode:'', historyTurns:'', mockSlow:false, mockError:false, mockScenario:''},
  compat:   {agentId: 'lingxi-guard', userId: 'ops', channel: 'handover', text: SAMPLE.query, extend: '{"max_rounds":3}', mockSlow:false, mockScenario:''},
  cancel:   {traceId: SAMPLE.officialTrace, mockScenario:''},
  trace:    {traceId: SAMPLE.officialTrace, extras: '', full: '', mockScenario:''},
  sft:      {traceId: SFT_TRACE, extras: '', mockScenario:''},
  preview:  {agentCode: 'lingxi', query: '水沸腾多少度', system: '', skills: '', mode: 'base', mockDisabled:false, mockScenario:''},
  metrics:  {mockScenario:''},
  sessions: {userId: '', limit: '30', mockScenario:''},
  agents:   {mockScenario:''},
  feedback: {method:'GET', body:'{\n  "traceId": "01M9CV8JBY78330VX0NY1W4V7M",\n  "vote": "down",\n  "issue": "回答没有引用出处"\n}', mockScenario:''},
  mcp:      {group: 'refer', sessionId: '', mockGateway:false, mockScenario:'',
             initBody: JSON.stringify({jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'ops', version:'1'}}}, null, 2),
             listBody: JSON.stringify({jsonrpc:'2.0', id:2, method:'tools/list', params:{}}, null, 2)},
};

const state = {
  ep: 'official',
  env: 'test',
  base: ENVS.test,
  latestTrace: {official: '', compat: ''},
  results: {},   // ep -> result
};

/* =====================================================================
 * 工具函数
 * ===================================================================== */
const $ = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => Array.from(r.querySelectorAll(s));
function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function pretty(v){ try { return JSON.stringify(typeof v === 'string' ? JSON.parse(v) : v, null, 2); } catch(e){ return String(v); } }
function tryJson(s){ try { return JSON.parse(s); } catch(e){ return undefined; } }
function fmtMs(ms){ return ms < 1000 ? ms + ' ms' : (ms/1000).toFixed(2) + ' s'; }
function fmtOffset(ms){ return '+' + (ms/1000).toFixed(2) + 's'; }
function shq(s){ return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
/* 轻量 markdown：仅 **加粗**，其余按纯文本（已转义） */
function miniMd(s){ return esc(s).replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>'); }
function baseClean(){ return state.base.trim().replace(/\/+$/, ''); }

async function copyText(text, btn){
  try { await navigator.clipboard.writeText(text); }
  catch(e){
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch(_){}
    ta.remove();
  }
  if (btn){ const old = btn.textContent; btn.textContent = '已复制'; setTimeout(()=>btn.textContent = old, 1200); }
}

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
function respHeaders(resp){
  const out = [];
  resp.headers.forEach((v, k) => { if (k !== 'transfer-encoding') out.push([k, v]); });
  return out;
}

/* =====================================================================
 * 左侧接口列表
 * ===================================================================== */
function methodHtml(method){
  return String(method).split('/').map(m => `<span class="m ${esc(m.toLowerCase())}">${esc(m)}</span>`).join('');
}
function renderEpList(){
  $('#epList').innerHTML = ENDPOINTS.map(e => `
    <li data-ep="${e.id}" class="${e.id === state.ep ? 'active' : ''}">
      <span class="ep-num">${e.n}</span>
      <span><div class="ep-title">${esc(e.title)}</div>
      <div class="ep-path">${methodHtml(e.method)}${esc(e.path)}</div></span>
    </li>`).join('');
  $$('#epList li').forEach(li => li.onclick = () => { saveForm(); state.ep = li.dataset.ep; persistPageState({ep: state.ep}); renderAll(); });
}

/* =====================================================================
 * 中间：表单
 * ===================================================================== */
function field(label, key, opts = {}){
  const v = forms[state.ep][key] ?? '';
  const req = opts.required ? '<span class="req">必填</span>' : (opts.optional ? '<span class="opt">可选</span>' : '');
  let ctl;
  if (opts.type === 'select'){
    ctl = `<select data-k="${key}">${opts.options.map(o => `<option value="${esc(o)}" ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  } else if (opts.type === 'textarea'){
    ctl = `<textarea data-k="${key}" rows="${opts.rows || 3}" spellcheck="false" placeholder="${esc(opts.placeholder || '')}">${esc(v)}</textarea>`;
  } else {
    const input = `<input type="text" data-k="${key}" spellcheck="false" value="${esc(v)}" placeholder="${esc(opts.placeholder || '')}">`;
    ctl = opts.extraBtn ? `<div class="inline">${input}${opts.extraBtn}</div>` : input;
  }
  return `<div class="field" data-field="${key}"><label><span class="k">${esc(label)}</span>${req}${opts.labelNote ? `<span class="opt">${esc(opts.labelNote)}</span>` : ''}</label>${ctl}${opts.hint ? `<div class="hint">${opts.hint}</div>` : ''}</div>`;
}
function selectField(key, label, options, hint){
  const v = forms[state.ep][key] ?? '';
  return `<div class="field" data-field="${key}"><label><span class="k">${esc(label)}</span><span class="opt">可选</span></label><select data-k="${key}">${options.map(([val, lab]) => `<option value="${esc(val)}" ${val === v ? 'selected' : ''}>${esc(lab)}</option>`).join('')}</select>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
}

function latestTraceBtn(target){
  const t = state.latestTrace.official || state.latestTrace.compat;
  return `<button type="button" class="btn small" data-fill-latest="${target}" ${t ? '' : 'disabled'} title="${t ? esc(t) : '还没有从 accepted 帧拿到 traceId'}">填入最近 traceId</button>`;
}

function mockOpts(items){
  if (state.env !== 'mock') return '';
  return `<details class="mock-opts"><summary>本地 mock 演示选项（仅 mock 有效）</summary>${items.map(([k, label]) =>
    `<label><input type="checkbox" data-k="${k}" ${forms[state.ep][k] ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</details>`;
}

function renderForm(){
  const ep = ENDPOINTS.find(e => e.id === state.ep);
  $('#formTitle').textContent = `${ep.n}. ${ep.title}`;
  const shownMethod = state.ep === 'feedback' ? (forms.feedback.method || 'GET') : ep.method;
  $('#formPath').innerHTML = methodHtml(shownMethod) + esc(ep.path);
  $('#formDesc').textContent = ep.desc;
  const f = forms[state.ep];
  let html = '', actions = '';

  if (state.ep === 'official'){
    html += field('query', 'query', {required:true, type:'textarea', rows:2});
    html += '<div class="row2">' + field('sessionId', 'sessionId', {optional:true, hint:'多轮会话标识'}) + field('userId', 'userId', {optional:true, hint:'用 ops 类测试账号'}) + '</div>';
    html += `<div class="field" data-field="agentCode"><label><span class="k">agentCode</span><span class="opt">可选</span></label>${agentSelectHtml(f.agentCode, 'data-k="agentCode"')}<div class="hint${agentCatalog.status === 'error' ? ' warn' : ''}" id="agentCatalogHint">${esc(agentCatalogHintText())}</div></div>`;
    html += field('systemPrompt', 'systemPrompt', {optional:true, type:'textarea', rows:2, hint:'调用方直传，显式优先'});
    html += field('skills', 'skills', {optional:true, placeholder:'JSON 数组，如 ["skill_a"]；或逗号分隔', hint:'用户显式技能，触发严格模式'});
    html += field('extensions', 'extensions', {optional:true, type:'textarea', rows:2, placeholder:'JSON 对象，如 {"k":"v"}', hint:'业务自由袋，需为 JSON 对象'});
    html += '<details class="mock-opts" open><summary>profile（执行参数。showThinking 留空也发送 true；其余键留空不传）</summary>';
    html += selectField('thinking', 'thinking', [
      ['', '不传（默认档：思考开，走网关默认）'],
      ['off', 'off 关思考（enable_thinking=false）'],
      ['low', 'low 精简思考（reasoning_effort=low + 150 字锚点；合规不稳）'],
      ['medium', 'medium 默认'],
      ['high', 'high 仅提示词加深（网关拒绝 reasoning_effort=high，不得承诺更准）'],
    ], '大小写不敏感。优先级：请求 profile.thinking &gt; 渠道 channels.*.thinking &gt; agent profile_json.thinking &gt; 全局 reactcore.llm.thinking。旧键 enable-thinking:false 等价 off。');
    html += selectField('historyMode', 'historyMode', [
      ['', '不传（跟随渠道 / agent / 全局；内核缺省 pairs）'],
      ['pairs', 'pairs 历史轮只回放问答对'],
      ['full', 'full 历史轮重发完整消息链（user → assistant(tool_calls) → tool → assistant）'],
    ], '2026-12-15 起 dev/sit/test/prod 的 yml 已显式配置 history-mode: full。优先级：请求 profile &gt; 渠道 channels.*.history-mode &gt; agent profile_json.historyMode &gt; 全局 reactcore.context.history-mode。轨迹可见 profile.historyMode、state["conversation.historyMode"]、state["conversation.chainTurns"]。');
    html += '<div class="row2">' + field('historyTurns', 'historyTurns', {optional:true, placeholder:'留空=跟随配置；0=本轮不加载历史', hint:'整数。运行期仍受会话存储可回源轮数封顶。'}) + field('maxSteps', 'maxSteps', {optional:true, placeholder:'留空=未指定；0=直答一次', hint:'可空。只传 thinking 等字段时不要顺带传 0，否则会误进 SKIP_PLANNER。'}) + '</div>';
    html += '<div class="row2">' + field('modelId', 'modelId', {optional:true, placeholder:'留空不传'}) + selectField('showThinking', 'showThinking', [['', '留空（发送 true）'], ['true', 'true'], ['false', 'false']], '文档没有给出取值。留空或选 true 都发送布尔 true；选了 thinking 档位时一并带上。明确选 false 时发送 false。') + '</div>';
    html += '</details>';
    html += mockOpts([['mockSlow', '慢速回放（帧间隔约 2.5 秒，便于测试「停止生成」）'], ['mockError', '最后一帧改为 error（替代 done）']]);
    actions = `<button class="btn primary" data-act="call">调用</button><button class="btn" data-act="reset">恢复样例</button>`;
  }
  else if (state.ep === 'compat'){
    html += '<div class="row2">' + field('agentId', 'agentId', {type:'select', options:['lingxi-guard', 'lingxi']}) + field('userId', 'userId') + '</div>';
    html += field('channel', 'channel');
    html += field('inputs[].text', 'text', {type:'textarea', rows:2, hint:'放入 inputs: [{"type":"text","text": ...}]'});
    html += field('extend', 'extend', {type:'textarea', rows:2, hint:'JSON 对象。extend.max_rounds → profile.maxSteps；其余键全量进 extensions（Core 不解释）。技能由服务端按 skills &gt; explicitSkills &gt; skill 宽容提取。'});
    html += mockOpts([['mockSlow', '慢速回放（帧间隔约 2.5 秒）']]);
    actions = `<button class="btn primary" data-act="call">调用</button><button class="btn" data-act="reset">恢复样例</button>`;
  }
  else if (state.ep === 'cancel'){
    html += field('traceId', 'traceId', {extraBtn: latestTraceBtn('cancel'), hint:'从接口 1 的 accepted 帧取；compat 帧的 id 也是 traceId。'});
    html += `<div class="note info">同一 traceId 下多个活跃请求全部取消。204 只表示「已接受取消」，不保证所有工作已退出；取消后原流通常关闭且没有正常 done 帧，属预期。</div>`;
    actions = `<button class="btn primary" data-act="call">调用</button>`;
  }
  else if (state.ep === 'trace'){
    html += field('traceId（路径参数）', 'traceId', {extraBtn: latestTraceBtn('trace'), hint:'只读、不调 LLM、不阻塞主链。'});
    {
      const v = f.extras || '';
      html += '<div class="field" data-field="extras"><label><span class="k">extras</span><span class="opt">可选</span></label>'
        + '<select data-k="extras">'
        + '<option value=""' + (v===''?' selected':'') + '>默认（不带参数，服务端按 keep）</option>'
        + '<option value="keep"' + (v==='keep'?' selected':'') + '>keep（保留 name / is_error / image_count）</option>'
        + '<option value="drop"' + (v==='drop'?' selected':'') + '>drop（只输出 OpenAI 标准字段）</option>'
        + '</select>'
        + '<div class="hint">查询参数。默认 keep 保留内部扩展；drop 丢弃 name / is_error / image_count。只作用于 messages，不删行级以外的业务字段。</div></div>';
    }
    html += selectField('full', 'full', [
      ['', '默认（不带参数，服务端按 false，不追加 rounds）'],
      ['false', 'false'],
      ['true', 'true 微调全量视图：追加 rounds[]'],
    ], 'true 时追加 rounds[]（每轮 traceId / turnNo / messages 全量增量 / modelCalls，含 tools 快照与 metadata）。messagesFull 已于 2026-12-15 删除，完整跨轮序列改走 /sft。rounds 组装失败时键缺省，不报错。');
    html += '<div class="note warn">文档实测：测试环境用该端点查 traceId 返回 404（trace 未落到查询所用库或端点未接入数据面），但指标 <code>reactcore.trace.written</code> 有计数。有引用块时同时返回 <code>refer</code>（原文块）和 <code>referList</code>（index / title / content）；无引用时 referList 不出现。思考字段在输出边界映射为 <code>reasoning_content</code>，响应里不再出现 thinking。本地 mock 中 <code>01M9CV8JBY78330VX0NY1W4V7M</code> 返回 200 成功结构。</div>';
    actions = '<button class="btn primary" data-act="call">调用</button>';
  }
  else if (state.ep === 'sft'){
    html += field('traceId（路径参数）', 'traceId', {extraBtn: latestTraceBtn('sft'), hint:'一次 run 的 traceId。'});
    {
      const v = f.extras || '';
      html += '<div class="field" data-field="extras"><label><span class="k">extras</span><span class="opt">可选</span></label>'
        + '<select data-k="extras">'
        + '<option value=""' + (v===''?' selected':'') + '>默认（不带参数，服务端按 keep）</option>'
        + '<option value="keep"' + (v==='keep'?' selected':'') + '>keep（messages 保留 name / is_error / image_count）</option>'
        + '<option value="drop"' + (v==='drop'?' selected':'') + '>drop（messages 只留 OpenAI 标准字段）</option>'
        + '</select>'
        + '<div class="hint">只控制 messages 内非标准扩展字段，不影响行级 __meta__。</div></div>';
    }
    html += '<div class="note info">200 的 Content-Type 为 <code>text/plain;charset=UTF-8</code>，并带 <code>Content-Disposition: attachment; filename="sft-{traceId}.jsonl"</code>。每模型调用一行：<code>messages</code> 与 <code>tools</code> 平级（tools 可缺省），<code>__meta__</code> 含 traceId / turnNo / step，来自落库链时带 prefixSource=run-chain。失败重试（metadata.success=false）由服务端过滤，旧行无 metadata 视为成功。无 rounds / 无配对行返回 404。未配数据源：接口一览和正文写「503 空体」；紧随其后的示例却是带 message 的 JSON，两处不一致。</div>';
    html += '<div class="note warn">行 messages 直接取该轮落库的完整消息链，切到该行完成体 assistant 为止，不再按 max-turn 二次拼接。两处已知差异：① system 是基座版，运行期注入的 steps_budget / 终答指令不进样本；② 触发 overflow 压缩的轮，链保存的是压缩后形态。</div>';
    actions = '<button class="btn primary" data-act="call">调用</button>';
  }
  else if (state.ep === 'agents'){
    html += '<div class="note info">GET，无文档规定的查询参数。用途是 agent 目录（编码 + 展示名），给 debug-ui 下拉用。需数据源，否则 503。</div>';
    html += '<div class="note warn">文档只在接口一览写了这一行，正文没有请求参数、响应字段和示例报文。页面可以发起调用并原样展示 JSON；本地 mock 的字段是按「编码 + 展示名」编写的占位，不代表真实契约。</div>';
    actions = '<button class="btn primary" data-act="call">调用</button>';
  }
  else if (state.ep === 'feedback'){
    html += selectField('method', '方法', [['GET', 'GET 读取'], ['POST', 'POST 写入']], '文档写的是 POST/GET 同一路径。');
    if ((f.method || 'GET') === 'POST'){
      html += field('请求体', 'body', {type:'textarea', rows:8, hint:'文档没有规定字段。下面的 traceId / vote / issue 只是按「赞、踩、问题」准备的 mock 占位，可整段改成你要发给真实后端的 JSON。'});
    } else {
      html += '<div class="note info">GET 不带查询参数（文档没有列出任何参数）。</div>';
    }
    html += '<div class="note warn">需数据源，否则 503。文档没有给出 503 的响应体，也没有给出赞/踩/问题在 JSON 里的键名。页面不会把占位字段当成正式契约。</div>';
    actions = '<button class="btn primary" data-act="call">调用</button>';
  }
  else if (state.ep === 'sessions'){
    html += field('userId', 'userId', {optional:true, hint:'用户 ID；为空则不过滤。'});
    html += field('limit', 'limit', {optional:true, hint:'返回上限，默认 30，钳制到 1～200。total 为本次返回条数（非全库总数）。'});
    html += '<div class="note info">只读会话目录，不调 LLM、不写库。未配置数据源时返回 503 <code>{"message":"会话目录查询未启用：未配置数据源"}</code>。空数据时 total=0、sessions=[]、notes 含说明。</div>';
    actions = '<button class="btn primary" data-act="call">调用</button>';
  }
  else if (state.ep === 'preview'){
    html += field('agentCode', 'agentCode', {required:true});
    html += field('query', 'query', {optional:true});
    html += field('system', 'system', {optional:true, type:'textarea', rows:2, hint:'调用方基座'});
    html += field('skills', 'skills', {optional:true, placeholder:'逗号/空格分隔', hint:'显式技能'});
    html += field('mode', 'mode', {type:'select', options:['base', 'firstTurn'], hint:'默认 base；推荐 firstTurn——同时展示 system 与首轮 user 消息，更接近真实请求。'});
    html += `<div class="note warn">开关 <code>reactcore.prompt-preview.enabled=true</code> 才注册该端点；<b>当前测试环境未开启</b>，返回 Spring 默认 404 属预期。</div>`;
    html += mockOpts([['mockDisabled', '模拟开关未开（返回 404）']]);
    actions = `<button class="btn primary" data-act="call">调用</button>`;
  }
  else if (state.ep === 'metrics'){
    html += `<div class="note info">该接口无请求参数、无请求体，直接点击「调用」。</div>`;
    actions = `<button class="btn primary" data-act="call">调用</button>`;
  }
  else if (state.ep === 'mcp'){
    html += field('group（域）', 'group', {type:'select', options:['refer', 'data', 'aux', 'methods']});
    html += `<div class="note warn"><b>MCP 仅本机可达</b>：安全设计只允许 127.0.0.1 访问。若 BASE 是测试环境网关地址，返回 <code>403 {"error":"mcp endpoint is loopback-only"}</code> 是预期行为，不是故障。验证需在应用所在机器上把 BASE 设为本机 dev（默认 9911）。<br>本页面经本机代理转发时，服务端看到的来源是运行 server.py 的机器。<br>文档给出的启动日志发现数：lingxi-refer 5 / lingxi-data 3 / lingxi-aux 8 / lingxi-methods 3；deepq-aio 不应出现。本页看不到启动日志，数字需到应用机器上核对。</div>`;
    html += `<div class="steps">
      <div class="step"><div><div class="s-t">① initialize</div><div class="s-d">保存响应头 Mcp-Session-Id</div></div><button class="btn primary" data-act="mcp-init">调用 initialize</button></div>
      <div class="step"><div><div class="s-t">② tools/list</div><div class="s-d">请求头带 Mcp-Session-Id：${f.sessionId ? esc(f.sessionId) : '<span class="muted">（尚未获取，请先执行 ①）</span>'}</div></div><button class="btn primary" data-act="mcp-list">调用 tools/list</button></div>
    </div>`;
    html += field('Mcp-Session-Id（第 ① 步返回，可手动修改）', 'sessionId', {optional:true});
    html += field('① 请求体', 'initBody', {type:'textarea', rows:7});
    html += field('② 请求体', 'listBody', {type:'textarea', rows:3});
    html += mockOpts([['mockGateway', '模拟经网关对外访问（返回 403 loopback-only）']]);
    actions = `<span class="muted small">两步分别点击上方按钮。</span>`;
  }
  $('#formBody').innerHTML = mockScenarioSelectHtml() + html;
  $('#formActions').innerHTML = actions;
  const scSel = $('#formBody [data-mock-scn]');
  if (scSel) scSel.onchange = () => {
    forms[state.ep].mockScenario = scSel.value;
    mockApplyScenarioFields(state.ep);
    persistPageState({forms: forms});
    renderForm();
  };
  bindForm();
  renderCurl();
}

function bindForm(){
  $$('#formBody [data-k]').forEach(el => {
    const ev = (el.tagName === 'SELECT' || el.type === 'checkbox') ? 'change' : 'input';
    el.addEventListener(ev, () => {
      forms[state.ep][el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value;
      persistPageState({forms: forms});
      el.closest('.field')?.classList.remove('invalid');
      if (state.ep === 'feedback' && el.dataset.k === 'method'){ renderForm(); return; }
      renderCurl();
    });
  });
  $$('#formBody [data-fill-latest]').forEach(b => b.onclick = () => {
    const t = state.latestTrace.official || state.latestTrace.compat;
    if (!t) return;
    forms[state.ep].traceId = t;
    renderForm();
  });
  $$('#formActions [data-act], #formBody [data-act]').forEach(b => b.onclick = () => {
    const a = b.dataset.act;
    if (a === 'call') doCall(state.ep);
    else if (a === 'reset') resetForm();
    else if (a === 'mcp-init') doCall('mcp', 'init');
    else if (a === 'mcp-list') doCall('mcp', 'list');
  });
}

function resetForm(){
  const seed = pageDefaults.forms && pageDefaults.forms[state.ep];
  if (seed && (state.ep === 'official' || state.ep === 'compat')) {
    const keep = ['mockSlow', 'mockError', 'mockScenario'];
    const next = Object.assign({}, seed);
    keep.forEach(k => { if (k in forms[state.ep]) next[k] = forms[state.ep][k]; });
    Object.assign(forms[state.ep], next);
    persistPageState({forms: forms});
  }
  renderForm();
}

function saveForm(){ /* 表单值实时写入 forms，无需额外保存 */ }

function markInvalid(key){
  const el = $(`#formBody .field[data-field="${key}"]`);
  if (el) el.classList.add('invalid');
}

/* ---------- 构造请求 ---------- */
function parseSkills(s){
  s = (s || '').trim();
  if (!s) return undefined;
  if (s.startsWith('[')){ const v = tryJson(s); if (v === undefined) throw new Error('skills 不是合法 JSON 数组'); return v; }
  return s.split(/[,，\s]+/).filter(Boolean);
}
function buildProfile(f){
  const p = {};
  // 文档把 showThinking 列进 profile，但没有给取值。默认负载带 {"showThinking":true}、不带 thinking；
  // 选了档位时同时带 showThinking:true 和 thinking。只有页面明确选 false 才发送 false。
  const st = String(f.showThinking ?? '').trim();
  p.showThinking = st === 'false' ? false : true;
  const thinking = String(f.thinking || '').trim();
  if (thinking) p.thinking = thinking;
  const hm = String(f.historyMode || '').trim();
  if (hm) p.historyMode = hm;
  const ht = String(f.historyTurns ?? '').trim();
  if (ht !== ''){
    if (!/^-?\d+$/.test(ht)) throw new Error('historyTurns 需为整数；留空表示跟随配置，0 表示本轮不加载历史');
    p.historyTurns = Number(ht);
  }
  const ms = String(f.maxSteps ?? '').trim();
  if (ms !== ''){
    if (!/^-?\d+$/.test(ms)) throw new Error('maxSteps 需为整数；留空表示未指定，显式 0 才是直答');
    p.maxSteps = Number(ms);
  }
  const mid = String(f.modelId || '').trim();
  if (mid) p.modelId = mid;
  return p;
}
function parseObj(s, name){
  s = (s || '').trim();
  if (!s) return undefined;
  const v = tryJson(s);
  if (v === undefined || typeof v !== 'object' || Array.isArray(v) || v === null) throw new Error(name + ' 需为 JSON 对象');
  return v;
}

/* 返回 {method, path, body(string|undefined), headers, curlHeaders, error} */
function buildRequest(ep, step){
  const f = forms[ep];
  try {
    if (ep === 'official'){
      if (!f.query.trim()) { markInvalid('query'); throw new Error('query 必填'); }
      const b = {query: f.query};
      if (f.sessionId.trim()) b.sessionId = f.sessionId.trim();
      if (f.userId.trim()) b.userId = f.userId.trim();
      if (f.agentCode) b.agentCode = f.agentCode;
      if (f.systemPrompt.trim()) b.systemPrompt = f.systemPrompt;
      const sk = parseSkills(f.skills); if (sk !== undefined) b.skills = sk;
      const ext = parseObj(f.extensions, 'extensions'); if (ext !== undefined) b.extensions = ext;
      const profile = buildProfile(f); if (profile) b.profile = profile;
      if (state.env === 'mock' && f.mockSlow) b.mockSlow = true;
      if (state.env === 'mock' && f.mockError) b.mockError = true;
      if (state.env === 'mock' && f.mockScenario) b.mockScenario = f.mockScenario;
      return {method:'POST', path:'/api/agent/chat', body: JSON.stringify(b), headers:{'Content-Type':'application/json'}, sse:true, curlN:true};
    }
    if (ep === 'compat'){
      const b = {agentId: f.agentId, userId: f.userId, channel: f.channel, inputs: [{type:'text', text: f.text}]};
      const ext = parseObj(f.extend, 'extend'); b.extend = ext === undefined ? {} : ext;
      if (state.env === 'mock' && f.mockSlow) b.mockSlow = true;
      if (state.env === 'mock' && f.mockScenario) b.mockScenario = f.mockScenario === 'thinkblanks' ? 'compatblanks' : f.mockScenario;
      return {method:'POST', path:'/api/agent/chat/compat', body: JSON.stringify(b), headers:{'Content-Type':'application/json'}, sse:true, curlN:true};
    }
    if (ep === 'cancel'){
      const cq = new URLSearchParams(); mockScnQuery('cancel', cq);
      return {method:'POST', path:'/api/agent/chat/cancel' + (cq.toString() ? '?' + cq.toString() : ''), body: JSON.stringify({traceId: f.traceId.trim()}), headers:{'Content-Type':'application/json'}};
    }
    if (ep === 'trace'){
      const tq = new URLSearchParams();
      if (f.extras === 'keep' || f.extras === 'drop') tq.set('extras', f.extras);
      if (f.full === 'true' || f.full === 'false') tq.set('full', f.full);
      mockScnQuery('trace', tq);
      return {method:'GET', path:'/api/agent/trace/' + encodeURIComponent(f.traceId.trim()) + (tq.toString() ? '?' + tq.toString() : ''), headers:{}};
    }
    if (ep === 'sft'){
      if (!f.traceId.trim()){ markInvalid('traceId'); throw new Error('traceId 必填'); }
      const sq = new URLSearchParams();
      if (f.extras === 'keep' || f.extras === 'drop') sq.set('extras', f.extras);
      mockScnQuery('sft', sq);
      return {method:'GET', path:'/api/agent/trace/' + encodeURIComponent(f.traceId.trim()) + '/sft' + (sq.toString() ? '?' + sq.toString() : ''), headers:{}};
    }
    if (ep === 'agents'){
      const aq = new URLSearchParams();
      mockScnQuery('agents', aq);
      return {method:'GET', path:'/internal/agents' + (aq.toString() ? '?' + aq.toString() : ''), headers:{}};
    }
    if (ep === 'feedback'){
      const fq = new URLSearchParams();
      mockScnQuery('feedback', fq);
      const method = f.method === 'POST' ? 'POST' : 'GET';
      const path = '/internal/feedback' + (fq.toString() ? '?' + fq.toString() : '');
      if (method === 'GET') return {method, path, headers:{}};
      const body = String(f.body || '').trim();
      if (body && tryJson(body) === undefined) throw new Error('反馈请求体不是合法 JSON');
      return {method, path, body: body || '{}', headers:{'Content-Type':'application/json'}};
    }
    if (ep === 'sessions'){
      const sq = new URLSearchParams();
      if (f.userId.trim()) sq.set('userId', f.userId.trim());
      if (String(f.limit || '').trim()) sq.set('limit', String(f.limit).trim());
      mockScnQuery('sessions', sq);
      return {method:'GET', path:'/internal/sessions' + (sq.toString() ? '?' + sq.toString() : ''), headers:{}};
    }
    if (ep === 'preview'){
      if (!f.agentCode.trim()){ markInvalid('agentCode'); throw new Error('agentCode 必填'); }
      const q = new URLSearchParams();
      q.set('agentCode', f.agentCode.trim());
      if (f.query.trim()) q.set('query', f.query.trim());
      if (f.system.trim()) q.set('system', f.system);
      if (f.skills.trim()) q.set('skills', f.skills.trim());
      if (f.mode) q.set('mode', f.mode);
      if (state.env === 'mock' && f.mockDisabled) q.set('mockDisabled', '1');
      mockScnQuery('preview', q);
      return {method:'GET', path:'/internal/prompt/preview?' + q.toString(), headers:{}};
    }
    if (ep === 'metrics'){
      return {method:'GET', path:'/internal/react-metrics', headers:{}};
    }
    if (ep === 'mcp'){
      let path = '/mcp/' + f.group;
      if (state.env === 'mock' && f.mockGateway) path += '?mockGateway=1';
      else if (state.env === 'mock' && f.mockScenario === 'gateway') path += '?mockScenario=gateway';
      const headers = {'Content-Type':'application/json', 'Accept':'application/json, text/event-stream'};
      let body;
      if (step === 'list'){
        body = f.listBody;
        if (f.sessionId.trim()) headers['Mcp-Session-Id'] = f.sessionId.trim();
      } else {
        body = f.initBody;
      }
      if (tryJson(body) === undefined) throw new Error('MCP 请求体不是合法 JSON');
      return {method:'POST', path, body, headers, mcpStep: step || 'init', curlI: step !== 'list'};
    }
  } catch (e) {
    return {error: e.message};
  }
}

function buildCurl(req){
  const url = baseClean() + req.path;
  const parts = [`curl ${req.curlN ? '-N ' : ''}${req.curlI ? '-sS -i ' : ''}--noproxy '*' --request ${req.method} ${shq(url)}`];
  for (const [k, v] of Object.entries(req.headers || {})) parts.push(`  --header ${shq(k + ': ' + v)}`);
  if (req.body !== undefined) parts.push(`  --data-raw ${shq(req.body)}`);
  return parts.join(' \\\n');
}

let curlStep = 'init';
function renderCurl(){
  const req = buildRequest(state.ep, state.ep === 'mcp' ? curlStep : undefined);
  $('#curlBox').textContent = req.error ? '# ' + req.error : buildCurl(req);
}
$('#copyCurl').onclick = () => copyText($('#curlBox').textContent, $('#copyCurl'));

/* =====================================================================
 * 调用
 * ===================================================================== */
async function doCall(ep, step){
  const req = buildRequest(ep, step);
  if (req.error){ alert(req.error); return; }
  if (ep === 'mcp'){ curlStep = step || 'init'; renderCurl(); }

  const prev = state.results[ep];
  if (prev && prev.controller && prev.phase === 'streaming'){ prev.controller.abort(); }

  const r = {
    ep, step, req, phase: 'connecting', httpStatus: null, statusText: '',
    startedAt: Date.now(), t0: performance.now(), elapsed: 0, ttfb: null,
    headers: [], raw: '', frames: [], error: null, json: null, text: '',
    controller: new AbortController(), cancelInfo: null, abortedByUser: false,
    ctype: '', proxyError: null,
  };
  // 派生的可视化状态
  r.view = newView(ep);
  state.results[ep] = r;
  renderResp();

  let resp;
  try {
    ({resp} = await proxyFetch(req.method, req.path, {body: req.body, headers: req.headers, signal: r.controller.signal}));
  } catch (e) {
    r.phase = e.name === 'AbortError' ? 'cancelled' : 'error';
    r.error = e.name === 'AbortError' ? '已中止' : ('请求失败：' + e.message + '（页面是否通过 python3 server.py 打开？）');
    r.elapsed = performance.now() - r.t0;
    renderResp();
    return;
  }
  r.httpStatus = resp.status;
  r.statusText = resp.statusText;
  r.headers = respHeaders(resp);
  r.ctype = resp.headers.get('content-type') || '';
  r.ttfb = performance.now() - r.t0;
  const isSse = /text\/event-stream/i.test(r.ctype);

  if (!resp.body){
    r.text = await resp.text().catch(()=> '');
    finishNonStream(r);
    return;
  }

  const reader = resp.body.getReader();
  const dec = new TextDecoder('utf-8');
  const parser = new SseParser(fr => onFrame(r, fr));
  r.phase = isSse ? 'streaming' : 'receiving';
  renderResp();
  try {
    while (true){
      const {value, done} = await reader.read();
      if (done) break;
      const chunk = dec.decode(value, {stream: true});
      r.raw += chunk;
      if (isSse) parser.feed(chunk);
      r.elapsed = performance.now() - r.t0;
      scheduleRender();
    }
    const tail = dec.decode();
    if (tail){ r.raw += tail; if (isSse) parser.feed(tail); }
    if (isSse) parser.end();
  } catch (e) {
    if (e.name === 'AbortError') r.abortedByUser = true;
    else { r.error = '读取响应流失败：' + e.message; }
  }
  r.elapsed = performance.now() - r.t0;

  if (!isSse){ finishNonStream(r); return; }

  if (r.abortedByUser) r.phase = 'cancelled';
  else if (r.error) r.phase = 'error';
  else if (resp.status < 200 || resp.status >= 300) r.phase = 'error';
  else if (r.view.cancelledByApi) r.phase = 'cancelled';
  else if (r.ep === 'official' && r.view.errorMsg !== null) r.phase = 'error';
  else if (r.ep === 'compat' && r.view.terminal && r.view.terminal.outcome && r.view.terminal.outcome !== 'SUCCEEDED') r.phase = 'error';
  else r.phase = 'finished';
  renderResp();
}

function finishNonStream(r){
  r.elapsed = performance.now() - r.t0;
  r.text = r.raw;
  r.json = tryJson(r.text);
  if (r.json && r.json.proxyError) r.proxyError = r.json.message;
  // MCP initialize：保存 Mcp-Session-Id
  if (r.ep === 'mcp' && r.step === 'init'){
    const h = r.headers.find(([k]) => k.toLowerCase() === 'mcp-session-id');
    r.mcpSession = h ? h[1] : '';
    if (r.mcpSession){ forms.mcp.sessionId = r.mcpSession; if (state.ep === 'mcp') renderForm(); }
  }
  if (r.abortedByUser) r.phase = 'cancelled';
  else if (r.proxyError) r.phase = 'error';
  else if (r.httpStatus === 204) r.phase = 'finished';
  else if (r.httpStatus >= 200 && r.httpStatus < 300) r.phase = 'finished';
  else if (r.ep === 'cancel' && (r.httpStatus === 400 || r.httpStatus === 404)) r.phase = 'finished';
  else r.phase = 'error';
  renderResp();
}

/* =====================================================================
 * 帧 → 可视化状态
 * ===================================================================== */
function newView(ep){
  return {
    traceId: '', progress: [], thinking: '', content: [], tools: [], toolMap: {},
    done: null, errorMsg: null, finish: null, finishRaw: '', finishError: null, terminal: null,
    answerChunks: [], cancelledByApi: false,
  };
}

function onFrame(r, fr){
  const t = performance.now() - r.t0;
  const item = {t, id: fr.id, event: fr.event || 'message', data: fr.data, raw: fr.raw};
  r.frames.push(item);
  if (r.ep === 'official') classifyOfficial(r, item);
  else if (r.ep === 'compat') classifyCompat(r, item);
  else if (r.ep === 'mcp') classifyMcpSse(r, item);
}

function classifyOfficial(r, it){
  const v = r.view;
  const payload = tryJson(it.data);
  it.json = payload;
  const ev = it.event;
  if (ev === 'accepted'){
    v.traceId = payload && payload.traceId || '';
    if (v.traceId) setLatestTrace('official', v.traceId);
    it.kind = 'accepted';
  } else if (ev === 'progress'){
    v.progress.push({id: it.id, text: payload ? payload.text : it.data}); it.kind = 'progress';
  } else if (ev === 'thinking'){
    v.thinking += payload && payload.text !== undefined ? payload.text : it.data; it.kind = 'thinking';
  } else if (ev === 'content'){
    v.content.push({id: it.id, text: payload && payload.text !== undefined ? payload.text : it.data, seq: v.content.length}); it.kind = 'content';
  } else if (ev === 'tool_start' || ev === 'tool_end'){
    const p = payload || {};
    const key = p.toolUseId || `${p.tool}#${p.step}`;
    let tool = v.toolMap[key];
    if (!tool){ tool = {toolUseId: p.toolUseId, tool: p.tool, step: p.step, startId: null, endId: null, success: undefined}; v.toolMap[key] = tool; v.tools.push(tool); }
    if (ev === 'tool_start') tool.startId = it.id; else { tool.endId = it.id; tool.success = p.success; if (p.tool) tool.tool = p.tool; }
    it.kind = ev;
  } else if (ev === 'done'){
    v.done = payload || {answer: it.data}; it.kind = 'done';
  } else if (ev === 'error'){
    v.errorMsg = payload && payload.message !== undefined ? payload.message : it.data; it.kind = 'error';
  } else {
    it.kind = 'other';
  }
}

function classifyCompat(r, it){
  const v = r.view;
  if (it.id && !v.traceId){ v.traceId = it.id; setLatestTrace('compat', it.id); }
  if (it.event === 'execution_terminal'){
    it.kind = 'execution_terminal';
    v.terminal = tryJson(it.data) || {raw: it.data};
    return;
  }
  const d = it.data;
  if (d.startsWith('progress:')){ it.kind = 'progress'; v.progress.push({text: d.slice('progress:'.length).replace(/^ /, '')}); }
  else if (d.startsWith('thinking:')){ it.kind = 'thinking'; v.thinking += d.slice('thinking:'.length).replace(/^ /, ''); }
  else if (d.startsWith('finish:')){
    it.kind = 'finish';
    const js = d.slice('finish:'.length).trim();
    v.finishRaw = js;
    const env = tryJson(js);
    v.finish = env;
    if (env === undefined) v.finishError = 'finish 信封不是合法 JSON';
    else {
      const rm = env && env.data && env.data.data ? env.data.data.readMessage : undefined;
      if (rm === undefined) v.finishError = 'finish 信封中没有 data.data.readMessage';
      else v.finishAnswer = rm;
    }
  }
  else { it.kind = 'answer'; v.answerChunks.push(d); }
}

function classifyMcpSse(r, it){ it.kind = 'other'; it.json = tryJson(it.data); }

function setLatestTrace(kind, tid){
  state.latestTrace[kind] = tid;
  // 以正式契约 accepted 帧的 traceId 为准自动填入；compat 的 id 只在按钮里作为备选
  if (kind !== 'official') return;
  // 自动填入 cancel / trace 表单：若当前值是样例值或上一次自动填入的值，则替换
  for (const ep of ['cancel', 'trace', 'sft']){
    const cur = forms[ep].traceId;
    if (!cur || cur === SAMPLE.officialTrace || cur === forms[ep]._auto){
      forms[ep].traceId = tid; forms[ep]._auto = tid;
    }
  }
  if (state.ep === 'cancel' || state.ep === 'trace') renderForm();
}

/* =====================================================================
 * 停止生成：调用 cancel + 中止浏览器读取
 * ===================================================================== */
async function stopGeneration(ep){
  const r = state.results[ep];
  if (!r) return;
  const tid = r.view.traceId;
  r.cancelInfo = {pending: true, traceId: tid};
  renderResp();
  if (tid){
    try {
      const {resp} = await proxyFetch('POST', '/api/agent/chat/cancel', {body: JSON.stringify({traceId: tid}), headers: {'Content-Type': 'application/json'}});
      const txt = await resp.text().catch(()=> '');
      r.cancelInfo = {traceId: tid, status: resp.status, body: txt};
    } catch (e) {
      r.cancelInfo = {traceId: tid, error: e.message};
    }
  } else {
    r.cancelInfo = {traceId: '', error: '尚未收到 traceId（accepted 帧），只中止浏览器读取'};
  }
  r.view.cancelledByApi = true;
  try { r.controller.abort(); } catch(e){}
  r.phase = 'cancelled';
  renderResp();
}

const CANCEL_MEANING = {
  204: '已接受取消（traceId 命中活跃请求）。仅表示「接受」，不保证所有工作已退出。',
  400: 'traceId 缺失/空白',
  404: 'traceId 未命中活跃请求（任务已结束或绑定已清理）',
};
function cancelMeaning(s){ return CANCEL_MEANING[s] || '其他状态：请对照公共错误体 / 网关错误排查'; }

/* =====================================================================
 * 右侧：响应渲染
 * ===================================================================== */
let renderQueued = false;
function scheduleRender(){
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderResp(); });
}

const PHASE_LABEL = {connecting:'连接中', streaming:'流式接收中', receiving:'接收中', finished:'已结束', cancelled:'已停止', error:'错误'};

function renderResp(){
  const ep = state.ep;
  const r = state.results[ep];
  const st = $('#respStatus'), body = $('#respBody');
  if (!r){
    st.innerHTML = `<span class="pill">尚未调用</span><span class="kv">填写左侧参数后点击「调用」，响应会显示在这里。</span>`;
    body.innerHTML = `<div class="empty">暂无响应</div>`;
    return;
  }
  // 状态行
  const phase = r.phase;
  let html = `<span class="pill ${phase}">${PHASE_LABEL[phase] || phase}</span>`;
  html += `<span class="kv">HTTP <b>${r.httpStatus ?? '—'}</b>${r.statusText ? ' ' + esc(r.statusText) : ''}</span>`;
  if (r.view && r.view.traceId) html += `<span class="kv">traceId <b>${esc(r.view.traceId)}</b> <button class="btn small" data-copy="${esc(r.view.traceId)}">复制</button></span>`;
  html += `<span class="kv">耗时 <b>${fmtMs(Math.round(r.elapsed))}</b></span>`;
  if (r.frames.length) html += `<span class="kv">帧数 <b>${r.frames.length}</b></span>`;
  const streaming = (phase === 'streaming' || phase === 'connecting' || phase === 'receiving');
  if ((ep === 'official' || ep === 'compat')){
    html += `<span style="flex:1"></span><button class="btn danger" id="btnStop" ${streaming ? '' : 'disabled'} title="调用 cancel 接口，并中止浏览器读取流">■ 停止生成</button>`;
  }
  st.innerHTML = html;
  const bs = $('#btnStop'); if (bs) bs.onclick = () => stopGeneration(ep);

  let out = '';
  if (r.proxyError){
    out += section('代理转发失败', `<div class="txt">${esc(r.proxyError)}</div><div class="muted small" style="margin-top:6px">这是本机代理连不上 BASE 时返回的提示（HTTP ${r.httpStatus}），不是 ReactCore 的业务响应。请检查 BASE 地址、网络或是否需要在测试环境内网机器上运行。</div>`, 'err');
  } else if (r.error && !r.frames.length){
    out += section('错误', `<div class="txt">${esc(r.error)}</div>`, 'err');
  }

  if (ep === 'official') out += renderOfficial(r);
  else if (ep === 'compat') out += renderCompat(r);
  else if (ep === 'cancel') out += renderCancel(r);
  else if (ep === 'trace') out += renderTrace(r);
  else if (ep === 'sft') out += renderSft(r);
  else if (ep === 'preview') out += renderPreview(r);
  else if (ep === 'metrics') out += renderMetrics(r);
  else if (ep === 'sessions') out += renderSessions(r);
  else if (ep === 'agents') out += renderAgents(r);
  else if (ep === 'feedback') out += renderFeedback(r);
  else if (ep === 'mcp') out += renderMcp(r);

  body.innerHTML = out;
  $$('[data-copy]', body).concat($$('[data-copy]', st)).forEach(b => b.onclick = () => copyText(b.dataset.copy, b));
  const sftCopy = $('#sftCopy', body);
  const sftDl = $('#sftDownload', body);
  if (sftCopy) sftCopy.onclick = () => copyText(r.text || '', sftCopy);
  if (sftDl) sftDl.onclick = () => downloadText(sftFilename(r), r.text || '');
}
function sftFilename(r){
  const disp = headerValue(r, 'content-disposition');
  const m = /filename="?([^";]+)"?/i.exec(disp || '');
  if (m) return m[1];
  const tid = (forms.sft && forms.sft.traceId) || 'trace';
  return 'sft-' + tid + '.jsonl';
}
function downloadText(filename, text){
  const blob = new Blob([text], {type:'text/plain;charset=utf-8'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

function section(title, inner, cls = '', sub = '', actions = ''){
  return `<div class="sec ${cls}"><div class="sh"><span>${esc(title)}${sub ? `<span class="sub">${sub}</span>` : ''}</span><span>${actions}</span></div><div class="sb">${inner}</div></div>`;
}
function fold(title, inner, open = false){
  return `<details class="fold" ${open ? 'open' : ''}><summary>${esc(title)}</summary><div class="sb">${inner}</div></details>`;
}
function emptyHint(s){ return `<span class="muted small">${esc(s)}</span>`; }

function timelineHtml(r, labeler){
  if (!r.frames.length) return emptyHint(r.phase === 'streaming' || r.phase === 'connecting' ? '等待第一帧…' : '没有收到 SSE 帧');
  return `<ol class="timeline">` + r.frames.map((f, i) => {
    const lab = labeler ? labeler(f) : {cls: f.kind || 'other', text: f.event};
    let payload = f.data;
    if (f.json !== undefined && f.json !== null && typeof f.json === 'object') payload = JSON.stringify(f.json);
    return `<li><span class="tm">${fmtOffset(f.t)}</span><span class="hd"><span class="tag ${lab.cls}">${esc(lab.text)}</span>` +
      `<span class="fid">${f.id !== undefined ? 'id: ' + esc(f.id) : '无 id'}</span></span><span class="pl">${esc(payload)}</span></li>`;
  }).join('') + `</ol>`;
}

function cancelInfoHtml(r){
  const c = r.cancelInfo;
  if (!c) return '';
  if (c.pending) return `<div class="cancel-result other">正在调用取消接口…</div>`;
  if (c.error && !c.status) return `<div class="cancel-result other">取消请求：${esc(c.error)}</div>`;
  const cls = c.status === 204 ? 's204' : (c.status === 400 || c.status === 404 ? 's404' : 'other');
  return `<div class="cancel-result ${cls}">取消接口返回 <b>HTTP ${c.status}</b>：${esc(cancelMeaning(c.status))}${c.body ? `<div class="hdr-list">${esc(c.body)}</div>` : ''}</div>`;
}

function rawSseHtml(r){
  return fold('原始 SSE', r.raw ? `<pre class="raw">${esc(r.raw)}</pre>` : emptyHint('（空）'), false);
}

function contentOrdered(list){
  return list.slice().sort((a, b) => {
    const na = Number(a.id), nb = Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return a.seq - b.seq;
  });
}

/* ---------------- 正式契约 ---------------- */
function renderOfficial(r){
  const v = r.view;
  let out = '';
  out += cancelInfoHtml(r);

  // 最终答案
  let finalInner, finalCls = 'final', finalTitle = '最终答案';
  if (v.errorMsg !== null){
    finalCls = 'err'; finalTitle = '错误（error 帧）';
    finalInner = `<div class="final-answer">${esc(v.errorMsg)}</div>`;
  } else if (v.done){
    finalInner = `<div class="final-answer">${miniMd(v.done.answer ?? '')}</div><div class="muted small" style="margin-top:6px">来源：done 帧的 <code>answer</code>（完整答案）。content 分片只用于流式展示，不作最终答案。</div>`;
  } else if (r.phase === 'cancelled'){
    finalInner = emptyHint('已停止：取消后原流通常没有正常 done 帧，属预期行为。');
  } else if (r.phase === 'streaming' || r.phase === 'connecting'){
    finalInner = emptyHint('等待 done 帧…');
  } else {
    finalInner = emptyHint('流已结束，但没有收到 done 帧。HTTP 200 只表示流建立，业务可能失败或超时。');
  }
  out += section(finalTitle, finalInner, finalCls, '', v.done ? `<button class="btn small" data-copy="${esc(v.done.answer ?? '')}">复制</button>` : '');

  // 时间线 + 分类面板
  const tl = section('帧时间线', timelineHtml(r), '', '按到达顺序');
  let panels = '';
  panels += section('进度', v.progress.length ? `<ul class="progress-list">${v.progress.map(p => `<li>${esc(p.text)}</li>`).join('')}</ul>` : emptyHint('暂无 progress 帧'));
  panels += section('思考', v.thinking ? `<div class="think-box">${esc(v.thinking)}</div>` : emptyHint('暂无 thinking 帧'), '', 'thinking 分片按到达顺序拼接');
  const ordered = contentOrdered(v.content);
  panels += section('回答流', ordered.length ? `<div class="answer-stream">${esc(ordered.map(c => c.text).join(''))}</div>` : emptyHint('暂无 content 帧'), '', 'content 分片按 id 排序，仅用于展示');
  const tools = section('工具调用', toolsHtml(v.tools), '', 'tool_start / tool_end 按 toolUseId 配对');
  out += tl + `<div class="panels">${panels}</div>` + tools;
  out += rawSseHtml(r);
  return out;
}

function toolsHtml(tools){
  if (!tools.length) return emptyHint('暂无工具帧（工具帧出现与否取决于模型是否调用工具）');
  return `<table class="grid"><thead><tr><th>工具</th><th>step</th><th>toolUseId</th><th>start (id)</th><th>end (id)</th><th>结果</th></tr></thead><tbody>` +
    tools.map(t => {
      let res;
      if (t.endId === null) res = '<span class="wait-t">进行中</span>';
      else if (t.success === true) res = '<span class="ok-t">成功</span>';
      else if (t.success === false) res = '<span class="bad-t">失败</span>';
      else res = '<span class="muted">—</span>';
      return `<tr><td class="mono">${esc(t.tool ?? '')}</td><td>${esc(t.step ?? '')}</td><td class="mono">${esc(t.toolUseId ?? '')}</td><td class="mono">${t.startId !== null ? esc(t.startId) : '<span class="muted">—</span>'}</td><td class="mono">${t.endId !== null ? esc(t.endId) : '<span class="muted">—</span>'}</td><td>${res}</td></tr>`;
    }).join('') + `</tbody></table>`;
}

/* ---------------- 兼容契约 ---------------- */
function compatLabel(f){
  const map = {progress:'progress:', thinking:'thinking:', finish:'finish:', answer:'答案分片', execution_terminal:'execution_terminal'};
  return {cls: f.kind || 'other', text: map[f.kind] || f.event};
}
function renderCompat(r){
  const v = r.view;
  let out = '';
  out += cancelInfoHtml(r);
  let finalInner;
  if (v.finishAnswer !== undefined){
    finalInner = `<div class="final-answer">${miniMd(v.finishAnswer)}</div><div class="muted small" style="margin-top:6px">来源：finish 信封的 <code>data.data.readMessage</code>。裸文本答案分片只用于展示；execution_terminal 是控制事件，不拼进正文。</div>`;
  } else if (v.finishError){
    finalInner = `<div class="txt">${esc(v.finishError)}</div><pre class="raw" style="margin-top:6px">${esc(v.finishRaw)}</pre>`;
  } else if (r.phase === 'cancelled'){
    finalInner = emptyHint('已停止，未收到 finish 信封。');
  } else if (r.phase === 'streaming' || r.phase === 'connecting'){
    finalInner = emptyHint('等待 finish 信封…');
  } else {
    finalInner = emptyHint('流已结束，但没有收到 finish 信封。');
  }
  out += section('最终答案', finalInner, 'final', '', v.finishAnswer !== undefined ? `<button class="btn small" data-copy="${esc(v.finishAnswer)}">复制</button>` : '');

  const tl = section('帧时间线', timelineHtml(r, compatLabel), '', '按到达顺序；id 即 traceId');
  let panels = '';
  panels += section('进度', v.progress.length ? `<ul class="progress-list">${v.progress.map(p => `<li>${esc(p.text)}</li>`).join('')}</ul>` : emptyHint('暂无 progress: 数据'));
  panels += section('思考', v.thinking ? `<div class="think-box">${esc(v.thinking)}</div>` : emptyHint('暂无 thinking: 数据'));
  panels += section('回答流', v.answerChunks.length ? `<div class="answer-stream">${esc(v.answerChunks.join(''))}</div>` : emptyHint('暂无裸文本答案分片'), '', '无前缀的裸文本，仅用于展示');
  let termInner;
  if (v.terminal){
    const t = v.terminal;
    const oc = t.outcome || '';
    termInner = `<div class="stats">
      <div class="stat"><div class="l">outcome</div><div class="v ${oc === 'SUCCEEDED' ? 'ok-t' : (oc ? 'bad-t' : '')}">${esc(oc || '—')}</div></div>
      <div class="stat"><div class="l">reasonCode</div><div class="v">${esc(t.reasonCode ?? '—')}</div></div>
      <div class="stat"><div class="l">traceId</div><div class="v mono" style="font-size:12px">${esc(t.traceId ?? '—')}</div></div></div>
      <div class="muted small" style="margin-top:6px">控制事件，不拼进正文。模板实现仅发 SUCCEEDED / FAILED，TIMED_OUT 为协议预留。</div>`;
  } else termInner = emptyHint('暂无 execution_terminal 帧');
  panels += section('执行控制 execution_terminal', termInner);
  out += tl + `<div class="panels">${panels}</div>`;
  out += rawSseHtml(r);
  return out;
}

/* ---------------- 取消 ---------------- */
function statusMeaningTable(cur){
  const rows = [[204, '已接受取消（traceId 命中活跃请求）', '空'], [400, 'traceId 缺失/空白', '空'], [404, 'traceId 未命中活跃请求（任务已结束或绑定已清理）', '空']];
  return `<table class="grid status-table"><thead><tr><th>状态</th><th>含义</th><th>响应体</th></tr></thead><tbody>` +
    rows.map(([s, m, b]) => `<tr><td class="${cur === s ? 'cur' : ''}"><b>${s}</b></td><td class="${cur === s ? 'cur' : ''}">${esc(m)}</td><td>${b}</td></tr>`).join('') + `</tbody></table>`;
}
function headersHtml(r){
  if (!r.headers.length) return '';
  return fold('响应头', `<div class="hdr-list">${r.headers.map(([k, v]) => esc(k + ': ' + v)).join('\n')}</div>`);
}
function renderCancel(r){
  let out = '';
  if (r.proxyError) return out;
  const s = r.httpStatus;
  const cls = s === 204 ? 's204' : (s === 400 || s === 404 ? 's404' : 'other');
  out += section('取消结果', `<div class="cancel-result ${cls}" style="font-size:15px"><b>HTTP ${s ?? '—'}</b>：${esc(cancelMeaning(s))}</div>
    <div class="muted small" style="margin-top:8px">注意：204 只表示「接受」，不保证所有工作已退出；取消后原流通常关闭且<b>没有正常 done 帧</b>（实测原流停在 tool_end 即断），这是预期行为。</div>`);
  out += section('状态码含义', statusMeaningTable(s));
  if (r.text) out += section('响应体', `<pre class="raw">${esc(r.text)}</pre>`);
  out += headersHtml(r);
  return out;
}

/* ---------------- 通用：非流式 JSON ---------------- */
function jsonBlock(r){
  if (r.json !== undefined) return `<pre class="raw">${esc(JSON.stringify(r.json, null, 2))}</pre>`;
  return r.text ? `<pre class="raw">${esc(r.text)}</pre>` : emptyHint('（无响应体）');
}
function springErrorExplain(r){
  const j = r.json;
  if (r.httpStatus === 400) return '400：入参缺失或非法。';
  if (r.httpStatus === 404 && j && j.error === 'Not Found') return 'Spring Boot 默认 404 错误体：资源不存在或端点未注册（如预览开关未开、轨迹未命中）。';
  if (r.httpStatus === 406) return '406 Not Acceptable。';
  if (r.httpStatus === 429) return '429 限流。响应应带 Retry-After，不可无条件重试业务 POST。';
  if (r.httpStatus === 503 && !(r.text || '').trim()) return '503：依赖未就绪，且本次响应体为空。';
  if (r.httpStatus === 503 && j && j.message) return '503：依赖未就绪（如未配置数据源）。';
  if (j && j.success === false && j.code) return '网关层错误体（如 GET 打 POST 接口、MCP 对外访问）。';
  return '';
}
function cell(v){
  if (v === null || v === undefined) return '<span class="muted">—</span>';
  if (typeof v === 'object') return `<span class="mono">${esc(JSON.stringify(v))}</span>`;
  return esc(v);
}
function objTable(arr){
  if (!Array.isArray(arr) || !arr.length) return emptyHint('（空）');
  const cols = [];
  arr.forEach(o => { if (o && typeof o === 'object') Object.keys(o).forEach(k => { if (!cols.includes(k)) cols.push(k); }); });
  if (!cols.length) return `<div class="block">${esc(JSON.stringify(arr, null, 2))}</div>`;
  return `<div style="overflow:auto"><table class="grid"><thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>` +
    arr.map(o => `<tr>${cols.map(c => `<td>${cell(o ? o[c] : undefined)}</td>`).join('')}</tr>`).join('') + `</tbody></table></div>`;
}


/* ---------------- modelCalls 过长字段（reasoning_content、output 等）折叠展示 ---------------- */
// 返回 null 表示不长，按原样展示；否则视为过长，默认折叠。
function mcReasonLong(text){
  const lines = text.split('\n');
  // 估算换行后的行数：显式换行 + 长行按约 40 个字符折行
  let est = 0;
  for (const ln of lines) est += Math.max(1, Math.ceil(ln.length / 40));
  return (text.length > 200 || lines.length > 6 || est > 6) ? {lines: lines.length} : null;
}
function mcReasoningHtml(v, foldKey, open){
  if (v === null || v === undefined) return '<span class="muted">—</span>';
  const text = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
  const info = mcReasonLong(text);
  if (!info) return '<span class="mc-rs">' + esc(text) + '</span>';
  return mcFoldHtml(text, foldKey, open);
}
// 过长字段的折叠展示：默认约 5 行预览 + 「展开全文（N 字）」，展开后在最高 180px 的区域内滚动。
function mcFoldHtml(text, foldKey, open){
  const n = text.length;
  return '<div class="mc-reason"><div class="mc-prev">' + esc(text) + '</div>' +
    '<details class="mc-fold"' + (foldKey ? ' data-fold="' + esc(foldKey) + '"' : '') + (open ? ' open' : '') + '>' +
    '<summary><span class="lbl-closed">展开全文（' + n + ' 字）</span><span class="lbl-open">收起</span></summary>' +
    '<pre class="mc-full">' + esc(text) + '</pre></details></div>';
}
function modelCallsTable(arr, turn){
  if (!Array.isArray(arr) || !arr.length) return emptyHint('（空）');
  const cols = [];
  arr.forEach(o => { if (o && typeof o === 'object') Object.keys(o).forEach(k => { if (!cols.includes(k)) cols.push(k); }); });
  if (!cols.length) return `<div class="block">${esc(JSON.stringify(arr, null, 2))}</div>`;
  const td = (o, c, i) => {
    if (!o || typeof o !== 'object' || !(c in o)) return '<span class="muted">—</span>';
    const v = o[c];
    if (c !== 'reasoning_content'){
      // null / undefined 与原来一致显示为 —
      if (v === null || v === undefined) return cell(v);
      // 长度按当前实际显示的文本判断：对象 / 数组为紧凑 JSON
      const shown = typeof v === 'object' ? JSON.stringify(v) : String(v);
      if (!mcReasonLong(shown)) return cell(v);
      // 过长：对象 / 数组改为格式化 JSON 便于阅读，默认折叠
      return mcFoldHtml(typeof v === 'object' ? JSON.stringify(v, null, 2) : shown, '', false);
    }
    const key = 'mcreason:' + i;
    return mcReasoningHtml(v, turn ? key : '', !!(turn && chatFoldOpen(turn, key, false)));
  };
  return `<div style="overflow:auto"><table class="grid"><thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>` +
    arr.map((o, i) => `<tr>${cols.map(c => `<td>${td(o, c, i)}</td>`).join('')}</tr>`).join('') + `</tbody></table></div>`;
}

/* ---------------- 消息链（OpenAI 风格） ---------------- */
function renderMessagesChain(messages){
  if (!Array.isArray(messages)) return '<div class="block">' + esc(pretty(messages)) + '</div>';
  if (!messages.length) return emptyHint('（messages 为空数组）');
  return '<div class="msg-chain">' + messages.map((m, i) => {
    if (!m || typeof m !== 'object') return '<div class="msg-item"><div class="muted">#' + (i+1) + ' （非对象）</div><pre>' + esc(JSON.stringify(m, null, 2)) + '</pre></div>';
    const role = String(m.role || '');
    let body = '<div class="msg-hd"><span class="msg-role ' + esc(role) + '">' + esc(role || '（无 role）') + '</span><span class="msg-meta">#' + (i+1) + '</span>';
    if (m.tool_call_id) body += '<span class="msg-meta">tool_call_id ' + esc(String(m.tool_call_id)) + '</span>';
    if (m.name !== undefined) body += '<span class="msg-meta">name ' + esc(String(m.name)) + '</span>';
    if (m.is_error !== undefined) body += '<span class="msg-meta">is_error ' + esc(String(m.is_error)) + '</span>';
    if (m.image_count !== undefined) body += '<span class="msg-meta">image_count ' + esc(String(m.image_count)) + '</span>';
    body += '</div>';
    if (m.reasoning_content !== undefined && m.reasoning_content !== null && m.reasoning_content !== '')
      body += '<div class="msg-k">reasoning_content</div><pre>' + esc(String(m.reasoning_content)) + '</pre>';
    if (m.content !== undefined && m.content !== null && m.content !== '')
      body += '<div class="msg-k">content</div><pre>' + esc(typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2)) + '</pre>';
    else if (m.content === '')
      body += '<div class="msg-k">content</div><div class="muted small">（空字符串）</div>';
    if (Array.isArray(m.tool_calls) && m.tool_calls.length){
      body += '<div class="msg-k">tool_calls</div>';
      body += m.tool_calls.map((tc, j) => {
        if (!tc || typeof tc !== 'object') return '<pre>' + esc(JSON.stringify(tc, null, 2)) + '</pre>';
        const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
        let t = '<div class="msg-meta">[' + j + '] id=' + esc(String(tc.id ?? '')) + ' type=' + esc(String(tc.type ?? '')) + '</div>';
        if (fn){
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
          t += '<pre>' + esc('name: ' + (fn.name ?? '') + '\narguments: ' + args) + '</pre>';
        } else t += '<pre>' + esc(JSON.stringify(tc, null, 2)) + '</pre>';
        return t;
      }).join('');
    }
    const known = ['role','content','reasoning_content','tool_calls','tool_call_id','name','is_error','image_count'];
    const extra = Object.keys(m).filter(k => !known.includes(k));
    if (extra.length) body += '<div class="msg-k">其他字段</div><pre>' + esc(JSON.stringify(Object.fromEntries(extra.map(k => [k, m[k]])), null, 2)) + '</pre>';
    return '<div class="msg-item">' + body + '</div>';
  }).join('') + '</div>';
}

/* ---------------- 会话目录 ---------------- */
function renderSessions(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  if (r.phase === 'error'){
    const ex = springErrorExplain(r);
    let note = '';
    if (r.httpStatus === 503) note = '<div class="note warn"><b>503：会话目录查询未启用</b> —— 未配置数据源（reactcore.db.*）。响应体通常为 <code>{"message":"会话目录查询未启用：未配置数据源"}</code>。</div>';
    out += section('HTTP ' + r.httpStatus, note + (ex ? '<div class="note warn">' + esc(ex) + '</div>' : '') + jsonBlock(r), 'err');
    out += headersHtml(r);
    return out;
  }
  if (j && typeof j === 'object'){
    const total = j.total;
    const sessions = Array.isArray(j.sessions) ? j.sessions : null;
    let inner = '<div class="stats">' +
      '<div class="stat"><div class="l">total（本次返回条数）</div><div class="v">' + cell(total) + '</div></div>' +
      '<div class="stat"><div class="l">sessions 条数</div><div class="v">' + (sessions ? sessions.length : '—') + '</div></div></div>';
    if (sessions){
      if (!sessions.length) inner += emptyHint('sessions 为空');
      else {
        const cols = ['sessionId','userId','turnCount','latestTurnNo','lastSeenAtMs','agentCode','active'];
        inner += '<div style="overflow:auto;margin-top:10px"><table class="grid"><thead><tr>' + cols.map(c=>'<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' +
          sessions.map(s => {
            const row = (s && typeof s === 'object') ? s : {};
            return '<tr>' + cols.map(c => {
              let v = row[c];
              if (c === 'lastSeenAtMs' && typeof v === 'number') {
                try { v = v + '（' + new Date(v).toISOString() + '）'; } catch(e) {}
              }
              if (c === 'active' && typeof v === 'boolean') return '<td>' + (v ? '<span class="ok-t">true</span>' : '<span class="muted">false</span>') + '</td>';
              return '<td class="' + (c==='sessionId'||c==='userId'?'mono':'') + '">' + cell(v) + '</td>';
            }).join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
        const extras = [];
        sessions.forEach(s => { if (s && typeof s === 'object') Object.keys(s).forEach(k => { if (!cols.includes(k) && !extras.includes(k)) extras.push(k); }); });
        if (extras.length) inner += '<div class="muted small" style="margin-top:6px">另有字段：' + extras.map(esc).join('、') + '</div>';
      }
    }
    if (Array.isArray(j.notes)){
      inner += '<div class="sessions-notes"><div class="muted small">notes</div>' +
        (j.notes.length ? '<ul class="progress-list">' + j.notes.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>' : emptyHint('[]')) + '</div>';
    }
    out += section('会话目录', inner);
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r), false);
  out += headersHtml(r);
  return out;
}

/* ---------------- 轨迹 ---------------- */
function renderTrace(r){

  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  const ex = springErrorExplain(r);
  if (r.phase === 'error'){
    out += section(`HTTP ${r.httpStatus}`, `${ex ? `<div class="note warn">${esc(ex)}</div>` : ''}${jsonBlock(r)}
      ${r.httpStatus === 404 ? '<div class="muted small">文档实测提示：测试环境该端点查 traceId 返回 404，但指标 reactcore.trace.written 有计数——排查时先确认 reactcore.db.url 是否指向实际落库实例，不要仅凭 404 判定链路失败。</div>' : ''}`, 'err');
    out += headersHtml(r);
    return out;
  }
  if (j && typeof j === 'object'){
    const stats = [
      ['traceId', j.traceId], ['session_id', j.session_id], ['user_id', j.user_id], ['agent_code', j.agent_code],
      ['end_reason', j.end_reason], ['steps', j.steps], ['tool_call_count', j.tool_call_count],
      ['prompt_tokens', j.prompt_tokens], ['completion_tokens', j.completion_tokens],
      ['duration_ms', j.duration_ms !== undefined ? j.duration_ms + ' ms' : undefined],
    ].filter(([, v]) => v !== undefined);
    let inner = `<div class="stats">${stats.map(([l, v]) => `<div class="stat"><div class="l">${esc(l)}</div><div class="v">${cell(v)}</div></div>`).join('')}</div>`;
    inner += `<div style="margin-top:10px"><div class="muted small">query</div><div class="block">${esc(j.query ?? '')}</div></div>`;
    inner += `<div style="margin-top:10px"><div class="muted small">reply（完整终答）</div><div class="block">${miniMd(j.reply ?? '')}</div></div>`;
    out += section('轨迹概览', inner);
    out += section('模型调用 modelCalls', modelCallsTable(j.modelCalls), '', '来自 lingxi_model_record；含 reasoning_content。full=true 时还可有 tools 快照与 metadata{success,error}');
    out += section('工具调用 toolCalls', objTable(j.toolCalls), '', '来自 lingxi_tool_record');
    if (j.messages !== undefined) out += section('消息链 messages', renderMessagesChain(j.messages), '', 'OpenAI Chat Completions 风格；assistant.tool_calls / tool.tool_call_id / reasoning_content');
    if (j.messages_json !== undefined) out += fold('消息链 messages_json（旧字段）', Array.isArray(j.messages_json) ? objTable(j.messages_json) : '<div class="block">' + esc(pretty(j.messages_json)) + '</div>');
    if (j.refer !== undefined) out += section('引用原文 refer', `<div class="block">${esc(typeof j.refer === 'string' ? j.refer : JSON.stringify(j.refer, null, 2))}</div>`, '', '机审同构原文块，契约不变');
    if (j.referList !== undefined) out += section('结构化引用 referList', objTable(j.referList), '', '有引用块时才出现；无引用或 refer 不是块文本时该键缺省');
    else out += '<div class="muted small">本次响应没有 referList（文档：无引用或 refer 不是块文本时不出现）。</div>';
    if (j.profile !== undefined) out += section('profile', `<pre class="raw">${esc(JSON.stringify(j.profile, null, 2))}</pre>`, '', '轨迹可见字段之一：profile.historyMode');
    if (j.rounds !== undefined) out += section('微调全量视图 rounds', renderRounds(j.rounds), '', '仅 full=true；messages 为该轮全量增量');
    else if (r.req && /(?:^|[?&])full=true(?:&|$)/.test(r.req.path || '')) out += '<div class="note warn">请求带了 full=true，但响应没有 rounds。文档说明 rounds 组装失败时静默降级、键缺省。</div>';
    if (j.messagesFull !== undefined) out += '<div class="note warn">响应里还有 messagesFull。文档 2026-12-15 已删除该字段，完整跨轮序列改由 /sft 子端点承载。</div>';
    if (j.state !== undefined) out += fold('state', `<div class="block">${esc(JSON.stringify(j.state, null, 2))}</div>`, false);
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r), !(j && typeof j === 'object'));
  out += headersHtml(r);
  return out;
}

function renderRounds(rounds){
  if (!Array.isArray(rounds)) return '<pre class="raw">' + esc(pretty(rounds)) + '</pre>';
  if (!rounds.length) return emptyHint('rounds 为空数组');
  return rounds.map((rd, i) => {
    if (!rd || typeof rd !== 'object') return '<pre class="raw">' + esc(JSON.stringify(rd, null, 2)) + '</pre>';
    let h = '<div class="muted small" style="margin:8px 0 4px">轮 ' + esc(rd.turnNo ?? (i + 1)) + ' · traceId ' + esc(rd.traceId ?? '') + '</div>';
    h += '<div class="muted small">messages（从该轮最后一条 user 起的全量增量）</div>' + renderMessagesChain(rd.messages);
    h += '<div class="muted small" style="margin-top:6px">modelCalls（含 tools 快照与 metadata）</div>' + modelCallsTable(rd.modelCalls);
    return h;
  }).join('');
}
function headerValue(r, name){
  const h = (r.headers || []).find(([k]) => String(k).toLowerCase() === name.toLowerCase());
  return h ? h[1] : '';
}
function renderSft(r){
  let out = '';
  if (r.proxyError) return out;
  if (r.httpStatus === 503 && !(r.text || '').trim()){
    out += section('HTTP 503', '<div class="note warn"><b>503 空体</b>：接口一览和 SFT 正文都写「未配置数据源则 503 空体」。本次响应体为空，与这句话一致。</div>' + jsonBlock(r), 'err');
    out += headersHtml(r);
    return out;
  }
  if (r.phase === 'error'){
    const ex = springErrorExplain(r);
    let note = '';
    if (r.httpStatus === 404) note = '<div class="note warn">无 rounds / 无配对行返回 404（Spring 默认错误体）。测试环境查 /sft 也可能 404：先确认数据源是否指向实际落库实例，不要只凭 404 判定链路失败。</div>';
    if (r.httpStatus === 503) note = '<div class="note warn">文档在「503 空体」之后又给了一份 <code>{"message":"执行轨迹查询未启用：未配置数据源"}</code>。这份 JSON 和「空体」不是同一种响应。本地 mock 用单独场景回放它，便于对照。</div>';
    out += section('HTTP ' + r.httpStatus, note + (ex ? '<div class="note warn">' + esc(ex) + '</div>' : '') + jsonBlock(r), 'err');
    out += headersHtml(r);
    return out;
  }
  const text = r.text || '';
  const lines = text.split(/\n/).filter(s => s.trim());
  const metaRows = [];
  let prettyLines = '';
  lines.forEach((line, i) => {
    const obj = tryJson(line);
    if (obj && obj.__meta__ && typeof obj.__meta__ === 'object'){
      metaRows.push(Object.assign({行: i + 1, 有tools: obj.tools !== undefined}, obj.__meta__));
    }
    prettyLines += '<div class="muted small">第 ' + (i + 1) + ' 行</div><pre class="raw">' + esc(obj ? JSON.stringify(obj, null, 2) : line) + '</pre>';
  });
  const ctype = headerValue(r, 'content-type');
  const disp = headerValue(r, 'content-disposition');
  let inner = '<div class="stats">' +
    '<div class="stat wide"><div class="l">Content-Type</div><div class="v mono" style="font-size:12px">' + esc(ctype || '—') + '</div></div>' +
    '<div class="stat wide"><div class="l">Content-Disposition</div><div class="v mono" style="font-size:12px">' + esc(disp || '—') + '</div></div>' +
    '<div class="stat"><div class="l">JSONL 行数</div><div class="v">' + lines.length + '</div></div></div>';
  inner += '<div class="note info">每模型调用一行。<code>tools</code> 与 <code>messages</code> 平级，可缺省。<code>__meta__</code> 含 traceId / turnNo / step；行前缀来自落库链时带 prefixSource=run-chain。extras 只影响 messages 里的扩展字段。metadata.success=false 的重试不会出现在文件里。</div>';
  out += section('微调样本 JSONL', inner, '', '', '<button type="button" class="btn small" id="sftCopy">复制</button> <button type="button" class="btn small" id="sftDownload">下载</button>');
  if (metaRows.length) out += section('行级 __meta__', objTable(metaRows));
  out += section('逐行展开', prettyLines || emptyHint('（空）'));
  out += headersHtml(r);
  return out;
}
function renderAgents(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  if (r.phase === 'error'){
    const ex = springErrorExplain(r);
    let note = '';
    if (r.httpStatus === 503) note = '<div class="note warn"><b>503</b>：文档只说需数据源，否则 503，没有给出响应体。若下面是带 message 的 JSON，那是 mock 按同类接口补的，不是文档原文。</div>';
    out += section('HTTP ' + r.httpStatus, note + (ex ? '<div class="note warn">' + esc(ex) + '</div>' : '') + jsonBlock(r), 'err');
    out += headersHtml(r);
    return out;
  }
  if (j && typeof j === 'object'){
    if (j._mock说明) out += '<div class="note warn">' + esc(j._mock说明) + '</div>';
    const list = Array.isArray(j.agents) ? j.agents : (Array.isArray(j) ? j : null);
    if (list) out += section('agent 目录', objTable(list), '', list.length + ' 条');
    else out += section('响应', '<div class="note info">响应里没有 agents 数组。文档没有规定字段名，下面是原文。</div>');
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r), false);
  out += headersHtml(r);
  return out;
}
function renderFeedback(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  if (r.phase === 'error'){
    const ex = springErrorExplain(r);
    let note = '';
    if (r.httpStatus === 503) note = '<div class="note warn"><b>503</b>：文档只说需数据源，否则 503，没有给出响应体。mock 的 503 报文是按同类接口补的。</div>';
    out += section('HTTP ' + r.httpStatus, note + (ex ? '<div class="note warn">' + esc(ex) + '</div>' : '') + jsonBlock(r), 'err');
    out += headersHtml(r);
    return out;
  }
  if (j && typeof j === 'object'){
    if (j._mock说明) out += '<div class="note warn">' + esc(String(j._mock说明)) + '</div>';
    if (j.item && typeof j.item === 'object') out += section('本次写入', objTable([j.item]));
    const items = Array.isArray(j.items) ? j.items : null;
    if (items) out += section('反馈列表', items.length ? objTable(items) : emptyHint('items 为空'), '', items.length + ' 条');
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r), false);
  out += headersHtml(r);
  return out;
}

/* ---------------- 预览 ---------------- */
function renderPreview(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  if (r.phase === 'error'){
    const ex = springErrorExplain(r);
    out += section(`HTTP ${r.httpStatus}`, `${ex ? `<div class="note warn">${esc(ex)}</div>` : ''}${r.httpStatus === 404 ? '<div class="note warn">预览开关默认关闭（reactcore.prompt-preview.enabled=true 才注册），当前测试环境未开启，返回 404 属预期。</div>' : ''}${jsonBlock(r)}`, 'err');
    out += headersHtml(r);
    return out;
  }
  if (j && typeof j === 'object'){
    out += section('概览', `<div class="stats">
      <div class="stat"><div class="l">agentCode</div><div class="v">${cell(j.agentCode)}</div></div>
      <div class="stat"><div class="l">mode</div><div class="v">${cell(j.mode)}</div></div>
      <div class="stat"><div class="l">system 字符数</div><div class="v">${typeof j.system === 'string' ? j.system.length : '—'}</div></div></div>`);
    out += section('最终系统提示词（system）', `<div class="block">${esc(j.system ?? '')}</div>
      <div class="note info" style="margin-top:8px;margin-bottom:0"><code>system</code> 字段就是最终完整的系统提示词：reminders 已通过 ModelContext.applyReminders 幂等拼接进去。<b>下面的 reminders 只是来源清单，不要再手动拼一次。</b></div>`, '', '',
      typeof j.system === 'string' ? `<button class="btn small" data-copy="${esc(j.system)}">复制</button>` : '');
    if (Array.isArray(j.messages)){
      out += section('messages（首轮模型所见）', j.messages.map(m => `<div style="margin-bottom:8px"><span class="tag other">${esc(m.role)}</span><div class="block" style="margin-top:4px">${esc(m.content ?? '')}</div></div>`).join(''));
    }
    out += section('片段 fragments', objTable(j.fragments));
    const rem = j.reminders;
    let remInner;
    if (rem && typeof rem === 'object' && Object.keys(rem).length){
      remInner = Object.entries(rem).map(([k, v]) => `<div style="margin-bottom:8px"><span class="tag thinking">${esc(k)}</span><div class="block" style="margin-top:4px">${esc(typeof v === 'string' ? v : JSON.stringify(v, null, 2))}</div></div>`).join('');
    } else remInner = emptyHint('{}（base 模式下 reminders 为空）');
    out += section('提醒来源清单 reminders', remInner + `<div class="muted small" style="margin-top:4px">仅用于核对哪段来自哪个 Hook，已包含在 system 中，勿重复拼接。</div>`);
    if (Array.isArray(j.notes)) out += section('说明 notes', `<ul class="progress-list">${j.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`);
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r), false);
  out += headersHtml(r);
  return out;
}

/* ---------------- 指标 ---------------- */
function renderMetrics(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  if (j && typeof j === 'object' && !Array.isArray(j)){
    const rows = Object.entries(j);
    out += section('指标', rows.length ? `<table class="grid"><thead><tr><th>指标名</th><th>值</th></tr></thead><tbody>${rows.map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td><b>${cell(v)}</b></td></tr>`).join('')}</tbody></table>` : emptyHint('{}'), r.phase === 'error' ? 'err' : '');
  } else {
    out += section(`HTTP ${r.httpStatus}`, jsonBlock(r), r.phase === 'error' ? 'err' : '');
  }
  out += fold('原始 JSON（格式化）', jsonBlock(r));
  out += headersHtml(r);
  return out;
}

/* ---------------- MCP ---------------- */
function renderMcp(r){
  let out = '';
  if (r.proxyError) return out;
  const j = r.json;
  const stepName = r.step === 'list' ? '② tools/list' : '① initialize';
  let inner = `<div class="stats">
      <div class="stat"><div class="l">步骤</div><div class="v">${esc(stepName)}</div></div>
      <div class="stat"><div class="l">HTTP</div><div class="v">${r.httpStatus ?? '—'}</div></div>`;
  if (r.step === 'init'){
    inner += `<div class="stat"><div class="l">响应头 Mcp-Session-Id</div><div class="v mono" style="font-size:12.5px">${r.mcpSession ? esc(r.mcpSession) : '<span class="muted">（无）</span>'}</div></div>`;
  } else {
    const sent = (r.req.headers || {})['Mcp-Session-Id'];
    inner += `<div class="stat"><div class="l">请求头 Mcp-Session-Id</div><div class="v mono" style="font-size:12.5px">${sent ? esc(sent) : '<span class="muted">（未带）</span>'}</div></div>`;
  }
  if (j && j.result && j.result.serverInfo){
    inner += `<div class="stat"><div class="l">serverInfo</div><div class="v mono" style="font-size:12.5px">${esc(j.result.serverInfo.name || '')} ${esc(j.result.serverInfo.version || '')}</div></div>`;
    inner += `<div class="stat"><div class="l">protocolVersion</div><div class="v mono" style="font-size:12.5px">${esc(j.result.protocolVersion || '')}</div></div>`;
  }
  inner += `</div>`;
  if (r.step === 'init' && r.mcpSession) inner += `<div class="note info" style="margin-top:8px;margin-bottom:0">已保存 Mcp-Session-Id，第 ② 步 tools/list 会自动带上该请求头。</div>`;
  if (r.httpStatus === 403 && j && j.error === 'mcp endpoint is loopback-only'){
    inner += `<div class="note warn" style="margin-top:8px;margin-bottom:0"><b>403：mcp endpoint is loopback-only</b> —— MCP 自环端点只允许本机访问，经网关对外调用被拒绝是安全设计，不是故障。请在应用所在机器上用 127.0.0.1 调用。</div>`;
  }
  out += section('MCP 调用结果', inner, r.phase === 'error' ? 'err' : '');

  if (r.step === 'list' && j && j.result && Array.isArray(j.result.tools)){
    out += section('工具列表 tools', objTable(j.result.tools.map(t => ({name: t.name, description: t.description, inputSchema: t.inputSchema}))), '', `${j.result.tools.length} 个`);
  }
  if (r.frames.length){
    out += section('SSE 帧', timelineHtml(r), '', '响应为 text/event-stream');
    out += rawSseHtml(r);
  } else {
    out += section('响应体（格式化）', jsonBlock(r));
  }
  out += headersHtml(r);
  return out;
}

/* =====================================================================
 * 顶栏：环境 / BASE
 * ===================================================================== */
function detectEnv(base){
  for (const [k, v] of Object.entries(ENVS)) if (v === base) return k;
  return 'custom';
}
const pageMemory = {view: 'debug'};
const pageDefaults = {
  forms: JSON.parse(JSON.stringify(forms)),
  sample: {query: SAMPLE.query, officialTrace: SAMPLE.officialTrace},
};
const pageStateWrite = {pending: {}, timer: null};
function persistPageState(patch){
  Object.keys(patch).forEach(k => { pageStateWrite.pending[k] = patch[k]; });
  clearTimeout(pageStateWrite.timer);
  pageStateWrite.timer = setTimeout(flushPageState, 200);
}
function flushPageState(){
  const body = JSON.parse(JSON.stringify(pageStateWrite.pending));
  pageStateWrite.pending = {};
  fetch('/__api__/state', {
    method: 'PATCH',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  }).catch(() => {});
}
async function loadPageState(){
  const resp = await fetch('/__api__/state', {cache: 'no-store'});
  if (!resp.ok) throw new Error('无法读取页面数据');
  const data = await resp.json();
  if (data.base) state.base = data.base;
  state.env = data.env || detectEnv(state.base);
  if (data.ep && ENDPOINTS.some(e => e.id === data.ep)) state.ep = data.ep;
  if (data.view && PAGE_VIEWS[data.view]) pageMemory.view = data.view;
  if (data.forms && typeof data.forms === 'object'){
    Object.keys(forms).forEach(ep => {
      if (data.forms[ep] && typeof data.forms[ep] === 'object') Object.assign(forms[ep], data.forms[ep]);
    });
  }
  if (data.chat && typeof data.chat === 'object') Object.assign(chat.cfg, data.chat);
  if (data.defaults && data.defaults.sample){
    pageDefaults.sample = data.defaults.sample;
    if (data.defaults.sample.query) SAMPLE.query = data.defaults.sample.query;
    if (data.defaults.sample.officialTrace) SAMPLE.officialTrace = data.defaults.sample.officialTrace;
  }
  pageDefaults.forms = (data.defaults && data.defaults.forms) || null;
}
function initTop(){
  state.env = state.env || detectEnv(state.base);
  $('#envSel').value = state.env;
  $('#baseInput').value = state.base;
  $('#envSel').onchange = e => {
    const k = e.target.value;
    state.env = k;
    if (ENVS[k]) { state.base = ENVS[k]; $('#baseInput').value = state.base; }
    persistBase();
    renderForm();
  };
  $('#baseInput').oninput = e => {
    state.base = e.target.value;
    state.env = detectEnv(state.base.trim().replace(/\/+$/, ''));
    $('#envSel').value = state.env;
    persistBase();
    renderCurl();
  };
}
function persistBase(){
  persistPageState({base: state.base, env: state.env});
  scheduleAgentCatalog();
}

const agentCatalog = {items: [], status: 'idle', error: '', seq: 0};
function scheduleAgentCatalog(){
  clearTimeout(scheduleAgentCatalog._t);
  scheduleAgentCatalog._t = setTimeout(() => { loadAgentCatalog(); }, 400);
}
function agentRecords(json){
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object' && Array.isArray(json.agents)) return json.agents;
  return null;
}
function agentItemsFrom(json){
  const list = agentRecords(json);
  if (!list) return null;
  const items = [];
  const seen = new Set();
  list.forEach(item => {
    let code = '';
    let name = '';
    if (typeof item === 'string') code = item.trim();
    else if (item && typeof item === 'object'){
      code = String(item.agentCode || item.code || '').trim();
      name = String(item.name || item.displayName || item.display_name || '').trim();
    }
    if (!code || seen.has(code)) return;
    seen.add(code);
    items.push({code, name});
  });
  return items;
}
function agentOptionLabel(item){
  if (item.missing) return item.code ? item.code + '（不在当前目录）' : '（无）';
  if (item.name && item.name !== item.code) return item.name + ' · ' + item.code;
  return item.code;
}
function agentOptionTags(selected){
  const items = (agentCatalog.items || []).map(it => ({code: it.code, name: it.name}));
  const seen = new Set(items.map(it => it.code));
  if (selected && !seen.has(selected)) items.unshift({code: selected, name: '', missing: agentCatalog.status === 'ok'});
  if (!items.length) items.push({code: selected || '', name: '', missing: true});
  return items.map(it => `<option value="${esc(it.code)}"${it.code === selected ? ' selected' : ''}>${esc(agentOptionLabel(it))}</option>`).join('');
}
function agentSelectHtml(selected, attrs){
  return `<select ${attrs}>${agentOptionTags(selected)}</select>`;
}
function agentCatalogHintText(){
  if (agentCatalog.status === 'loading') return '正在请求 GET /internal/agents …';
  if (agentCatalog.status === 'error') return '无法读取 agent 目录（' + agentCatalog.error + '）。下拉仍保留已保存的编码。';
  if (agentCatalog.status === 'ok') return '选项来自 GET /internal/agents，提交值是编码。';
  return '打开页面后从当前 BASE 的 GET /internal/agents 读取。';
}
function fillChatAgentSelect(){
  const sel = $('#chatAgent');
  if (!sel) return;
  const selected = chat.cfg.agentCode || '';
  sel.innerHTML = agentOptionTags(selected);
  if ([...sel.options].some(o => o.value === selected)) sel.value = selected;
  const hint = $('#chatAgentHint');
  if (hint){
    hint.textContent = agentCatalogHintText();
    hint.classList.toggle('warn', agentCatalog.status === 'error');
  }
}
function refreshAgentSelects(){
  const debug = document.querySelector('#formBody select[data-k="agentCode"]');
  if (debug){
    const selected = (forms.official && forms.official.agentCode) || '';
    debug.innerHTML = agentOptionTags(selected);
    if ([...debug.options].some(o => o.value === selected)) debug.value = selected;
  }
  const hint = document.getElementById('agentCatalogHint');
  if (hint){
    hint.textContent = agentCatalogHintText();
    hint.classList.toggle('warn', agentCatalog.status === 'error');
  }
  fillChatAgentSelect();
}
async function loadAgentCatalog(){
  const seq = ++agentCatalog.seq;
  agentCatalog.status = 'loading';
  agentCatalog.error = '';
  refreshAgentSelects();
  try {
    const {resp} = await proxyFetch('GET', '/internal/agents');
    const text = await resp.text();
    if (seq !== agentCatalog.seq) return;
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!resp.ok){
      const msg = data && (data.message || data.error) ? String(data.message || data.error) : ('HTTP ' + resp.status);
      agentCatalog.status = 'error';
      agentCatalog.error = msg;
      agentCatalog.items = [];
    } else {
      const items = agentItemsFrom(data);
      if (!items){
        agentCatalog.status = 'error';
        agentCatalog.error = '响应里没有 agents 数组';
        agentCatalog.items = [];
      } else if (!items.length){
        agentCatalog.status = 'error';
        agentCatalog.error = '目录为空';
        agentCatalog.items = [];
      } else {
        agentCatalog.status = 'ok';
        agentCatalog.error = '';
        agentCatalog.items = items;
      }
    }
  } catch (e) {
    if (seq !== agentCatalog.seq) return;
    agentCatalog.status = 'error';
    agentCatalog.error = e.message || '请求失败';
    agentCatalog.items = [];
  }
  refreshAgentSelects();
}

function renderAll(){ renderEpList(); renderForm(); renderResp(); }

/* =====================================================================
 * 视图切换：接口调试 / 对话（Chatbot）
 * ===================================================================== */
const PAGE_VIEWS = {debug: 1, chat: 1, history: 1};
function switchView(v){
  if (!PAGE_VIEWS[v]) v = 'debug';
  document.body.dataset.view = v;
  $$('#viewTabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  persistPageState({view: v});
  if (v === 'chat'){ chatRenderHead(); chatRenderSide(); chatScrollBottom(true); setTimeout(() => $('#chatInput').focus(), 0); }
  if (v === 'history') historyLoad();
}
function initViewTabs(){
  const refresh = document.getElementById('histRefresh');
  if (refresh) refresh.onclick = () => historyLoad();
  $$('#viewTabs button').forEach(b => b.onclick = () => switchView(b.dataset.view));
  window.addEventListener('hashchange', () => {
    const h = location.hash.slice(1);
    if (PAGE_VIEWS[h]) switchView(h);
  });
  let v = pageMemory.view || 'debug';
  if (!PAGE_VIEWS[v]) v = 'debug';
  const h = location.hash.slice(1);
  if (PAGE_VIEWS[h]) v = h;
  switchView(v);
}

/* =====================================================================
 * 对话历史：只读查看 data/history/history.sqlite
 * ===================================================================== */
const historyState = {selectedId: null, req: 0};
function historyPre(text){
  if (text === null || text === undefined) return '<pre class="hist-pre"></pre>';
  const s = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
  return '<pre class="hist-pre">' + esc(s) + '</pre>';
}
function historyTable(headers, rows){
  if (!rows.length) return '<div class="hist-empty">（无）</div>';
  return '<table class="hist-table"><thead><tr>' + headers.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(r => '<tr>' + r.map(c => '<td>' + (c == null ? '' : esc(String(c))) + '</td>').join('') + '</tr>').join('') +
    '</tbody></table>';
}
function historyLoad(){
  const req = ++historyState.req;
  const list = $('#histList');
  if (list) list.innerHTML = '<div class="hist-empty">正在读取…</div>';
  fetch('/__api__/history', {cache: 'no-store'}).then(r => r.json()).then(data => {
    if (req !== historyState.req) return;
    historyState.index = data;
    historyRenderList(data);
    const items = data.conversations || [];
    if (!items.length){ historyRenderEmpty(data); return; }
    const still = items.some(c => c.id === historyState.selectedId);
    historySelect(still ? historyState.selectedId : items[0].id);
  }).catch(err => {
    if (req !== historyState.req) return;
    $('#histDetail').innerHTML = '<div class="hist-empty">读取失败：' + esc(err.message) + '。请通过 python3 server.py 打开本页。</div>';
  });
}
function historyRenderEmpty(data){
  const missing = !data || data.dbExists === false;
  $('#histDetail').innerHTML = '<div class="hist-empty">' + (missing
    ? '还没有对话历史。在「对话 / Chatbot」里完成一轮之后，记录会写入 <code>data/history/history.sqlite</code>。库文件还不存在时这里就是空的。'
    : '库文件已在，还没有任何会话。去「对话 / Chatbot」发一轮后再刷新。') + '</div>';
}
function historyRenderList(data){
  const items = (data && data.conversations) || [];
  const list = $('#histList');
  if (!items.length){
    list.innerHTML = '<div class="hist-empty">' + (data && data.dbExists === false ? '库文件尚未创建' : '暂无会话') + '</div>';
    return;
  }
  list.innerHTML = items.map(c => {
    const title = c.session_id || c.id;
    return '<button type="button" class="hist-item' + (c.id === historyState.selectedId ? ' active' : '') + '" data-hid="' + esc(c.id) + '">' +
      '<div class="sid">' + esc(title) + '</div>' +
      '<div class="meta">' + esc(String(c.turn_count || 0)) + ' 轮 · ' + esc(c.contract || '') + ' · ' + esc(c.agent_code || '') + '</div>' +
      '</button>';
  }).join('');
  $$('#histList [data-hid]').forEach(b => b.onclick = () => historySelect(b.getAttribute('data-hid')));
}
function historySelect(id){
  historyState.selectedId = id;
  $$('#histList .hist-item').forEach(b => b.classList.toggle('active', b.getAttribute('data-hid') === id));
  const req = ++historyState.req;
  $('#histDetail').innerHTML = '<div class="hist-empty">正在读取这一次对话…</div>';
  fetch('/__api__/history/' + encodeURIComponent(id), {cache: 'no-store'}).then(r => r.json().then(j => ({ok: r.ok, j}))).then(({ok, j}) => {
    if (req !== historyState.req) return;
    if (!ok || !j.conversation){
      $('#histDetail').innerHTML = '<div class="hist-empty">' + esc((j && j.error) || '没有读到这次对话') + '</div>';
      return;
    }
    historyRenderDetail(j.conversation);
  }).catch(err => {
    if (req !== historyState.req) return;
    $('#histDetail').innerHTML = '<div class="hist-empty">读取失败：' + esc(err.message) + '</div>';
  });
}
function historyRenderDetail(c){
  const turns = c.turns || [];
  let html = '<h2 style="margin:0 0 4px;font-size:16px">' + esc(c.session_id || '（无 sessionId）') + '</h2>';
  html += '<div class="hist-kvs"><span>id <b>' + esc(c.id) + '</b></span>' +
    '<span>契约 <b>' + esc(c.contract || '—') + '</b></span>' +
    '<span>user <b>' + esc(c.user_id || '—') + '</b></span>' +
    '<span>agent <b>' + esc(c.agent_code || '—') + '</b></span>' +
    '<span>创建 <b>' + esc(c.created_at || '') + '</b></span></div>';
  html += '<div class="hist-empty">按 turn_no 从早到晚。流式帧、消息、模型调用、工具调用和 rounds 都按 seq。</div>';
  if (!turns.length) html += '<div class="hist-empty">这次对话还没有轮次。</div>';
  turns.forEach(t => { html += historyTurnHtml(t); });
  $('#histDetail').innerHTML = html;
}
function historyTurnHtml(t){
  const events = t.stream_events || [];
  const snaps = t.trace_snapshots || [];
  let html = '<article class="hist-turn"><h3>轮 ' + esc(String(t.turn_no)) + ' · ' + esc(t.status || '—') + '</h3>';
  html += '<div class="hist-kvs"><span>traceId <b>' + esc(t.trace_id || '—') + '</b></span>' +
    '<span>historyMode <b>' + esc(t.history_mode || '—') + '</b></span>' +
    '<span>HTTP <b>' + esc(t.http_status == null ? '—' : String(t.http_status)) + '</b></span>' +
    '<span>耗时 <b>' + esc(t.elapsed_ms == null ? '—' : String(t.elapsed_ms) + ' ms') + '</b></span></div>';
  html += '<div class="hist-q">' + esc(t.query || '（无 query）') + '</div>';
  if (t.reply) html += '<div class="hist-reply">' + esc(t.reply) + '</div>';
  html += '<div class="hist-block"><div class="hist-empty">流式帧 ' + events.length + ' 条，按 seq</div>' +
    historyTable(['seq', 'event', 'received_at'], events.map(e => [e.seq, e.event_name || '', e.received_at || ''])) +
    '<details><summary>帧原文</summary>' + events.map(e => '<div class="hist-empty">seq ' + esc(String(e.seq)) + '</div>' + historyPre(e.payload_json)).join('') + '</details></div>';
  html += '<div class="hist-block"><div class="hist-empty">轨迹快照 ' + snaps.length + ' 条，按取得顺序</div>';
  snaps.forEach(s => { html += historySnapshotHtml(s); });
  html += '</div>';
  if (t.request_json) html += '<details class="hist-block"><summary>请求原文</summary>' + historyPre(t.request_json) + '</details>';
  html += '</article>';
  return html;
}
function historySnapshotHtml(s){
  const messages = s.messages || [];
  const calls = s.model_calls || [];
  const tools = s.tool_calls || [];
  const rounds = s.session_rounds || [];
  let html = '<details class="hist-block" open><summary>' + esc(s.source || '') + ' · HTTP ' + esc(s.http_status == null ? '—' : String(s.http_status)) + ' · ' + esc(s.fetched_at || '') + '</summary>';
  html += '<div class="hist-empty">messages ' + messages.length + ' · model_call ' + calls.length + ' · tool_call ' + tools.length + ' · session_round ' + rounds.length + '</div>';
  html += historyTable(['seq', 'role', 'tool_call_id'], messages.map(m => [m.seq, m.role || '', m.tool_call_id || '']));
  if (messages.length) html += '<details><summary>message_json</summary>' + messages.map(m => '<div class="hist-empty">seq ' + esc(String(m.seq)) + '</div>' + historyPre(m.message_json)).join('') + '</details>';
  html += historyTable(['seq', 'model', 'step'], calls.map(m => [m.seq, m.model || '', m.step == null ? '' : m.step]));
  html += historyTable(['seq', 'tool', 'tool_call_id', 'success'], tools.map(m => [m.seq, m.tool || '', m.tool_call_id || '', m.success == null ? '' : m.success]));
  html += historyTable(['seq', 'turn_no', 'trace_id'], rounds.map(m => [m.seq, m.turn_no == null ? '' : m.turn_no, m.trace_id || '']));
  html += '<details><summary>响应原文</summary>' + historyPre(s.body) + '</details>';
  html += '</details>';
  return html;
}

/* =====================================================================
 * 本地 mock 调试场景（仅在「本地 mock」下显示 / 生效）
 * 选中后：对话请求体带 "mockScenario"；轨迹 / 预览 / MCP / 取消带 ?mockScenario=
 * 不选（默认）时请求与以前完全一致；消息里的 [mock:xxx] 标记继续有效。
 * ===================================================================== */
const MOCK_CHAT_SCENARIOS = [
  ['', '默认（不加场景；消息里的 [mock:xxx] 标记仍有效）', '不带 mockScenario，mock 行为与以前相同。'],
  ['doc', '正式契约：文档样例流', 'accepted / progress / thinking / tool_start / tool_end / content / done，内容为文档样例。'],
  ['guard', '正式契约：lingxi-guard 拒答', 'done 帧为文档的拒答样例（即使 agentCode 选 lingxi 也拒答）。'],
  ['error', '正式契约：error 终帧', '最后一帧为 error（替代 done）。message 文本是 mock 演示文字，文档只给了 {"message":"..."} 结构。'],
  ['thinkblanks', '思考过程带大量空行（正式 / 兼容）', 'thinking 分片前后带 6～20 个空行，并夹一个只有空行的分片，用于复查思考框空白。兼容契约下自动使用兼容契约的空行样例。'],
  ['twice', '工具：同一工具调用两次', 'skill_load 调用两次（step 1、2），轨迹 toolCalls 顺序倒过来，验证按 toolUseId 对应。'],
  ['two', '工具：两个不同工具', 'skill_load 与 lingxi-refer-knowledge_search。'],
  ['extra', '工具：轨迹多一条无对应卡片的记录', '轨迹多一条 lingxi-data-quote_query（success: false），显示为「仅轨迹」卡片。'],
  ['tools', '工具：兼容契约轨迹带 toolCalls', '兼容契约没有工具帧，轨迹里给 2 条 toolCalls。'],
  ['userid', '工具：轨迹 id 拼写为 tool_user_id', '轨迹 toolCalls 的 id 字段名为 tool_user_id。'],
  ['keyed', '工具：toolCalls 以 toolUseId 为键的对象', '轨迹 toolCalls 是对象而不是数组。'],
  ['badid', '工具：轨迹多一条 id 对不上的记录', '工具名相同但 id 为 call_unknown_id，不应挂到流式工具下。'],
  ['nested', '工具：id 与结果在嵌套字段里', 'id 在 detail.tool_use_id，结果在 JSON 字符串 payload_json。'],
  ['compat', '兼容契约：文档样例流', 'progress / thinking / 多行答案分片 / finish / execution_terminal。'],
  ['compatguard', '兼容契约：拒答', 'finish 的 readMessage 为拒答内容（mock 编写）。'],
  ['trace404', '轨迹：本轮轨迹查询返回 404', '本轮结束后的轨迹查询返回 404（Spring 默认错误体）。'],
  ['trace503', '轨迹：本轮轨迹查询返回 503', '本轮结束后的轨迹查询返回 503（未配置数据源）。'],
];
const MOCK_EP_SCENARIOS = {
  official: MOCK_CHAT_SCENARIOS.filter(([v]) => !['compat', 'compatguard', 'trace404', 'trace503'].includes(v)).map(([v, l, d]) => [v, l, d, {}]),
  compat: [
    ['', '默认（agentId 为 lingxi-guard 时回放拒答）', '不带 mockScenario，mock 行为与以前相同。', {}],
    ['compat', '兼容契约：文档样例流', 'progress / thinking / 多行答案分片 / finish / execution_terminal。', {}],
    ['compatguard', '兼容契约：拒答', 'finish 的 readMessage 为拒答内容（mock 编写）。', {}],
    ['thinkblanks', '兼容契约：思考带大量空行', 'thinking 内容前后带大量空行（按 SSE 规则写成空的 data: 行）。', {}],
    ['tools', '兼容契约：轨迹带 toolCalls', '流本身不变；本轮 traceId 的轨迹带 2 条 toolCalls。', {}],
  ],
  cancel: [
    ['', '默认（按 traceId 实际判断）', 'traceId 为空 400；命中进行中的流 204；否则 404。', {}],
    ['204', '强制 204 已接受取消', '无响应体。只返回状态码，不会中止任何进行中的流。', {}],
    ['400', '强制 400 traceId 缺失/空白', '无响应体。', {}],
    ['404', '强制 404 未命中活跃请求', '无响应体。', {}],
  ],
  trace: [
    ['', '默认（按 traceId 判断）', '01M9CV8JBY78330VX0NY1W4V7M 返回文档成功结构原文（messages）；mock 对话轮次的 traceId 返回该轮轨迹；其余 404。extras / full 由表单控制。不带 full 时没有 rounds。', {full: ''}],
    ['doc200', '文档 200 成功结构（原文，含 "..."）', '与直接查询 01M9CV8JBY78330VX0NY1W4V7M 相同；字段名为 messages（OpenAI 风格）。不含 rounds / messagesFull。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', full: ''}],
    ['doc200filled', '文档 200 + mock 补全（含 referList）', '补全省略处，并带 profile.historyMode、state.conversation.*、refer / referList。仍不含 rounds。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', full: ''}],
    ['full', 'full=true 微调全量视图', '在文档 200 上追加 rounds[]，modelCalls 补 tools 与 metadata。不返回已删除的 messagesFull。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', full: 'true'}],
    ['fullfail', 'full=true 且含失败模型调用', '多一条 metadata.success=false。同一 traceId 的 /sft 会过滤这一行。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', full: 'true'}],
    ['404', '404 未命中（Spring 默认错误体）', '即使 traceId 是文档样例也返回 404。', {full: ''}],
    ['503', '503 未配置数据源', '{"message": "执行轨迹查询未启用：未配置数据源"}', {full: ''}],
  ],
  sft: [
    ['', '默认（文档样例 JSONL）', 'traceId 01M9CV8JBY78330VX0NY1W4V7M 返回两行 JSONL；第 2 行 tool 消息带 name / is_error，便于看 extras。未知 traceId 为 404。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', extras: ''}],
    ['doc', '文档样例 JSONL', 'messages / tools / __meta__.prefixSource=run-chain。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', extras: ''}],
    ['drop', 'extras=drop', 'messages 去掉 name / is_error / image_count，__meta__ 仍在。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', extras: 'drop'}],
    ['fullfail', '过滤失败重试', '按轨迹生成 JSONL，并丢掉 metadata.success=false 的那一行。', {traceId: '01M9CV8JBY78330VX0NY1W4V7M', extras: ''}],
    ['404', '404 无配对行', 'Spring 默认错误体，path 含 /sft。', {extras: ''}],
    ['503', '503 空体', '无响应体。对应文档「未配数据源 503 空体」。', {extras: ''}],
    ['503json', '503 带 message（文档另一示例）', '{"message":"执行轨迹查询未启用：未配置数据源"}。与「空体」不一致，仅供对照。', {extras: ''}],
  ],
  sessions: [
    ['', '默认（文档样例 + 一条 mock 会话）', '返回文档样例会话 dbg-verify，并附带一条标为 mock 的额外会话，便于试 userId / limit。', {}],
    ['doc', '文档 200 样例原文', '与文档一致：total=2、sessions 仅列 dbg-verify 一条、notes=[]。', {}],
    ['empty', '空数据', 'total=0、sessions=[]、notes=["无会话数据或数据源不可读"]。', {}],
    ['503', '503 未配置数据源', '{"message":"会话目录查询未启用：未配置数据源"}', {}],
  ],
  preview: [
    ['', '默认（按 mode 参数）', '按表单里的 mode 返回。', {}],
    ['firstTurn', 'firstTurn 模式', '返回 firstTurn 样例（messages 含 system 与 user）。', {mode: 'firstTurn'}],
    ['base', 'base 模式', '返回 base 样例（messages 只有 system，reminders 为 {}）。', {mode: 'base'}],
    ['disabled', '开关未开（404）', 'Spring 默认 404 错误体。', {}],
  ],
  metrics: [],
  agents: [
    ['', '默认（mock 目录）', '按「编码+展示名」返回 lingxi / lingxi-guard。字段不是文档样例。', {}],
    ['503', '503 未配置数据源', 'mock 补的 message，文档没有给出 503 响应体。', {}],
  ],
  feedback: [
    ['', '默认（读取或写入 mock 反馈）', 'GET 返回占位条目加已提交的记录；POST 把 JSON 记在 mock 内存里。字段不是文档样例。', {}],
    ['503', '503 未配置数据源', 'mock 补的 message，文档没有给出 503 响应体。', {}],
  ],
  mcp: [
    ['', '默认（本机调用）', 'initialize 返回 Mcp-Session-Id；tools/list 返回 mock 占位（文档未给样例）。', {}],
    ['gateway', '模拟经网关对外访问（403）', '403 {"error":"mcp endpoint is loopback-only"}', {}],
  ],
};
function mockScenarioOptions(list, cur){
  return list.map(([v, l]) => `<option value="${esc(v)}" ${v === (cur || '') ? 'selected' : ''}>${esc(l)}</option>`).join('');
}
function mockScenarioDesc(list, cur){
  const it = list.find(([v]) => v === (cur || '')) || list[0];
  return it ? esc(it[2]) : '';
}
function mockScenarioSelectHtml(){
  if (state.env !== 'mock') return '';
  if (state.ep === 'metrics') return `<div class="mock-scn-desc">本地 mock：指标返回文档样例 <code>{"reactcore.trace.written": 11}</code>。</div>`;
  const list = MOCK_EP_SCENARIOS[state.ep] || [];
  if (list.length < 2) return '';
  const cur = forms[state.ep].mockScenario || '';
  return `<div class="field mock-scn-field"><label><span class="k">本地 mock 调试场景</span><span class="opt">仅 mock 有效</span></label>
    <select data-mock-scn="1">${mockScenarioOptions(list, cur)}</select>
    <div class="mock-scn-desc" id="mockScnDesc">${mockScenarioDesc(list, cur)}</div></div>`;
}
function mockApplyScenarioFields(ep){
  const list = MOCK_EP_SCENARIOS[ep] || [];
  const it = list.find(([v]) => v === (forms[ep].mockScenario || ''));
  if (it && it[3]) Object.assign(forms[ep], it[3]);
}
function mockScnQuery(ep, q){
  const sc = state.env === 'mock' ? (forms[ep].mockScenario || '') : '';
  if (sc) q.set('mockScenario', sc);
}

/* =====================================================================
 * Chatbot：状态
 * ===================================================================== */
function newSessionId(){
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return 'chat-' + d.getFullYear() + p(d.getMonth()+1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + Math.random().toString(36).slice(2, 6);
}
const chat = {
  cfg: {
    contract: 'official',          // official | compat
    sessionId: 'deploy-check-1',   // 文档样例
    userId: 'ops',
    agentCode: 'lingxi',
    channel: 'handover',
    systemPrompt: '',
    skills: '',
    extend: '{"max_rounds":3}',
    thinking: '',
    historyMode: '',
    historyTurns: '',
    maxSteps: '',
    modelId: '',
    showThinking: '',
    traceFull: false,
    mockSlow: false,
    mockError: false,
    mockScenario: '',
  },
  msgs: [],          // 当前选中对话。{role:'user', text} | {role:'assistant', turn}
  threads: {},       // conversationId -> {msgs}
  convs: [],
  activeId: null,
  streamingConvId: null,
  hydrating: false,
  busy: false,
  current: null,     // 正在生成的 assistant turn
  turns: 0,
  stick: true,
  renderQueued: false,
  statsOpen: true,
  statsTimer: null,
};
function chatSaveCfg(){
  if (!chat.hydrating) persistPageState({chat: chat.cfg});
  if (chat.hydrating || !chat.activeId) return;
  clearTimeout(chat._saveTimer);
  chat._saveTimer = setTimeout(() => { chatPersistActive(); }, 300);
}
function chatSettingsPayload(){
  const c = chat.cfg;
  return {
    contract: c.contract, sessionId: c.sessionId, userId: c.userId, agentCode: c.agentCode,
    channel: c.channel, systemPrompt: c.systemPrompt, skills: c.skills, extend: c.extend,
    thinking: c.thinking, historyMode: c.historyMode, historyTurns: c.historyTurns,
    maxSteps: c.maxSteps, modelId: c.modelId, showThinking: c.showThinking, traceFull: !!c.traceFull,
  };
}
async function chatPersistActive(){
  const id = chat.activeId;
  if (!id || chat.hydrating) return;
  const settings = chatSettingsPayload();
  try {
    const resp = await fetch('/__api__/history/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        sessionId: settings.sessionId,
        userId: settings.userId,
        agentCode: settings.agentCode,
        contract: settings.contract,
        env: state.env,
        settings: settings,
      }),
    });
    if (!resp.ok){
      const j = await resp.json().catch(() => ({}));
      if (resp.status === 400 && j.error) console.warn(j.error);
    }
  } catch (e) {}
}

/* =====================================================================
 * Chatbot：Markdown（内置、无远程脚本，先转义 HTML）
 * ===================================================================== */
function mdInline(s){
  let t = esc(s);
  const codes = [];
  t = t.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  t = t.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>');
  t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  t = t.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code>' + codes[+i] + '</code>');
  return t;
}
function renderMd(src){
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  let html = '', i = 0;
  const isTableSep = s => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(s);
  const splitRow = s => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(x => x.trim());
  while (i < lines.length){
    const line = lines[i];
    if (/^\s*```/.test(line)){
      const buf = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])){ buf.push(lines[i]); i++; }
      i++;
      html += '<pre><code>' + esc(buf.join('\n')) + '</code></pre>';
      continue;
    }
    if (!line.trim()){ i++; continue; }
    const h = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
    if (h){ html += `<h${h[1].length}>${mdInline(h[2].replace(/\s+#+\s*$/, ''))}</h${h[1].length}>`; i++; continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)){ html += '<hr>'; i++; continue; }
    if (/^\s*>/.test(line)){
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])){ buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      html += '<blockquote>' + renderMd(buf.join('\n')) + '</blockquote>';
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i+1])){
      const head = splitRow(line); i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()){ rows.push(splitRow(lines[i])); i++; }
      html += '<table><thead><tr>' + head.map(c => '<th>' + mdInline(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map(r => '<tr>' + r.map(c => '<td>' + mdInline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
      continue;
    }
    const ul = /^\s*[-*+]\s+/, ol = /^\s*\d+[.)]\s+/;
    if (ul.test(line) || ol.test(line)){
      const ordered = ol.test(line), re = ordered ? ol : ul;
      html += ordered ? '<ol>' : '<ul>';
      while (i < lines.length && re.test(lines[i])){
        let item = lines[i].replace(re, ''); i++;
        // 续行（缩进）并入同一项
        while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !ul.test(lines[i]) && !ol.test(lines[i])){ item += '\n' + lines[i].trim(); i++; }
        html += '<li>' + mdInline(item).replace(/\n/g, '<br>') + '</li>';
      }
      html += ordered ? '</ol>' : '</ul>';
      continue;
    }
    const para = [line]; i++;
    while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) && !/^\s{0,3}#{1,4}\s+/.test(lines[i]) &&
           !ul.test(lines[i]) && !ol.test(lines[i]) && !/^\s*>/.test(lines[i])){ para.push(lines[i]); i++; }
    html += '<p>' + para.map(mdInline).join('<br>') + '</p>';
  }
  return html;
}

/* =====================================================================
 * Chatbot：一轮对话的数据模型
 * blocks 按到达顺序排列：thinking（连续分片合并）/ tool / content（连续分片合并）
 * ===================================================================== */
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
    t0: performance.now(), startedAt: Date.now(), elapsed: 0, ttftMs: null,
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
    const text = p && p.text !== undefined ? String(p.text) : f.data;
    chatAddThinking(turn, text);
    if (!chatContentIsBlank(text)) chatNoteFirstToken(turn);
  } else if (ev === 'content'){
    const text = p && p.text !== undefined ? String(p.text) : f.data;
    chatAddContent(turn, text);
    if (!chatContentIsBlank(text)) chatNoteFirstToken(turn);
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
    else {
      tool.done = true; tool.success = q.success; tool.tEnd = performance.now();
      // 当时测到的毫秒数固定下来。重放历史帧时两端几乎同时到达，不能再用那个间隔。
      if (!turn.replaying && tool.durationMs === undefined && tool.tStart != null) {
        tool.durationMs = Math.max(0, Math.round(tool.tEnd - tool.tStart));
      }
    }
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
    const text = d.slice('thinking:'.length).replace(/^ /, '');
    chatAddThinking(turn, text);
    if (!chatContentIsBlank(text)) chatNoteFirstToken(turn);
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
    if (!chatContentIsBlank(d)) chatNoteFirstToken(turn);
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
    const profile = buildProfile(c); if (profile) b.profile = profile;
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

async function chatSend(){
  if (chat.busy) return;
  const input = $('#chatInput');
  const query = input.value.trim();
  if (!query) return;
  if (!chat.activeId){
    try { await chatCreateConversation(); }
    catch(e){ alert('新建对话失败：' + e.message); return; }
  }
  await chatPersistActive();
  let req;
  try { req = chatBuildBody(query); }
  catch(e){ alert('对话设置有误：' + e.message); return; }
  input.value = ''; chatAutoSize();
  const convId = chat.activeId;
  if (!chat.threads[convId]) chat.threads[convId] = {msgs: chat.msgs, loaded: true};
  const msgs = chat.threads[convId].msgs;
  chat.msgs = msgs;
  chat.threads[convId].live = true;

  const turn = chatNewTurn(chat.cfg.contract, query, req.body);
  turn.base = baseClean();
  turn.conversationId = convId;
  turn.controller = new AbortController();
  msgs.push({role:'user', text: query});
  msgs.push({role:'assistant', turn});
  chat.busy = true; chat.streamingConvId = convId; chat.current = turn; chat.stick = true;
  const meta = chat.convs.find(c => c.id === convId);
  if (meta){
    if (!meta.first_query) meta.first_query = query;
    meta.latest_status = null;
  }
  chatRenderAll();

  let resp;
  try {
    ({resp} = await proxyFetch('POST', req.path, {body: JSON.stringify(req.body), headers: {'Content-Type':'application/json', 'Accept':'text/event-stream'}, signal: turn.controller.signal}));
  } catch (e) {
    if (turn.stopRequested) chatFinishTurn(turn, 'stopped');
    else { turn.errorMsg = '网络请求失败：' + e.message + '（页面是否通过 python3 server.py 打开？）'; chatFinishTurn(turn, 'error'); }
    return;
  }
  turn.httpStatus = resp.status;
  const ctype = resp.headers.get('content-type') || '';
  if (resp.status < 200 || resp.status >= 300 || !/text\/event-stream/i.test(ctype)){
    const txt = await resp.text().catch(()=> '');
    if (resp.status < 200 || resp.status >= 300){
      const js = tryJson(txt);
      if (js && js.proxyError) turn.errorMsg = `无法访问后端（本机代理返回 HTTP ${resp.status}）：${js.message}`;
      else turn.errorMsg = `HTTP ${resp.status} ${resp.statusText || ''}`.trim() + (txt ? '\n' + txt.slice(0, 2000) : '');
    } else {
      turn.errorMsg = `响应不是 SSE（Content-Type: ${ctype || '无'}）` + (txt ? '\n' + txt.slice(0, 2000) : '');
    }
    chatFinishTurn(turn, 'error');
    return;
  }
  turn.phase = 'streaming';
  chatScheduleRender();
  const reader = resp.body.getReader();
  const dec = new TextDecoder('utf-8');
  const parser = new SseParser(f => {
    turn.frameCount++;
    if (turn.contract === 'official') chatOnOfficialFrame(turn, f); else chatOnCompatFrame(turn, f);
    chatScheduleRender();
  });
  let readErr = null, aborted = false;
  try {
    while (true){
      const {value, done} = await reader.read();
      if (done) break;
      const chunk = dec.decode(value, {stream: true});
      turn.raw += chunk;
      parser.feed(chunk);
    }
    const tail = dec.decode();
    if (tail){ turn.raw += tail; parser.feed(tail); }
    parser.end();
  } catch (e) {
    if (e.name === 'AbortError') aborted = true; else readErr = e;
  }
  if (turn.stopRequested){ chatFinishTurn(turn, 'stopped'); return; }
  if (readErr){ turn.errorMsg = '读取响应流失败：' + readErr.message; chatFinishTurn(turn, 'error'); return; }
  if (aborted){ chatFinishTurn(turn, 'stopped'); return; }
  if (turn.errorMsg !== null){ chatFinishTurn(turn, 'error'); return; }
  if (turn.contract === 'compat' && turn.terminal && turn.terminal.outcome && turn.terminal.outcome !== 'SUCCEEDED' && turn.finalAnswer === null){
    turn.errorMsg = `执行失败：execution_terminal outcome=${turn.terminal.outcome}${turn.terminal.reasonCode ? '，reasonCode=' + turn.terminal.reasonCode : ''}`;
    chatFinishTurn(turn, 'error'); return;
  }
  if (turn.finalAnswer === null){
    if (turn.finishError) turn.notes.push(turn.finishError + '，下方显示的是流式分片，不是最终答案。');
    else turn.notes.push(turn.contract === 'official'
      ? '流已结束，但没有收到 done 帧；下方显示的是 content 分片，不是最终答案。'
      : '流已结束，但没有收到 finish 信封；下方显示的是答案分片，不是最终答案。');
  }
  chatFinishTurn(turn, 'done');
}

function chatFinishTurn(turn, phase){
  turn.phase = phase;
  turn.elapsed = performance.now() - turn.t0;
  for (const t of Object.values(turn.tools)) if (!t.done) t.interrupted = true;
  if (chat.current === turn){ chat.busy = false; chat.current = null; chat.streamingConvId = null; }
  if (turn.conversationId && chat.threads[turn.conversationId]){
    chat.threads[turn.conversationId].live = false;
    chat.threads[turn.conversationId].loaded = true;
  }
  const meta = chat.convs.find(c => c.id === turn.conversationId);
  if (meta){
    meta.latest_status = phase === 'done' ? 'success' : phase === 'stopped' ? 'stopped' : 'failure';
    meta.turn_count = (chat.threads[turn.conversationId] && chat.threads[turn.conversationId].msgs || []).filter(m => m.role === 'user').length;
  }
  chatRenderAll();
  if (document.body.dataset.view === 'chat') $('#chatInput').focus();
  // 先把当时显示的耗时写回这一轮，刷新后按这个数字显示，而不是重放帧时重算。
  const timingsSaved = chatSaveTimings(turn);
  // 先落盘拿到 sampleId，再查轨迹，便于轨迹到达后补写摘要
  Promise.resolve(timingsSaved).finally(() => samplesSaveFromTurn(turn)).finally(() => chatFetchTrace(turn, false));
}

async function chatStop(){
  const turn = chat.current;
  if (!turn || turn.stopRequested) return;
  turn.stopRequested = true;
  const tid = turn.traceId;
  const convId = turn.conversationId || chat.streamingConvId || chat.activeId;
  turn.cancelInfo = {pending: true};
  chatRenderAll();
  // 直接把这一轮写成 stopped。不能只等代理看见浏览器断开：
  // 取消会让上游先结束，代理往往在断开之前就把无 done 帧记成 failure/incomplete。
  if (convId){
    try {
      await fetch('/__api__/history/' + encodeURIComponent(convId) + '/stop', {method: 'POST'});
    } catch (e) {}
  }
  try { turn.controller.abort(); } catch(e){}
  if (tid){
    try {
      const {resp} = await proxyFetch('POST', '/api/agent/chat/cancel', {body: JSON.stringify({traceId: tid}), headers: {'Content-Type':'application/json'}});
      await resp.text().catch(()=> '');
      turn.cancelInfo = {status: resp.status};
    } catch (e) { turn.cancelInfo = {error: e.message}; }
  } else {
    turn.cancelInfo = {error: '尚未收到 traceId，只中止了浏览器读取'};
  }
  chatRenderAll();
}

function chatCancelText(turn){
  const c = turn.cancelInfo;
  if (!c) return '';
  if (c.pending) return '正在调用取消接口…';
  if (c.error) return '取消：' + c.error;
  if (c.status === 204) return '取消接口返回 204：已接受取消（仅表示接受，不保证所有工作已退出）';
  return `取消接口返回 HTTP ${c.status}：${cancelMeaning(c.status)}`;
}

async function chatCreateConversation(){
  const sessionId = newSessionId();
  chat.hydrating = true;
  chat.cfg.sessionId = sessionId;
  const sessionInput = $('#chatSessionId');
  if (sessionInput) sessionInput.value = sessionId;
  chat.hydrating = false;
  const settings = chatSettingsPayload();
  const resp = await fetch('/__api__/history', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      sessionId: settings.sessionId,
      userId: settings.userId,
      agentCode: settings.agentCode,
      contract: settings.contract,
      env: state.env,
      settings: settings,
    }),
  });
  const data = await resp.json();
  if (!resp.ok || !data.conversation) throw new Error((data && data.error) || '无法新建对话');
  const conv = data.conversation;
  conv.first_query = null;
  conv.latest_status = null;
  conv.turn_count = (conv.turns || []).length;
  chat.convs = [conv].concat(chat.convs.filter(c => c.id !== conv.id));
  if (!data.created){
    delete chat.threads[conv.id];
    await chatSelect(conv.id);
    return conv;
  }
  chat.threads[conv.id] = {msgs: [], loaded: true};
  chat.activeId = conv.id;
  persistPageState({chat: chat.cfg});
  chat.msgs = chat.threads[conv.id].msgs;
  chatRenderAll();
  return conv;
}
async function chatNewConversation(){
  try { await chatCreateConversation(); }
  catch (e) { alert('新建对话失败：' + e.message); return; }
  const input = $('#chatInput');
  if (input) input.focus();
}
function chatStatusLabel(id, status){
  if (chat.busy && chat.streamingConvId === id) return '生成中';
  if (status === 'success') return '已完成';
  if (status === 'failure') return '失败';
  if (status === 'stopped') return '已停止';
  return '新对话';
}
function chatRenderList(){
  const box = $('#chatConvList');
  if (!box) return;
  const items = chat.convs || [];
  if (!items.length){
    box.innerHTML = '<div class="hist-empty">还没有对话。点「新对话」开始，记录会写入数据库。</div>';
    return;
  }
  box.innerHTML = items.map(c => {
    const title = (c.first_query && String(c.first_query).trim()) || '新对话';
    const st = chatStatusLabel(c.id, c.latest_status);
    const live = chat.busy && chat.streamingConvId === c.id;
    return '<button type="button" class="chat-conv' + (c.id === chat.activeId ? ' active' : '') + '" data-cid="' + esc(c.id) + '">' +
      '<div class="sid">' + esc(title) + '</div>' +
      '<div class="meta' + (live ? ' live' : '') + '">' + esc(st) + ' · ' + esc(String(c.turn_count || 0)) + ' 轮</div>' +
      '</button>';
  }).join('');
  $$('#chatConvList [data-cid]').forEach(b => b.onclick = () => chatSelect(b.getAttribute('data-cid')));
}
function chatApplyConversation(conv){
  chat.hydrating = true;
  let settings = null;
  if (conv && conv.settings_json){
    settings = typeof conv.settings_json === 'string' ? tryJson(conv.settings_json) : conv.settings_json;
  }
  if (settings && typeof settings === 'object'){
    const keep = ['contract','sessionId','userId','agentCode','channel','systemPrompt','skills','extend','thinking','historyMode','historyTurns','maxSteps','modelId','showThinking','traceFull'];
    keep.forEach(k => { if (settings[k] !== undefined && settings[k] !== null) chat.cfg[k] = settings[k]; });
  }
  if (conv){
    if (conv.session_id) chat.cfg.sessionId = conv.session_id;
    if (conv.user_id) chat.cfg.userId = conv.user_id;
    if (conv.agent_code) chat.cfg.agentCode = conv.agent_code;
    if (conv.contract) chat.cfg.contract = conv.contract;
  }
  chatFillForm();
  chat.hydrating = false;
}
function chatMeasuredTools(turn){
  const out = [];
  for (const t of Object.values(turn.tools || {})) {
    let durationMs = t.durationMs;
    if ((durationMs === undefined || durationMs === null) && t.tStart != null && t.tEnd != null) {
      durationMs = Math.round(t.tEnd - t.tStart);
    }
    if (durationMs == null || !Number.isFinite(Number(durationMs))) continue;
    out.push({
      toolUseId: t.toolUseId || '',
      tool: t.tool || '',
      step: t.step == null ? null : t.step,
      durationMs: Math.max(0, Math.round(Number(durationMs))),
    });
  }
  return out;
}
function chatSaveTimings(turn){
  if (!turn || turn.replaying || !turn.conversationId) return Promise.resolve();
  const tools = chatMeasuredTools(turn);
  const elapsedMs = Math.max(0, Math.round(Number(turn.elapsed) || 0));
  const body = {traceId: turn.traceId || '', elapsedMs: elapsedMs, tools: tools};
  const ttft = chatFiniteNumber(turn.ttftMs);
  if (ttft !== null) body.ttftMs = Math.max(0, Math.round(ttft));
  return fetch('/__api__/history/' + encodeURIComponent(turn.conversationId) + '/timings', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
    cache: 'no-store',
    keepalive: true,
  }).then(resp => {
    if (!resp.ok) console.warn('耗时保存失败', resp.status);
  }).catch(e => console.warn('耗时保存失败', e && e.message));
}
function chatApplySavedTimings(turn, record){
  let raw = record && record.timings_json;
  if (raw == null || raw === '') return;
  const timings = typeof raw === 'string' ? tryJson(raw) : raw;
  if (!timings || typeof timings !== 'object') return;
  const savedTtft = chatFiniteNumber(timings.ttftMs);
  if (savedTtft !== null) turn.ttftMs = savedTtft;
  const list = Array.isArray(timings.tools) ? timings.tools : null;
  if (!list) return;
  const tools = Object.values(turn.tools || {});
  for (const saved of list) {
    if (!saved || saved.durationMs == null || !Number.isFinite(Number(saved.durationMs))) continue;
    const id = saved.toolUseId ? String(saved.toolUseId) : '';
    let tool = id ? tools.find(t => String(t.toolUseId || '') === id) : null;
    if (!tool && saved.tool) {
      tool = tools.find(t => t.tool === saved.tool && (saved.step == null || String(t.step) === String(saved.step)));
    }
    if (tool) tool.durationMs = Math.max(0, Math.round(Number(saved.durationMs)));
  }
}
function chatRestoreTurn(record, contract){
  const turn = chatNewTurn(contract || 'official', record.query || '', null);
  turn.replaying = true;
  const status = record.status;
  turn.phase = status === 'stopped' ? 'stopped' : status === 'failure' ? 'error' : 'done';
  if (status === 'stopped') turn.errorMsg = null;
  turn.traceId = record.trace_id || '';
  turn.httpStatus = record.http_status;
  turn.elapsed = record.elapsed_ms == null ? 0 : record.elapsed_ms;
  turn.conversationId = record.conversation_id;
  const events = record.stream_events || [];
  turn.frameCount = events.length;
  const raw = events.map(e => e.payload_json || '').join('');
  turn.raw = raw;
  if (raw && typeof SseParser === 'function'){
    const parser = new SseParser(f => {
      if ((contract || 'official') === 'compat') chatOnCompatFrame(turn, f);
      else chatOnOfficialFrame(turn, f);
    });
    parser.feed(raw);
    parser.end();
  }
  if (record.reply != null){
    turn.finalAnswer = String(record.reply);
    turn.finalSource = (contract === 'compat') ? 'finish.data.data.readMessage' : 'done.answer';
  }
  if (status === 'stopped') turn.errorMsg = null;
  else if (status === 'failure' && turn.errorMsg == null) turn.errorMsg = record.end_reason || '本轮失败';
  turn.replaying = false;
  chatApplySavedTimings(turn, record);
  if (turn.ttftMs == null){
    const derived = chatTtftFromEvents(record, contract || 'official');
    if (derived !== null) turn.ttftMs = derived;
  }
  const snaps = record.trace_snapshots || [];
  const snap = [...snaps].reverse().find(s => s && s.source !== 'sft' && s.body && s.http_status >= 200 && s.http_status < 300);
  if (snap){
    const data = tryJson(snap.body);
    if (data && typeof data === 'object' && !Array.isArray(data)){
      turn.trace = {state: 'ok', status: snap.http_status, tries: 1, data: data, raw: snap.body};
    }
  }
  return turn;
}
async function chatSelect(id){
  if (!id) return;
  chat.activeId = id;
  const conv = chat.convs.find(c => c.id === id);
  if (!chat.threads[id] || !chat.threads[id].loaded){
    const resp = await fetch('/__api__/history/' + encodeURIComponent(id), {cache: 'no-store'});
    const data = await resp.json();
    if (!resp.ok || !data.conversation){
      alert((data && data.error) || '无法打开这段对话');
      return;
    }
    const full = data.conversation;
    if (chat.threads[id] && chat.threads[id].live){
      // 这段对话正在生成，保留内存里的消息，避免被尚未写完的库记录冲掉
    } else {
      const msgs = [];
      (full.turns || []).forEach(record => {
        if (!record) return;
        msgs.push({role: 'user', text: record.query || ''});
        msgs.push({role: 'assistant', turn: chatRestoreTurn(record, full.contract || chat.cfg.contract)});
      });
      chat.threads[id] = {msgs: msgs, loaded: true};
    }
    chatApplyConversation(full);
    const idx = chat.convs.findIndex(c => c.id === id);
    if (idx >= 0){
      chat.convs[idx] = Object.assign({}, chat.convs[idx], {
        session_id: full.session_id, user_id: full.user_id, agent_code: full.agent_code,
        contract: full.contract, settings_json: full.settings_json,
        turn_count: (full.turns || []).length || chat.convs[idx].turn_count,
      });
    }
  } else if (conv) {
    chatApplyConversation(conv);
  }
  chat.msgs = chat.threads[id].msgs;
  chat.stick = true;
  chatRenderAll();
}
async function chatBoot(){
  try {
    const resp = await fetch('/__api__/history', {cache: 'no-store'});
    const data = await resp.json();
    chat.convs = (data.conversations || []).slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  } catch (e) {
    chat.convs = [];
  }
  if (!chat.convs.length){
    try { await chatCreateConversation(); } catch (e) { chatRenderList(); }
    return;
  }
  await chatSelect(chat.convs[0].id);
}

/* =====================================================================
 * Chatbot：渲染
 * ===================================================================== */
function chatScheduleRender(){
  if (chat.renderQueued) return;
  chat.renderQueued = true;
  setTimeout(() => { chat.renderQueued = false; chatRenderMsgs(); chatRenderSessionStats(); }, 50);
}
function chatRenderAll(){ chatRenderHead(); chatRenderSide(); chatRenderList(); chatRenderMsgs(); chatRenderComposer(); }

function chatRenderHead(){
  const c = chat.cfg.contract;
  const pill = $('#chatContractPill');
  pill.textContent = c === 'official' ? '正式契约 · POST /api/agent/chat' : '兼容契约 · POST /api/agent/chat/compat';
  $('#chatBaseMeta').innerHTML = 'BASE <code>' + esc(baseClean()) + '</code>';
}
function chatRenderSide(){
  const c = chat.cfg;
  $$('#chatContract button').forEach(b => b.classList.toggle('active', b.dataset.c === c.contract));
  $('#chatContractHint').textContent = c.contract === 'official'
    ? 'POST {BASE}/api/agent/chat，最终答案取 done.answer'
    : 'POST {BASE}/api/agent/chat/compat，最终答案取 finish 信封 readMessage';
  $('#chatAgentLabel').innerHTML = `<span class="k">${c.contract === 'official' ? 'agentCode' : 'agentId'}</span>`;
  $('#chatChannelField').hidden = c.contract !== 'compat';
  $('#chatExtendField').hidden = c.contract !== 'compat';
  $('#chatMockOpts').hidden = state.env !== 'mock';
  $('#chatProfileBox').hidden = c.contract !== 'official';
  $('#chatProfileHint').textContent = '正式契约才有 profile。showThinking 留空或选 true 都发送 true；明确选 false 才发送 false。选了 thinking 档位时，profile 同时带 showThinking 和对应 thinking。其余留空的键不发送，因此也不会把缺省的 maxSteps 变成 0。thinking：off 关思考，low 为精简（合规不稳），medium 或不传 thinking 为默认，high 只加深提示词。historyMode：pairs 只回放问答对，full 重发完整工具链。historyTurns 留空跟随配置，0 表示本轮不加载历史。';
  $('#chatSettingsNote').textContent = c.contract === 'compat'
    ? '兼容契约请求体没有顶层 sessionId，也没有 profile：sessionId 会放进 extend.sessionId；skills / systemPrompt 若填写则放进 extend.skills / extend.systemPrompt。extend.max_rounds 由服务端映射为 profile.maxSteps。'
    : 'lingxi-guard 会按红线拒答通识类问题（如水的沸点），属预期。默认请求带 profile.showThinking=true，不带 thinking，也不带 traceId。';
  chatRenderSessionStats();
  chatSyncStatsTimer();
}

function chatNoteFirstToken(turn){
  if (!turn || turn.replaying || turn.ttftMs != null) return;
  if (typeof turn.t0 !== 'number') return;
  const ms = Math.round(performance.now() - turn.t0);
  if (!Number.isFinite(ms) || ms < 0) return;
  turn.ttftMs = ms;
}
function chatFiniteNumber(v){
  if (typeof v === 'boolean' || v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function chatSseDataLines(raw){
  const out = [];
  String(raw || '').split('\n').forEach(line => {
    if (line.startsWith('data:')) out.push(line.slice(5).replace(/^ /, ''));
  });
  return out.join('\n');
}
function chatEventHasFirstToken(contract, eventName, raw){
  const data = chatSseDataLines(raw);
  const ev = eventName || '';
  if (contract === 'compat'){
    if (ev === 'execution_terminal' || ev === 'tool_start' || ev === 'tool_end') return false;
    if (data.startsWith('progress:') || data.startsWith('finish:')) return false;
    if (data.startsWith('thinking:')) return !chatContentIsBlank(data.slice('thinking:'.length).replace(/^ /, ''));
    return !chatContentIsBlank(data);
  }
  if (ev !== 'thinking' && ev !== 'content') return false;
  const parsed = tryJson(data);
  const text = parsed && typeof parsed === 'object' && parsed.text !== undefined ? String(parsed.text) : data;
  return !chatContentIsBlank(text);
}
function chatTtftFromEvents(record, contract){
  const start = Date.parse(record && record.started_at || '');
  if (!Number.isFinite(start)) return null;
  const events = (record && record.stream_events) || [];
  for (let i = 0; i < events.length; i++){
    const ev = events[i];
    if (!ev || !chatEventHasFirstToken(contract, ev.event_name || '', ev.payload_json || '')) continue;
    const at = Date.parse(ev.received_at || '');
    if (!Number.isFinite(at)) continue;
    const ms = Math.round(at - start);
    if (ms < 0 || ms > 24 * 60 * 60 * 1000) continue;
    return ms;
  }
  return null;
}
function fmtStatCount(n){
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n - Math.round(n)) < 1e-6) return String(Math.round(n));
  return String(n);
}
function fmtStatTok(n){
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs < 1000) return sign + String(Math.round(abs));
  const k = abs / 1000;
  return sign + (k >= 100 ? String(Math.round(k)) : k.toFixed(1)) + 'k';
}
function fmtStatDuration(ms){
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0s';
  if (ms < 1000) return Math.round(ms) + 'ms';
  const sec = ms / 1000;
  return (sec >= 100 ? String(Math.round(sec)) : sec.toFixed(1)) + 's';
}
function fmtStatPct(ratio){
  if (!Number.isFinite(ratio) || ratio < 0) return '—';
  return Math.round(ratio * 100) + '%';
}
function chatTraceOk(turn){
  const tr = turn && turn.trace;
  if (!tr || tr.state !== 'ok' || !tr.data || typeof tr.data !== 'object' || Array.isArray(tr.data)) return null;
  return tr.data;
}
function chatCacheTokensFromObject(obj, depth){
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const keys = ['cache_read_input_tokens', 'cache_read_tokens', 'cached_tokens', 'cacheReadInputTokens', 'cachedTokens'];
  for (let i = 0; i < keys.length; i++){
    if (obj[keys[i]] === undefined || obj[keys[i]] === null) continue;
    const n = chatFiniteNumber(obj[keys[i]]);
    if (n !== null && n >= 0) return n;
  }
  const details = obj.prompt_tokens_details || obj.promptTokensDetails;
  if (details && typeof details === 'object'){
    const n = chatFiniteNumber(details.cached_tokens != null ? details.cached_tokens : details.cachedTokens);
    if (n !== null && n >= 0) return n;
  }
  if ((depth || 0) > 0) return null;
  if (obj.usage && typeof obj.usage === 'object') return chatCacheTokensFromObject(obj.usage, 1);
  return null;
}
function chatTraceCacheTokens(data){
  const top = chatCacheTokensFromObject(data, 0);
  if (top !== null) return top;
  const calls = Array.isArray(data.modelCalls) ? data.modelCalls : [];
  let sum = 0, any = false;
  for (let i = 0; i < calls.length; i++){
    const n = chatCacheTokensFromObject(calls[i], 0);
    if (n === null) continue;
    sum += n;
    any = true;
  }
  return any ? sum : null;
}
function chatTraceCacheRate(data){
  const keys = ['cache_hit_rate', 'cacheHitRate', 'cache_hit_ratio'];
  for (let i = 0; i < keys.length; i++){
    if (data[keys[i]] === undefined || data[keys[i]] === null) continue;
    const n = chatFiniteNumber(data[keys[i]]);
    if (n === null || n < 0) continue;
    return n > 1 ? n / 100 : n;
  }
  return null;
}
function chatTurnToolCount(turn){
  const data = chatTraceOk(turn);
  if (data){
    const n = chatFiniteNumber(data.tool_call_count);
    if (n !== null && n >= 0) return n;
    const tc = data.toolCalls;
    if (Array.isArray(tc)) return tc.length;
    if (tc && typeof tc === 'object') return Object.keys(tc).length;
  }
  return Object.keys(turn.tools || {}).length;
}
function chatTurnSettled(turn){
  return !!turn && turn.phase !== 'connecting' && turn.phase !== 'streaming';
}
function chatTracePending(turn){
  if (!turn || !turn.traceId) return false;
  const st = turn.trace && turn.trace.state;
  return !st || st === 'idle' || st === 'loading' || st === 'retrying';
}
function chatCollectSessionStats(){
  const msgs = chat.msgs || [];
  const turns = msgs.filter(m => m.role === 'assistant' && m.turn).map(m => m.turn);
  const rounds = msgs.filter(m => m.role === 'user').length;
  let steps = 0, stepsKnown = 0, stepsMissing = 0, tools = 0;
  let prompt = 0, completion = 0, promptKnown = 0, completionKnown = 0, tokenMissing = 0;
  let cached = 0, cachePrompt = 0, cacheTokenTurns = 0, cacheRateSum = 0, cacheRateN = 0;
  let elapsed = 0, elapsedN = 0, ttftSum = 0, ttftN = 0;
  const now = performance.now();
  turns.forEach(turn => {
    const data = chatTraceOk(turn);
    const settled = chatTurnSettled(turn);
    const pending = chatTracePending(turn);
    const stepN = data ? chatFiniteNumber(data.steps) : null;
    if (stepN !== null && stepN >= 0){ steps += stepN; stepsKnown++; }
    else if (settled && !pending) stepsMissing++;
    tools += chatTurnToolCount(turn);
    const pin = data ? chatFiniteNumber(data.prompt_tokens) : null;
    const pout = data ? chatFiniteNumber(data.completion_tokens) : null;
    if (pin !== null && pin >= 0){ prompt += pin; promptKnown++; }
    if (pout !== null && pout >= 0){ completion += pout; completionKnown++; }
    if (settled && !pending && pin === null && pout === null) tokenMissing++;
    if (data){
      const ctok = chatTraceCacheTokens(data);
      if (ctok !== null){
        cacheTokenTurns++;
        cached += ctok;
        if (pin !== null && pin > 0) cachePrompt += pin;
      } else {
        const rate = chatTraceCacheRate(data);
        if (rate !== null){ cacheRateSum += rate; cacheRateN++; }
      }
    }
    const live = !turn.replaying && !settled && typeof turn.t0 === 'number';
    let ms = null;
    if (live) ms = Math.max(0, now - turn.t0);
    else {
      const saved = chatFiniteNumber(turn.elapsed);
      if (saved !== null) ms = Math.max(0, saved);
    }
    if (ms !== null){ elapsed += ms; elapsedN++; }
    const ttft = chatFiniteNumber(turn.ttftMs);
    if (ttft !== null && ttft >= 0){ ttftSum += ttft; ttftN++; }
  });
  let cacheRatio = null;
  if (cacheTokenTurns > 0 && cachePrompt > 0) cacheRatio = cached / cachePrompt;
  else if (cacheTokenTurns === 0 && cacheRateN > 0) cacheRatio = cacheRateSum / cacheRateN;
  return {
    rounds: rounds, steps: steps, stepsKnown: stepsKnown, stepsMissing: stepsMissing, tools: tools,
    prompt: prompt, completion: completion, promptKnown: promptKnown, completionKnown: completionKnown, tokenMissing: tokenMissing,
    cacheRatio: cacheRatio, elapsed: elapsed, elapsedN: elapsedN,
    ttft: ttftN ? ttftSum / ttftN : null, ttftN: ttftN,
    anySettled: turns.some(chatTurnSettled),
  };
}
function chatStatCell(key, label, text, raw){
  const rawAttr = raw === null || raw === undefined ? '' : ' data-raw="' + esc(String(raw)) + '"';
  return '<div class="r"><span>' + esc(label) + '</span><b data-stat="' + esc(key) + '"' + rawAttr + '>' + esc(text) + '</b></div>';
}
function chatSessionStatsHtml(s){
  const stepsText = s.rounds === 0 ? '0' : (s.stepsKnown ? fmtStatCount(s.steps) : '—');
  const stepsRaw = s.rounds === 0 ? 0 : (s.stepsKnown ? s.steps : null);
  const hasTok = s.promptKnown > 0 || s.completionKnown > 0;
  const tokText = hasTok ? fmtStatTok(s.prompt + s.completion) : '—';
  const tokRaw = hasTok ? s.prompt + s.completion : null;
  const cacheText = s.cacheRatio === null ? '—' : fmtStatPct(s.cacheRatio);
  const elapsedText = s.rounds === 0 ? '0s' : (s.elapsedN ? fmtStatDuration(s.elapsed) : '—');
  const elapsedRaw = s.rounds === 0 ? 0 : (s.elapsedN ? Math.round(s.elapsed) : null);
  const ttftText = s.ttft === null ? '—' : fmtStatDuration(s.ttft);
  const ttftRaw = s.ttft === null ? null : Math.round(s.ttft);
  const inText = s.promptKnown ? fmtStatTok(s.prompt) : '—';
  const outText = s.completionKnown ? fmtStatTok(s.completion) : '—';
  const ioText = hasTok ? (inText + ' / ' + outText) : '—';
  const notes = [];
  if (s.stepsMissing > 0 && s.stepsKnown > 0) notes.push('步骤只加了轨迹里带 steps 的 ' + s.stepsKnown + ' 轮，还有 ' + s.stepsMissing + ' 轮没有。');
  else if (s.stepsMissing > 0 && s.stepsKnown === 0) notes.push('步骤没有数据：轨迹里没有 steps。');
  if (s.tokenMissing > 0 && hasTok) notes.push('Token 只加了轨迹里带 prompt_tokens 或 completion_tokens 的轮次。');
  else if (s.tokenMissing > 0 && !hasTok) notes.push('Token 没有数据：轨迹里没有 prompt_tokens / completion_tokens。');
  if (s.anySettled && s.cacheRatio === null) notes.push('缓存命中没有数据来源：轨迹和对话帧里没有缓存 token 或命中率。');
  if (s.anySettled && s.ttftN === 0 && s.rounds > 0) notes.push('平均首字没有数据：这些轮次还没有可计时的首个思考或回答文字。');
  const attr = function(name, value){
    return ' data-' + name + '="' + esc(value === null || value === undefined ? '' : String(value)) + '"';
  };
  const open = chat.statsOpen !== false;
  let html = '<details class="sess-stats" id="chatSessStats"' + (open ? ' open' : '') +
    attr('rounds', s.rounds) + attr('steps', stepsRaw) + attr('tools', s.tools) +
    attr('prompt', s.promptKnown ? s.prompt : null) + attr('completion', s.completionKnown ? s.completion : null) +
    attr('tokens', tokRaw) + attr('elapsed', elapsedRaw) + attr('ttft', ttftRaw) +
    attr('cache', s.cacheRatio === null ? null : Math.round(s.cacheRatio * 100)) + '>' +
    '<summary><span class="sess-sum">' + esc(fmtStatCount(s.rounds) + ' 轮 · ' + stepsText + ' 步 · ' + fmtStatCount(s.tools) + ' 工具') + '</span>' +
    '<span class="sess-chip">' + esc(tokText === '—' ? '— tok' : tokText + ' tok') + '</span>' +
    '<span class="sess-chip">缓存 ' + esc(cacheText) + '</span>' +
    '<span class="sess-chip">' + esc(elapsedText) + '</span>' +
    '<span class="sess-chip">TTFT ' + esc(ttftText) + '</span></summary>' +
    '<div class="sess-grid"><div class="sess-col">' +
    chatStatCell('rounds', '轮次', fmtStatCount(s.rounds), s.rounds) +
    chatStatCell('tools', '工具调用', fmtStatCount(s.tools), s.tools) +
    chatStatCell('tokens', 'Token 合计', tokText, tokRaw) +
    chatStatCell('cache', '缓存命中', cacheText, s.cacheRatio === null ? null : Math.round(s.cacheRatio * 100)) +
    '</div><div class="sess-col">' +
    chatStatCell('steps', '步骤', stepsText, stepsRaw) +
    chatStatCell('elapsed', '总耗时', elapsedText, elapsedRaw) +
    chatStatCell('io', '输入 / 输出', ioText, null) +
    chatStatCell('ttft', '平均首字', ttftText, ttftRaw) +
    '</div></div>';
  if (notes.length) html += '<div class="sess-note">' + notes.map(esc).join('<br>') + '</div>';
  html += '</details>';
  return html;
}
function chatRenderSessionStats(){
  const box = $('#chatSessInfo');
  if (!box) return;
  const s = chatCollectSessionStats();
  const c = chat.cfg;
  const users = (chat.msgs || []).filter(m => m.role === 'user').length;
  const last = [...(chat.msgs || [])].reverse().find(m => m.role === 'assistant');
  const status = chat.busy && chat.streamingConvId === chat.activeId ? '生成中…' : (chat.busy ? '另一段对话生成中' : '空闲');
  box.innerHTML = chatSessionStatsHtml(s) +
    '<div class="r"><span>sessionId</span><span>' + esc(c.sessionId || '（空）') + '</span></div>' +
    '<div class="r"><span>已发送</span><span>' + users + ' 轮</span></div>' +
    '<div class="r"><span>最近 traceId</span><span>' + esc(last && last.turn.traceId || '—') + '</span></div>' +
    '<div class="r"><span>状态</span><span>' + esc(status) + '</span></div>';
  const details = $('#chatSessStats');
  if (details) details.addEventListener('toggle', () => { chat.statsOpen = details.open; });
}
function chatSyncStatsTimer(){
  const live = document.body.dataset.view === 'chat' && chat.busy && chat.streamingConvId === chat.activeId;
  if (live){
    if (!chat.statsTimer){
      chat.statsTimer = setInterval(() => {
        if (document.body.dataset.view !== 'chat' || !(chat.busy && chat.streamingConvId === chat.activeId)){
          clearInterval(chat.statsTimer);
          chat.statsTimer = null;
          return;
        }
        chatRenderSessionStats();
      }, 400);
    }
    return;
  }
  if (chat.statsTimer){
    clearInterval(chat.statsTimer);
    chat.statsTimer = null;
  }
}
function chatRenderComposer(){
  const here = !!(chat.busy && chat.streamingConvId === chat.activeId);
  $('#chatStop').hidden = !here;
  $('#chatSend').hidden = here;
  $('#chatSend').disabled = !!chat.busy;
  $('#chatComposerHint').textContent = here ? '正在生成…可点「停止生成」'
    : (chat.busy ? '另一段对话正在生成，完成前不能在这里发送' : `本轮将使用 ${chat.cfg.contract === 'official' ? '正式契约' : '兼容契约'} · agent ${chat.cfg.agentCode}`);
}

// 只有空白（换行、空格、零宽字符等）的答案分片不算「已开始回答」：后端在工具调用之间可能发出只有换行的 content 分片。
function chatContentIsBlank(text){
  return String(text ?? '').replace(/[\s\u200b\u200c\u200d\u2060\ufeff]/g, '') === '';
}
function chatTurnHasAnswerStarted(turn){
  return turn.finalAnswer !== null || turn.blocks.some(b => b.type === 'content' && !chatContentIsBlank(b.text));
}
function chatFoldOpen(turn, key, dflt){
  return turn.fold[key] !== undefined ? turn.fold[key] : dflt;
}

function chatToolHtml(turn, tool, streaming, match){
  const key = 'tool:' + tool.key;
  let st, stCls;
  if (!tool.done && tool.interrupted){ st = '未结束'; stCls = 'stop'; }
  else if (!tool.done){ st = '<span class="spin"></span> 运行中'; stCls = 'run'; }
  else if (tool.success === false){ st = '✕ 失败'; stCls = 'bad'; }
  else if (tool.success === true){ st = '✓ 完成'; stCls = 'ok'; }
  else { st = '已结束'; stCls = 'ok'; }
  let dur = '';
  if (tool.durationMs !== undefined) dur = fmtMs(Number(tool.durationMs) || 0);
  else if (tool.tStart !== null && tool.tEnd !== null) dur = fmtMs(Math.round(tool.tEnd - tool.tStart));
  else if (tool.tStart !== null && !tool.done && streaming) dur = fmtMs(Math.round(performance.now() - tool.tStart));
  const fmt = v => typeof v === 'string' ? (tryJson(v) !== undefined && /^\s*[\[{]/.test(v) ? pretty(v) : v) : pretty(v);
  const hasTrace = !!(match && ((match.byTool && match.byTool.has(tool)) || (match.msgByTool && match.msgByTool.has(tool))));
  let body = `<div class="tb-line"><span class="k">toolUseId</span> <span class="mono">${esc(tool.toolUseId ?? '—')}${tool.step !== undefined ? '　step ' + esc(tool.step) : ''}</span></div>`;
  if (tool.input !== undefined) body += `<div><div class="k">输入</div><pre>${esc(fmt(tool.input))}</pre></div>`;
  if (tool.output !== undefined) body += `<div><div class="k">输出 / 结果</div><pre>${esc(fmt(tool.output))}</pre></div>`;
  else if (!tool.done) body += `<div class="tb-line muted">${tool.interrupted ? '未收到 tool_end' : '等待 tool_end…'}</div>`;
  else if (!hasTrace){
    // 工具帧没有输出内容、且下方没有轨迹执行结果时，用一行说明；有轨迹结果时不再重复占位
    const miss = tool.input === undefined ? '工具帧未携带输入 / 输出内容' : '工具帧未携带输出内容';
    body += `<div class="tb-line">${tool.success === false ? '<span class="bad-t">success: false</span>' : (tool.success === true ? '<span class="ok-t">success: true</span>' : '已结束')}<span class="muted">（${miss}）</span></div>`;
  }
  const open = chatFoldOpen(turn, key, false);
  const traceHtml = match ? chatToolTraceHtml(turn, tool, match) : '';
  return `<div class="tool-wrap"><details class="tool-card" data-fold="${esc(key)}" ${open ? 'open' : ''}><summary><span class="ico">🔧</span><span>工具调用</span><span class="nm">${esc(tool.tool ?? '')}</span><span class="st ${stCls}">${st}</span>${dur ? `<span class="dur">耗时 ${esc(dur)}</span>` : ''}</summary><div class="tbody">${body}</div></details>${traceHtml}</div>`;
}

function chatThinkDisplayText(text){
  // 只影响展示：去掉首尾空白，并把连续空行收成最多一个空行。
  // 思考分片若带大量换行，展开的思考框会被撑到最大高度，再滚到底部时整块看起来是空白。
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  s = s.split('\n').map(line => line.replace(/[ \t\u00a0]+$/g, '').replace(/^[ \t\u00a0]+$/g, '')).join('\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}
function chatThinkHtml(turn, b, idx, streaming){
  // 默认收起，流式过程中也不自动展开。用户手动展开后记在 turn.fold，重绘保持。
  const open = chatFoldOpen(turn, b.key, false);
  const live = streaming && !chatTurnHasAnswerStarted(turn);
  const shown = chatThinkDisplayText(b.text);
  if (!shown && !live) return '';
  const body = shown ? `<div class="tb">${esc(shown)}</div>` : `<div class="tb muted">正在思考…</div>`;
  return `<details class="think ${live ? 'live' : ''}" data-fold="${esc(b.key)}" ${open ? 'open' : ''}><summary>${live ? '<span class="dot"></span>' : ''}思考过程<span class="cnt">${shown.length} 字</span></summary>${body}</details>`;
}

function chatStreamedText(turn){
  return turn.blocks.filter(b => b.type === 'content').map(b => b.text).join('');
}

function chatAssistantHtml(turn){
  const streaming = turn.phase === 'connecting' || turn.phase === 'streaming';
  let inner = '';
  inner += `<div class="a-head"><span class="who">灵犀</span><span class="ct">${turn.contract === 'official' ? '正式契约' : '兼容契约'}</span><span>${esc((turn.reqBody && (turn.reqBody.agentCode || turn.reqBody.agentId)) || '')}</span></div>`;

  const contentBlocks = turn.blocks.filter(b => b.type === 'content');
  const lastContent = contentBlocks[contentBlocks.length - 1];
  const visibleContent = contentBlocks.filter(b => !chatContentIsBlank(b.text));
  const lastVisibleContent = visibleContent[visibleContent.length - 1];
  const match = chatMatchTraceTools(turn);
  for (const b of turn.blocks){
    if (b.type === 'thinking') inner += chatThinkHtml(turn, b, 0, streaming);
    else if (b.type === 'tool') inner += chatToolHtml(turn, b.tool, streaming, match);
    else if (b.type === 'content'){
      if (turn.finalAnswer !== null){
        // 最终答案只渲染一次，放在最后一个 content 分片的位置
        if (b === lastContent) inner += `<div class="ans md">${renderMd(turn.finalAnswer)}</div>`;
      } else if (chatContentIsBlank(b.text)){
        // 只有空白的答案分片不渲染：white-space:pre-wrap 会把这些换行显示成一大块空白
      } else if (streaming){
        inner += `<div class="ans streaming">${esc(b.text)}${b === lastVisibleContent ? '<span class="cursor"></span>' : ''}</div>`;
      } else {
        inner += `<div class="ans streaming muted">${esc(b.text)}</div>`;
      }
    }
  }
  // 没有 content 分片但有最终答案（例如直接 done）
  if (turn.finalAnswer !== null && !contentBlocks.length) inner += `<div class="ans md">${renderMd(turn.finalAnswer)}</div>`;
  if (turn.finalAnswer !== null){
    inner += `<div class="ans-src">最终输出 · 来源：${esc(turn.finalSource)}</div>`;
  }
  if (turn.contract === 'compat' && !streaming && turn.frameCount > 0 && !turn.blocks.some(b => b.type === 'tool') && !match.unmatched.length){
    inner += `<div class="ans-src">兼容契约按前缀区分 progress: / thinking: / 答案分片 / finish:，接口文档中没有工具调用帧，因此本轮没有流式工具卡片。</div>`;
  }

  if (streaming){
    let txt;
    if (turn.stopRequested) txt = chatCancelText(turn) || '正在停止…';
    else if (turn.phase === 'connecting') txt = '正在连接…';
    else if (turn.blocks.some(b => b.type === 'tool' && !b.tool.done)) txt = '正在调用工具 ' + turn.blocks.filter(b => b.type === 'tool' && !b.tool.done).map(b => b.tool.tool || '').join('、') + '…';
    else if (turn.progress && !chatTurnHasAnswerStarted(turn)) txt = turn.progress;
    else if (!turn.blocks.length) txt = turn.traceId ? '已受理，等待输出…' : '等待输出…';
    else txt = '';
    if (txt) inner += `<div class="status-line"><span class="spin"></span><span>${esc(txt)}</span></div>`;
    else if (!chatTurnHasAnswerStarted(turn) || turn.blocks.some(b => b.type === 'tool' && !b.tool.done))
      inner += `<div class="status-line"><span class="typing"><i></i><i></i><i></i></span>${turn.progress ? '<span>' + esc(turn.progress) + '</span>' : ''}</div>`;
  }

  if (turn.errorMsg !== null) inner += `<div class="chat-err"><b>出错了：</b>${esc(turn.errorMsg)}</div>`;
  if (turn.phase === 'stopped'){
    inner += `<div class="chat-note">已停止生成。${esc(chatCancelText(turn))}${turn.finalAnswer === null && chatStreamedText(turn) ? '\n上方为停止前已收到的内容，不是最终答案。' : ''}</div>`;
  }
  for (const n of turn.notes) inner += `<div class="chat-note">${esc(n)}</div>`;
  if (turn.contract === 'compat' && turn.terminal && !streaming){
    const t = turn.terminal;
    if (t.outcome && t.outcome !== 'SUCCEEDED' && turn.errorMsg === null)
      inner += `<div class="chat-note">execution_terminal：outcome=${esc(t.outcome)}${t.reasonCode ? '，reasonCode=' + esc(t.reasonCode) : ''}（控制事件，未拼进答案）</div>`;
  }
  if (!streaming && turn.finalAnswer === '' ) inner += `<div class="muted small">（最终答案为空）</div>`;

  // 未对应到流式工具卡片的轨迹 toolCalls（如兼容契约没有工具帧）
  if (!streaming) inner += chatUnmatchedTraceToolsHtml(turn, match);
  // 轨迹查询状态 / 重新查询 / 完整轨迹
  inner += chatTraceHtml(turn);

  // 底部：状态 / 耗时 / traceId
  if (!streaming){
    let st = '';
    if (turn.phase === 'done' && turn.finalAnswer !== null) st = '<span class="st-ok">● 已完成</span>';
    else if (turn.phase === 'done') st = '<span class="st-stop">● 已结束（无最终答案帧）</span>';
    else if (turn.phase === 'stopped') st = '<span class="st-stop">● 已停止</span>';
    else if (turn.phase === 'error') st = '<span class="st-err">● 出错</span>';
    const nTools = turn.blocks.filter(b => b.type === 'tool').length;
    inner += `<div class="a-foot">${st}<span>${esc(fmtMs(Math.round(turn.elapsed)))}</span><span>${turn.frameCount} 帧</span>` +
      (nTools ? `<span>工具 ${nTools} 次</span>` : '') +
      (turn.traceId ? `<span>traceId <span class="tid" data-copy="${esc(turn.traceId)}" title="点击复制">${esc(turn.traceId)}</span> <button type="button" data-copy="${esc(turn.traceId)}">复制</button></span>` : '<span>traceId —</span>') +
      (turn.raw ? `<details class="raw-mini" data-fold="raw" ${chatFoldOpen(turn, 'raw', false) ? 'open' : ''} style="margin:0"><summary>原始 SSE</summary><pre>${esc(turn.raw)}</pre></details>` : '') +
      `</div>`;
  } else if (turn.traceId){
    inner += `<div class="a-foot"><span>traceId <span class="tid" data-copy="${esc(turn.traceId)}" title="点击复制">${esc(turn.traceId)}</span></span></div>`;
  }
  return `<div class="msg assistant" data-turn="${esc(turn.id)}"><div class="avatar">灵犀</div><div class="bubble">${inner}</div></div>`;
}

function chatRenderMsgs(){
  const box = $('#chatMsgs');
  const stick = chat.stick;
  // 记录已渲染 details 的状态无必要：open 由 turn.fold / 默认规则决定
  let html = '';
  if (!chat.msgs.length){
    html = `<div class="chat-empty"><div class="big">灵犀</div><h3>和灵犀对话</h3>
      <p>后端使用接口文档中的对话接口（正式契约 <code>/api/agent/chat</code> 或兼容契约 <code>/api/agent/chat/compat</code>）。<br>每轮回复会展示思考过程、工具调用和最终输出。</p>
      <div class="chips"><button type="button" class="chip" data-q="${esc(SAMPLE.query)}">${esc(SAMPLE.query)}</button><button type="button" class="chip" data-q="帮我看看今天大盘的行情走势">帮我看看今天大盘的行情走势</button></div></div>`;
  } else {
    for (const m of chat.msgs){
      if (m.role === 'user') html += `<div class="msg user"><div class="avatar">我</div><div class="bubble">${esc(m.text)}</div></div>`;
      else html += chatAssistantHtml(m.turn);
    }
  }
  box.innerHTML = html;
  // details 手动展开/收起记录（toggle 不冒泡，用捕获）
  $$('details[data-fold]', box).forEach(d => {
    d.addEventListener('toggle', () => {
      const turnEl = d.closest('[data-turn]');
      const m = chat.msgs.find(x => x.role === 'assistant' && x.turn.id === turnEl.dataset.turn);
      if (!m) return;
      const turn = m.turn, key = d.dataset.fold;
      let dflt = false;
      if (key.startsWith('tc:')){
        const tcs = turn.trace && turn.trace.data ? (chatToolCallsList(turn.trace.data) || []) : [];
        const tc = tcs[+key.slice(3)];
        dflt = !!(tc && typeof tc === 'object' && !Array.isArray(tc) && Object.keys(tc).some(k => !TC_KNOWN.includes(k)));
      }
      if (d.open !== chatFoldOpen(turn, key, dflt)) turn.fold[key] = d.open;
    });
  });
  $$('[data-copy]', box).forEach(b => b.onclick = () => copyText(b.dataset.copy, b.tagName === 'BUTTON' ? b : null));
  $$('[data-trace]', box).forEach(b => b.onclick = () => {
    const m = chat.msgs.find(x => x.role === 'assistant' && x.turn.id === b.dataset.trace);
    if (m) chatFetchTrace(m.turn, true);
  });
  $$('.chip', box).forEach(b => b.onclick = () => { $('#chatInput').value = b.dataset.q; chatAutoSize(); $('#chatInput').focus(); });
  $$('[data-fb]', box).forEach(b => b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    casesHandleFeedback(b.getAttribute('data-turn'), b.getAttribute('data-fb'));
  });
  $$('[data-fb-note]', box).forEach(inp => {
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        casesSubmitFeedbackNote(inp.getAttribute('data-fb-note'), inp.value.trim());
      }
    };
  });
  // 思考框内部滚动到底
  $$('.think[open] .tb', box).forEach(tb => { tb.scrollTop = tb.scrollHeight; });
  if (stick) box.scrollTop = box.scrollHeight;
}
function chatScrollBottom(force){ const box = $('#chatMsgs'); if (force || chat.stick) box.scrollTop = box.scrollHeight; }
function chatAutoSize(){ const t = $('#chatInput'); t.style.height = 'auto'; t.style.height = Math.min(180, t.scrollHeight) + 'px'; }

/* =====================================================================
 * Chatbot：事件绑定
 * ===================================================================== */
function chatFillForm(){
  const c = chat.cfg;
  $('#chatSessionId').value = c.sessionId;
  $('#chatUserId').value = c.userId;
  fillChatAgentSelect();
  $('#chatChannel').value = c.channel;
  $('#chatSystem').value = c.systemPrompt;
  $('#chatSkills').value = c.skills;
  $('#chatExtend').value = c.extend;
  $('#chatThinking').value = c.thinking || '';
  $('#chatHistoryMode').value = c.historyMode || '';
  $('#chatHistoryTurns').value = c.historyTurns || '';
  $('#chatMaxSteps').value = c.maxSteps || '';
  $('#chatModelId').value = c.modelId || '';
  $('#chatShowThinking').value = c.showThinking || '';
  $('#chatTraceFull').checked = !!c.traceFull;
}
function initChat(){
  const c = chat.cfg;
  chatFillForm();
  const bind = (sel, key, ev = 'input') => { $(sel)['on' + ev] = e => { c[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; chatSaveCfg(); chatRenderSide(); chatRenderComposer(); chatRenderList(); }; };
  bind('#chatSessionId', 'sessionId');
  bind('#chatUserId', 'userId');
  bind('#chatAgent', 'agentCode', 'change');
  bind('#chatChannel', 'channel');
  bind('#chatSystem', 'systemPrompt');
  bind('#chatSkills', 'skills');
  bind('#chatExtend', 'extend');
  bind('#chatThinking', 'thinking', 'change');
  bind('#chatHistoryMode', 'historyMode', 'change');
  bind('#chatHistoryTurns', 'historyTurns');
  bind('#chatMaxSteps', 'maxSteps');
  bind('#chatModelId', 'modelId');
  bind('#chatShowThinking', 'showThinking', 'change');
  bind('#chatTraceFull', 'traceFull', 'change');
  const scnSel = $('#chatMockScenario');
  if (!MOCK_CHAT_SCENARIOS.some(([v]) => v === (c.mockScenario || ''))) c.mockScenario = '';
  scnSel.innerHTML = mockScenarioOptions(MOCK_CHAT_SCENARIOS, c.mockScenario);
  const updScn = () => { $('#chatMockScenarioHint').textContent = (MOCK_CHAT_SCENARIOS.find(([v]) => v === (c.mockScenario || '')) || ['', '', ''])[2]; };
  scnSel.onchange = () => { c.mockScenario = scnSel.value; updScn(); chatSaveCfg(); };
  updScn();
  bind('#chatMockSlow', 'mockSlow', 'change');
  bind('#chatMockError', 'mockError', 'change');
  for (const [sel, key] of [['#chatMockTrace404', 'mockTrace404'], ['#chatMockTraceLate', 'mockTraceLate'], ['#chatMockTrace503', 'mockTrace503']]){
    $(sel).onchange = e => {
      chat.cfg[key] = e.target.checked;
      if (e.target.checked) for (const k of ['mockTrace404', 'mockTraceLate', 'mockTrace503']) if (k !== key){ chat.cfg[k] = false; $('#' + ({mockTrace404:'chatMockTrace404', mockTraceLate:'chatMockTraceLate', mockTrace503:'chatMockTrace503'})[k]).checked = false; }
    };
  }
  $$('#chatContract button').forEach(b => b.onclick = () => { c.contract = b.dataset.c; chatSaveCfg(); chatRenderHead(); chatRenderSide(); chatRenderComposer(); });
  $('#chatSettingsHd').onclick = () => $('#chatSettings').classList.toggle('collapsed');
  $('#chatRegenSession').onclick = () => { c.sessionId = newSessionId(); $('#chatSessionId').value = c.sessionId; chatSaveCfg(); chatRenderSide(); };
  $('#chatNew').onclick = () => chatNewConversation(false);
  $('#chatSend').onclick = () => chatSend();
  $('#chatStop').onclick = () => chatStop();
  const input = $('#chatInput');
  input.addEventListener('input', chatAutoSize);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); chatSend(); }
  });
  $('#chatMsgs').addEventListener('scroll', () => {
    const box = $('#chatMsgs');
    chat.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  });
  // 环境切换时刷新 mock 选项与 BASE 显示
  $('#envSel').addEventListener('change', () => { chatRenderHead(); chatRenderSide(); chatSaveCfg(); });
  $('#baseInput').addEventListener('input', () => { chatRenderHead(); chatRenderSide(); });
  chat._boot = chatBoot();
}

/* =====================================================================
 * Chatbot：按本轮 traceId 查询完整轨迹 GET /api/agent/trace/{traceId}，展示 toolCalls
 * traceId 来源：正式契约 accepted 帧的 traceId；兼容契约流中帧的 id（文档：id 即 traceId）
 * ===================================================================== */
const TRACE_MAX_TRIES = 3;        // 404 时最多查询 3 次
const TRACE_RETRY_DELAY = 1200;   // 两次之间间隔（轨迹可能在流结束后才落库）

function chatTraceQuery(){
  const c = chat.cfg;
  const q = new URLSearchParams();
  if (c.traceFull) q.set('full', 'true');
  if (state.env === 'mock'){
    if (c.mockTrace404) q.set('mockTrace404', '1');
    else if (c.mockTraceLate) q.set('mockTraceLate', '1');
    else if (c.mockTrace503) q.set('mockTrace503', '1');
    else if (c.mockScenario === 'trace404') q.set('mockScenario', '404');
    else if (c.mockScenario === 'trace503') q.set('mockScenario', '503');
  }
  const s = q.toString();
  return s ? '?' + s : '';
}

async function chatFetchTrace(turn, manual){
  if (!turn.trace) turn.trace = {state:'idle', tries: 0, log: []};
  const tr = turn.trace;
  if (tr.state === 'loading') return;
  if (!turn.traceId){ tr.state = 'notrace'; chatScheduleRender(); return; }
  tr.state = 'loading';
  tr.tries = 0;
  tr.log = [];
  tr.manual = !!manual;
  tr.base = turn.base || baseClean();
  chatScheduleRender();
  const path = '/api/agent/trace/' + encodeURIComponent(turn.traceId) + chatTraceQuery();
  tr.path = path;
  for (let i = 1; i <= TRACE_MAX_TRIES; i++){
    tr.tries = i;
    let status = null, txt = '', netErr = null;
    try {
      const resp = await fetch('/__proxy__' + path, {method: 'GET', headers: {'X-Upstream-Base': tr.base}, cache: 'no-store'});
      status = resp.status;
      txt = await resp.text();
    } catch (e) { netErr = e; }
    if (netErr){
      tr.state = 'error'; tr.status = null;
      tr.message = '查询轨迹失败：' + netErr.message + '（页面是否通过 python3 server.py 打开？）';
      break;
    }
    const js = tryJson(txt);
    tr.status = status; tr.raw = txt; tr.json = js;
    tr.log.push(status);
    if (status >= 200 && status < 300){
      if (js && typeof js === 'object' && !Array.isArray(js)){ tr.state = 'ok'; tr.data = js; samplesPatchTrace(turn); }
      else { tr.state = 'error'; tr.message = `HTTP ${status}，但响应不是 JSON 对象`; }
      break;
    }
    if (js && js.proxyError){
      tr.state = 'error'; tr.message = `无法访问后端（本机代理返回 HTTP ${status}）：${js.message}`;
      break;
    }
    if (status === 404){
      if (i < TRACE_MAX_TRIES){
        tr.state = 'retrying';
        chatScheduleRender();
        await new Promise(r => setTimeout(r, TRACE_RETRY_DELAY));
        tr.state = 'loading';
        continue;
      }
      tr.state = 'notfound';
      break;
    }
    if (status === 503){ tr.state = 'nods'; break; }
    tr.state = 'error';
    tr.message = `HTTP ${status}` + (txt ? '：' + txt.slice(0, 600) : '');
    break;
  }
  tr.fetchedAt = Date.now();
  chatScheduleRender();
}

function chatTraceSentValues(turn){
  const b = turn.reqBody || {};
  if (turn.contract === 'official') return {session_id: b.sessionId, user_id: b.userId, agent_code: b.agentCode};
  const ext = b.extend && typeof b.extend === 'object' ? b.extend : {};
  return {session_id: ext.sessionId, user_id: b.userId, agent_code: b.agentId};
}

function traceValHtml(v){
  if (v === null || v === undefined) return '<span class="muted">null</span>';
  if (typeof v === 'object') return `<pre>${esc(JSON.stringify(v, null, 2))}</pre>`;
  if (typeof v === 'string' && /^\s*[\[{]/.test(v) && tryJson(v) !== undefined) return `<pre>${esc(JSON.stringify(tryJson(v), null, 2))}</pre>`;
  if (typeof v === 'boolean') return v ? '<span class="ok-t">true</span>' : '<span class="bad-t">false</span>';
  return `<span class="v">${esc(String(v))}</span>`;
}

const TC_KNOWN = ['tool', 'turn', 'success', 'trace_id'];
function chatToolCallItemHtml(turn, tc, i){
  const key = 'tc:' + i;
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)){
    return `<div class="tc-item"><div class="tc-fields"><pre>${esc(JSON.stringify(tc, null, 2))}</pre></div></div>`;
  }
  let st = '<span class="st na">success —</span>';
  if (tc.success === true) st = '<span class="st ok">✓ 成功</span>';
  else if (tc.success === false) st = '<span class="st bad">✕ 失败</span>';
  else if (tc.success !== undefined) st = `<span class="st na">success: ${esc(String(tc.success))}</span>`;
  const extraKeys = Object.keys(tc).filter(k => !TC_KNOWN.includes(k));
  const open = chatFoldOpen(turn, key, extraKeys.length > 0);
  let fields = '';
  for (const k of TC_KNOWN.concat(extraKeys)){
    if (!(k in tc)) continue;
    fields += `<div class="tc-row"><span class="k">${esc(k)}</span>${traceValHtml(tc[k])}</div>`;
  }
  return `<details class="tc-item" data-fold="${esc(key)}" ${open ? 'open' : ''}><summary><span class="idx">#${i + 1}</span>` +
    `<span class="nm">${esc(tc.tool ?? '（无 tool 字段）')}</span>` +
    (tc.turn !== undefined ? `<span class="kv2">turn <b>${esc(String(tc.turn))}</b></span>` : '') +
    (extraKeys.length ? `<span class="kv2">另有 ${extraKeys.length} 个字段</span>` : '') +
    st + `</summary><div class="tc-fields">${fields}</div></details>`;
}

function chatModelCallsHtml(mc, turn){
  if (!Array.isArray(mc)) return `<pre class="block">${esc(JSON.stringify(mc, null, 2))}</pre>`;
  if (!mc.length) return '<span class="muted small">modelCalls 为空数组</span>';
  const cols = [];
  for (const m of mc) if (m && typeof m === 'object') for (const k of Object.keys(m)) if (!cols.includes(k)) cols.push(k);
  if (!cols.length) return `<pre class="block">${esc(JSON.stringify(mc, null, 2))}</pre>`;
  return `<div style="overflow:auto"><table class="grid"><thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>` +
    mc.map((m, i) => `<tr>${cols.map(c => {
      if (!(m && typeof m === 'object' && c in m)) return '<td><span class="muted">—</span></td>';
      const key = 'mcreason:' + i + ':' + c;
      const open = !!(turn && chatFoldOpen(turn, key, false));
      if (c === 'reasoning_content'){
        return `<td>${mcReasoningHtml(m[c], key, open)}</td>`;
      }
      const v = m[c];
      const isObj = typeof v === 'object' && v !== null;
      // 长度按当前实际显示的文本判断：对象 / 数组为格式化 JSON
      const shown = isObj ? JSON.stringify(v, null, 2) : String(v);
      if (mcReasonLong(shown)) return `<td>${mcFoldHtml(shown, key, open)}</td>`;
      return `<td>${isObj ? `<pre style="margin:0">${esc(shown)}</pre>` : esc(shown)}</td>`;
    }).join('')}</tr>`).join('') +
    `</tbody></table></div>`;
}

function chatTraceFullHtml(turn){
  const tr = turn.trace, j = tr.data;
  const rows = [
    ['traceId', j.traceId], ['session_id', j.session_id], ['user_id', j.user_id], ['agent_code', j.agent_code],
    ['end_reason', j.end_reason], ['steps', j.steps], ['tool_call_count', j.tool_call_count],
    ['prompt_tokens', j.prompt_tokens], ['completion_tokens', j.completion_tokens],
    ['duration_ms', j.duration_ms !== undefined && j.duration_ms !== null ? j.duration_ms + ' ms' : j.duration_ms],
  ].filter(([, v]) => v !== undefined);
  let inner = rows.length ? `<div class="stats">${rows.map(([l, v]) => `<div class="stat${l === 'traceId' ? ' wide' : ''}"><div class="l">${esc(l)}</div><div class="v${l === 'traceId' ? ' mono' : ''}">${v === null ? '<span class="muted">null</span>' : esc(typeof v === 'object' ? JSON.stringify(v) : String(v))}</div></div>`).join('')}</div>` : '';
  // 与本轮发送值比对
  const sent = chatTraceSentValues(turn);
  const mism = [];
  for (const k of ['session_id', 'user_id', 'agent_code']){
    if (j[k] === undefined || j[k] === null) continue;
    const sv = sent[k];
    if (sv === undefined || sv === null || sv === '') { if (String(j[k]) !== '') mism.push(`${k}：轨迹为 ${j[k]}，本轮请求未发送`); }
    else if (String(j[k]) !== String(sv)) mism.push(`${k}：轨迹为 ${j[k]}，本轮发送为 ${sv}`);
  }
  if (mism.length) inner += `<div class="trace-mismatch">与本轮请求不一致：${mism.map(esc).join('；')}</div>`;
  if (j.query !== undefined) inner += `<div><div class="lbl">query</div><div class="block">${esc(j.query ?? 'null')}</div></div>`;
  if (j.reply !== undefined) inner += `<div><div class="lbl">reply（轨迹中的终答）</div><div class="block">${j.reply === null ? 'null' : miniMd(j.reply)}</div></div>`;
  if (j.modelCalls !== undefined) inner += `<div><div class="lbl">模型调用 modelCalls</div>${chatModelCallsHtml(j.modelCalls, turn)}</div>`;
  if (j.messages !== undefined) inner += '<div><div class="lbl">消息链 messages</div>' + renderMessagesChain(j.messages) + '</div>';
  if (j.messages_json !== undefined) inner += '<div><div class="lbl">消息链 messages_json（旧字段）</div><pre class="block">' + esc(JSON.stringify(j.messages_json, null, 2)) + '</pre></div>';
  if (j.profile !== undefined) inner += '<div><div class="lbl">profile（含 historyMode）</div><pre class="block">' + esc(JSON.stringify(j.profile, null, 2)) + '</pre></div>';
  if (j.referList !== undefined) inner += '<div><div class="lbl">referList（结构化引用）</div><pre class="block">' + esc(JSON.stringify(j.referList, null, 2)) + '</pre></div>';
  if (j.refer !== undefined) inner += '<div><div class="lbl">refer（引用原文块）</div><pre class="block">' + esc(typeof j.refer === 'string' ? j.refer : JSON.stringify(j.refer, null, 2)) + '</pre></div>';
  if (j.rounds !== undefined) inner += '<div><div class="lbl">rounds（full=true 微调全量视图）</div>' + renderRounds(j.rounds) + '</div>';
  if (j.messagesFull !== undefined) inner += '<div class="trace-mismatch">响应仍带 messagesFull。文档已删除该字段，完整序列改由 /sft 承载。</div>';
  const known = ['traceId', 'session_id', 'user_id', 'agent_code', 'query', 'reply', 'end_reason', 'steps', 'tool_call_count',
                 'prompt_tokens', 'completion_tokens', 'duration_ms', 'modelCalls', 'toolCalls', 'messages', 'messages_json',
                 'profile', 'refer', 'referList', 'rounds', 'messagesFull'];
  for (const k of Object.keys(j)){
    if (known.includes(k)) continue;
    inner += `<div><div class="lbl">${esc(k)}</div><pre class="block">${esc(JSON.stringify(j[k], null, 2))}</pre></div>`;
  }
  inner += `<details class="raw-mini" data-fold="trace-json" ${chatFoldOpen(turn, 'trace-json', false) ? 'open' : ''}><summary>轨迹原始 JSON</summary><pre>${esc(JSON.stringify(j, null, 2))}</pre></details>`;
  return `<details class="trace-full" data-fold="trace-full" ${chatFoldOpen(turn, 'trace-full', false) ? 'open' : ''}><summary>完整轨迹（其他要素：会话、query / reply、steps、tokens、modelCalls 等）</summary><div class="tf-bd">${inner}</div></details>`;
}

/* =====================================================================
 * Chatbot：把轨迹 toolCalls / messages 对应到流式工具卡片
 * 文档样例中的 toolCalls 条目为 {trace_id, turn, tool, success}；用户确认轨迹接口能返回本轮工具调用的执行结果，
 * 并用 tool use id（如 tool_use_id / tool_user_id）与流式 tool_start / tool_end 的 toolUseId 对应。
 * 规则：
 *  1) 条目带 tool use id（toolUseId / tool_use_id / tool_user_id / toolUserId，忽略大小写和下划线）或 callId / toolCallId 等 id 字段时，
 *     只按 id 字符串精确匹配流式卡片的 toolUseId；找不到就不匹配（不退回按名称，避免挂错）。
 *     id 可在条目下一层的子对象 / JSON 字符串里；toolCalls 为以 id 为键的对象时，键即 id。
 *  2) 否则按工具名匹配；条目有 turn 且卡片有 step 时，要求 turn == step。
 *  3) 同一工具出现多次时，在候选卡片中按出现顺序配对。
 *  4) 每条 toolCalls 最多使用一次，每张卡片最多对应一条。
 * 新文档 messages 中 role=tool 的消息用 tool_call_id 关联，content 为工具结果。
 *  5) messages 中 role=tool：仅按 tool_call_id == 卡片 toolUseId 匹配；不按名称。
 *     若该卡片已有带结果字段的 toolCalls 条目，优先 toolCalls，不重复展示 messages 结果。
 *     否则用 messages[].content 作为执行结果。未匹配的 tool 消息显示为「仅轨迹」。
 *     最后一条 role=user 之前的未匹配 tool 消息是历史轮带回的结果，对话区不重复展开；
 *     最后一条 user 之后的仍显示（本轮工具结果，兼容契约可能只有这里）。完整消息链不裁。
 * ===================================================================== */
/* 归一化：对象 / JSON 字符串 */
function tcAsObject(v){
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string' && /^\s*\{/.test(v)){ const p = tryJson(v); if (p && typeof p === 'object' && !Array.isArray(p)) return p; }
  return null;
}
/* 在对象本身、再在下一层（子对象或 JSON 字符串）里按 key 判断函数查找 */
function tcFindField(obj, pred){
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  for (const k of Object.keys(obj)){
    const v = obj[k];
    if (pred(k) && v !== undefined && v !== null && v !== '') return {key: k, value: v, path: k, parent: null};
  }
  for (const k of Object.keys(obj)){
    const sub = tcAsObject(obj[k]);
    if (!sub) continue;
    for (const k2 of Object.keys(sub)){
      const v = sub[k2];
      if (pred(k2) && v !== undefined && v !== null && v !== '') return {key: k2, value: v, path: k + '.' + k2, parent: k};
    }
  }
  return null;
}
const TC_ID_NORM = ['tooluseid', 'tooluserid'];
const TC_ID_NORM_OTHER = ['callid', 'toolcallid'];
function tcNormKey(k){ return String(k).replace(/[^a-z0-9]/gi, '').toLowerCase(); }
function tcIsIdKey(k){ const n = tcNormKey(k); return TC_ID_NORM.includes(n) || TC_ID_NORM_OTHER.includes(n); }
/* 返回 {id, path, key} 或 null。优先 tool use id 类字段，其次 call id 类字段。 */
function tcItemIdInfo(tc){
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)) return null;
  let f = tcFindField(tc, k => TC_ID_NORM.includes(tcNormKey(k)));
  if (!f) f = tcFindField(tc, k => TC_ID_NORM_OTHER.includes(tcNormKey(k)));
  if (!f) return null;
  if (typeof f.value === 'object') return null;
  return {id: String(f.value), path: f.path, key: f.key};
}
function tcItemId(tc){ const f = tcItemIdInfo(tc); return f ? f.id : undefined; }

/* toolCalls 归一化为数组：数组原样；JSON 字符串先解析；以 tool use id 为键的对象 -> 每项带 __toolCallsKey */
function chatToolCallsList(data){
  if (!data || data.toolCalls === undefined || data.toolCalls === null) return null;
  let tc = data.toolCalls;
  if (typeof tc === 'string'){ const p = tryJson(tc); if (p !== undefined) tc = p; }
  if (Array.isArray(tc)) return tc.map(x => { if (typeof x === 'string'){ const p = tryJson(x); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } return x; });
  if (typeof tc === 'object'){
    return Object.keys(tc).map(k => {
      let v = tc[k];
      if (typeof v === 'string'){ const p = tryJson(v); v = (p && typeof p === 'object' && !Array.isArray(p)) ? p : {result: v}; }
      if (!v || typeof v !== 'object' || Array.isArray(v)) v = {result: v};
      const item = Object.assign({}, v);
      Object.defineProperty(item, '__toolCallsKey', {value: k, enumerable: false});
      return item;
    });
  }
  return null;
}
function tcItemIdInfoWithKey(tc){
  // toolCalls 为以 id 为键的对象时，键就是该条的 tool use id，优先于条目内部（可能在结果里）的 id
  if (tc && typeof tc === 'object' && tc.__toolCallsKey !== undefined) return {id: String(tc.__toolCallsKey), path: 'toolCalls 的键', key: '__toolCallsKey'};
  return tcItemIdInfo(tc);
}

function tcItemHasResult(tc){
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)) return false;
  for (const k of Object.keys(tc)) if (tcIsOutputKey(k) && tc[k] !== undefined && tc[k] !== null && tc[k] !== '') return true;
  const f = tcFindField(tc, tcIsOutputKey);
  return !!(f && f.parent !== null && f.value !== undefined && f.value !== null && f.value !== '');
}
function chatMessagesToolList(data){
  if (!data || !Array.isArray(data.messages)) return [];
  return data.messages.map((m, i) => ({m, i})).filter(x => x.m && typeof x.m === 'object' && x.m.role === 'tool');
}
function chatMatchTraceTools(turn){
  const tr = turn.trace;
  const res = {byTool: new Map(), unmatched: [], matchedCount: 0, items: [], msgByTool: new Map(), unmatchedMsgs: [], msgItems: []};
  if (!tr || tr.state !== 'ok' || !tr.data) return res;
  const items = chatToolCallsList(tr.data);
  const cards = turn.blocks.filter(b => b.type === 'tool').map(b => b.tool);
  const usedCards = new Set();
  if (items){
    res.items = items;
    items.forEach((tc, i) => {
      if (!tc || typeof tc !== 'object' || Array.isArray(tc)){ res.unmatched.push(i); return; }
      let found = null;
      const idf = tcItemIdInfoWithKey(tc);
      if (idf){
        found = cards.find(c => !usedCards.has(c) && c.toolUseId !== undefined && c.toolUseId !== null && String(c.toolUseId) === idf.id) || null;
      } else {
        const cands = cards.filter(c => !usedCards.has(c) && tc.tool !== undefined && tc.tool !== null && String(c.tool ?? '') === String(tc.tool));
        found = cands.find(c => {
          if (tc.turn === undefined || tc.turn === null || c.step === undefined || c.step === null) return true;
          return String(c.step) === String(tc.turn);
        }) || null;
      }
      if (found){ usedCards.add(found); res.byTool.set(found, i); res.matchedCount++; }
      else res.unmatched.push(i);
    });
  }
  const msgItems = chatMessagesToolList(tr.data);
  res.msgItems = msgItems;
  msgItems.forEach(({m, i}) => {
    const cid = m.tool_call_id;
    if (cid === undefined || cid === null || cid === ''){ res.unmatchedMsgs.push(i); return; }
    const card = cards.find(c => c.toolUseId !== undefined && c.toolUseId !== null && String(c.toolUseId) === String(cid));
    if (!card){ res.unmatchedMsgs.push(i); return; }
    if (res.byTool.has(card)){
      const tc = res.items[res.byTool.get(card)];
      if (tcItemHasResult(tc)) return;
    }
    if (!res.msgByTool.has(card)) res.msgByTool.set(card, i);
  });
  return res;
}
const TC_OUTPUT_NORM = ['output', 'result', 'observation', 'tooloutput', 'toolresult', 'response', 'content',
                        'resultjson', 'outputjson', 'outputtext', 'resulttext'];
const TC_INPUT_NORM = ['input', 'arguments', 'args', 'params', 'toolinput', 'inputjson'];
function tcIsOutputKey(k){ const n = tcNormKey(k); return TC_OUTPUT_NORM.includes(n) || /^mock.*result$/.test(n) || /^mock.*output$/.test(n); }
function tcIsInputKey(k){ return TC_INPUT_NORM.includes(tcNormKey(k)); }
function tcPretty(v){
  if (typeof v === 'string'){
    const t = v.trim();
    if (/^[\[{"]/.test(t)){ const p = tryJson(t); if (p !== undefined) return typeof p === 'string' ? p : JSON.stringify(p, null, 2); }
    return v;
  }
  return JSON.stringify(v, null, 2);
}
function tcValueBlock(v){
  if (v === null || v === undefined) return '<span class="muted">null</span>';
  if (typeof v === 'boolean') return v ? '<span class="ok-t">true</span>' : '<span class="bad-t">false</span>';
  if (typeof v === 'object' || (typeof v === 'string' && (/^\s*[\[{]/.test(v) && tryJson(v) !== undefined || /\n/.test(v)))) return `<pre>${esc(tcPretty(v))}</pre>`;
  return `<div class="tr-text">${esc(String(v))}</div>`;
}
function chatTraceResultFieldsHtml(tc, turn, foldKey){
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)){
    if (typeof tc === 'string') return tcValueBlock(tc);
    return `<pre>${esc(JSON.stringify(tc, null, 2))}</pre>`;
  }
  const keys = Object.keys(tc);
  let html = '';
  const shown = new Set();   // 顶层 key；嵌套时记录 "parent"
  const nestedShown = {};    // parent -> Set(child keys)
  // 输出 / 结果
  let out = null;
  for (const k of keys) if (tcIsOutputKey(k) && tc[k] !== undefined){ out = {key: k, value: tc[k], path: k, parent: null}; break; }
  if (!out){
    out = tcFindField(tc, tcIsOutputKey);
    if (out && out.parent === null) out = null; // 顶层已查过
  }
  if (out){
    html += `<div class="tr-out"><div class="k">执行结果 · ${esc(out.path)}${out.key === 'mock_result' ? '（mock 模拟字段）' : ''}</div>${tcValueBlock(out.value)}</div>`;
    if (out.parent === null) shown.add(out.key);
    else { nestedShown[out.parent] = nestedShown[out.parent] || new Set(); nestedShown[out.parent].add(out.key); }
  }
  // 输入
  let inp = null;
  for (const k of keys) if (tcIsInputKey(k) && tc[k] !== undefined){ inp = {key: k, value: tc[k], path: k, parent: null}; break; }
  if (!inp){ const f = tcFindField(tc, tcIsInputKey); if (f && f.parent !== null) inp = f; }
  if (inp){
    html += `<div class="tr-in"><div class="k">输入 · ${esc(inp.path)}</div>${tcValueBlock(inp.value)}</div>`;
    if (inp.parent === null) shown.add(inp.key);
    else { nestedShown[inp.parent] = nestedShown[inp.parent] || new Set(); nestedShown[inp.parent].add(inp.key); }
  }
  const rest = keys.filter(k => !shown.has(k) && !(out && out.parent === null && k === out.key) && !(inp && inp.parent === null && k === inp.key));
  const ordered = TC_KNOWN.filter(k => rest.includes(k)).concat(rest.filter(k => !TC_KNOWN.includes(k)));
  const idInfo = tcItemIdInfo(tc);
  let restHtml = '';
  let restCount = 0;
  const rowsHtml = ordered.map(k => {
    let v = tc[k];
    const sub = nestedShown[k] ? tcAsObject(v) : null;
    if (sub){
      const remain = Object.keys(sub).filter(k2 => !nestedShown[k].has(k2));
      if (!remain.length) return '';
      const o = {}; remain.forEach(k2 => o[k2] = sub[k2]);
      return `<div class="tc-row"><span class="k">${esc(k)}</span><pre>${esc(JSON.stringify(o, null, 2))}</pre></div>`;
    }
    const isId = idInfo && idInfo.path === k;
    const long = (v === null || typeof v !== 'object') && String(v).length > 18;
    return `<div class="tc-row${isId ? ' is-id' : ''}${long ? ' wide' : ''}"><span class="k">${esc(k)}</span>${traceValHtml(v)}</div>`;
  }).filter(Boolean);
  restCount = rowsHtml.length;
  if (rowsHtml.length) restHtml += `<div class="tc-fields flat">` + rowsHtml.join('') + `</div>`;
  if (tc.__toolCallsKey !== undefined){ restHtml += `<div class="tc-fields flat"><div class="tc-row is-id"><span class="k">toolCalls 的键</span><span class="v">${esc(String(tc.__toolCallsKey))}</span></div></div>`; restCount++; }
  if (restHtml && out){
    // 已突出显示执行结果时，其余字段（tool、turn、success、trace_id、id 等）默认收起，点开可看全部字段
    const open = turn && foldKey ? chatFoldOpen(turn, foldKey, false) : false;
    html += `<details class="tr-rest"${turn && foldKey ? ` data-fold="${esc(foldKey)}"` : ''} ${open ? 'open' : ''}><summary>其他字段（${restCount}）</summary>${restHtml}</details>`;
  } else {
    html += restHtml;
  }
  if (!out) html += `<div class="tr-note">该条 toolCall 只有以上字段，没有输出内容字段。</div>`;
  return html;
}
function tcSuccessBadge(tc){
  if (!tc || typeof tc !== 'object') return '';
  if (tc.success === true) return '<span class="st ok">✓ success: true</span>';
  if (tc.success === false) return '<span class="st bad">✕ success: false</span>';
  if (tc.success !== undefined) return `<span class="st na">success: ${esc(String(tc.success))}</span>`;
  return '';
}

/* 有结果正文时收起，摘要仍可见。查询中 / 未命中 / 失败保持直接可见。 */
function chatTraceHitDetails(turn, foldKey, summaryInner, bodyHtml){
  const open = chatFoldOpen(turn, foldKey, false);
  return '<details class="tool-trace hit" data-fold="' + esc(foldKey) + '"' + (open ? ' open' : '') + '>' +
    '<summary class="tr-hd">' + summaryInner + '</summary>' +
    '<div class="tr-body">' + bodyHtml + '</div></details>';
}
/* 流式工具卡片下方：对应的轨迹执行结果 / 状态 */
function chatToolTraceHtml(turn, tool, match){
  const streaming = turn.phase === 'connecting' || turn.phase === 'streaming';
  if (streaming) return '';
  const tr = turn.trace;
  if (!turn.traceId) return `<div class="tool-trace none">轨迹执行结果：本轮没有 traceId，未查询轨迹</div>`;
  if (!tr || tr.state === 'idle') return `<div class="tool-trace wait">轨迹执行结果：尚未查询轨迹</div>`;
  if (tr.state === 'loading' || tr.state === 'retrying') return `<div class="tool-trace wait"><span class="spin"></span>轨迹执行结果：轨迹查询中…</div>`;
  if (tr.state === 'notfound') return `<div class="tool-trace warn">轨迹执行结果：轨迹未命中（HTTP 404）</div>`;
  if (tr.state === 'nods') return `<div class="tool-trace warn">轨迹执行结果：轨迹查询不可用（HTTP 503，未配置数据源）</div>`;
  if (tr.state === 'error') return `<div class="tool-trace err">轨迹执行结果：轨迹查询失败${tr.status ? '（HTTP ' + esc(String(tr.status)) + '）' : ''}</div>`;
  if (tr.state !== 'ok') return '';
  const hasTcList = !!chatToolCallsList(tr.data);
  const hasMsg = match.msgByTool && match.msgByTool.has(tool);
  const hasTc = match.byTool && match.byTool.has(tool);
  if (!hasTcList && !(Array.isArray(tr.data.messages) && tr.data.messages.some(m => m && m.role === 'tool')))
    return '<div class="tool-trace none">轨迹执行结果：轨迹响应中没有 toolCalls / messages 工具结果</div>';
  if (!hasTc && !hasMsg) return '<div class="tool-trace none">轨迹执行结果：轨迹中没有对应的 toolCall / messages 工具消息</div>';
  let html = '';
  if (hasTc){
    const i = match.byTool.get(tool);
    const tc = match.items[i];
    const idf0 = tcItemIdInfoWithKey(tc);
    const how = idf0 ? '按 ' + idf0.path + ' = ' + idf0.id + ' 匹配'
      : (tc.turn !== undefined && tool.step !== undefined ? '按工具名 + turn/step 匹配' : '按工具名、出现顺序匹配');
    const foldKey = 'trhit:' + (tool.toolUseId || tool.key);
    if (tcItemHasResult(tc) || !hasMsg){
      html += chatTraceHitDetails(turn, foldKey,
        '<span class="tr-t">轨迹执行结果</span><span class="tr-src">来自轨迹 toolCalls #' + (i + 1) + '</span><span class="tr-how">' + esc(how) + '</span>' + tcSuccessBadge(tc),
        chatTraceResultFieldsHtml(tc, turn, 'trfields:' + (tool.toolUseId ?? tool.key)));
    } else {
      const mi = match.msgByTool.get(tool);
      const msg = tr.data.messages[mi];
      html += chatTraceHitDetails(turn, foldKey,
        '<span class="tr-t">轨迹执行结果</span><span class="tr-src">来自 messages #' + (mi + 1) + '（tool_call_id）</span><span class="tr-how">按 tool_call_id = ' + esc(String(msg.tool_call_id)) + ' 匹配；toolCalls #' + (i + 1) + ' 无结果字段</span>',
        '<div class="tr-out"><div class="k">执行结果 · messages[].content</div>' + tcValueBlock(msg.content) + '</div>' +
        '<details class="tr-rest" data-fold="' + esc('trfields:' + (tool.toolUseId ?? tool.key)) + '" ' + (chatFoldOpen(turn, 'trfields:' + (tool.toolUseId ?? tool.key), false) ? 'open' : '') + '><summary>对应 toolCalls #' + (i + 1) + ' 字段</summary>' + chatTraceResultFieldsHtml(tc, turn, null) + '</details>');
    }
  } else if (hasMsg){
    const mi = match.msgByTool.get(tool);
    const msg = tr.data.messages[mi];
    html += chatTraceHitDetails(turn, 'trhit:' + (tool.toolUseId || tool.key),
      '<span class="tr-t">轨迹执行结果</span><span class="tr-src">来自 messages #' + (mi + 1) + '</span><span class="tr-how">按 tool_call_id = ' + esc(String(msg.tool_call_id)) + ' 匹配</span>' + (msg.is_error === true ? '<span class="st bad">is_error: true</span>' : (msg.is_error === false ? '<span class="st ok">is_error: false</span>' : '')),
      '<div class="tr-out"><div class="k">执行结果 · messages[].content</div>' + tcValueBlock(msg.content) + '</div>');
  }
  return html;
}
function chatLastUserMessageIndex(messages){
  if (!Array.isArray(messages)) return -1;
  let last = -1;
  for (let i = 0; i < messages.length; i++){
    const m = messages[i];
    if (m && typeof m === 'object' && !Array.isArray(m) && m.role === 'user') last = i;
  }
  return last;
}
// 对话区只展开本轮未对应的 tool 消息：下标在最后一条 role=user 之后。
// 之前的是 historyMode=full 重放的历史轮工具结果。没有 user 时无法划分，全部保留。
function chatCurrentUnmatchedMsgs(turn, match){
  const all = (match && match.unmatchedMsgs) ? match.unmatchedMsgs.slice() : [];
  const msgs = turn && turn.trace && turn.trace.data && Array.isArray(turn.trace.data.messages) ? turn.trace.data.messages : [];
  const lastUser = chatLastUserMessageIndex(msgs);
  if (lastUser < 0) return all;
  return all.filter(i => i > lastUser);
}
function chatUnmatchedTraceToolsHtml(turn, match){
  let html = '';
  if (match.unmatched && match.unmatched.length){
    const items = match.items;
    html += '<div class="trace-only-hd">轨迹 toolCalls 中未对应到流式工具调用的记录（' + match.unmatched.length + ' 条，按轨迹顺序）</div>' +
      match.unmatched.map(i => {
        const tc = items[i];
        const key = 'traceonly:' + i;
        const open = chatFoldOpen(turn, key, false);
        const name = tc && typeof tc === 'object' && !Array.isArray(tc) ? (tc.tool ?? (tc.__toolCallsKey !== undefined ? tc.__toolCallsKey : '（无 tool 字段）')) : '（非对象）';
        return '<details class="tool-card trace-only" data-fold="' + esc(key) + '" ' + (open ? 'open' : '') + '><summary><span class="ico">🔧</span><span>工具调用</span><span class="nm">' + esc(String(name)) + '</span>' +
          (tc && typeof tc === 'object' && tc.turn !== undefined ? '<span class="kv2">turn ' + esc(String(tc.turn)) + '</span>' : '') +
          '<span class="st na">仅轨迹</span></summary>' +
          '<div class="tool-trace hit"><div class="tr-hd"><span class="tr-t">轨迹执行结果</span><span class="tr-src">来自轨迹 toolCalls #' + (i + 1) + '</span>' + tcSuccessBadge(tc) + '</div>' + chatTraceResultFieldsHtml(tc, turn, 'trfields:only:' + i) + '</div></details>';
      }).join('');
  }
  const visibleMsgs = chatCurrentUnmatchedMsgs(turn, match);
  if (visibleMsgs.length){
    const msgs = (turn.trace && turn.trace.data && turn.trace.data.messages) || [];
    html += '<div class="trace-only-hd">轨迹 messages 中未对应到流式工具调用的 tool 消息（' + visibleMsgs.length + ' 条）</div>' +
      visibleMsgs.map(i => {
        const msg = msgs[i];
        const key = 'traceonly-msg:' + i;
        const open = chatFoldOpen(turn, key, false);
        const name = (msg && msg.name) || (msg && msg.tool_call_id) || 'tool';
        return '<details class="tool-card trace-only" data-fold="' + esc(key) + '" ' + (open ? 'open' : '') + '><summary><span class="ico">🔧</span><span>工具调用</span><span class="nm">' + esc(String(name)) + '</span>' +
          (msg && msg.tool_call_id ? '<span class="kv2">tool_call_id ' + esc(String(msg.tool_call_id)) + '</span>' : '') +
          '<span class="st na">仅轨迹</span></summary>' +
          '<div class="tool-trace hit"><div class="tr-hd"><span class="tr-t">轨迹执行结果</span><span class="tr-src">来自 messages #' + (i + 1) + '</span></div>' +
          '<div class="tr-out"><div class="k">执行结果 · content</div>' + tcValueBlock(msg ? msg.content : null) + '</div></div></details>';
      }).join('');
  }
  return html;
}
function chatTraceHtml(turn){
  const streaming = turn.phase === 'connecting' || turn.phase === 'streaming';
  if (streaming) return '';
  const tr = turn.trace;
  const tid = turn.traceId;
  const busy = tr && (tr.state === 'loading' || tr.state === 'retrying');
  let status = '', cls = '';
  if (!tid) status = '本轮没有获得 traceId（未收到 accepted 帧 / 兼容契约帧 id），无法查询轨迹。';
  else if (!tr || tr.state === 'idle') status = '尚未查询轨迹，可点「查询轨迹」。';
  else if (tr.state === 'loading') status = `<span class="spin"></span>轨迹查询中…${tr.tries > 1 ? `（第 ${tr.tries} / ${TRACE_MAX_TRIES} 次）` : ''}`;
  else if (tr.state === 'retrying') status = `<span class="spin"></span>轨迹查询返回 404，可能尚未落库，${TRACE_RETRY_DELAY / 1000} 秒后重试（已查 ${tr.tries} / ${TRACE_MAX_TRIES} 次）…`;
  else if (tr.state === 'notfound'){ status = `轨迹未命中（HTTP 404）：文档说明测试环境可能尚未落库。已查询 ${tr.tries} 次，可稍后点「重新查询轨迹」。`; cls = 'warn'; }
  else if (tr.state === 'nods'){ status = `轨迹查询不可用（HTTP 503）：未配置数据源。${tr.json && tr.json.message ? esc(tr.json.message) : ''}`; cls = 'warn'; }
  else if (tr.state === 'error'){ status = `轨迹查询失败：${esc(tr.message || '')}`; cls = 'err'; }
  else if (tr.state === 'ok'){
    const j = tr.data;
    const m = chatMatchTraceTools(turn);
    const tcl = chatToolCallsList(j);
    const n = tcl ? tcl.length : null;
    const nMsg = (m.msgByTool ? m.msgByTool.size : 0);
    status = '轨迹已获取 · HTTP ' + tr.status +
      (n !== null ? ' · toolCalls ' + n + ' 条' + (n ? '（已对应到工具卡片 ' + m.matchedCount + ' 条' + (m.unmatched.length ? '，未对应 ' + m.unmatched.length + ' 条' : '') + '）' : '') : (Array.isArray(j.messages) ? '' : ' · 响应中没有 toolCalls')) +
      (nMsg ? ' · messages 工具结果已挂到卡片 ' + nMsg + ' 条' : '') +
      (chatCurrentUnmatchedMsgs(turn, m).length ? ' · messages 未对应 ' + chatCurrentUnmatchedMsgs(turn, m).length + ' 条' : '') +
      (j.tool_call_count !== undefined ? ' · tool_call_count ' + esc(String(j.tool_call_count)) : '') +
      (tr.tries > 1 ? ' · 第 ' + tr.tries + ' 次查询成功' : '');
    if (j.traceId && tid && String(j.traceId) !== String(tid))
      status += `<div class="trace-mismatch">返回的 traceId（${esc(j.traceId)}）与本轮 traceId 不一致。</div>`;
    if (j.toolCalls !== undefined && j.toolCalls !== null && !tcl)
      status += `<pre class="block">${esc(JSON.stringify(j.toolCalls, null, 2))}</pre>`;
  }
  let html = `<div class="trace-bar"><span class="tt">轨迹</span>` +
    (tid ? `<span class="tid" data-copy="${esc(tid)}" title="点击复制">${esc(tid)}</span>` : '') +
    `<span class="trace-status ${cls}">${status}</span><span class="sp"></span>` +
    (tid ? `<button type="button" data-trace="${esc(turn.id)}" ${busy ? 'disabled' : ''}>${tr && tr.state !== 'idle' ? '↻ 重新查询轨迹' : '查询轨迹'}</button>` : '') +
    `</div>`;
  if (tr && tr.state === 'ok') html += chatTraceFullHtml(turn);
  return `<div class="trace-compact">${html}</div>`;
}

/* =====================================================================
 * 样本沉淀：本机 /__api__/samples → SQLite page_document
 * ===================================================================== */
const samplesState = {
  items: [],
  stats: null,
  selectedId: null,
  loading: false,
  filterTimer: null,
};

function samplesToast(msg){
  const el = $('#sampToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(samplesToast._t);
  samplesToast._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function samplesStatusFromPhase(phase){
  if (phase === 'done') return 'success';
  if (phase === 'stopped') return 'stopped';
  return 'failure';
}

function samplesThinkingText(turn){
  return (turn.blocks || []).filter(b => b.type === 'thinking').map(b => b.text || '').join('');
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

function samplesBuildPayload(turn){
  const c = chat.cfg;
  const answer = turn.finalAnswer !== null && turn.finalAnswer !== undefined
    ? String(turn.finalAnswer)
    : (turn.errorMsg ? String(turn.errorMsg) : '');
  return {
    id: turn.sampleId || undefined,
    turnId: turn.id,
    sessionId: c.sessionId || '',
    userId: c.userId || '',
    agentCode: turn.contract === 'compat'
      ? ((turn.reqBody && turn.reqBody.agentId) || c.agentCode || '')
      : ((turn.reqBody && turn.reqBody.agentCode) || c.agentCode || ''),
    contract: turn.contract === 'compat' ? 'compat' : 'official',
    env: state.env || '',
    base: turn.base || baseClean(),
    query: turn.query || '',
    answer,
    traceId: turn.traceId || '',
    status: samplesStatusFromPhase(turn.phase),
    elapsedMs: Math.round(turn.elapsed || 0),
    tools: samplesToolsFromTurn(turn),
    thinking: samplesThinkingText(turn),
    notes: Array.isArray(turn.notes) ? turn.notes.slice() : [],
    httpStatus: turn.httpStatus,
    traceSummary: (turn.trace && turn.trace.state === 'ok') ? samplesTraceSummaryFromData(turn.trace.data) : null,
  };
}

async function samplesSaveFromTurn(turn){
  try {
    const payload = samplesBuildPayload(turn);
    const resp = await fetch('/__api__/samples', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
      cache: 'no-store',
    });
    const js = await resp.json().catch(() => null);
    if (!resp.ok){
      console.warn('样本保存失败', resp.status, js);
      samplesToast('样本保存失败：' + ((js && js.error) || ('HTTP ' + resp.status)));
      return;
    }
    if (js && js.sample && js.sample.id){
      turn.sampleId = js.sample.id;
      if (document.body.dataset.view === 'samples') samplesLoad(true);
    }
  } catch (e) {
    console.warn('样本保存异常', e);
    samplesToast('样本保存异常：' + e.message);
  }
}

async function samplesPatchTrace(turn){
  if (!turn || !turn.sampleId) return;
  if (!turn.trace || turn.trace.state !== 'ok' || !turn.trace.data) return;
  try {
    const body = {
      traceId: turn.traceId || '',
      traceSummary: samplesTraceSummaryFromData(turn.trace.data),
    };
    const resp = await fetch('/__api__/samples/' + encodeURIComponent(turn.sampleId), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (!resp.ok){
      const js = await resp.json().catch(() => null);
      console.warn('样本轨迹补写失败', resp.status, js);
      return;
    }
    if (document.body.dataset.view === 'samples') samplesLoad(true);
    if (typeof evalMaybeRefresh === 'function') evalMaybeRefresh();
  } catch (e) {
    console.warn('样本轨迹补写异常', e);
  }
}

function samplesFilterQuery(){
  const p = new URLSearchParams();
  const sid = ($('#sampFilterSession') && $('#sampFilterSession').value || '').trim();
  const agent = ($('#sampFilterAgent') && $('#sampFilterAgent').value || '').trim();
  const st = ($('#sampFilterStatus') && $('#sampFilterStatus').value || '').trim();
  const kw = ($('#sampFilterKeyword') && $('#sampFilterKeyword').value || '').trim();
  if (sid) p.set('sessionId', sid);
  if (agent) p.set('agentCode', agent);
  if (st) p.set('status', st);
  if (kw) p.set('keyword', kw);
  const s = p.toString();
  return s ? ('?' + s) : '';
}

function samplesRenderStats(stats){
  const el = $('#sampStats');
  if (!el) return;
  const s = stats || {};
  const tokenNote = (s.tokenSampleCount || 0)
    ? ('（计入 ' + s.tokenSampleCount + ' 条有轨迹的样本）')
    : '（尚无带轨迹 token 的样本）';
  el.innerHTML =
    '<div class="samp-stat"><div class="n">' + (s.sampleCount ?? 0) + '</div><div class="l">样本数</div></div>' +
    '<div class="samp-stat ok"><div class="n">' + (s.successCount ?? 0) + '</div><div class="l">成功</div></div>' +
    '<div class="samp-stat bad"><div class="n">' + (s.failureCount ?? 0) + '</div><div class="l">失败</div></div>' +
    '<div class="samp-stat warn"><div class="n">' + (s.stoppedCount ?? 0) + '</div><div class="l">停止</div></div>' +
    '<div class="samp-stat ok"><div class="n">' + (s.toolSuccessCount ?? 0) + '</div><div class="l">工具成功</div></div>' +
    '<div class="samp-stat bad"><div class="n">' + (s.toolFailureCount ?? 0) + '</div><div class="l">工具失败</div></div>' +
    '<div class="samp-stat" style="grid-column:1/-1"><div class="n">' + ((s.promptTokensSum ?? 0) + (s.completionTokensSum ?? 0)) + '</div>' +
    '<div class="l">token 合计 · prompt ' + (s.promptTokensSum ?? 0) + ' + completion ' + (s.completionTokensSum ?? 0) + ' ' + tokenNote + '</div></div>';
}

function samplesStatusLabel(st){
  if (st === 'success') return '成功';
  if (st === 'stopped') return '停止';
  if (st === 'failure') return '失败';
  return st || '未知';
}

function samplesRenderList(){
  const ul = $('#sampList');
  const label = $('#sampCountLabel');
  if (label) label.textContent = samplesState.items.length ? ('（' + samplesState.items.length + '）') : '';
  if (!ul) return;
  if (!samplesState.items.length){
    ul.innerHTML = '<li class="samp-empty" style="border:none;cursor:default;background:transparent">暂无样本。去「对话 / Chatbot」发几轮后回到这里查看。</li>';
    return;
  }
  ul.innerHTML = samplesState.items.map(s => {
    const active = s.id === samplesState.selectedId ? ' active' : '';
    const q = esc((s.query || '').slice(0, 120));
    return '<li class="' + active + '" data-sid="' + esc(s.id) + '">' +
      '<div class="top"><span class="samp-badge ' + esc(s.status || '') + '">' + esc(samplesStatusLabel(s.status)) + '</span>' +
      '<span class="meta">' + esc(s.savedAt || '') + '</span>' +
      '<span class="meta">' + esc(s.contract === 'compat' ? '兼容' : '正式') + '</span>' +
      (s.elapsedMs != null ? ('<span class="meta">' + esc(String(s.elapsedMs)) + ' ms</span>') : '') +
      '<button type="button" class="btn small" data-add-case="' + esc(s.id) + '" title="加入 Case 池">+ Case</button>' +
      '</div><div class="q">' + (q || '<span class="muted">（无问题）</span>') + '</div>' +
      '<div class="meta">' + esc(s.agentCode || '') + ' · ' + esc(s.sessionId || '') +
      (s.traceId ? (' · ' + esc(s.traceId)) : '') + '</div></li>';
  }).join('');
}

function samplesTruncate(text, n){
  const t = String(text ?? '');
  if (t.length <= n) return t;
  return t.slice(0, n) + '…（共 ' + t.length + ' 字，已保留全文）';
}

function samplesRenderDetail(){
  const box = $('#sampDetail');
  if (!box) return;
  const s = samplesState.items.find(x => x.id === samplesState.selectedId);
  if (!s){
    box.innerHTML = '<div class="samp-empty">在左侧选择一条样本查看问题、回答、工具调用、思考与轨迹摘要。</div>';
    return;
  }
  const tools = Array.isArray(s.tools) ? s.tools : [];
  const toolsHtml = tools.length
    ? ('<div class="samp-tools">' + tools.map((t, i) => {
        let st = '<span class="samp-badge">—</span>';
        if (t.success === true) st = '<span class="samp-badge success">成功</span>';
        else if (t.success === false) st = '<span class="samp-badge failure">失败</span>';
        return '<div class="t"><span class="meta">#' + (i+1) + '</span><span class="nm">' + esc(t.tool || '') + '</span>' +
          (t.toolUseId ? ('<span class="meta">' + esc(t.toolUseId) + '</span>') : '') + st +
          (t.durationMs != null ? ('<span class="meta">' + esc(String(t.durationMs)) + ' ms</span>') : '') +
          (t.interrupted ? '<span class="samp-badge stopped">中断</span>' : '') +
          '</div>';
      }).join('') + '</div>')
    : '<div class="muted small">本轮无工具调用</div>';

  const ts = s.traceSummary;
  let traceHtml = '<div class="muted small">尚未写入轨迹摘要（可稍后由轨迹查询补写）</div>';
  if (ts && typeof ts === 'object'){
    const rows = [
      ['prompt_tokens', ts.prompt_tokens],
      ['completion_tokens', ts.completion_tokens],
      ['duration_ms', ts.duration_ms],
      ['steps', ts.steps],
      ['tool_call_count', ts.tool_call_count],
      ['end_reason', ts.end_reason],
    ];
    traceHtml = '<div class="kv">' + rows.map(([k,v]) =>
      '<div class="k">' + esc(k) + '</div><div class="v">' +
      (v === null || v === undefined ? '<span class="muted">null</span>' : esc(String(v))) +
      '</div>'
    ).join('') + '</div>';
    if (ts.toolCalls !== undefined){
      traceHtml += '<details style="margin-top:8px"><summary>轨迹 toolCalls</summary><pre class="block">' +
        esc(JSON.stringify(ts.toolCalls, null, 2)) + '</pre></details>';
    }
  }

  const thinkFull = s.thinking || '';
  const thinkShow = samplesTruncate(thinkFull, 800);

  box.innerHTML =
    '<div class="hd"><h3>' + esc((s.query || '').slice(0, 80) || '（无问题）') + '</h3>' +
    '<span class="samp-badge ' + esc(s.status || '') + '">' + esc(samplesStatusLabel(s.status)) + '</span>' +
    '<button type="button" class="btn small" id="sampAddCaseBtn">加入 Case 池</button>' +
    '<button type="button" class="btn small" id="sampAddEvalBtn">加入评测集</button>' +
    '<button type="button" class="btn small danger" id="sampDeleteBtn">删除</button></div>' +
    '<div class="kv">' +
    '<div class="k">savedAt</div><div class="v">' + esc(s.savedAt || '') + '</div>' +
    '<div class="k">sessionId</div><div class="v">' + esc(s.sessionId || '') + '</div>' +
    '<div class="k">userId</div><div class="v">' + esc(s.userId || '') + '</div>' +
    '<div class="k">agentCode</div><div class="v">' + esc(s.agentCode || '') + '</div>' +
    '<div class="k">契约</div><div class="v">' + esc(s.contract === 'compat' ? '兼容契约' : '正式契约') + '</div>' +
    '<div class="k">环境 / BASE</div><div class="v">' + esc(s.env || '') + ' · ' + esc(s.base || '') + '</div>' +
    '<div class="k">traceId</div><div class="v mono">' + esc(s.traceId || '—') + '</div>' +
    '<div class="k">本轮耗时</div><div class="v">' + (s.elapsedMs != null ? esc(String(s.elapsedMs)) + ' ms' : '—') + '</div>' +
    '<div class="k">id</div><div class="v mono">' + esc(s.id || '') + '</div>' +
    '</div>' +
    '<div class="sec"><div class="lbl">用户问题</div><div class="block">' + esc(s.query || '') + '</div></div>' +
    '<div class="sec"><div class="lbl">最终回答</div><div class="block">' + esc(s.answer || '') + '</div></div>' +
    '<div class="sec"><div class="lbl">思考过程' + (thinkFull.length > 800 ? '（预览）' : '') + '</div>' +
    (thinkFull
      ? ('<div class="block think">' + esc(thinkShow) + '</div>' +
        (thinkFull.length > 800
          ? ('<details style="margin-top:6px"><summary>展开全文（' + thinkFull.length + ' 字）</summary><div class="block think">' + esc(thinkFull) + '</div></details>')
          : ''))
      : '<div class="muted small">无思考文本</div>') +
    '</div>' +
    '<div class="sec"><div class="lbl">工具调用</div>' + toolsHtml + '</div>' +
    '<div class="sec"><div class="lbl">轨迹摘要</div>' + traceHtml + '</div>' +
    (s.notes && s.notes.length
      ? ('<div class="sec"><div class="lbl">备注</div><div class="block">' + esc(s.notes.join('\n')) + '</div></div>')
      : '');
  const del = $('#sampDeleteBtn');
  if (del) del.onclick = () => samplesDelete(s.id);
  const addCase = $('#sampAddCaseBtn');
  if (addCase) addCase.onclick = async () => {
    try {
      const c = await casesAddFromSample(s);
      if (c && c.id && confirm('已加入 Case 池。是否打开 Case 池查看？')) {
        casesState.selectedId = c.id;
        switchView('cases');
      }
    } catch (e) { samplesToast('加入失败：' + e.message); }
  };
  const addEval = $('#sampAddEvalBtn');
  if (addEval) addEval.onclick = async () => {
    try {
      if (!evalsSelectedSuite()) { switchView('evals'); await evalsLoad(); }
      await evalsAddFromSample(s);
      if (confirm('已加入评测集。是否打开离线评测？')) switchView('evals');
    } catch (e) { samplesToast('加入评测集失败：' + e.message); }
  };
}

async function samplesLoad(keepSelection){
  if (samplesState.loading) return;
  samplesState.loading = true;
  const hint = $('#sampListHint');
  if (hint) hint.textContent = '加载中…';
  try {
    const resp = await fetch('/__api__/samples' + samplesFilterQuery(), {cache: 'no-store'});
    const js = await resp.json();
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    samplesState.items = Array.isArray(js.samples) ? js.samples : [];
    samplesState.stats = js.stats || null;
    if (!keepSelection || !samplesState.items.some(x => x.id === samplesState.selectedId)){
      samplesState.selectedId = samplesState.items[0] ? samplesState.items[0].id : null;
    }
    samplesRenderStats(samplesState.stats);
    samplesRenderList();
    samplesRenderDetail();
    if (hint) hint.textContent = '数据：data/history/history.sqlite';
  } catch (e) {
    if (hint) hint.textContent = '加载失败：' + e.message;
    samplesToast('加载样本失败：' + e.message);
  } finally {
    samplesState.loading = false;
  }
}

async function samplesDelete(id){
  if (!id) return;
  if (!confirm('确认删除这条样本？删除后无法从页面恢复（数据库里的这条记录会被移除）。')) return;
  try {
    const resp = await fetch('/__api__/samples/' + encodeURIComponent(id), {method: 'DELETE', cache: 'no-store'});
    const js = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    if (samplesState.selectedId === id) samplesState.selectedId = null;
    samplesToast('已删除样本');
    await samplesLoad();
  } catch (e) {
    samplesToast('删除失败：' + e.message);
  }
}

function samplesExport(){
  const a = document.createElement('a');
  a.href = '/__api__/samples/export' + samplesFilterQuery();
  a.download = 'reactcore-samples.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function initSamples(){
  const bindFilter = (el) => {
    if (!el) return;
    el.addEventListener('input', () => {
      clearTimeout(samplesState.filterTimer);
      samplesState.filterTimer = setTimeout(() => samplesLoad(), 250);
    });
    el.addEventListener('change', () => samplesLoad());
  };
  bindFilter($('#sampFilterSession'));
  bindFilter($('#sampFilterAgent'));
  bindFilter($('#sampFilterStatus'));
  bindFilter($('#sampFilterKeyword'));
  if ($('#sampRefresh')) $('#sampRefresh').onclick = () => samplesLoad();
  if ($('#sampExport')) $('#sampExport').onclick = () => samplesExport();
  if ($('#sampList')) $('#sampList').addEventListener('click', (e) => {
    const addBtn = e.target.closest('[data-add-case]');
    if (addBtn) {
      e.preventDefault(); e.stopPropagation();
      const sid = addBtn.getAttribute('data-add-case');
      const sample = samplesState.items.find(x => x.id === sid);
      if (!sample) return;
      casesAddFromSample(sample).then(c => {
        if (c && c.id && confirm('已加入 Case 池。是否打开 Case 池查看？')) {
          casesState.selectedId = c.id;
          switchView('cases');
        }
      }).catch(err => samplesToast('加入失败：' + err.message));
      return;
    }
    const li = e.target.closest('li[data-sid]');
    if (!li) return;
    samplesState.selectedId = li.getAttribute('data-sid');
    samplesRenderList();
    samplesRenderDetail();
  });
}



/* =====================================================================
 * Case 池：本机 /__api__/cases → SQLite page_document
 * ===================================================================== */
const CASE_CAT_LABELS = {
  '': '未分类',
  intent: '意图识别',
  tool_failure: 'Skill/Tool 调用失败',
  context: '上下文管理异常',
  harness: '其他 Harness 异常',
};
const CASE_STATUS_LABELS = { pending: '待归因', attributed: '已归因', ignored: '已忽略' };
const casesState = {
  items: [],
  stats: null,
  selectedId: null,
  loading: false,
  filterTimer: null,
};

function casesToast(msg){ samplesToast(msg); }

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

function casesSnapshotFromTurn(turn){
  const c = chat.cfg;
  const answer = turn.finalAnswer !== null && turn.finalAnswer !== undefined
    ? String(turn.finalAnswer)
    : (turn.errorMsg ? String(turn.errorMsg) : '');
  const tools = (typeof samplesToolsFromTurn === 'function') ? samplesToolsFromTurn(turn) : [];
  const thinking = (typeof samplesThinkingText === 'function') ? samplesThinkingText(turn) : '';
  const status = (typeof samplesStatusFromPhase === 'function') ? samplesStatusFromPhase(turn.phase) : turn.phase;
  return {
    query: turn.query || '',
    answer,
    traceId: turn.traceId || '',
    sessionId: c.sessionId || '',
    userId: c.userId || '',
    agentCode: turn.contract === 'compat'
      ? ((turn.reqBody && turn.reqBody.agentId) || c.agentCode || '')
      : ((turn.reqBody && turn.reqBody.agentCode) || c.agentCode || ''),
    contract: turn.contract === 'compat' ? 'compat' : 'official',
    env: state.env || '',
    base: turn.base || (typeof baseClean === 'function' ? baseClean() : ''),
    sampleStatus: status,
    tools,
    thinking,
    elapsedMs: Math.round(turn.elapsed || 0),
  };
}

async function casesEnsureSampleForTurn(turn){
  if (turn.sampleId) return turn.sampleId;
  if (typeof samplesSaveFromTurn === 'function') {
    await samplesSaveFromTurn(turn);
  }
  return turn.sampleId || '';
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

async function casesAddFromSample(sample, opts){
  opts = opts || {};
  if (!sample || !sample.id) throw new Error('样本无效');
  const payload = {
    source: 'sample',
    sampleId: sample.id,
    turnId: sample.turnId || '',
    category: '',
    status: 'pending',
    reason: '',
    note: opts.note || '',
    feedback: opts.feedback || null,
    snapshot: casesSnapshotFromSample(sample),
  };
  const js = await casesCreate(payload);
  const c = js && js.case;
  casesToast(js && js.deduped ? '该样本已在 Case 池' : '已加入 Case 池');
  if (document.body.dataset.view === 'cases') casesLoad(true);
  if (typeof evalMaybeRefresh === 'function') evalMaybeRefresh();
  return c;
}

async function casesAddFromTurn(turn, opts){
  opts = opts || {};
  const sampleId = await casesEnsureSampleForTurn(turn);
  const payload = {
    source: opts.source || 'feedback',
    sampleId: sampleId || '',
    turnId: turn.id,
    category: '',
    status: 'pending',
    reason: '',
    note: opts.note || '',
    feedback: opts.feedback || null,
    snapshot: casesSnapshotFromTurn(turn),
  };
  // 若明确从样本入口且无反馈，用 sample 来源
  if (opts.source === 'sample') payload.source = 'sample';
  const js = await casesCreate(payload);
  const c = js && js.case;
  if (c && c.id) {
    turn.caseId = c.id;
    if (opts.feedback) turn.feedback = Object.assign({}, opts.feedback, {caseId: c.id});
  }
  return {js, case: c};
}

function casesFeedbackHtml(turn){
  if (turn.phase === 'connecting' || turn.phase === 'streaming') return '';
  const fb = turn.feedback || {};
  const has = fb.helpful === true || fb.helpful === false;
  const caseId = turn.caseId || (fb && fb.caseId) || '';
  let html = '<div class="fb-bar" data-fb-turn="' + esc(turn.id) + '">';
  html += '<span class="fb-label">反馈</span>';
  html += '<button type="button" class="fb' + (fb.helpful === true ? ' on-yes' : '') + '" data-fb="yes" data-turn="' + esc(turn.id) + '">有帮助</button>';
  html += '<button type="button" class="fb' + (fb.helpful === false ? ' on-no' : '') + '" data-fb="no" data-turn="' + esc(turn.id) + '">没帮助</button>';
  // 失败 / 停止：额外提供快速加入
  if (turn.phase === 'error' || turn.phase === 'stopped') {
    html += '<button type="button" class="fb case" data-fb="case" data-turn="' + esc(turn.id) + '">' + (caseId ? '已入 Case 池' : '加入 Case 池') + '</button>';
  } else {
    html += '<button type="button" class="fb case" data-fb="case" data-turn="' + esc(turn.id) + '">' + (caseId ? '查看/更新 Case' : '加入 Case 池') + '</button>';
  }
  if (has) {
    html += '<span class="fb-done">' + (fb.helpful ? '已标记有帮助' : '已标记没帮助') + (caseId ? ' · Case 已生成' : '') + '</span>';
  } else if (caseId) {
    html += '<span class="fb-done">已在 Case 池</span>';
  }
  if (fb.helpful === false && fb.editing) {
    html += '<input class="fb-note" data-fb-note="' + esc(turn.id) + '" placeholder="可选：简述问题（回车提交）" value="' + esc(fb.text || '') + '">';
  } else if (fb.text) {
    html += '<div class="fb-done">反馈：' + esc(fb.text) + '</div>';
  }
  html += '</div>';
  return html;
}

async function casesHandleFeedback(turnId, kind){
  const msg = (chat.msgs || []).find(m => m.role === 'assistant' && m.turn && m.turn.id === turnId);
  if (!msg) return;
  const turn = msg.turn;
  try {
    if (kind === 'yes') {
      turn.feedback = Object.assign({}, turn.feedback || {}, {helpful: true, editing: false});
      const {case: c} = await casesAddFromTurn(turn, {
        source: 'feedback',
        feedback: {helpful: true, text: (turn.feedback && turn.feedback.text) || ''},
        note: '用户反馈：有帮助',
      });
      if (c) turn.caseId = c.id;
      casesToast('已记录「有帮助」并生成 Case');
      chatScheduleRender();
      return;
    }
    if (kind === 'no') {
      turn.feedback = Object.assign({}, turn.feedback || {}, {helpful: false, editing: true});
      chatScheduleRender();
      // 先创建 Case，备注可稍后补
      const {case: c} = await casesAddFromTurn(turn, {
        source: 'feedback',
        feedback: {helpful: false, text: (turn.feedback && turn.feedback.text) || ''},
        note: '用户反馈：没帮助',
      });
      if (c) turn.caseId = c.id;
      casesToast('已记录「没帮助」并加入 Case 池');
      chatScheduleRender();
      return;
    }
    if (kind === 'case') {
      if (turn.caseId) {
        casesToast('本轮已在 Case 池');
        if (confirm('是否打开 Case 池查看？')) { casesState.selectedId = turn.caseId; switchView('cases'); }
        return;
      }
      const {case: c, js} = await casesAddFromTurn(turn, {
        source: (turn.phase === 'error' || turn.phase === 'stopped' || (turn.feedback && turn.feedback.helpful === false)) ? 'feedback' : 'sample',
        feedback: turn.feedback ? {helpful: turn.feedback.helpful, text: turn.feedback.text || ''} : null,
        note: turn.phase === 'error' ? '失败轮次加入' : (turn.phase === 'stopped' ? '停止轮次加入' : ''),
      });
      // 若按 sample 去重逻辑：feedback source with turnId is better for chat
      // Force feedback source for chat-originated add
      if (c) turn.caseId = c.id;
      casesToast(js && js.deduped ? '已关联已有 Case' : '已加入 Case 池');
      chatScheduleRender();
      if (c && c.id) {
        // 可选：跳到 Case 池
      }
      return;
    }
  } catch (e) {
    casesToast('操作失败：' + e.message);
  }
}

async function casesSubmitFeedbackNote(turnId, text){
  const msg = (chat.msgs || []).find(m => m.role === 'assistant' && m.turn && m.turn.id === turnId);
  if (!msg) return;
  const turn = msg.turn;
  turn.feedback = Object.assign({}, turn.feedback || {}, {helpful: false, text: text, editing: false});
  try {
    const {case: c} = await casesAddFromTurn(turn, {
      source: 'feedback',
      feedback: {helpful: false, text: text},
      note: text ? ('用户反馈：' + text) : '用户反馈：没帮助',
    });
    if (c && c.id) {
      turn.caseId = c.id;
      // 若已有 case，补写 note/feedback
      await fetch('/__api__/cases/' + encodeURIComponent(c.id), {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({feedback: {helpful: false, text: text}, note: text || c.note || ''}),
        cache: 'no-store',
      });
    }
    casesToast('反馈已保存');
    chatScheduleRender();
  } catch (e) {
    casesToast('保存反馈失败：' + e.message);
  }
}

function casesFilterQuery(){
  const p = new URLSearchParams();
  const cat = ($('#caseFilterCategory') && $('#caseFilterCategory').value || '').trim();
  const st = ($('#caseFilterStatus') && $('#caseFilterStatus').value || '').trim();
  const src = ($('#caseFilterSource') && $('#caseFilterSource').value || '').trim();
  const kw = ($('#caseFilterKeyword') && $('#caseFilterKeyword').value || '').trim();
  if (cat) p.set('category', cat);
  if (st) p.set('status', st);
  if (src) p.set('source', src);
  if (kw) p.set('keyword', kw);
  const s = p.toString();
  return s ? ('?' + s) : '';
}

function casesRenderStats(stats){
  const el = $('#caseStats');
  if (!el) return;
  const s = stats || {};
  const bc = s.byCategory || {};
  el.innerHTML =
    '<div class="case-stat"><div class="n">' + (s.caseCount ?? 0) + '</div><div class="l">Case 数</div></div>' +
    '<div class="case-stat warn"><div class="n">' + (s.pendingCount ?? 0) + '</div><div class="l">待归因</div></div>' +
    '<div class="case-stat ok"><div class="n">' + (s.attributedCount ?? 0) + '</div><div class="l">已归因</div></div>' +
    '<div class="case-stat"><div class="n">' + (bc.intent ?? 0) + '</div><div class="l">意图识别</div></div>' +
    '<div class="case-stat"><div class="n">' + (bc.tool_failure ?? 0) + '</div><div class="l">Skill/Tool 失败</div></div>' +
    '<div class="case-stat"><div class="n">' + (bc.context ?? 0) + '</div><div class="l">上下文异常</div></div>' +
    '<div class="case-stat" style="grid-column:span 1"><div class="n">' + (bc.harness ?? 0) + '</div><div class="l">其他 Harness</div></div>' +
    '<div class="case-stat"><div class="n">' + (bc.uncategorized ?? 0) + '</div><div class="l">未分类</div></div>' +
    '<div class="case-stat"><div class="n">' + ((s.bySource && s.bySource.feedback) || 0) + '</div><div class="l">来自反馈</div></div>';
}

function casesRenderList(){
  const ul = $('#caseList');
  const label = $('#caseCountLabel');
  if (label) label.textContent = casesState.items.length ? ('（' + casesState.items.length + '）') : '';
  if (!ul) return;
  if (!casesState.items.length){
    ul.innerHTML = '<li class="samp-empty" style="border:none;cursor:default;background:transparent">暂无 Case。可从「样本沉淀」加入，或在 Chatbot 提交反馈。</li>';
    return;
  }
  ul.innerHTML = casesState.items.map(c => {
    const active = c.id === casesState.selectedId ? ' active' : '';
    const snap = c.snapshot || {};
    const q = esc((snap.query || '').slice(0, 120));
    const cat = c.category || '';
    return '<li class="' + active + '" data-cid="' + esc(c.id) + '">' +
      '<div class="top">' +
      '<span class="case-badge ' + esc(c.status || 'pending') + '">' + esc(CASE_STATUS_LABELS[c.status] || c.status || '') + '</span>' +
      '<span class="case-badge ' + esc(c.source || '') + '">' + esc(c.source === 'feedback' ? '反馈' : '样本') + '</span>' +
      '<span class="case-badge cat">' + esc(CASE_CAT_LABELS[cat] || '未分类') + '</span>' +
      '<span class="meta">' + esc(c.updatedAt || c.createdAt || '') + '</span>' +
      '</div><div class="q">' + (q || '<span class="muted">（无问题）</span>') + '</div>' +
      '<div class="meta">' + esc(snap.sampleStatus || '') +
      (snap.traceId ? (' · ' + esc(snap.traceId)) : '') +
      (snap.sessionId ? (' · ' + esc(snap.sessionId)) : '') +
      '</div></li>';
  }).join('');
}

function casesToolsHtml(tools){
  if (!Array.isArray(tools) || !tools.length) return '<div class="muted small">无工具调用</div>';
  return '<div class="samp-tools">' + tools.map((t, i) => {
    let st = '<span class="samp-badge">—</span>';
    if (t.success === true) st = '<span class="samp-badge success">成功</span>';
    else if (t.success === false) st = '<span class="samp-badge failure">失败</span>';
    return '<div class="t"><span class="meta">#' + (i+1) + '</span><span class="nm">' + esc(t.tool || '') + '</span>' +
      (t.toolUseId ? ('<span class="meta">' + esc(t.toolUseId) + '</span>') : '') + st +
      (t.durationMs != null ? ('<span class="meta">' + esc(String(t.durationMs)) + ' ms</span>') : '') +
      '</div>';
  }).join('') + '</div>';
}

function casesRenderDetail(){
  const box = $('#caseDetail');
  if (!box) return;
  const c = casesState.items.find(x => x.id === casesState.selectedId);
  if (!c){
    box.innerHTML = '<div class="samp-empty">在左侧选择一条 Case 进行归因，或从「样本沉淀」/ Chatbot 反馈加入。</div>';
    return;
  }
  const snap = c.snapshot || {};
  const fb = c.feedback || null;
  box.innerHTML =
    '<div class="hd"><h3>' + esc((snap.query || '').slice(0, 80) || '（无问题）') + '</h3>' +
    '<span class="case-badge ' + esc(c.status || '') + '">' + esc(CASE_STATUS_LABELS[c.status] || '') + '</span>' +
    '<span class="case-badge ' + esc(c.source || '') + '">' + esc(c.source === 'feedback' ? '反馈' : '样本') + '</span>' +
    '<button type="button" class="btn small" id="caseAddEvalBtn">加入评测集</button>' +
    '<button type="button" class="btn small danger" id="caseDeleteBtn">删除</button></div>' +
    '<div class="kv">' +
    '<div class="k">id</div><div class="v mono">' + esc(c.id || '') + '</div>' +
    '<div class="k">createdAt</div><div class="v">' + esc(c.createdAt || '') + '</div>' +
    '<div class="k">updatedAt</div><div class="v">' + esc(c.updatedAt || '') + '</div>' +
    '<div class="k">sampleId</div><div class="v mono">' + esc(c.sampleId || '—') + '</div>' +
    '<div class="k">turnId</div><div class="v mono">' + esc(c.turnId || '—') + '</div>' +
    '</div>' +
    '<div class="sec"><div class="lbl">人工归因</div><div class="case-form">' +
    '<div class="row"><div><label>分类</label><select id="caseEditCategory">' +
    Object.keys(CASE_CAT_LABELS).map(k => '<option value="' + esc(k) + '"' + ((c.category || '') === k ? ' selected' : '') + '>' + esc(CASE_CAT_LABELS[k]) + '</option>').join('') +
    '</select></div><div><label>状态</label><select id="caseEditStatus">' +
    Object.keys(CASE_STATUS_LABELS).map(k => '<option value="' + esc(k) + '"' + ((c.status || '') === k ? ' selected' : '') + '>' + esc(CASE_STATUS_LABELS[k]) + '</option>').join('') +
    '</select></div></div>' +
    '<div><label>原因</label><textarea id="caseEditReason" placeholder="归因原因">' + esc(c.reason || '') + '</textarea></div>' +
    '<div><label>备注</label><textarea id="caseEditNote" placeholder="备注">' + esc(c.note || '') + '</textarea></div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn primary" id="caseSaveBtn">保存归因</button>' +
    '<button type="button" class="btn small" id="caseAutoSuggestBtn">生成自动归因建议</button>' +
    '<button type="button" class="btn small" id="caseApplySuggestBtn">采用建议到表单</button>' +
    '</div>' +
    (c.suggestedReason ? ('<div class="eval-rules" style="margin-top:10px"><b>自动建议</b>（' + esc(c.suggestedRule || '') + ' · ' + esc(c.suggestedAt || '') + '）<br>分类：' + esc((CASE_CAT_LABELS[c.suggestedCategory] || (c.suggestedCategory ? c.suggestedCategory : '保持待归因/未分类'))) + '<br>' + esc(c.suggestedReason || '') + '</div>') : '') +
    AUTO_ATTR_RULES_HTML +
    '<div class="case-form" style="margin-top:10px"><div class="row"><div><label>回流到评测集</label><select id="caseRefluxSuite"></select></div>' +
    '<div><label>&nbsp;</label><button type="button" class="btn small" id="caseRefluxBtn">回流本条（需已归因）</button></div></div></div>' +
    '</div></div>' +
    (fb ? ('<div class="sec"><div class="lbl">反馈内容</div><div class="block">' +
      esc((fb.helpful === true ? '有帮助' : fb.helpful === false ? '没帮助' : '（未标记）') + (fb.text ? ('\n' + fb.text) : '')) +
      '</div></div>') : '') +
    '<div class="sec"><div class="lbl">来源样本快照</div>' +
    '<div class="kv">' +
    '<div class="k">sessionId</div><div class="v">' + esc(snap.sessionId || '') + '</div>' +
    '<div class="k">traceId</div><div class="v mono">' + esc(snap.traceId || '—') + '</div>' +
    '<div class="k">样本状态</div><div class="v">' + esc(snap.sampleStatus || '') + '</div>' +
    '<div class="k">agentCode</div><div class="v">' + esc(snap.agentCode || '') + '</div>' +
    '<div class="k">耗时</div><div class="v">' + (snap.elapsedMs != null ? esc(String(snap.elapsedMs)) + ' ms' : '—') + '</div>' +
    '</div>' +
    '<details open style="margin-top:8px"><summary>用户问题 / 最终回答</summary>' +
    '<div class="block" style="margin-top:6px">' + esc(snap.query || '') + '</div>' +
    '<div class="block" style="margin-top:6px">' + esc(snap.answer || '') + '</div></details>' +
    '<details style="margin-top:8px"><summary>工具调用</summary><div style="margin-top:6px">' + casesToolsHtml(snap.tools) + '</div></details>' +
    (snap.thinking ? ('<details style="margin-top:8px"><summary>思考过程</summary><div class="block" style="margin-top:6px">' + esc(snap.thinking) + '</div></details>') : '') +
    (c.sampleId ? ('<div style="margin-top:10px"><button type="button" class="btn small" id="caseGotoSample">在样本沉淀中查看</button></div>') : '') +
    '</div>';

  const autoBtn = $('#caseAutoSuggestBtn');
  if (autoBtn) autoBtn.onclick = async () => {
    try { const updated = await casesApplyAutoSuggest(c); casesState.selectedId = updated.id || c.id; await casesLoad(true); casesToast('已写入建议'); }
    catch (e) { casesToast('自动建议失败：' + e.message); }
  };
  const applyBtn = $('#caseApplySuggestBtn');
  if (applyBtn) applyBtn.onclick = () => {
    if (!c.suggestedReason) { casesToast('暂无建议，请先生成'); return; }
    const cat = $('#caseEditCategory'); if (cat) cat.value = c.suggestedCategory || '';
    const reason = $('#caseEditReason'); if (reason && c.suggestedReason) reason.value = c.suggestedReason;
    if (c.suggestedCategory) { const st = $('#caseEditStatus'); if (st && st.value === 'pending') st.value = 'attributed'; }
    casesToast('已填入表单，请确认后点保存归因');
  };
  const refluxSel = $('#caseRefluxSuite');
  if (refluxSel) {
    (async () => {
      try { await evalsLoad(); } catch (e) {}
      const suites = (evalsState.suites || []);
      refluxSel.innerHTML = suites.length ? suites.map(s => '<option value="' + esc(s.id) + '">' + esc(s.name || s.id) + '</option>').join('') : '<option value="">（请先建评测集）</option>';
    })();
  }
  const refluxBtn = $('#caseRefluxBtn');
  if (refluxBtn) refluxBtn.onclick = async () => {
    try {
      const sid = refluxSel && refluxSel.value;
      const r = await casesRefluxToSuite([c.id], sid);
      casesToast('回流完成：新增 ' + r.added + '，跳过 ' + r.skipped);
      if (r.added && confirm('是否打开离线评测？')) switchView('evals');
    } catch (e) { casesToast('回流失败：' + e.message); }
  };
  const save = $('#caseSaveBtn');
  if (save) save.onclick = () => casesSaveAttribution(c.id);
  const del = $('#caseDeleteBtn');
  if (del) del.onclick = () => casesDelete(c.id);
  const addEval = $('#caseAddEvalBtn');
  if (addEval) addEval.onclick = async () => {
    try {
      if (!evalsSelectedSuite()) { switchView('evals'); await evalsLoad(); }
      await evalsAddFromCase(c);
      if (confirm('已加入评测集。是否打开离线评测？')) switchView('evals');
    } catch (e) { casesToast('加入评测集失败：' + e.message); }
  };
  const go = $('#caseGotoSample');
  if (go) go.onclick = () => {
    samplesState.selectedId = c.sampleId;
    switchView('samples');
    samplesLoad(true);
  };
}

async function casesSaveAttribution(id){
  const body = {
    category: ($('#caseEditCategory') && $('#caseEditCategory').value) || '',
    status: ($('#caseEditStatus') && $('#caseEditStatus').value) || 'pending',
    reason: ($('#caseEditReason') && $('#caseEditReason').value) || '',
    note: ($('#caseEditNote') && $('#caseEditNote').value) || '',
  };
  try {
    const resp = await fetch('/__api__/cases/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const js = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    casesToast('归因已保存');
    await casesLoad(true);
  } catch (e) {
    casesToast('保存失败：' + e.message);
  }
}

async function casesDelete(id){
  if (!id) return;
  if (!confirm('确认删除这条 Case？')) return;
  try {
    const resp = await fetch('/__api__/cases/' + encodeURIComponent(id), {method: 'DELETE', cache: 'no-store'});
    const js = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    if (casesState.selectedId === id) casesState.selectedId = null;
    casesToast('已删除 Case');
    await casesLoad();
  } catch (e) {
    casesToast('删除失败：' + e.message);
  }
}

async function casesLoad(keepSelection){
  if (casesState.loading) return;
  casesState.loading = true;
  const hint = $('#caseListHint');
  if (hint) hint.textContent = '加载中…';
  try {
    const resp = await fetch('/__api__/cases' + casesFilterQuery(), {cache: 'no-store'});
    const js = await resp.json();
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    casesState.items = Array.isArray(js.cases) ? js.cases : [];
    casesState.stats = js.stats || null;
    if (!keepSelection || !casesState.items.some(x => x.id === casesState.selectedId)){
      casesState.selectedId = casesState.items[0] ? casesState.items[0].id : null;
    }
    casesRenderStats(casesState.stats);
    casesRenderList();
    casesRenderDetail();
    if (hint) hint.textContent = '数据：data/history/history.sqlite';
  } catch (e) {
    if (hint) hint.textContent = '加载失败：' + e.message;
    casesToast('加载 Case 失败：' + e.message);
  } finally {
    casesState.loading = false;
  }
}

function initCases(){
  const bindFilter = (el) => {
    if (!el) return;
    el.addEventListener('input', () => {
      clearTimeout(casesState.filterTimer);
      casesState.filterTimer = setTimeout(() => casesLoad(), 250);
    });
    el.addEventListener('change', () => casesLoad());
  };
  bindFilter($('#caseFilterCategory'));
  bindFilter($('#caseFilterStatus'));
  bindFilter($('#caseFilterSource'));
  bindFilter($('#caseFilterKeyword'));
  if ($('#caseRefresh')) $('#caseRefresh').onclick = () => casesLoad();
  if ($('#caseBatchAutoBtn')) $('#caseBatchAutoBtn').onclick = () => casesBatchAutoSuggest();
  if ($('#caseBatchRefluxBtn')) $('#caseBatchRefluxBtn').onclick = async () => {
    try { await evalsLoad(); const suites = evalsState.suites || []; if (!suites.length) { casesToast('请先建评测集'); return; }
      let sid = evalsState.selectedSuiteId || suites[0].id;
      if (suites.length > 1) { const pick = prompt('评测集 id（默认第一个）', sid); if (pick) sid = pick.trim(); }
      const ids = (casesState.cases || casesState.items || []).filter(c => c.status === 'attributed').map(c => c.id);
      const r = await casesRefluxToSuite(ids, sid); casesToast('批量回流：新增 ' + r.added + '，跳过 ' + r.skipped);
      if (r.added && confirm('打开离线评测？')) switchView('evals');
    } catch (e) { casesToast('批量回流失败：' + e.message); }
  };
  if ($('#caseList')) $('#caseList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-cid]');
    if (!li) return;
    casesState.selectedId = li.getAttribute('data-cid');
    casesRenderList();
    casesRenderDetail();
  });
}


/* =====================================================================
 * 离线评测 / 回测：本机 /__api__/evals → SQLite page_document
 * ===================================================================== */
const evalsState = {
  suites: [], runs: [], stats: null, selectedSuiteId: null, selectedRunId: null,
  compareBaseId: '', compareCurrId: '', loading: false, running: false,
};

const EVAL_RULES_HTML = '<div class="eval-rules"><b>判定规则（固定、可解释，非模型裁判）</b><br>' +
  '1. 若设置「期望不要失败」：本轮状态须为成功，否则<strong>失败</strong>。<br>' +
  '2. 若设置「期望包含文字」：最终回答须包含该子串，否则<strong>失败</strong>。<br>' +
  '3. 若设置「期望调用的工具」：工具名列表须全部出现在本轮工具调用中，否则<strong>失败</strong>。<br>' +
  '4. 以上已设置的规则全部满足 → <strong>通过</strong>。<br>' +
  '5. 未设置任何上述期望 → <strong>无法判定</strong>。<br>' +
  '6. 调用连不上 / 非 SSE / 读取失败：记为错误状态；若设置了「期望不要失败」则失败，否则无法判定（并保留错误信息）。</div>';

function evalsToast(msg){ if (typeof samplesToast === 'function') samplesToast(msg); else console.log(msg); }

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
    const hint = document.getElementById('evalSideHint'); if (hint) hint.textContent = 'data/history/history.sqlite';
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
async function evalsStartRun(){
  const suite = evalsSelectedSuite();
  if (!suite) { evalsToast('请先选择评测集'); return; }
  if (!(suite.items || []).length) { evalsToast('评测集没有条目'); return; }
  if (evalsState.running) { evalsToast('已有回测在进行'); return; }
  const versionLabel = (document.getElementById('evalVersionLabel') && document.getElementById('evalVersionLabel').value || '').trim();
  if (!versionLabel) { evalsToast('请填写版本标签'); return; }
  const contract = (document.getElementById('evalContract') && document.getElementById('evalContract').value) || chat.cfg.contract || 'official';
  const meta = {
    suiteId: suite.id,
    suiteName: suite.name,
    versionLabel,
    env: state.env || '',
    base: baseClean(),
    agentCode: chat.cfg.agentCode || '',
    systemPrompt: chat.cfg.systemPrompt || '',
    skills: chat.cfg.skills || '',
    contract,
    status: 'running',
    results: [],
  };
  evalsState.running = true;
  evalsRender();
  let run;
  try {
    const created = await evalsApi('/runs', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(meta) });
    run = created.run;
    evalsState.selectedRunId = run.id;
  } catch (e) {
    evalsState.running = false;
    evalsToast('创建回测失败：' + e.message);
    evalsRender();
    return;
  }
  const results = [];
  const versionMeta = Object.assign({}, meta, { runId: run.id });
  const items = Array.isArray(suite.items) ? suite.items.slice() : [];
  try {
  for (let i = 0; i < items.length; i++){
    const item = items[i];
    evalsToast('回测中 ' + (i+1) + '/' + suite.items.length);
    const one = await evalsReplayOne(item, versionMeta);
    results.push(one);
    try {
      await evalsApi('/runs/' + encodeURIComponent(run.id), {
        method:'PATCH', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ results, status: 'running' })
      });
    } catch (e) { console.warn(e); }
    evalsState.runs = evalsState.runs.map(r => r.id === run.id ? Object.assign({}, r, { results }) : r);
    if (!evalsState.runs.some(r => r.id === run.id)) evalsState.runs.unshift(Object.assign({}, run, { results }));
    evalsRender();
  }
  } catch (e) {
    evalsToast('回测中断：' + (e.message || e));
  }
  const summary = {
    total: results.length,
    pass: results.filter(r => r.verdict === 'pass').length,
    fail: results.filter(r => r.verdict === 'fail').length,
    unknown: results.filter(r => r.verdict === 'unknown').length,
  };
  try {
    const fin = await evalsApi('/runs/' + encodeURIComponent(run.id), {
      method:'PATCH', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ results, summary, status: 'done', finishedAt: new Date().toISOString() })
    });
    run = fin.run;
  } catch (e) { evalsToast('保存回测结果失败：' + e.message); }
  evalsState.running = false;
  evalsToast('回测完成：通过 ' + summary.pass + ' / 失败 ' + summary.fail + ' / 无法判定 ' + summary.unknown);
  await evalsLoad();
}

function evalsCompare(baseRun, currRun){
  const baseMap = {};
  for (const r of (baseRun.results || [])) baseMap[r.itemId] = r;
  const rows = [];
  let regressed = 0, fixed = 0, stillFail = 0, stillPass = 0, other = 0;
  const ids = new Set([...(currRun.results || []).map(r => r.itemId), ...Object.keys(baseMap)]);
  for (const id of ids){
    const b = baseMap[id];
    const c = (currRun.results || []).find(r => r.itemId === id);
    const bv = b ? b.verdict : null;
    const cv = c ? c.verdict : null;
    let kind = 'other';
    if (bv === 'pass' && cv === 'fail') { kind = 'regressed'; regressed++; }
    else if (bv === 'fail' && cv === 'pass') { kind = 'fixed'; fixed++; }
    else if (bv === 'fail' && cv === 'fail') { kind = 'stillFail'; stillFail++; }
    else if (bv === 'pass' && cv === 'pass') { kind = 'stillPass'; stillPass++; }
    else other++;
    rows.push({ itemId: id, query: (c && c.query) || (b && b.query) || '', base: bv, curr: cv, kind, baseResult: b, currResult: c });
  }
  const currPass = (currRun.results || []).filter(r => r.verdict === 'pass').length;
  const currTotal = (currRun.results || []).length || 1;
  return { rows, regressed, fixed, stillFail, stillPass, other, passRate: currPass / currTotal, gateOk: regressed === 0 };
}

function evalsRenderCompare(htmlParts, suite){
  const suiteRuns = evalsState.runs.filter(r => r.suiteId === (suite && suite.id));
  htmlParts.push('<div class="eval-sec"><h3>回归对比与上线门禁</h3>');
  if (suiteRuns.length < 2){ htmlParts.push('<div class="muted small">至少需要两次回测运行才能对比。</div></div>'); return; }
  const curr = suiteRuns.find(r => r.id === evalsState.compareCurrId) || suiteRuns[0];
  const base = suiteRuns.find(r => r.id === evalsState.compareBaseId) || suiteRuns.find(r => curr && r.id !== curr.id) || suiteRuns[1];
  htmlParts.push('<div class="eval-form"><div class="row">');
  htmlParts.push('<div><label>基线运行</label><select id="evalCompareBase">');
  for (const r of suiteRuns){
    htmlParts.push('<option value="' + esc(r.id) + '"' + (base && r.id === base.id ? ' selected' : '') + '>' + esc((r.versionLabel || r.id) + ' · ' + (r.startedAt || '')) + '</option>');
  }
  htmlParts.push('</select></div><div><label>本次运行</label><select id="evalCompareCurr">');
  for (const r of suiteRuns){
    htmlParts.push('<option value="' + esc(r.id) + '"' + (curr && r.id === curr.id ? ' selected' : '') + '>' + esc((r.versionLabel || r.id) + ' · ' + (r.startedAt || '')) + '</option>');
  }
  htmlParts.push('</select></div></div>');
  htmlParts.push('<button type="button" class="btn primary" id="evalDoCompare">对比</button></div>');
  if (base && curr && base.id !== curr.id){
    const cmp = evalsCompare(base, curr);
    const gateClass = cmp.gateOk ? 'ok' : 'bad';
    const gateText = cmp.gateOk ? '回归通过（相对基线无退化）' : '不建议上线（相对基线有 ' + cmp.regressed + ' 条退化）';
    htmlParts.push('<div class="eval-gate ' + gateClass + '">' + esc(gateText) + '</div>');
    htmlParts.push('<div class="muted small">本次通过率 ' + Math.round(cmp.passRate * 100) + '% · 退化 ' + cmp.regressed + ' · 修复 ' + cmp.fixed + ' · 仍失败 ' + cmp.stillFail + ' · 仍通过 ' + cmp.stillPass + '</div>');
    htmlParts.push('<div class="eval-items" style="margin-top:10px">');
    for (const row of cmp.rows){
      const kindLabel = ({regressed:'退化', fixed:'修复', stillFail:'仍失败', stillPass:'仍通过', other:'其他'})[row.kind] || row.kind;
      htmlParts.push('<div class="eval-item"><div class="q">' + esc(row.query.slice(0,100) || row.itemId) + '</div>');
      htmlParts.push('<div class="meta"><span class="eval-badge ' + esc(row.kind) + '">' + esc(kindLabel) + '</span> ');
      htmlParts.push('基线 ' + esc(evalsVerdictLabel(row.base)) + ' → 本次 ' + esc(evalsVerdictLabel(row.curr)) + '</div></div>');
    }
    htmlParts.push('</div>');
  } else {
    htmlParts.push('<div class="eval-gate na">请选择两次不同的回测运行后点「对比」。</div>');
  }
  htmlParts.push('</div>');
}
function evalsRenderMain(){
  const box = document.getElementById('evalMain'); if (!box) return;
  const suite = evalsSelectedSuite();
  if (!suite){ box.innerHTML = '<div class="eval-panel samp-empty">选择或新建一个评测集。</div>'; return; }
  const parts = [];
  parts.push('<div class="eval-panel">');
  parts.push('<div class="hd" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">');
  parts.push('<h3 style="margin:0">' + esc(suite.name) + '</h3>');
  parts.push('<span class="meta mono">' + esc(suite.id) + '</span>');
  parts.push('<button type="button" class="btn small danger" id="evalDeleteSuite">删除评测集</button></div>');
  parts.push(EVAL_RULES_HTML);
  parts.push('<div class="eval-sec" style="border-top:none;padding-top:0;margin-top:0"><h3>条目（' + (suite.items||[]).length + '）</h3>');
  parts.push('<div class="eval-form">');
  parts.push('<div><label>手工新增：问题</label><textarea id="evalNewQuery" placeholder="用户问题"></textarea></div>');
  parts.push('<div class="row"><div><label>期望包含文字</label><input id="evalNewContains" placeholder="可选"></div>');
  parts.push('<div><label>期望调用的工具（逗号分隔）</label><input id="evalNewTools" placeholder="如 skill_load"></div></div>');
  parts.push('<div class="row"><div><label>期望说明</label><input id="evalNewNote" placeholder="可选"></div>');
  parts.push('<div><label>&nbsp;</label><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="evalNewNotFail" checked> 期望不要失败</label></div></div>');
  parts.push('<button type="button" class="btn small primary" id="evalAddManual">添加条目</button></div>');
  if (!(suite.items||[]).length) parts.push('<div class="muted small">暂无条目。可手工添加，或从 Case 池 / 样本沉淀加入。</div>');
  else {
    parts.push('<div class="eval-items">');
    for (const it of suite.items){
      parts.push('<div class="eval-item"><div class="q">' + esc(it.query || '') + '</div><div class="meta">');
      parts.push(esc(it.source || 'manual'));
      if (it.expectNotFail) parts.push(' · 勿失败');
      if (it.expectContains) parts.push(' · 含「' + esc(it.expectContains) + '」');
      if (it.expectTools && it.expectTools.length) parts.push(' · 工具 ' + esc(it.expectTools.join(',')));
      if (it.expectNote) parts.push('<div class="meta">说明：' + esc(it.expectNote) + '</div>');
      parts.push('</div><div style="margin-top:6px"><button type="button" class="btn small danger" data-del-item="' + esc(it.id) + '">删除</button></div></div>');
    }
    parts.push('</div>');
  }
  parts.push('</div>');

  parts.push('<div class="eval-sec"><h3>发起回测</h3>');
  parts.push('<div class="eval-form"><div class="row">');
  parts.push('<div><label>版本标签（必填）</label><input id="evalVersionLabel" placeholder="如 prompt-v2 / mock-baseline"></div>');
  parts.push('<div><label>接口契约</label><select id="evalContract"><option value="official">正式契约</option><option value="compat">兼容契约</option></select></div></div>');
  parts.push('<div class="muted small">将使用当前页面环境/BASE、对话设置中的 agentCode / systemPrompt / skills。回测过程中不会改动你正在进行的 Chatbot 对话界面内容（使用独立临时 turn）。</div>');
  parts.push('<div class="eval-runbar"><button type="button" class="btn primary" id="evalStartRun"' + (evalsState.running ? ' disabled' : '') + '>' + (evalsState.running ? '回测进行中…' : '开始批量回放') + '</button></div></div></div>');

  const suiteRuns = evalsState.runs.filter(r => r.suiteId === suite.id);
  parts.push('<div class="eval-sec"><h3>历史运行（' + suiteRuns.length + '）</h3>');
  if (!suiteRuns.length) parts.push('<div class="muted small">尚无回测运行。</div>');
  else {
    parts.push('<div class="eval-items">');
    for (const r of suiteRuns){
      const sum = r.summary || {};
      const active = r.id === evalsState.selectedRunId ? ' style="border-color:var(--brand)"' : '';
      parts.push('<div class="eval-item"' + active + ' data-run="' + esc(r.id) + '" style="cursor:pointer">');
      parts.push('<div class="q">' + esc(r.versionLabel || r.id) + ' <span class="meta">' + esc(r.status || '') + '</span></div>');
      parts.push('<div class="meta">' + esc(r.startedAt || '') + ' · ' + esc(r.env || '') + ' · ' + esc(r.base || '') + ' · ' + esc(r.agentCode || '') + ' · ' + esc(r.contract || '') + '</div>');
      parts.push('<div class="meta">通过 ' + (sum.pass||0) + ' / 失败 ' + (sum.fail||0) + ' / 无法判定 ' + (sum.unknown||0) + ' · 共 ' + (sum.total || (r.results||[]).length) + '</div>');
      if (r.systemPrompt) parts.push('<div class="meta">systemPrompt：' + esc(String(r.systemPrompt).slice(0,80)) + '</div>');
      if (r.skills) parts.push('<div class="meta">skills：' + esc(String(r.skills)) + '</div>');
      parts.push('</div>');
    }
    parts.push('</div>');
    const sel = suiteRuns.find(r => r.id === evalsState.selectedRunId) || suiteRuns[0];
    if (sel){
      parts.push('<h3 style="margin-top:14px">运行详情：' + esc(sel.versionLabel || sel.id) + '</h3>');
      parts.push('<div class="eval-items">');
      for (const one of (sel.results || [])){
        parts.push('<div class="eval-item"><div class="q"><span class="eval-badge ' + esc(one.verdict||'') + '">' + esc(evalsVerdictLabel(one.verdict)) + '</span> ' + esc((one.query||'').slice(0,100)) + '</div>');
        parts.push('<div class="meta">' + esc(one.verdictReason || '') + '</div>');
        parts.push('<div class="meta">状态 ' + esc(one.status||'') + ' · ' + esc(String(one.elapsedMs||0)) + ' ms' + (one.traceId ? (' · ' + esc(one.traceId)) : '') + '</div>');
        if (one.answer) parts.push('<div class="block" style="margin-top:6px">' + esc(String(one.answer).slice(0,500)) + '</div>');
        if (one.error) parts.push('<div class="chat-err" style="margin-top:6px">' + esc(one.error) + '</div>');
        parts.push('</div>');
      }
      parts.push('</div>');
    }
  }
  parts.push('</div>');
  evalsRenderCompare(parts, suite);
  parts.push('</div>');
  box.innerHTML = parts.join('');
  const contractSel = document.getElementById('evalContract');
  if (contractSel) contractSel.value = chat.cfg.contract === 'compat' ? 'compat' : 'official';
  evalsBindMain();
}

function evalsRender(){ evalsRenderSuiteList(); evalsRenderMain(); }

function evalsBindMain(){
  const add = document.getElementById('evalAddManual');
  if (add) add.onclick = async () => {
    const query = (document.getElementById('evalNewQuery').value || '').trim();
    if (!query) { evalsToast('请填写问题'); return; }
    try {
      await evalsAddItem({
        query,
        expectContains: (document.getElementById('evalNewContains').value || '').trim(),
        expectTools: evalsParseToolsInput(document.getElementById('evalNewTools').value || ''),
        expectNote: (document.getElementById('evalNewNote').value || '').trim(),
        expectNotFail: !!(document.getElementById('evalNewNotFail') && document.getElementById('evalNewNotFail').checked),
        source: 'manual',
      });
      evalsToast('已添加条目'); await evalsLoad();
    } catch (e) { evalsToast('添加失败：' + e.message); }
  };
  const delSuite = document.getElementById('evalDeleteSuite');
  if (delSuite) delSuite.onclick = async () => {
    const suite = evalsSelectedSuite(); if (!suite) return;
    if (!confirm('删除评测集「' + suite.name + '」？条目会一起删除（历史运行仍保留）。')) return;
    try { await evalsApi('/suites/' + encodeURIComponent(suite.id), { method:'DELETE' }); evalsState.selectedSuiteId = null; await evalsLoad(); }
    catch (e) { evalsToast('删除失败：' + e.message); }
  };
  document.querySelectorAll('[data-del-item]').forEach(btn => btn.onclick = async () => {
    const suite = evalsSelectedSuite(); if (!suite) return;
    if (!confirm('删除该条目？')) return;
    try { await evalsApi('/suites/' + encodeURIComponent(suite.id) + '/items/' + encodeURIComponent(btn.getAttribute('data-del-item')), { method:'DELETE' }); await evalsLoad(); }
    catch (e) { evalsToast('删除失败：' + e.message); }
  });
  const start = document.getElementById('evalStartRun'); if (start) start.onclick = () => evalsStartRun();
  document.querySelectorAll('[data-run]').forEach(el => el.onclick = () => { evalsState.selectedRunId = el.getAttribute('data-run'); evalsRender(); });
  const b = document.getElementById('evalCompareBase'); const c = document.getElementById('evalCompareCurr');
  if (b && b.value) evalsState.compareBaseId = b.value;
  if (c && c.value) evalsState.compareCurrId = c.value;
  const doCmp = document.getElementById('evalDoCompare');
  if (doCmp) doCmp.onclick = () => {
    evalsState.compareBaseId = document.getElementById('evalCompareBase').value;
    evalsState.compareCurrId = document.getElementById('evalCompareCurr').value;
    evalsRender();
  };
}

function initEvals(){
  const neu = document.getElementById('evalNewSuite'); if (neu) neu.onclick = () => evalsCreateSuite();
  const ref = document.getElementById('evalRefresh'); if (ref) ref.onclick = () => evalsLoad();
  const ul = document.getElementById('evalSuiteList');
  if (ul) ul.addEventListener('click', e => {
    const li = e.target.closest('[data-suite]'); if (!li) return;
    evalsState.selectedSuiteId = li.getAttribute('data-suite');
    evalsState.selectedRunId = null;
    evalsRender();
  });
}


/* monitor ui part1 */
const MONITOR_ANOMALY_HTML = '<div class="mon-rules"><b>异常波动判定规则</b>（可解释、非模型裁判）：'
  + '<br>· 将样本按保存时间分成「最近 24 小时」与「此前 24 小时～7 天」两段；'
  + '<br>· 两段各自至少 5 条样本，否则显示「样本不足」，不告警；'
  + '<br>· 最近失败率（failure+stopped）/总数 比基线高出 ≥20 个百分点 → 失败率异常；'
  + '<br>· 最近平均耗时 ≥ 基线平均耗时 × 1.5（且基线平均 &gt; 0）→ 耗时异常；'
  + '<br>· 最近有 token 的样本 ≥3 且基线 ≥3，且最近平均合计 token ≥ 基线 × 1.5 → Token 异常；'
  + '<br>· 不做推送告警；仅页面展示。</div>';

const MONITOR_PERIOD_HTML = '<div class="mon-rules"><b>周期检查实际行为</b>：仅在本页面打开且停留在「在线监控」标签时，按设定间隔用浏览器定时器自动发起巡检。'
  + '关闭标签页、切换到其他标签、或关闭自动巡检后都会停止。没有服务端后台定时任务。间隔须 ≥30 秒才会启用。</div>';

const monState = {
  queries: [], runs: [], settings: { intervalSec: 0, autoEnabled: false }, alerts: [],
  samples: [], sampleStats: null,
  selectedRunId: null, loading: false, running: false,
  timerId: null, trendGrain: 'day',
};

function monToast(msg){ if (typeof samplesToast === 'function') samplesToast(msg); else console.log(msg); }

async function monApi(path, opts){
  opts = opts || {};
  const resp = await fetch('/__api__/monitor' + path, Object.assign({ cache: 'no-store' }, opts));
  const js = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js;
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

async function monLoadSamples(){
  try {
    const resp = await fetch('/__api__/samples', { cache: 'no-store' });
    const js = await resp.json().catch(() => null);
    if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
    monState.samples = Array.isArray(js.samples) ? js.samples : [];
    monState.sampleStats = js.stats || monAggFromSamples(monState.samples);
  } catch (e) {
    monToast('加载样本失败：' + e.message);
    monState.samples = [];
    monState.sampleStats = null;
  }
}

async function monLoad(){
  if (monState.loading) return;
  monState.loading = true;
  try {
    await monLoadSamples();
    const mon = await monApi('');
    monState.queries = Array.isArray(mon.queries) ? mon.queries : [];
    monState.runs = Array.isArray(mon.runs) ? mon.runs : [];
    monState.settings = mon.settings || { intervalSec: 0, autoEnabled: false };
    monState.alerts = Array.isArray(mon.alerts) ? mon.alerts : [];
    if (!monState.runs.some(r => r.id === monState.selectedRunId)) {
      monState.selectedRunId = monState.runs[0] ? monState.runs[0].id : null;
    }
    monRender();
    monSyncTimer();
    try { await monCheckAndRaiseAlerts({ source: 'onload', toast: false }); const m2 = await monApi(''); monState.alerts = Array.isArray(m2.alerts) ? m2.alerts : monState.alerts; monRender(); } catch (e) { console.warn(e); }
  } catch (e) {
    monToast('加载监控失败：' + e.message);
  } finally {
    monState.loading = false;
  }
}
function monRender(){
  const box = document.getElementById('monMain'); if (!box) return;
  const agg = monAggFromSamples(monState.samples);
  const trend = monBuildTrend(monState.samples, monState.trendGrain);
  const anom = monDetectAnomalies(monState.samples);
  const parts = [];
  parts.push('<div class="eval-panel">');
  parts.push('<div class="hd" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">');
  parts.push('<h3 style="margin:0">在线监控</h3>');
  parts.push('<button type="button" class="btn small" id="monRefresh">刷新</button>');
  parts.push('<span class="hint">data/history/history.sqlite</span></div>');
  parts.push('<p class="muted small" style="margin:0 0 8px">基于已沉淀样本做汇总与趋势；巡检用固定 Query 调用当前对话接口。告警仅本机记录不外发；AB/影子见「对比实验」标签。</p>');
  parts.push('<div class="mon-sec" style="border-top:none;padding-top:0;margin-top:0"><h3>样本汇总</h3>');
  parts.push('<div class="mon-stats">');
  parts.push('<div class="mon-stat"><div class="n">' + agg.sampleCount + '</div><div class="l">样本数</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + agg.successCount + '</div><div class="l">成功</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + agg.failureCount + '</div><div class="l">失败</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + agg.stoppedCount + '</div><div class="l">停止</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + (agg.toolSuccessRate == null ? '—' : (Math.round(agg.toolSuccessRate*100) + '%')) + '</div><div class="l">Skill/Tool 成功率（' + agg.toolSuccessCount + '/' + (agg.toolSuccessCount+agg.toolFailureCount) + '）</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + (agg.toolFailureRate == null ? '—' : (Math.round(agg.toolFailureRate*100) + '%')) + '</div><div class="l">Skill/Tool 失败率</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + (agg.promptTokensSum + agg.completionTokensSum) + '</div><div class="l">Token 合计 · prompt ' + agg.promptTokensSum + ' + completion ' + agg.completionTokensSum + '（' + agg.tokenSampleCount + ' 条有轨迹）</div></div>');
  parts.push('<div class="mon-stat"><div class="n">' + (agg.avgElapsedMs == null ? '—' : agg.avgElapsedMs) + '</div><div class="l">平均耗时 ms</div></div>');
  parts.push('</div></div>');
  parts.push('<div class="mon-sec"><h3>趋势（按' + (monState.trendGrain === 'hour' ? '小时' : '天') + '）</h3>');
  parts.push('<div class="mon-runbar"><button type="button" class="btn small' + (monState.trendGrain==='day'?' primary':'') + '" id="monGrainDay">按天</button>');
  parts.push('<button type="button" class="btn small' + (monState.trendGrain==='hour'?' primary':'') + '" id="monGrainHour">按小时</button></div>');
  parts.push('<div class="muted small">成功率</div>'); parts.push(monBarRows(trend, 'successRate'));
  parts.push('<div class="muted small">失败率</div>'); parts.push(monBarRows(trend, 'failRate'));
  parts.push('<div class="muted small">Token 合计（仅有轨迹的样本计入该桶）</div>'); parts.push(monBarRows(trend, 'tokens'));
  parts.push('</div>');
  parts.push('<div class="mon-sec"><h3>异常波动</h3>');
  parts.push(MONITOR_ANOMALY_HTML);
  if (anom.insufficient) parts.push('<div class="mon-alert na">' + esc(anom.messages[0]) + '（最近 ' + anom.recent + ' / 基线 ' + anom.base + '）</div>');
  else if (anom.ok) parts.push('<div class="mon-alert ok">' + esc(anom.messages[0]) + '（最近 ' + anom.recent + ' / 基线 ' + anom.base + '）</div>');
  else parts.push('<div class="mon-alert bad">' + anom.messages.map(m => esc(m)).join('<br>') + '</div>');
  parts.push('</div>');
  parts.push('<div class="mon-sec"><h3>固定 Query 巡检</h3>');
  parts.push('<div class="eval-rules"><b>判定规则</b>：复用离线评测 —— 期望不要失败 / 期望包含文字 / 期望调用的工具；未设规则 → 无法判定。</div>');
  parts.push('<div class="mon-form">');
  parts.push('<div><label>新增巡检问题</label><textarea id="monNewQuery" placeholder="固定 Query"></textarea></div>');
  parts.push('<div class="row"><div><label>期望包含文字</label><input id="monNewContains" placeholder="可选"></div>');
  parts.push('<div><label>期望工具（逗号分隔）</label><input id="monNewTools" placeholder="如 skill_load"></div></div>');
  parts.push('<div class="row"><div><label>期望说明</label><input id="monNewNote" placeholder="可选"></div>');
  parts.push('<div><label>&nbsp;</label><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="monNewNotFail" checked> 期望不要失败</label></div></div>');
  parts.push('<button type="button" class="btn small primary" id="monAddQuery">添加固定 Query</button></div>');
  if (!monState.queries.length) parts.push('<div class="muted small">暂无固定 Query。</div>');
  else {
    parts.push('<div class="mon-items">');
    for (const q of monState.queries){
      parts.push('<div class="mon-item"><div class="q">' + esc(q.query || '') + '</div><div class="meta">');
      if (q.expectNotFail) parts.push('勿失败');
      if (q.expectContains) parts.push(' · 含「' + esc(q.expectContains) + '」');
      if (q.expectTools && q.expectTools.length) parts.push(' · 工具 ' + esc(q.expectTools.join(',')));
      parts.push('</div><div style="margin-top:6px"><button type="button" class="btn small danger" data-mon-del-q="' + esc(q.id) + '">删除</button></div></div>');
    }
    parts.push('</div>');
  }
  parts.push('<div class="mon-runbar" style="margin-top:12px">');
  parts.push('<button type="button" class="btn primary" id="monRunNow"' + (monState.running ? ' disabled' : '') + '>' + (monState.running ? '巡检中…' : '立即巡检') + '</button>');
  parts.push('<label class="muted small" style="display:flex;gap:6px;align-items:center">间隔秒 <input id="monIntervalSec" type="number" min="0" step="1" style="width:88px" value="' + esc(String(monState.settings.intervalSec || 0)) + '"></label>');
  parts.push('<label class="muted small" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="monAutoEnabled"' + (monState.settings.autoEnabled ? ' checked' : '') + '> 页面打开时自动巡检</label>');
  parts.push('<button type="button" class="btn small" id="monSaveSettings">保存周期设置</button></div>');
  parts.push(MONITOR_PERIOD_HTML);
  parts.push('</div>');
  parts.push('<div class="mon-sec"><h3>巡检历史与分数趋势</h3>');
  const doneRuns = monState.runs.filter(r => r.status === 'done' || (r.summary && r.summary.total));
  if (!doneRuns.length) parts.push('<div class="muted small">尚无巡检记录。点「立即巡检」开始。</div>');
  else {
    const scoreTrend = doneRuns.slice().reverse().map(r => {
      const sum = r.summary || {};
      const total = sum.total || (r.results || []).length || 1;
      const pass = sum.pass || 0;
      return { key: (r.startedAt || r.id || '').slice(0, 16), n: total, successRate: pass / total, failRate: (sum.fail || 0) / total, tokens: 0 };
    });
    parts.push('<div class="muted small">通过率（分数）趋势</div>');
    parts.push(monBarRows(scoreTrend, 'successRate'));
    parts.push('<div class="mon-items" style="margin-top:10px">');
    for (const r of monState.runs.slice(0, 20)){
      const sum = r.summary || {};
      const active = r.id === monState.selectedRunId ? ' style="border-color:var(--brand)"' : '';
      parts.push('<div class="mon-item"' + active + ' data-mon-run="' + esc(r.id) + '" style="cursor:pointer">');
      parts.push('<div class="q">' + esc(r.startedAt || r.id) + ' <span class="meta">' + esc(r.status || '') + ' · ' + esc(r.trigger || '') + '</span></div>');
      parts.push('<div class="meta">通过 ' + (sum.pass||0) + ' / 失败 ' + (sum.fail||0) + ' / 无法判定 ' + (sum.unknown||0) + ' · 共 ' + (sum.total || (r.results||[]).length) + '</div>');
      parts.push('<div class="meta">' + esc(r.env || '') + ' · ' + esc(r.base || '') + ' · ' + esc(r.contract || '') + '</div></div>');
    }
    parts.push('</div>');
    const sel = monState.runs.find(r => r.id === monState.selectedRunId) || monState.runs[0];
    if (sel){
      parts.push('<h3 style="margin-top:14px">本次详情 / 失败样本</h3>');
      const fails = (sel.results || []).filter(x => x.verdict === 'fail' || x.status === 'failure' || x.status === 'error');
      if (!fails.length) parts.push('<div class="muted small">本轮无失败样本。</div>');
      parts.push('<div class="mon-items">');
      for (const one of (sel.results || [])){
        parts.push('<div class="mon-item"><div class="q"><span class="eval-badge ' + esc(one.verdict||'') + '">' + esc(typeof evalsVerdictLabel === 'function' ? evalsVerdictLabel(one.verdict) : (one.verdict||'')) + '</span> ' + esc((one.query||'').slice(0,120)) + '</div>');
        parts.push('<div class="meta">' + esc(one.verdictReason || '') + '</div>');
        parts.push('<div class="meta">状态 ' + esc(one.status||'') + ' · ' + esc(String(one.elapsedMs||0)) + ' ms' + (one.traceId ? (' · ' + esc(one.traceId)) : '') + '</div>');
        if (one.answer) parts.push('<div class="block" style="margin-top:6px">' + esc(String(one.answer).slice(0,400)) + '</div>');
        if (one.error) parts.push('<div class="chat-err" style="margin-top:6px">' + esc(one.error) + '</div>');
        if (one.verdict === 'fail' || one.status === 'failure' || one.status === 'error'){
          parts.push('<div style="margin-top:6px"><button type="button" class="btn small" data-mon-case="' + esc(sel.id) + '|' + esc(one.queryId || one.itemId || '') + '">加入 Case 池</button></div>');
        }
        parts.push('</div>');
      }
      parts.push('</div>');
    }
  }
  monRenderAlertsSection(parts);
  parts.push('</div></div>');
  box.innerHTML = parts.join('');
  monBind();
}
function monBind(){
  const ref = document.getElementById('monRefresh'); if (ref) ref.onclick = () => monLoad();
  const gd = document.getElementById('monGrainDay'); if (gd) gd.onclick = () => { monState.trendGrain = 'day'; monRender(); };
  const gh = document.getElementById('monGrainHour'); if (gh) gh.onclick = () => { monState.trendGrain = 'hour'; monRender(); };
  const add = document.getElementById('monAddQuery');
  if (add) add.onclick = async () => {
    const query = (document.getElementById('monNewQuery').value || '').trim();
    if (!query) { monToast('请填写问题'); return; }
    try {
      await monApi('/queries', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({
          query,
          expectContains: (document.getElementById('monNewContains').value || '').trim(),
          expectTools: (typeof evalsParseToolsInput === 'function') ? evalsParseToolsInput(document.getElementById('monNewTools').value || '') : [],
          expectNote: (document.getElementById('monNewNote').value || '').trim(),
          expectNotFail: !!(document.getElementById('monNewNotFail') && document.getElementById('monNewNotFail').checked),
        })
      });
      monToast('已添加固定 Query'); await monLoad();
    } catch (e) { monToast('添加失败：' + e.message); }
  };
  document.querySelectorAll('[data-mon-del-q]').forEach(btn => btn.onclick = async () => {
    if (!confirm('删除该固定 Query？')) return;
    try { await monApi('/queries/' + encodeURIComponent(btn.getAttribute('data-mon-del-q')), { method:'DELETE' }); await monLoad(); }
    catch (e) { monToast('删除失败：' + e.message); }
  });
  const run = document.getElementById('monRunNow'); if (run) run.onclick = () => monStartRun('manual');
  const save = document.getElementById('monSaveSettings');
  if (save) save.onclick = async () => {
    const intervalSec = Math.max(0, parseInt(document.getElementById('monIntervalSec').value || '0', 10) || 0);
    const autoEnabled = !!(document.getElementById('monAutoEnabled') && document.getElementById('monAutoEnabled').checked);
    try {
      const js = await monApi('/settings', { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ intervalSec, autoEnabled }) });
      monState.settings = js.settings || { intervalSec, autoEnabled };
      monToast('已保存周期设置');
      monSyncTimer();
      monRender();
    } catch (e) { monToast('保存失败：' + e.message); }
  };
  document.querySelectorAll('[data-mon-run]').forEach(el => el.onclick = () => { monState.selectedRunId = el.getAttribute('data-mon-run'); monRender(); });
  document.querySelectorAll('[data-mon-case]').forEach(btn => btn.onclick = () => monAddFailToCase(btn.getAttribute('data-mon-case')));  const chk = document.getElementById('monCheckAlerts');
  if (chk) chk.onclick = async () => { await monCheckAndRaiseAlerts({ source: 'manual', toast: true }); await monLoad(); };
  document.querySelectorAll('[data-ack-alert]').forEach(btn => btn.onclick = async () => {
    try {
      await monApi('/alerts/' + encodeURIComponent(btn.getAttribute('data-ack-alert')), { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ status: 'acked' }) });
      monToast('已确认告警'); await monLoad();
    } catch (e) { monToast('确认失败：' + e.message); }
  });
}

async function monAddFailToCase(key){
  const parts = String(key || '').split('|');
  const runId = parts[0];
  const qid = parts[1] || '';
  const run = monState.runs.find(r => r.id === runId);
  if (!run) { monToast('找不到巡检运行'); return; }
  const one = (run.results || []).find(x => (x.queryId || x.itemId || '') === qid) || (run.results || []).find(x => x.verdict === 'fail');
  if (!one) { monToast('找不到失败样本'); return; }
  try {
    if (typeof casesCreate !== 'function') throw new Error('Case 接口不可用');
    const payload = {
      source: 'sample',
      sampleId: '',
      turnId: '',
      category: '',
      status: 'pending',
      reason: '巡检失败：' + (one.verdictReason || one.error || one.status || ''),
      note: '来自在线监控巡检 ' + (run.startedAt || run.id),
      feedback: null,
      snapshot: {
        query: one.query || '',
        answer: one.answer || '',
        traceId: one.traceId || '',
        sessionId: '',
        status: one.status || '',
        tools: one.tools || [],
        elapsedMs: one.elapsedMs || null,
        agentCode: run.agentCode || '',
        env: run.env || '',
        base: run.base || '',
      },
    };
    await casesCreate(payload);
    monToast('已加入 Case 池');
  } catch (e) { monToast('加入 Case 失败：' + e.message); }
}

async function monStartRun(trigger){
  if (monState.running) { monToast('已有巡检在进行'); return; }
  if (!monState.queries.length) { monToast('请先添加固定 Query'); return; }
  if (typeof evalsReplayOne !== 'function' || typeof evalsJudge !== 'function'){
    monToast('缺少评测回放函数'); return;
  }
  const contract = (chat && chat.cfg && chat.cfg.contract) || 'official';
  const meta = {
    trigger: trigger === 'interval' ? 'interval' : 'manual',
    env: state.env || '',
    base: baseClean(),
    agentCode: (chat && chat.cfg && chat.cfg.agentCode) || '',
    systemPrompt: (chat && chat.cfg && chat.cfg.systemPrompt) || '',
    skills: (chat && chat.cfg && chat.cfg.skills) || '',
    contract,
    intervalSec: monState.settings.intervalSec || 0,
    status: 'running',
    results: [],
  };
  monState.running = true;
  monRender();
  let run;
  try {
    const created = await monApi('/runs', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(meta) });
    run = created.run;
    monState.selectedRunId = run.id;
  } catch (e) {
    monState.running = false;
    monToast('创建巡检失败：' + e.message);
    monRender();
    return;
  }
  const results = [];
  const versionMeta = { runId: run.id, contract, base: meta.base, agentCode: meta.agentCode };
  const items = monState.queries.slice();
  try {
    for (let i = 0; i < items.length; i++){
      const q = items[i];
      monToast('巡检中 ' + (i+1) + '/' + items.length);
      const item = {
        id: q.id,
        query: q.query,
        expectContains: q.expectContains || '',
        expectTools: q.expectTools || [],
        expectNotFail: !!q.expectNotFail,
      };
      const one = await evalsReplayOne(item, versionMeta);
      one.queryId = q.id;
      results.push(one);
      try {
        await monApi('/runs/' + encodeURIComponent(run.id), {
          method:'PATCH', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ results, status: 'running' })
        });
      } catch (e) { console.warn(e); }
      monState.runs = monState.runs.map(r => r.id === run.id ? Object.assign({}, r, { results }) : r);
      if (!monState.runs.some(r => r.id === run.id)) monState.runs.unshift(Object.assign({}, run, { results }));
      monRender();
    }
  } catch (e) {
    monToast('巡检中断：' + (e.message || e));
  }
  const summary = {
    total: results.length,
    pass: results.filter(r => r.verdict === 'pass').length,
    fail: results.filter(r => r.verdict === 'fail').length,
    unknown: results.filter(r => r.verdict === 'unknown').length,
  };
  summary.score = summary.total ? summary.pass / summary.total : 0;
  try {
    await monApi('/runs/' + encodeURIComponent(run.id), {
      method:'PATCH', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ results, summary, status: 'done', finishedAt: new Date().toISOString() })
    });
  } catch (e) { monToast('保存巡检结果失败：' + e.message); }
  monState.running = false;
  monToast('巡检完成：通过 ' + summary.pass + ' / 失败 ' + summary.fail + ' / 无法判定 ' + summary.unknown);
  await monLoad();
}

function monClearTimer(){
  if (monState.timerId){ clearInterval(monState.timerId); monState.timerId = null; }
}

function monSyncTimer(){
  monClearTimer();
  const onMonitor = document.body && document.body.dataset.view === 'monitor';
  const sec = Number(monState.settings.intervalSec || 0);
  if (!onMonitor || !monState.settings.autoEnabled || !(sec >= 30)) return;
  monState.timerId = setInterval(() => {
    if (document.body.dataset.view !== 'monitor') { monClearTimer(); return; }
    if (monState.running) return;
    monStartRun('interval');
  }, sec * 1000);
}

function initMonitor(){
  /* bindings happen in monRender */
}


/* =====================================================================
 * 对比实验（AB / 影子）：本机 /__api__/experiments → SQLite page_document
 * 调试页发起，不是网关分流
 * ===================================================================== */
const EXP_NOTICE_HTML = '<div class="exp-notice"><b>说明</b>：接口文档没有 AB 分流或影子流量接口。这里是<strong>调试页发起的对比实验</strong>：'
  + '对同一问题分别用两组配置真实调用当前环境的对话接口（经本机代理）。不是网关分流，也不替换线上正式流量。'
  + '影子模式下，主配置结果作为正式展示，影子配置结果只记录对比。</div>';

const expState = { experiments: [], selectedId: null, loading: false, running: false };

function expToast(msg){ if (typeof samplesToast === 'function') samplesToast(msg); else console.log(msg); }

async function expApi(path, opts){
  opts = opts || {};
  const resp = await fetch('/__api__/experiments' + path, Object.assign({ cache: 'no-store' }, opts));
  const js = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error((js && js.error) || ('HTTP ' + resp.status));
  return js;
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

function expResultHtml(label, r){
  if (!r) return '<div class="muted small">无结果</div>';
  let h = '<div class="exp-item"><div class="q"><span class="eval-badge ' + esc(r.verdict||'') + '">' + esc(typeof evalsVerdictLabel==='function'?evalsVerdictLabel(r.verdict):(r.verdict||'')) + '</span> ' + esc(label) + '</div>';
  h += '<div class="meta">状态 ' + esc(r.status||'') + ' · ' + esc(String(r.elapsedMs||0)) + ' ms' + (r.traceId?(' · '+esc(r.traceId)):'') + '</div>';
  if (r.verdictReason) h += '<div class="meta">' + esc(r.verdictReason) + '</div>';
  const tools = (r.tools||[]).map(t => t.tool).filter(Boolean);
  if (tools.length) h += '<div class="meta">工具 ' + esc(tools.join(', ')) + '</div>';
  if (r.answer) h += '<div class="block" style="margin-top:6px">' + esc(String(r.answer).slice(0,500)) + '</div>';
  if (r.error) h += '<div class="chat-err" style="margin-top:6px">' + esc(r.error) + '</div>';
  h += '</div>';
  return h;
}

async function expLoad(){
  if (expState.loading) return;
  expState.loading = true;
  try {
    const js = await expApi('');
    expState.experiments = Array.isArray(js.experiments) ? js.experiments : [];
    if (!expState.experiments.some(e => e.id === expState.selectedId)) expState.selectedId = expState.experiments[0] ? expState.experiments[0].id : null;
    expRender();
  } catch (e) { expToast('加载实验失败：' + e.message); }
  finally { expState.loading = false; }
}

function expRender(){
  const box = document.getElementById('expMain'); if (!box) return;
  const parts = [];
  parts.push('<div class="eval-panel">');
  parts.push('<div class="hd" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">');
  parts.push('<h3 style="margin:0">对比实验</h3>');
  parts.push('<button type="button" class="btn small" id="expRefresh">刷新</button>');
  parts.push('<span class="hint">data/history/history.sqlite</span></div>');
  parts.push(EXP_NOTICE_HTML);
  parts.push('<div class="mon-sec" style="border-top:none;padding-top:0;margin-top:0"><h3>发起实验</h3>');
  parts.push('<div class="mon-form">');
  parts.push('<div class="row"><div><label>模式</label><select id="expMode"><option value="ab">AB 对比</option><option value="shadow">影子模式</option></select></div>');
  parts.push('<div><label>名称（可选）</label><input id="expName" placeholder="如 prompt-v2 vs baseline"></div></div>');
  parts.push('<div><label>同一问题</label><textarea id="expQuery" placeholder="用户问题"></textarea></div>');
  parts.push('<div class="row"><div><label>期望包含文字</label><input id="expContains" placeholder="可选，用于判定"></div>');
  parts.push('<div><label>期望工具</label><input id="expTools" placeholder="可选，逗号分隔"></div></div>');
  parts.push('<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="expNotFail" checked> 期望不要失败</label>');
  parts.push('</div>');
  parts.push('<div class="exp-grid">');
  parts.push(expCfgFields('expP', '主配置 / A'));
  parts.push(expCfgFields('expV', '对比配置 / B（影子）'));
  parts.push('</div>');
  parts.push('<div class="mon-runbar"><button type="button" class="btn primary" id="expStart"' + (expState.running?' disabled':'') + '>' + (expState.running?'实验进行中…':'开始实验') + '</button></div>');
  parts.push('<div class="eval-rules">判定规则复用离线评测：期望不要失败 / 包含文字 / 调用工具。</div></div>');
  parts.push('<div class="mon-sec"><h3>历史记录</h3>');
  if (!expState.experiments.length) parts.push('<div class="muted small">尚无实验记录。</div>');
  else {
    for (const e of expState.experiments.slice(0, 30)){
      const active = e.id === expState.selectedId ? ' style="border-color:var(--brand)"' : '';
      parts.push('<div class="exp-item"' + active + ' data-exp="' + esc(e.id) + '" style="cursor:pointer">');
      parts.push('<div class="q">' + esc(e.mode === 'shadow' ? '影子' : 'AB') + ' · ' + esc(e.name || e.query || e.id) + ' <span class="meta">' + esc(e.status||'') + '</span></div>');
      parts.push('<div class="meta">' + esc(e.startedAt||'') + ' · ' + esc((e.query||'').slice(0,80)) + '</div></div>');
    }
    const sel = expState.experiments.find(e => e.id === expState.selectedId) || expState.experiments[0];
    if (sel){
      parts.push('<h3 style="margin-top:14px">详情</h3>');
      parts.push('<div class="meta">主：' + esc(JSON.stringify(sel.primary||{})) + '</div>');
      parts.push('<div class="meta">对比：' + esc(JSON.stringify(sel.variant||{})) + '</div>');
      parts.push('<div class="exp-grid" style="margin-top:10px">');
      parts.push('<div>' + expResultHtml(sel.mode==='shadow'?'正式（主）':'A', sel.primaryResult) + '</div>');
      parts.push('<div>' + expResultHtml(sel.mode==='shadow'?'影子（仅记录）':'B', sel.variantResult) + '</div>');
      parts.push('</div>');
    }
  }
  parts.push('</div></div>');
  box.innerHTML = parts.join('');
  const pc = document.getElementById('expPContract'); if (pc) pc.value = (chat.cfg.contract==='compat'?'compat':'official');
  const vc = document.getElementById('expVContract'); if (vc) vc.value = (chat.cfg.contract==='compat'?'compat':'official');
  expBind();
}

function expBind(){
  const ref = document.getElementById('expRefresh'); if (ref) ref.onclick = () => expLoad();
  const start = document.getElementById('expStart'); if (start) start.onclick = () => expStart();
  document.querySelectorAll('[data-exp]').forEach(el => el.onclick = () => { expState.selectedId = el.getAttribute('data-exp'); expRender(); });
}

async function expStart(){
  if (expState.running) { expToast('已有实验在进行'); return; }
  if (typeof evalsReplayOne !== 'function') { expToast('缺少回放函数'); return; }
  const query = (document.getElementById('expQuery').value || '').trim();
  if (!query) { expToast('请填写问题'); return; }
  const mode = (document.getElementById('expMode').value || 'ab');
  const primary = expCfgFromForm('expP');
  const variant = expCfgFromForm('expV');
  if (!primary.agentCode || !variant.agentCode) { expToast('两组都需要 agentCode'); return; }
  const expectContains = (document.getElementById('expContains').value || '').trim();
  const expectTools = (typeof evalsParseToolsInput==='function') ? evalsParseToolsInput(document.getElementById('expTools').value||'') : [];
  const expectNotFail = !!(document.getElementById('expNotFail') && document.getElementById('expNotFail').checked);
  const item = { id: 'exp-item', query, expectContains, expectTools, expectNotFail };
  const meta = {
    mode, name: (document.getElementById('expName').value||'').trim(), query,
    primary, variant, expectContains, expectTools, expectNotFail, status: 'running',
  };
  expState.running = true; expRender();
  let exp;
  try {
    const created = await expApi('', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(meta) });
    exp = created.experiment; expState.selectedId = exp.id;
  } catch (e) {
    expState.running = false; expToast('创建实验失败：' + e.message); expRender(); return;
  }
  try {
    expToast(mode === 'shadow' ? '先跑主配置…' : '跑 A…');
    const primaryResult = await evalsReplayOne(item, Object.assign({ runId: exp.id + '-p' }, primary));
    expToast(mode === 'shadow' ? '再跑影子配置（仅记录）…' : '跑 B…');
    const variantResult = await evalsReplayOne(item, Object.assign({ runId: exp.id + '-v' }, variant));
    await expApi('/' + encodeURIComponent(exp.id), {
      method:'PATCH', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ primaryResult, variantResult, status:'done', finishedAt: new Date().toISOString() })
    });
    expToast('实验完成');
  } catch (e) {
    try { await expApi('/' + encodeURIComponent(exp.id), { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ status:'error', error: e.message||String(e), finishedAt: new Date().toISOString() }) }); } catch (e2) {}
    expToast('实验失败：' + e.message);
  }
  expState.running = false;
  await expLoad();
}

function initExperiments(){ /* render binds */ }

/* =====================================================================
 * 告警（落在 monitor.json alerts）+ 自动归因建议 + Case 回流评测集
 * ===================================================================== */
const AUTO_ATTR_RULES_HTML = '<div class="eval-rules"><b>自动归因规则（规则建议，非模型）</b>：'
  + '<br>1) 工具列表中有 success===false，或错误/回答文本含工具失败、tool error、调用失败 → 建议「Skill/Tool 调用失败」；'
  + '<br>2) 错误/回答/轨迹文本含上下文、截断、历史对话、context window、session 丢失等明确信号 → 建议「上下文管理异常」；'
  + '<br>3) 拒答、答非所问等无明确程序信号的情况<strong>不</strong>自动判为意图识别，保持待归因并提示人工；'
  + '<br>4) 其余有失败信号但无法归入以上 → 建议「其他 Harness 异常」；完全无信号 → 保持待归因。'
  + '<br>结果仅写在建议字段，人工确认后仍需点保存归因。</div>';

async function monApiAlerts(path, opts){
  return monApi('/alerts' + path, opts);
}

function monAlertTypeFromMessage(msg){
  if (/失败率/.test(msg)) return 'fail_rate';
  if (/耗时/.test(msg)) return 'latency';
  if (/Token|token/.test(msg)) return 'token';
  return 'anomaly';
}

async function monCheckAndRaiseAlerts(opts){
  opts = opts || {};
  if (!monState.samples || !monState.samples.length){
    if (opts.toast) monToast('无样本，跳过告警检查');
    return { insufficient: true, created: [] };
  }
  const anom = monDetectAnomalies(monState.samples);
  if (anom.insufficient){
    if (opts.toast) monToast('样本不足，不生成告警');
    return { insufficient: true, created: [] };
  }
  if (anom.ok){
    if (opts.toast) monToast('未发现异常，无新告警');
    return { insufficient: false, created: [] };
  }
  const alerts = anom.messages.map(m => ({
    type: monAlertTypeFromMessage(m),
    message: m,
    detail: { recent: anom.recent, base: anom.base },
    status: 'open',
    source: opts.source || 'manual',
  }));
  try {
    const js = await monApi('/alerts', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ alerts }) });
    const created = js.alerts || [];
    if (opts.toast) monToast('告警检查完成：本次写入/复用 ' + created.length + ' 条');
    return { insufficient: false, created };
  } catch (e) {
    if (opts.toast) monToast('告警写入失败：' + e.message);
    return { insufficient: false, created: [], error: e.message };
  }
}

function monRenderAlertsSection(parts){
  const alerts = monState.alerts || [];
  parts.push('<div class="mon-sec"><h3>告警记录</h3>');
  parts.push('<div class="mon-rules">告警由异常波动规则生成，仅本机保存，<b>不发送</b>邮件/短信/外部通知。样本不足时不生成。</div>');
  parts.push('<div class="mon-runbar"><button type="button" class="btn small primary" id="monCheckAlerts">手动检查并生成告警</button></div>');
  if (!alerts.length) parts.push('<div class="muted small">暂无告警。</div>');
  else {
    parts.push('<div class="mon-alert-list">');
    for (const a of alerts.slice(0, 30)){
      const cls = a.status === 'acked' ? 'na' : 'bad';
      parts.push('<div class="mon-alert ' + cls + '">');
      parts.push('<div><b>' + esc(a.type||'') + '</b> · ' + esc(a.status||'') + ' · ' + esc(a.createdAt||'') + '</div>');
      parts.push('<div>' + esc(a.message||'') + '</div>');
      if (a.status !== 'acked') parts.push('<div style="margin-top:6px"><button type="button" class="btn small" data-ack-alert="' + esc(a.id) + '">标记已确认</button></div>');
      else if (a.ackedAt) parts.push('<div class="meta">已确认 ' + esc(a.ackedAt) + '</div>');
      parts.push('</div>');
    }
    parts.push('</div>');
  }
  parts.push('</div>');
}

// ---- auto attribution ----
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

async function casesBatchAutoSuggest(){
  const pending = (casesState.items || casesState.cases || []).filter(c => (c.status || 'pending') === 'pending');
  if (!pending.length) { casesToast('没有待归因 Case'); return; }
  let n = 0;
  for (const c of pending){
    try { await casesApplyAutoSuggest(c); n++; } catch (e) { console.warn(e); }
  }
  casesToast('已为 ' + n + ' 条待归因 Case 写入建议');
  await casesLoad(true);
}

async function casesRefluxToSuite(caseIds, suiteId){
  if (!suiteId) throw new Error('请选择评测集');
  await evalsLoad();
  const suite = (evalsState.suites || []).find(s => s.id === suiteId);
  if (!suite) throw new Error('评测集不存在');
  const existing = new Set((suite.items || []).filter(it => it.source === 'case' && it.sourceId).map(it => it.sourceId));
  let added = 0, skipped = 0;
  for (const id of caseIds){
    const c = (casesState.items || casesState.cases || []).find(x => x.id === id);
    if (!c) continue;
    if ((c.status || '') === 'ignored') { skipped++; continue; }
    if ((c.status || '') !== 'attributed') { skipped++; continue; }
    if (existing.has(c.id)) { skipped++; continue; }
    const snap = c.snapshot || {};
    const tools = (snap.tools || []).map(t => t.tool).filter(Boolean);
    // temporarily select suite
    const prev = evalsState.selectedSuiteId;
    evalsState.selectedSuiteId = suiteId;
    try {
      await evalsAddItem({
        query: snap.query || '',
        expectNote: (c.reason || c.note || '') + '（回流 Case ' + c.id + '）',
        expectContains: '',
        expectTools: tools.slice(0, 3),
        expectNotFail: true,
        source: 'case',
        sourceId: c.id,
      });
      existing.add(c.id);
      added++;
    } finally {
      evalsState.selectedSuiteId = prev;
    }
  }
  await evalsLoad();
  return { added, skipped };
}


async function bootApp(){
  try { await loadPageState(); }
  catch (e) { console.warn(e); }
  initTop();
  renderAll();
  initChat();
  if (chat._boot) await chat._boot;
  initSamples();
  initCases();
  initEvals();
  initMonitor();
  initExperiments();
  initViewTabs();
  await loadAgentCatalog();
  window.__pageReady = true;
}
bootApp();
