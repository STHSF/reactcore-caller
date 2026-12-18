# reactcore-caller

本地打开：

```bash
python3 server.py
```

页面在 `frontend/`，服务在 `backend/`。仓库根目录的 `server.py` 只是启动入口。浏览器访问 http://127.0.0.1:8788/ 。调用与对话在这个地址；评测页在 http://127.0.0.1:8788/eval.html 。页面只监听本机。`eval.html` 也是静态文件，没有 `/__api__/` 时只读展示仓库里的示例，不能保存或重跑。

示例数据一开始写在 `data/*.json`，界面上标「示例」，不是线上指标。服务第一次启动时把这些文件种进 SQLite，之后样本、Case、评测、监控和实验都从 `data/history/history.sqlite` 读写。页面设置、调试表单的初始值和后来改过的值也在同一个库，不放进浏览器。

## 对话历史轨迹（SQLite）

数据库用 SQLite。本机 `server.py` 在每次用户对话或调用请求结束后，把这一轮写入数据库。响应先按原样转发给页面；保存失败只记到本服务日志（`会话历史保存失败`），已经成功的对话仍然成功返回。

库文件是 `data/history/history.sqlite`。目录和源码分开；目录不存在时服务会创建。`data/*.json` 只在对应文档还没有入库时作为种子读一次，之后不再当页面的存储。运行时生成的库文件不提交到仓库。

页面通过 `GET /__api__/state` 读取 BASE、当前视图、选中的接口、调试表单和对话设置。库里还没有这些值时，服务先写入和文档样例一致的初始值，再从库里返回。修改后 `PATCH /__api__/state` 写回。重开页面只从数据库恢复，不使用 localStorage、sessionStorage、IndexedDB 或 Cookie。一段对话自己的设置仍在 `conversation.settings_json`；打开这段对话时用它盖过页面上的当前设置。

本机打开页面后，顶部「对话历史」只读查看这个库。会话按保存先后，轮次按 `turn_no`，帧和轨迹行按 `seq`。库文件还不存在时页面显示空状态。

「对话 / Chatbot」左侧是数据库里的对话列表，右侧是对话设置和当前会话，中间是当前对话。当前会话里的统计按这一段对话已有的轮次、轨迹和耗时累计。新对话会立刻写入 `conversation`，之后每一轮仍按原来的方式追加。重开页面后从库里恢复列表、轮次和设置。

写入时机：

- `POST /api/agent/chat`（正式契约）和 `POST /api/agent/chat/compat`（兼容契约）结束时写一轮。包括上游返回错误、流中途出错，以及浏览器中止。请求原文、`traceId`（没有也写）、状态、答案，以及按到达顺序编号的流式帧，都写在这一轮上。同一次对话用请求里的 `sessionId` 归到同一条 `conversation`；兼容契约读 `extend.sessionId`。没有 `sessionId` 时仍为这一轮单独建一条对话。`turn_no` 在请求开始时按发生顺序占位，后一轮只追加。
- 这一轮在页面上结束时，把当时显示的整轮耗时写回 `turn.elapsed_ms`，把每次工具调用的耗时和本轮首字耗时写回 `turn.timings_json`（`tools` 与 `ttftMs`）。刷新后对话页按这些数字显示，不再用重放流式帧的本地时钟重算。流式帧原文不改，更早的轮次不改。没带上的字段留着原来的值。
- 随后经本机代理的 `GET /api/agent/trace/{traceId}` 和 `GET /api/agent/trace/{traceId}/sft` 结束时，按 `traceId` 找到对应轮次，追加一条轨迹快照。`full=true` 记为 `trace_full`，`/sft` 记为 `sft`，其余记为 `trace`。同一次查询再来一次就再追加一条，旧响应留着。JSON 轨迹里的 `messages`、`modelCalls`、`toolCalls`、`rounds` 按数组原来的顺序拆行；`/sft` 的 JSONL 原文整段留在快照的 `body` 里。

目标是：一次对话里的每一轮都留下，历史轮不因为后面又问了一轮而被覆盖或删掉；同一轮内部的流式帧、消息链、模型调用和工具调用，都按原来的顺序保存。接口返回的原文也留下，避免拆字段时丢掉未单独建列的内容。

### 怎么保证完整、按顺序

- `conversation` 是一次对话。`turn.turn_no` 从 1 开始，按发生顺序递增。同一对话里 `turn_no` 唯一，后一轮只追加。
- 没有 `traceId` 的一轮也写入 `turn`，不能因为取不到轨迹就丢掉这一轮。
- `stream_event.seq` 是本轮流式帧的到达顺序，从 0 连续编号。`payload_json` 是该帧原文。
- `trace_snapshot` 保存轨迹接口的原始响应，只追加。同一轮再次查询时新增一条，不覆盖旧响应。`source` 区分 `trace`、`trace_full`（`full=true`）和 `sft`。
- `trace_message`、`model_call`、`tool_call` 分别按对应数组的原下标保存 `seq`，并各自保存该条原文 JSON。
- 若 `historyMode` 为 `full`，后一轮的 `messages` 可能包含历史轮的工具链。按该轮接口返回原样保存，不裁掉其中的历史消息。会话顺序仍以 `turn.turn_no` 为准。
- `session_round` 保存 `full=true` 时的 `rounds[]`，按数组原顺序。
- 工具参数和结果如果只出现在 `messages` 里，保留在 `trace_message.message_json`，不要求 `tool_call` 上必须有这些字段。

回看一次对话时，按 `turn_no` 取出各轮；每一轮内再按 `stream_event.seq` 看当时收到的帧，按 `trace_message.seq`、`model_call.seq`、`tool_call.seq` 看该次快照里的轨迹顺序。

### Schema

```sql
PRAGMA foreign_keys = ON;

-- 一次对话（一个 session）。session_id 缺失时仍用本地 id 留下这次对话。
CREATE TABLE conversation (
  id            TEXT PRIMARY KEY,
  session_id    TEXT,
  user_id       TEXT,
  agent_code    TEXT,
  contract      TEXT,              -- official / compat
  env           TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  settings_json TEXT               -- 对话设置，便于重开页面后恢复
);

CREATE UNIQUE INDEX conversation_session_id
  ON conversation(session_id)
  WHERE session_id IS NOT NULL AND session_id <> '';

-- 对话中的一轮。turn_no 从 1 起，按发生顺序递增，不复用、不重排。
-- 新的一轮只追加，不覆盖、不删除前面的轮。
CREATE TABLE turn (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation(id),
  turn_no         INTEGER NOT NULL CHECK (turn_no >= 1),
  trace_id        TEXT,
  query           TEXT,
  reply           TEXT,
  status          TEXT,            -- success / failure / stopped
  end_reason      TEXT,
  http_status     INTEGER,
  elapsed_ms      INTEGER,         -- 本轮耗时，毫秒；页面显示过的数字会写回，刷新后沿用
  timings_json    TEXT,            -- {"tools":[{"toolUseId","tool","step","durationMs"}], "ttftMs":首字毫秒}
  history_mode    TEXT,            -- pairs / full，有则记录
  request_json    TEXT,            -- 本轮请求原文
  started_at      TEXT,
  ended_at        TEXT,
  saved_at        TEXT NOT NULL,
  UNIQUE (conversation_id, turn_no)
);

CREATE INDEX turn_trace_id ON turn(trace_id);
CREATE INDEX turn_conversation_order ON turn(conversation_id, turn_no);

-- 本轮流式帧，按收到的先后写入 seq，从 0 起连续编号。
-- payload_json 保存该帧原文，不因后续解析而改写。
CREATE TABLE stream_event (
  id            INTEGER PRIMARY KEY,
  turn_id       TEXT NOT NULL REFERENCES turn(id),
  seq           INTEGER NOT NULL CHECK (seq >= 0),
  event_name    TEXT,
  payload_json  TEXT NOT NULL,
  received_at   TEXT,
  UNIQUE (turn_id, seq)
);

-- 轨迹接口的原始响应，只追加。
-- 同一轮再次取回时新增一条，不覆盖旧响应，避免后一次不完整的结果冲掉先前完整内容。
CREATE TABLE trace_snapshot (
  id            INTEGER PRIMARY KEY,
  turn_id       TEXT NOT NULL REFERENCES turn(id),
  fetched_at    TEXT NOT NULL,
  source        TEXT NOT NULL,     -- trace / trace_full / sft
  http_status   INTEGER,
  request_query TEXT,              -- 例如 extras、full
  body          TEXT NOT NULL      -- 响应原文；/sft 为 JSONL 原文
);

CREATE INDEX trace_snapshot_turn ON trace_snapshot(turn_id, fetched_at, id);

-- 某次轨迹响应里的 messages，按数组下标保存 seq。
-- 后一轮 messages 若含历史轮内容，按接口返回原样保存，不裁掉历史。
CREATE TABLE trace_message (
  id            INTEGER PRIMARY KEY,
  snapshot_id   INTEGER NOT NULL REFERENCES trace_snapshot(id),
  turn_id       TEXT NOT NULL REFERENCES turn(id),
  seq           INTEGER NOT NULL CHECK (seq >= 0),
  role          TEXT,
  tool_call_id  TEXT,
  message_json  TEXT NOT NULL,
  UNIQUE (snapshot_id, seq)
);

CREATE INDEX trace_message_turn ON trace_message(turn_id, snapshot_id, seq);

-- modelCalls，按数组原顺序保存 seq。
CREATE TABLE model_call (
  id            INTEGER PRIMARY KEY,
  snapshot_id   INTEGER NOT NULL REFERENCES trace_snapshot(id),
  turn_id       TEXT NOT NULL REFERENCES turn(id),
  seq           INTEGER NOT NULL CHECK (seq >= 0),
  step          INTEGER,
  model         TEXT,
  start_time    TEXT,
  end_time      TEXT,
  call_json     TEXT NOT NULL,
  UNIQUE (snapshot_id, seq)
);

-- toolCalls，按数组原顺序保存 seq。参数和结果若只在 messages 中，仍保留在对应 message_json。
CREATE TABLE tool_call (
  id            INTEGER PRIMARY KEY,
  snapshot_id   INTEGER NOT NULL REFERENCES trace_snapshot(id),
  turn_id       TEXT NOT NULL REFERENCES turn(id),
  seq           INTEGER NOT NULL CHECK (seq >= 0),
  tool          TEXT,
  tool_call_id  TEXT,
  success       INTEGER,
  call_json     TEXT NOT NULL,
  UNIQUE (snapshot_id, seq)
);

-- full=true 返回的 rounds[]，按数组原顺序保存。
CREATE TABLE session_round (
  id            INTEGER PRIMARY KEY,
  snapshot_id   INTEGER NOT NULL REFERENCES trace_snapshot(id),
  conversation_id TEXT NOT NULL REFERENCES conversation(id),
  seq           INTEGER NOT NULL CHECK (seq >= 0),
  trace_id      TEXT,
  turn_no       INTEGER,
  round_json    TEXT NOT NULL,
  UNIQUE (snapshot_id, seq)
);

-- 页面设置和调试表单。页面只从这里读，不写浏览器存储。
CREATE TABLE app_pref (
  key         TEXT PRIMARY KEY,
  value_json  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- 样本、Case、评测、监控、实验。JSON 文件只作首次种子。
CREATE TABLE page_document (
  name        TEXT PRIMARY KEY,
  body_json   TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
```
