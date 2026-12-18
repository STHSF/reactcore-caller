#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把对话请求、轨迹和页面数据写入 SQLite。

库文件在 data/history/history.sqlite，与源码分开。data/*.json 只在对应文档
第一次入库时作为种子。页面设置不写入浏览器。
对话写入失败只记日志，由 server.py 吞掉，不改变已经返回给页面的响应。

写入时机：
  - POST /api/agent/chat 与 POST /api/agent/chat/compat 结束（含上游失败、浏览器中止）
  - 页面把当时显示的整轮耗时、工具耗时和首字耗时写回对应 turn（不改帧原文）
  - GET /api/agent/trace/{traceId} 与 /sft 结束，按 traceId 追加一条快照
"""
import calendar
import codecs
import json
import os
import sqlite3
import sys
import threading
import time
import uuid
from datetime import datetime
from urllib.parse import unquote, urlsplit, urlunsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HISTORY_DIR = os.path.join(ROOT, "data", "history")
HISTORY_DB = os.path.join(HISTORY_DIR, "history.sqlite")

# 与 README 中的设计一致。执行时加上 IF NOT EXISTS，以便重复启动。
SCHEMA_SQL = """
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
"""

_SECRET_PARTS = ("password", "passwd", "db_pass", "dbpass")
_lock = threading.Lock()
_conn = None


def log_failure(where, exc):
    sys.stderr.write("[caller] 会话历史保存失败（%s）：%s: %s\n" % (where, type(exc).__name__, exc))


def _now_iso():
    t = time.time()
    lt = time.localtime(t)
    off = -time.timezone if lt.tm_isdst == 0 else -time.altzone
    sign = "+" if off >= 0 else "-"
    oh, om = divmod(abs(int(off)) // 60, 60)
    return time.strftime("%Y-%m-%dT%H:%M:%S", lt) + ("%s%02d:%02d" % (sign, oh, om))


def _now_iso_ms():
    """流式帧到达时间，保留毫秒，用来计算工具调用间隔。"""
    t = time.time()
    lt = time.localtime(t)
    off = -time.timezone if lt.tm_isdst == 0 else -time.altzone
    sign = "+" if off >= 0 else "-"
    oh, om = divmod(abs(int(off)) // 60, 60)
    ms = int((t % 1) * 1000)
    if ms > 999:
        ms = 999
    return time.strftime("%Y-%m-%dT%H:%M:%S", lt) + (".%03d%s%02d:%02d" % (ms, sign, oh, om))


def _executable_schema(sql):
    return (
        sql.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
        .replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ")
        .replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ")
    )


def _connect():
    os.makedirs(HISTORY_DIR, exist_ok=True)
    conn = sqlite3.connect(HISTORY_DB, timeout=30, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL").fetchone()
    conn.executescript(_executable_schema(SCHEMA_SQL))
    _migrate(conn)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _migrate(conn):
    cols = [row[1] for row in conn.execute("PRAGMA table_info(conversation)")]
    if cols and "settings_json" not in cols:
        conn.execute("ALTER TABLE conversation ADD COLUMN settings_json TEXT")
    turn_cols = [row[1] for row in conn.execute("PRAGMA table_info(turn)")]
    if turn_cols and "timings_json" not in turn_cols:
        conn.execute("ALTER TABLE turn ADD COLUMN timings_json TEXT")


def init():
    """创建目录和表。可重复调用。"""
    with _lock:
        conn = _db()
        _ensure_prefs(conn)


DEFAULT_BASE = "http://10.187.144.41:9090/znkf-reactcore"
DEFAULT_ENV = "test"
DEFAULT_VIEW = "debug"
DEFAULT_EP = "official"
DEFAULT_EVAL_VIEW = "overview"
DEFAULT_SAMPLE = {
    "query": "一句话:水在标准大气压下多少度沸腾?",
    "officialTrace": "01M9C9XKZMYK0CJAMDV903XN1N",
    "sftTrace": "01M9CV8JBY78330VX0NY1W4V7M",
}
_MCP_INIT = json.dumps({
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "ops", "version": "1"},
    },
}, ensure_ascii=False, indent=2)
_MCP_LIST = json.dumps({
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/list",
    "params": {},
}, ensure_ascii=False, indent=2)
DEFAULT_CHAT = {
    "contract": "official",
    "sessionId": "deploy-check-1",
    "userId": "ops",
    "agentCode": "lingxi",
    "channel": "handover",
    "systemPrompt": "",
    "skills": "",
    "extend": '{"max_rounds":3}',
    "thinking": "",
    "historyMode": "",
    "historyTurns": "",
    "maxSteps": "",
    "modelId": "",
    "showThinking": "",
    "traceFull": False,
    "mockSlow": False,
    "mockError": False,
    "mockScenario": "",
    "mockTrace404": False,
    "mockTraceLate": False,
    "mockTrace503": False,
}
DEFAULT_FORMS = {
    "official": {
        "query": DEFAULT_SAMPLE["query"], "sessionId": "deploy-check-1", "userId": "ops",
        "agentCode": "lingxi", "systemPrompt": "", "skills": "", "extensions": "",
        "maxSteps": "", "modelId": "", "showThinking": "", "thinking": "", "historyMode": "",
        "historyTurns": "", "mockSlow": False, "mockError": False, "mockScenario": "",
    },
    "compat": {
        "agentId": "lingxi-guard", "userId": "ops", "channel": "handover",
        "text": DEFAULT_SAMPLE["query"], "extend": '{"max_rounds":3}',
        "mockSlow": False, "mockScenario": "",
    },
    "cancel": {"traceId": DEFAULT_SAMPLE["officialTrace"], "mockScenario": ""},
    "trace": {"traceId": DEFAULT_SAMPLE["officialTrace"], "extras": "", "full": "", "mockScenario": ""},
    "sft": {"traceId": DEFAULT_SAMPLE["sftTrace"], "extras": "", "mockScenario": ""},
    "preview": {
        "agentCode": "lingxi", "query": "水沸腾多少度", "system": "", "skills": "",
        "mode": "base", "mockDisabled": False, "mockScenario": "",
    },
    "metrics": {"mockScenario": ""},
    "sessions": {"userId": "", "limit": "30", "mockScenario": ""},
    "agents": {"mockScenario": ""},
    "feedback": {
        "method": "GET",
        "body": '{\n  "traceId": "01M9CV8JBY78330VX0NY1W4V7M",\n  "vote": "down",\n  "issue": "回答没有引用出处"\n}',
        "mockScenario": "",
    },
    "mcp": {
        "group": "refer", "sessionId": "", "mockGateway": False, "mockScenario": "",
        "initBody": _MCP_INIT, "listBody": _MCP_LIST,
    },
}
PAGE_VIEWS = ("debug", "chat", "history")
EVAL_VIEWS = ("overview", "observe", "offline", "online", "cases")
ENDPOINT_IDS = (
    "official", "compat", "cancel", "trace", "sft", "preview", "metrics",
    "sessions", "agents", "feedback", "mcp",
)
CHAT_KEYS = tuple(DEFAULT_CHAT.keys())
PAGE_DOCUMENTS = ("samples", "cases", "evals", "monitor", "experiments")
_PREF_DEFAULTS = (
    ("base", DEFAULT_BASE),
    ("env", DEFAULT_ENV),
    ("view", DEFAULT_VIEW),
    ("ep", DEFAULT_EP),
    ("chat", DEFAULT_CHAT),
    ("forms", DEFAULT_FORMS),
    ("eval_view", DEFAULT_EVAL_VIEW),
)


def _reject_secrets(obj):
    if isinstance(obj, dict):
        for key, value in obj.items():
            lk = str(key).lower().replace("-", "_")
            if any(part in lk for part in _SECRET_PARTS):
                raise ValueError("不能保存连接口令")
            if isinstance(value, str) and (("Root" + "@") in value and ("12" + "3456") in value):
                raise ValueError("不能保存连接口令")
            _reject_secrets(value)
    elif isinstance(obj, list):
        for value in obj:
            _reject_secrets(value)


def _json_copy(obj):
    return json.loads(json.dumps(obj, ensure_ascii=False))


def _pref_map(conn):
    out = {}
    for row in conn.execute("SELECT key, value_json FROM app_pref"):
        try:
            out[row["key"]] = json.loads(row["value_json"])
        except (TypeError, json.JSONDecodeError):
            out[row["key"]] = None
    return out


def _ensure_prefs(conn):
    now = _now_iso()
    for key, value in _PREF_DEFAULTS:
        conn.execute(
            """INSERT INTO app_pref (key, value_json, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(key) DO NOTHING""",
            (key, json.dumps(value, ensure_ascii=False), now),
        )


def _put_pref(conn, key, value, now):
    conn.execute(
        """INSERT INTO app_pref (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at""",
        (key, json.dumps(value, ensure_ascii=False), now),
    )


def _state_from_map(data):
    chat = data.get("chat") if isinstance(data.get("chat"), dict) else _json_copy(DEFAULT_CHAT)
    forms = data.get("forms") if isinstance(data.get("forms"), dict) else _json_copy(DEFAULT_FORMS)
    return {
        "base": data.get("base") or DEFAULT_BASE,
        "env": data.get("env") or DEFAULT_ENV,
        "view": data.get("view") if data.get("view") in PAGE_VIEWS else DEFAULT_VIEW,
        "ep": data.get("ep") if data.get("ep") in ENDPOINT_IDS else DEFAULT_EP,
        "chat": chat,
        "forms": forms,
        "evalView": data.get("eval_view") if data.get("eval_view") in EVAL_VIEWS else DEFAULT_EVAL_VIEW,
        "defaults": {
            "base": DEFAULT_BASE,
            "env": DEFAULT_ENV,
            "view": DEFAULT_VIEW,
            "ep": DEFAULT_EP,
            "chat": _json_copy(DEFAULT_CHAT),
            "forms": _json_copy(DEFAULT_FORMS),
            "sample": _json_copy(DEFAULT_SAMPLE),
            "evalView": DEFAULT_EVAL_VIEW,
        },
    }


def read_page_state():
    """读出页面设置。库里还没有时先写入初始值，再从库里返回。"""
    with _lock:
        conn = _db()
        _ensure_prefs(conn)
        return _state_from_map(_pref_map(conn))


def _clean_chat(incoming, current):
    if not isinstance(incoming, dict):
        raise ValueError("chat 必须是对象")
    _reject_secrets(incoming)
    merged = _json_copy(current if isinstance(current, dict) else DEFAULT_CHAT)
    for key in CHAT_KEYS:
        if key not in incoming:
            continue
        value = incoming[key]
        if key in ("traceFull", "mockSlow", "mockError", "mockTrace404", "mockTraceLate", "mockTrace503"):
            merged[key] = bool(value)
        elif key == "contract":
            merged[key] = value if value in ("official", "compat") else "official"
        elif value is None:
            merged[key] = ""
        else:
            merged[key] = str(value)[:20000]
    return merged


def _clean_forms(incoming, current):
    if not isinstance(incoming, dict):
        raise ValueError("forms 必须是对象")
    _reject_secrets(incoming)
    merged = _json_copy(current if isinstance(current, dict) else DEFAULT_FORMS)
    for ep in ENDPOINT_IDS:
        fields = incoming.get(ep)
        if not isinstance(fields, dict):
            continue
        slot = merged.get(ep) if isinstance(merged.get(ep), dict) else {}
        for key, value in fields.items():
            if not isinstance(key, str) or len(key) > 80:
                continue
            if isinstance(value, bool):
                slot[key] = value
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                slot[key] = value
            elif value is None:
                slot[key] = ""
            else:
                slot[key] = str(value)[:20000]
        merged[ep] = slot
    return merged


def update_page_state(patch):
    """按字段合并页面设置。未提交的字段保持库里的值。"""
    if not isinstance(patch, dict):
        raise ValueError("请求体必须是对象")
    _reject_secrets(patch)
    with _lock:
        conn = _db()
        _ensure_prefs(conn)
        current = _pref_map(conn)
        pending = []
        if "base" in patch:
            base = str(patch.get("base") or "").strip()
            if not base or len(base) > 2000:
                raise ValueError("BASE 不合法")
            pending.append(("base", base))
        if "env" in patch:
            env = str(patch.get("env") or "").strip()
            if not env or len(env) > 40:
                raise ValueError("环境不合法")
            pending.append(("env", env))
        if "view" in patch:
            view = patch.get("view")
            if view not in PAGE_VIEWS:
                raise ValueError("页面不合法")
            pending.append(("view", view))
        if "ep" in patch:
            ep = patch.get("ep")
            if ep not in ENDPOINT_IDS:
                raise ValueError("接口不合法")
            pending.append(("ep", ep))
        if "evalView" in patch:
            view = patch.get("evalView")
            if view not in EVAL_VIEWS:
                raise ValueError("评测页不合法")
            pending.append(("eval_view", view))
        if "chat" in patch:
            pending.append(("chat", _clean_chat(patch.get("chat"), current.get("chat"))))
        if "forms" in patch:
            pending.append(("forms", _clean_forms(patch.get("forms"), current.get("forms"))))
        now = _now_iso()
        for key, value in pending:
            _put_pref(conn, key, value, now)
        return _state_from_map(_pref_map(conn))


def load_page_document(name, seed_loader):
    """读一份页面文档。库里没有时用种子写入后再返回。"""
    if name not in PAGE_DOCUMENTS:
        raise ValueError("未知页面文档")
    with _lock:
        conn = _db()
        row = conn.execute(
            "SELECT body_json FROM page_document WHERE name = ?",
            (name,),
        ).fetchone()
        if row is not None:
            try:
                obj = json.loads(row["body_json"])
            except (TypeError, json.JSONDecodeError):
                obj = None
            if isinstance(obj, dict):
                return obj
        body = seed_loader() if seed_loader else {}
        if not isinstance(body, dict):
            body = {}
        _reject_secrets(body)
        now = _now_iso()
        conn.execute(
            """INSERT INTO page_document (name, body_json, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(name) DO UPDATE SET
                 body_json = excluded.body_json,
                 updated_at = excluded.updated_at""",
            (name, json.dumps(body, ensure_ascii=False), now),
        )
        return body


def save_page_document(name, body):
    if name not in PAGE_DOCUMENTS:
        raise ValueError("未知页面文档")
    if not isinstance(body, dict):
        raise ValueError("页面文档必须是对象")
    _reject_secrets(body)
    now = _now_iso()
    with _lock:
        conn = _db()
        conn.execute(
            """INSERT INTO page_document (name, body_json, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(name) DO UPDATE SET
                 body_json = excluded.body_json,
                 updated_at = excluded.updated_at""",
            (name, json.dumps(body, ensure_ascii=False), now),
        )


def close():
    global _conn
    with _lock:
        if _conn is not None:
            try:
                _conn.close()
            except sqlite3.Error:
                pass
            _conn = None


def _db():
    global _conn
    if _conn is None:
        _conn = _connect()
    return _conn


def _is_secret_key(key):
    lk = str(key).lower().replace("-", "_")
    return any(part in lk for part in _SECRET_PARTS)


def _redact(value):
    changed = False
    if isinstance(value, dict):
        out = {}
        for key, item in value.items():
            if _is_secret_key(key):
                out[key] = ""
                changed = True
            else:
                cleaned, child_changed = _redact(item)
                out[key] = cleaned
                changed = changed or child_changed
        return out, changed
    if isinstance(value, list):
        out = []
        for item in value:
            cleaned, child_changed = _redact(item)
            out.append(cleaned)
            changed = changed or child_changed
        return out, changed
    return value, False


def _request_text(body):
    if not body:
        return None
    text = body.decode("utf-8", "replace")
    try:
        obj = json.loads(text)
    except json.JSONDecodeError:
        return text
    cleaned, changed = _redact(obj)
    if not changed:
        return text
    return json.dumps(cleaned, ensure_ascii=False)


def _loads(text):
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def _as_int(value):
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _text_or_none(value):
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _public_base(base):
    try:
        parts = urlsplit((base or "").strip())
    except ValueError:
        return None
    if not parts.scheme or not parts.hostname:
        return None
    host = parts.hostname
    if parts.port:
        host = "%s:%s" % (host, parts.port)
    return urlunsplit((parts.scheme, host, parts.path or "", "", ""))


def _body_obj(body):
    if not body:
        return None
    obj = _loads(body.decode("utf-8", "replace"))
    return obj if isinstance(obj, dict) else None


def _session_id(obj, contract):
    if not isinstance(obj, dict):
        return None
    if contract == "compat":
        extend = obj.get("extend") if isinstance(obj.get("extend"), dict) else {}
        return _text_or_none(extend.get("sessionId") or obj.get("sessionId"))
    return _text_or_none(obj.get("sessionId"))


def _user_id(obj):
    if not isinstance(obj, dict):
        return None
    return _text_or_none(obj.get("userId"))


def _agent_code(obj, contract):
    if not isinstance(obj, dict):
        return None
    if contract == "compat":
        return _text_or_none(obj.get("agentId") or obj.get("agentCode"))
    return _text_or_none(obj.get("agentCode") or obj.get("agentId"))


def _history_mode(obj):
    if not isinstance(obj, dict):
        return None
    profile = obj.get("profile") if isinstance(obj.get("profile"), dict) else {}
    extend = obj.get("extend") if isinstance(obj.get("extend"), dict) else {}
    return _text_or_none(profile.get("historyMode") or extend.get("historyMode") or obj.get("historyMode"))


def _query_text(obj):
    if not isinstance(obj, dict):
        return None
    if _text_or_none(obj.get("query")):
        return str(obj.get("query"))
    inputs = obj.get("inputs")
    if isinstance(inputs, list):
        for item in inputs:
            if isinstance(item, dict) and item.get("type", "text") == "text" and item.get("text"):
                return str(item.get("text"))
    return None


def classify(method, rest):
    """识别需要落库的代理路径。其他路径返回 None。"""
    path, _, query = (rest or "").partition("?")
    path = unquote(path)
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/")
    method = (method or "").upper()
    if method == "POST" and path == "/api/agent/chat":
        return {"kind": "chat", "contract": "official", "trace_id": None, "query": query}
    if method == "POST" and path == "/api/agent/chat/compat":
        return {"kind": "chat", "contract": "compat", "trace_id": None, "query": query}
    prefix = "/api/agent/trace/"
    if method == "GET" and path.startswith(prefix):
        tail = path[len(prefix):]
        if tail.endswith("/sft"):
            trace_id = tail[: -len("/sft")].strip("/")
            kind = "sft"
        else:
            trace_id = tail.strip("/")
            kind = "trace"
        if trace_id and "/" not in trace_id:
            return {"kind": kind, "contract": None, "trace_id": trace_id, "query": query}
    return None


def _trace_source(kind, query):
    if kind == "sft":
        return "sft"
    for part in (query or "").split("&"):
        name, _, value = part.partition("=")
        if name == "full" and value.strip().lower() in ("1", "true", "yes"):
            return "trace_full"
    return "trace"


def _begin_transaction(conn):
    conn.execute("BEGIN IMMEDIATE")


def _rollback(conn):
    try:
        conn.execute("ROLLBACK")
    except sqlite3.Error:
        pass


class ProxyCapture:
    """缓冲一次代理响应，结束后写入。流式转发本身不依赖这里成功。"""

    def __init__(self, spec, body, upstream_base):
        self.kind = spec["kind"]
        self.contract = spec.get("contract")
        self.path_trace_id = spec.get("trace_id")
        self.request_query = spec.get("query") or None
        self.upstream_base = upstream_base
        self.body = body
        self.turn_id = None
        self.conversation_id = None
        self.trace_id = None
        self.t0 = time.monotonic()
        self.started_at = _now_iso()
        self._raw = bytearray()
        self._pending = ""
        self._hold_cr = False
        self.frames = []
        self._trace_noted = False
        self._finished = False
        self._decoder_obj = None

    def feed(self, chunk):
        if not chunk:
            return
        if self.kind == "chat":
            self._feed_chat(chunk)
        else:
            self._raw.extend(chunk)

    def finish(self, http_status, aborted):
        if self._finished:
            return
        self._finished = True
        if self.kind == "chat":
            self._finish_chat(http_status, aborted)
        else:
            text = self._raw.decode("utf-8", "replace") if self._raw else ""
            save_trace_response(
                self.path_trace_id,
                _trace_source(self.kind, self.request_query),
                http_status,
                self.request_query,
                text,
            )

    def _decoder(self):
        if self._decoder_obj is None:
            self._decoder_obj = codecs.getincrementaldecoder("utf-8")("replace")
        return self._decoder_obj

    def _feed_chat(self, chunk):
        self._push_text(self._decoder().decode(chunk))

    def _push_text(self, text):
        if self._hold_cr:
            text = "\r" + text
            self._hold_cr = False
        if text.endswith("\r"):
            self._hold_cr = True
            text = text[:-1]
        self._pending += text.replace("\r\n", "\n").replace("\r", "\n")
        while True:
            idx = self._pending.find("\n\n")
            if idx < 0:
                break
            block = self._pending[:idx]
            self._pending = self._pending[idx + 2:]
            if block.strip() == "":
                continue
            self._add_frame(block + "\n\n")

    def _add_frame(self, raw):
        received_at = _now_iso_ms()
        event, data, sse_id = _frame_parts(raw)
        self.frames.append({
            "raw": raw,
            "event": event,
            "data": data,
            "sse_id": sse_id,
            "received_at": received_at,
        })
        if self._trace_noted:
            return
        trace_id = _trace_id_from_frame(self.contract, event, data, sse_id)
        if not trace_id:
            return
        self.trace_id = trace_id
        self._trace_noted = True
        if self.turn_id:
            _note_trace_id(self.turn_id, trace_id)

    def _flush_pending(self):
        if hasattr(self, "_decoder_obj") and self._decoder_obj is not None:
            tail = self._decoder_obj.decode(b"", True)
            if tail:
                self._push_text(tail)
        if self._hold_cr:
            self._pending += "\n"
            self._hold_cr = False
        leftover = self._pending
        self._pending = ""
        if leftover.strip():
            if not leftover.endswith("\n\n"):
                leftover += "\n\n"
            self._add_frame(leftover)

    def _finish_chat(self, http_status, aborted):
        self._flush_pending()
        if self.turn_id is None:
            return
        summary = _summarize_frames(self.contract, self.frames)
        if summary.get("trace_id") and not self.trace_id:
            self.trace_id = summary["trace_id"]
        status, end_reason = _turn_status(aborted, http_status, summary)
        elapsed_ms = int((time.monotonic() - self.t0) * 1000)
        tool_timings = _tool_timings_from_frames(self.frames)
        timings_json = json.dumps({"tools": tool_timings}, ensure_ascii=False) if tool_timings else None
        now = _now_iso()
        frames = self.frames
        if not frames and self._raw:
            frames = [{
                "raw": self._raw.decode("utf-8", "replace"),
                "event": "",
                "received_at": now,
            }]
        with _lock:
            conn = _db()
            _begin_transaction(conn)
            try:
                # 用户已明确停止时，后到的 failure/incomplete 不能把 stopped 盖掉。
                # success 和真正的失败原因仍然可以写入。
                conn.execute(
                    """UPDATE turn SET
                         trace_id = COALESCE(?, trace_id),
                         reply = ?,
                         status = CASE
                           WHEN status = 'stopped' AND ? = 'failure' AND ? = 'incomplete' THEN status
                           ELSE ?
                         END,
                         end_reason = CASE
                           WHEN status = 'stopped' AND ? = 'failure' AND ? = 'incomplete' THEN end_reason
                           ELSE ?
                         END,
                         http_status = ?,
                         elapsed_ms = COALESCE(elapsed_ms, ?),
                         timings_json = COALESCE(timings_json, ?),
                         ended_at = ?,
                         saved_at = ?
                       WHERE id = ?""",
                    (
                        self.trace_id,
                        summary.get("reply"),
                        status,
                        end_reason,
                        status,
                        status,
                        end_reason,
                        end_reason,
                        http_status,
                        elapsed_ms,
                        timings_json,
                        now,
                        now,
                        self.turn_id,
                    ),
                )
                conn.executemany(
                    """INSERT INTO stream_event (turn_id, seq, event_name, payload_json, received_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    [
                        (
                            self.turn_id,
                            seq,
                            frame.get("event") or None,
                            frame.get("raw") or "",
                            frame.get("received_at") or now,
                        )
                        for seq, frame in enumerate(frames)
                    ],
                )
                conn.execute("COMMIT")
            except Exception:
                _rollback(conn)
                raise


def begin_proxy(method, rest, body, upstream_base):
    """对话请求先占一个 turn_no。轨迹请求只记录路径，结束时再追加。"""
    spec = classify(method, rest)
    if spec is None:
        return None
    capture = ProxyCapture(spec, body, upstream_base)
    if spec["kind"] != "chat":
        return capture
    obj = _body_obj(body)
    now = capture.started_at
    session_id = _session_id(obj, spec["contract"])
    user_id = _user_id(obj)
    agent_code = _agent_code(obj, spec["contract"])
    history_mode = _history_mode(obj)
    query = _query_text(obj)
    request_json = _request_text(body)
    env = _public_base(upstream_base)
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            conversation_id = _ensure_conversation(
                conn, session_id, user_id, agent_code, spec["contract"], env, now,
            )
            turn_no = conn.execute(
                "SELECT COALESCE(MAX(turn_no), 0) + 1 AS n FROM turn WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchone()["n"]
            turn_id = "turn-" + uuid.uuid4().hex
            conn.execute(
                """INSERT INTO turn (
                     id, conversation_id, turn_no, trace_id, query, reply, status, end_reason,
                     http_status, elapsed_ms, history_mode, request_json, started_at, ended_at, saved_at
                   ) VALUES (?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, ?)""",
                (turn_id, conversation_id, int(turn_no), query, history_mode, request_json, now, now),
            )
            conn.execute("COMMIT")
        except Exception:
            _rollback(conn)
            raise
    capture.turn_id = turn_id
    capture.conversation_id = conversation_id
    return capture


def _ensure_conversation(conn, session_id, user_id, agent_code, contract, env, now):
    if session_id:
        row = conn.execute(
            "SELECT id FROM conversation WHERE session_id = ?",
            (session_id,),
        ).fetchone()
        if row is not None:
            conn.execute(
                """UPDATE conversation
                     SET user_id = COALESCE(?, user_id),
                         agent_code = COALESCE(?, agent_code),
                         contract = COALESCE(?, contract),
                         env = COALESCE(?, env),
                         updated_at = ?
                   WHERE id = ?""",
                (user_id, agent_code, contract, env, now, row["id"]),
            )
            return row["id"]
    conversation_id = "conv-" + uuid.uuid4().hex
    conn.execute(
        """INSERT INTO conversation (
             id, session_id, user_id, agent_code, contract, env, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (conversation_id, session_id, user_id, agent_code, contract, env, now, now),
    )
    return conversation_id


def _note_trace_id(turn_id, trace_id):
    try:
        with _lock:
            conn = _db()
            conn.execute(
                "UPDATE turn SET trace_id = ? WHERE id = ? AND (trace_id IS NULL OR trace_id = '')",
                (trace_id, turn_id),
            )
    except Exception as exc:
        log_failure("trace_id", exc)


def _frame_parts(raw):
    event = ""
    data_lines = []
    sse_id = None
    for line in raw.split("\n"):
        if line == "" or line.startswith(":"):
            continue
        if line.startswith("event:"):
            event = line[6:]
            if event.startswith(" "):
                event = event[1:]
        elif line.startswith("data:"):
            value = line[5:]
            if value.startswith(" "):
                value = value[1:]
            data_lines.append(value)
        elif line.startswith("id:"):
            value = line[3:]
            if value.startswith(" "):
                value = value[1:]
            if "\0" not in value:
                sse_id = value
    return event, "\n".join(data_lines), sse_id


def _trace_id_from_frame(contract, event, data, sse_id):
    obj = _loads(data)
    if contract == "compat":
        if sse_id:
            return sse_id
        if isinstance(obj, dict) and obj.get("traceId"):
            return _text_or_none(obj.get("traceId"))
        return None
    if isinstance(obj, dict) and obj.get("traceId"):
        return _text_or_none(obj.get("traceId"))
    if event == "accepted" and isinstance(obj, dict):
        return _text_or_none(obj.get("traceId"))
    return None


def _summarize_frames(contract, frames):
    summary = {"reply": None, "trace_id": None}
    for frame in frames:
        event = frame.get("event") or ""
        data = frame.get("data") or ""
        sse_id = frame.get("sse_id")
        trace_id = _trace_id_from_frame(contract, event, data, sse_id)
        if trace_id and not summary["trace_id"]:
            summary["trace_id"] = trace_id
        obj = _loads(data)
        if contract == "compat":
            if event == "execution_terminal" and isinstance(obj, dict):
                summary["outcome"] = obj.get("outcome")
                continue
            if data.startswith("finish:"):
                summary["saw_finish"] = True
                env = _loads(data[len("finish:"):].strip())
                reply = _compat_reply(env)
                if reply is not None:
                    summary["reply"] = reply
            continue
        ev = event or "message"
        if ev == "done":
            summary["saw_done"] = True
            if isinstance(obj, dict) and "answer" in obj:
                answer = obj.get("answer")
                summary["reply"] = "" if answer is None else str(answer)
            elif data:
                summary["reply"] = data
        elif ev == "error":
            summary["saw_error"] = True
            if isinstance(obj, dict) and obj.get("message") is not None:
                summary["error_message"] = str(obj.get("message"))
            elif data:
                summary["error_message"] = data
    return summary


def _compat_reply(env):
    if not isinstance(env, dict):
        return None
    data = env.get("data")
    if not isinstance(data, dict):
        return None
    inner = data.get("data")
    if not isinstance(inner, dict) or inner.get("readMessage") is None:
        return None
    return str(inner.get("readMessage"))


def _turn_status(aborted, http_status, summary):
    if aborted:
        return "stopped", "cancelled"
    if http_status is None or http_status >= 400:
        return "failure", "http_%s" % (http_status if http_status is not None else "error")
    outcome = summary.get("outcome")
    if outcome and str(outcome).upper() not in ("SUCCEEDED", "SUCCESS", "COMPLETED"):
        return "failure", str(outcome)
    if summary.get("saw_error") and not summary.get("saw_done"):
        return "failure", (summary.get("error_message") or "error")[:500]
    if summary.get("saw_done") or summary.get("saw_finish") or outcome:
        return "success", "finished"
    if http_status and 200 <= http_status < 300:
        return "failure", "incomplete"
    return "failure", "incomplete"


_MAX_ELAPSED_MS = 24 * 60 * 60 * 1000


def _epoch_ms(text):
    """把带时区的 ISO 时间换成毫秒。解析不了时返回 None。"""
    if not isinstance(text, str) or not text:
        return None
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    try:
        epoch = calendar.timegm(dt.utctimetuple())
    except (OverflowError, ValueError):
        return None
    return epoch * 1000 + (dt.microsecond // 1000)


def _bounded_ms(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and value != value:  # NaN
        return None
    n = int(round(value))
    if n < 0 or n > _MAX_ELAPSED_MS:
        return None
    return n


def _tool_key(obj):
    tool_use_id = _text_or_none(obj.get("toolUseId") or obj.get("tool_use_id"))
    step = obj.get("step")
    step_i = step if isinstance(step, int) and not isinstance(step, bool) else None
    if tool_use_id:
        return tool_use_id, tool_use_id, step_i
    return "%s#%s" % (obj.get("tool") or "", "" if step_i is None else step_i), "", step_i


def _tool_timings_from_frames(frames):
    """用相邻 tool_start / tool_end 的到达时间得到工具耗时。没有成对的帧不记。"""
    pending = {}
    tools = []
    for frame in frames or []:
        event = frame.get("event") or ""
        if event not in ("tool_start", "tool_end"):
            continue
        obj = _loads(frame.get("data") or "")
        if not isinstance(obj, dict):
            continue
        key, tool_use_id, step_i = _tool_key(obj)
        ts = _epoch_ms(frame.get("received_at"))
        if event == "tool_start":
            pending[key] = {"ts": ts, "obj": obj, "toolUseId": tool_use_id, "step": step_i}
            continue
        start = pending.get(key)
        if not start or start.get("ts") is None or ts is None:
            continue
        dur = _bounded_ms(ts - start["ts"])
        if dur is None:
            continue
        tools.append({
            "toolUseId": tool_use_id or start["toolUseId"] or "",
            "tool": _text_or_none(obj.get("tool") or start["obj"].get("tool")) or "",
            "step": step_i if step_i is not None else start["step"],
            "durationMs": dur,
        })
        if len(tools) >= 50:
            break
    return tools


def _clean_tool_timings(tools):
    if tools is None:
        return []
    if not isinstance(tools, list):
        raise ValueError("tools 必须是数组")
    cleaned = []
    for item in tools[:50]:
        if not isinstance(item, dict):
            continue
        dur = _bounded_ms(item.get("durationMs"))
        if dur is None:
            continue
        step = item.get("step")
        step_i = step if isinstance(step, int) and not isinstance(step, bool) else None
        cleaned.append({
            "toolUseId": (_text_or_none(item.get("toolUseId")) or "")[:200],
            "tool": (_text_or_none(item.get("tool")) or "")[:200],
            "step": step_i,
            "durationMs": dur,
        })
    return cleaned


def save_trace_response(trace_id, source, http_status, request_query, body_text):
    """按 traceId 追加一条快照及拆行。找不到对应轮次时只记日志。"""
    trace_id = _text_or_none(trace_id)
    if not trace_id:
        return None
    body_text = body_text if body_text is not None else ""
    now = _now_iso()
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            turn = conn.execute(
                """SELECT id, conversation_id FROM turn
                   WHERE trace_id = ?
                   ORDER BY turn_no DESC
                   LIMIT 1""",
                (trace_id,),
            ).fetchone()
            if turn is None:
                conn.execute("COMMIT")
                sys.stderr.write("[caller] 轨迹响应没有对应轮次，未写入快照：%s\n" % trace_id)
                return None
            cur = conn.execute(
                """INSERT INTO trace_snapshot (
                     turn_id, fetched_at, source, http_status, request_query, body
                   ) VALUES (?, ?, ?, ?, ?, ?)""",
                (turn["id"], now, source, http_status, request_query or None, body_text),
            )
            snapshot_id = cur.lastrowid
            if source != "sft":
                _insert_trace_children(conn, snapshot_id, turn["id"], turn["conversation_id"], body_text)
            conn.execute("COMMIT")
            return snapshot_id
        except Exception:
            _rollback(conn)
            raise


def _item_json(item):
    if isinstance(item, str):
        return item
    return json.dumps(item, ensure_ascii=False)


def _tool_call_id(obj, allow_id=False):
    if not isinstance(obj, dict):
        return None
    keys = ["tool_call_id", "toolCallId", "tool_use_id", "toolUseId", "tool_user_id"]
    if allow_id:
        keys.append("id")
    for key in keys:
        if obj.get(key):
            return str(obj.get(key))
    return None


def _success_int(value):
    if value is True or value == 1:
        return 1
    if value is False or value == 0:
        return 0
    return None


def _insert_trace_children(conn, snapshot_id, turn_id, conversation_id, body_text):
    obj = _loads(body_text)
    if not isinstance(obj, dict):
        return
    messages = obj.get("messages")
    # 整段按原下标写入。最后一条 user 之前的历史轮 tool 消息也留着；
    # 页面可以不在对话区重复展开，存储不跟着藏。
    if isinstance(messages, list):
        conn.executemany(
            """INSERT INTO trace_message (
                 snapshot_id, turn_id, seq, role, tool_call_id, message_json
               ) VALUES (?, ?, ?, ?, ?, ?)""",
            [
                (
                    snapshot_id,
                    turn_id,
                    seq,
                    item.get("role") if isinstance(item, dict) else None,
                    _tool_call_id(item, allow_id=False),
                    _item_json(item),
                )
                for seq, item in enumerate(messages)
            ],
        )
    calls = obj.get("modelCalls")
    if isinstance(calls, list):
        conn.executemany(
            """INSERT INTO model_call (
                 snapshot_id, turn_id, seq, step, model, start_time, end_time, call_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            [
                (
                    snapshot_id,
                    turn_id,
                    seq,
                    _as_int(item.get("step")) if isinstance(item, dict) else None,
                    _text_or_none(item.get("model")) if isinstance(item, dict) else None,
                    _text_or_none(item.get("start_time")) if isinstance(item, dict) else None,
                    _text_or_none(item.get("end_time")) if isinstance(item, dict) else None,
                    _item_json(item),
                )
                for seq, item in enumerate(calls)
            ],
        )
    tools = obj.get("toolCalls")
    tool_rows = _tool_rows(tools)
    if tool_rows:
        conn.executemany(
            """INSERT INTO tool_call (
                 snapshot_id, turn_id, seq, tool, tool_call_id, success, call_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?)""",
            [(snapshot_id, turn_id) + row for row in tool_rows],
        )
    rounds = obj.get("rounds")
    if isinstance(rounds, list):
        conn.executemany(
            """INSERT INTO session_round (
                 snapshot_id, conversation_id, seq, trace_id, turn_no, round_json
               ) VALUES (?, ?, ?, ?, ?, ?)""",
            [
                (
                    snapshot_id,
                    conversation_id,
                    seq,
                    _text_or_none((item.get("traceId") if "traceId" in item else item.get("trace_id")) if isinstance(item, dict) else None),
                    _as_int(item.get("turnNo") if isinstance(item, dict) and "turnNo" in item else (item.get("turn_no") if isinstance(item, dict) else None)),
                    _item_json(item),
                )
                for seq, item in enumerate(rounds)
            ],
        )


def _as_dicts(conn, sql, args=()):
    return [dict(row) for row in conn.execute(sql, args).fetchall()]


def read_history_index():
    """只读会话列表。库文件还不存在时不创建它。"""
    rel = "data/history/history.sqlite"
    if not os.path.isfile(HISTORY_DB):
        return {"empty": True, "dbExists": False, "path": rel, "conversations": []}
    with _lock:
        conn = _db()
        conversations = _as_dicts(
            conn,
            """SELECT conversation.*,
                      (SELECT COUNT(*) FROM turn WHERE turn.conversation_id = conversation.id) AS turn_count,
                      (SELECT query FROM turn WHERE turn.conversation_id = conversation.id
                         ORDER BY turn_no ASC LIMIT 1) AS first_query,
                      (SELECT status FROM turn WHERE turn.conversation_id = conversation.id
                         ORDER BY turn_no DESC LIMIT 1) AS latest_status
                 FROM conversation
                ORDER BY created_at ASC, id ASC""",
        )
    return {
        "empty": len(conversations) == 0,
        "dbExists": True,
        "path": rel,
        "conversations": conversations,
    }


def read_conversation(conversation_id):
    """按存储顺序读出一次对话。库文件不存在或没有这条会话时返回 None。"""
    if not conversation_id or not os.path.isfile(HISTORY_DB):
        return None
    with _lock:
        conn = _db()
        row = conn.execute(
            "SELECT * FROM conversation WHERE id = ?",
            (conversation_id,),
        ).fetchone()
        if row is None:
            return None
        conversation = dict(row)
        turns = _as_dicts(
            conn,
            "SELECT * FROM turn WHERE conversation_id = ? ORDER BY turn_no ASC",
            (conversation_id,),
        )
        for turn in turns:
            turn_id = turn["id"]
            turn["stream_events"] = _as_dicts(
                conn,
                """SELECT id, turn_id, seq, event_name, payload_json, received_at
                     FROM stream_event WHERE turn_id = ? ORDER BY seq ASC""",
                (turn_id,),
            )
            snapshots = _as_dicts(
                conn,
                """SELECT * FROM trace_snapshot
                    WHERE turn_id = ? ORDER BY fetched_at ASC, id ASC""",
                (turn_id,),
            )
            for snapshot in snapshots:
                snapshot_id = snapshot["id"]
                snapshot["messages"] = _as_dicts(
                    conn,
                    """SELECT id, snapshot_id, turn_id, seq, role, tool_call_id, message_json
                         FROM trace_message WHERE snapshot_id = ? ORDER BY seq ASC""",
                    (snapshot_id,),
                )
                snapshot["model_calls"] = _as_dicts(
                    conn,
                    """SELECT id, snapshot_id, turn_id, seq, step, model, start_time, end_time, call_json
                         FROM model_call WHERE snapshot_id = ? ORDER BY seq ASC""",
                    (snapshot_id,),
                )
                snapshot["tool_calls"] = _as_dicts(
                    conn,
                    """SELECT id, snapshot_id, turn_id, seq, tool, tool_call_id, success, call_json
                         FROM tool_call WHERE snapshot_id = ? ORDER BY seq ASC""",
                    (snapshot_id,),
                )
                snapshot["session_rounds"] = _as_dicts(
                    conn,
                    """SELECT id, snapshot_id, conversation_id, seq, trace_id, turn_no, round_json
                         FROM session_round WHERE snapshot_id = ? ORDER BY seq ASC""",
                    (snapshot_id,),
                )
            turn["trace_snapshots"] = snapshots
        conversation["turns"] = turns
    return conversation


def mark_latest_turn_stopped(conversation_id):
    """把这段对话里尚未正常结束的最新一轮记成 stopped。

    只改空状态，或代理抢先写成的 failure/incomplete。
    success 和带真实失败原因的 failure 保持不变。
    """
    if not conversation_id or not os.path.isfile(HISTORY_DB):
        return None
    now = _now_iso()
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            row = conn.execute(
                """SELECT id, status, end_reason FROM turn
                    WHERE conversation_id = ?
                    ORDER BY turn_no DESC
                    LIMIT 1""",
                (conversation_id,),
            ).fetchone()
            if row is None:
                conn.execute("COMMIT")
                return None
            status = row["status"]
            reason = row["end_reason"]
            can_mark = (
                status is None or status == ""
                or (status == "failure" and (reason is None or reason == "incomplete"))
            )
            if can_mark:
                conn.execute(
                    """UPDATE turn
                          SET status = 'stopped',
                              end_reason = 'cancelled',
                              ended_at = COALESCE(ended_at, ?),
                              saved_at = ?
                        WHERE id = ?""",
                    (now, now, row["id"]),
                )
            conn.execute("COMMIT")
        except Exception:
            _rollback(conn)
            raise
    return {
        "id": row["id"],
        "updated": can_mark,
        "status": "stopped" if can_mark else status,
    }


def _timings_obj(raw):
    if not raw:
        return {}
    try:
        obj = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return obj if isinstance(obj, dict) else {}


def save_turn_timings(conversation_id, trace_id, elapsed_ms, tools, ttft_ms=None):
    """把页面上已经显示的本轮耗时、工具耗时、首字耗时写回这一轮。

    只补这些数字。不改 query、reply、状态、流式帧原文，也不改更早的轮。
    没带 tools 时保留这一轮已经写下的工具耗时；没带 ttftMs 时也不清掉已有的首字耗时。
    """
    if not conversation_id:
        return None
    elapsed = _bounded_ms(elapsed_ms) if elapsed_ms is not None else None
    cleaned = _clean_tool_timings(tools)
    ttft = _bounded_ms(ttft_ms) if ttft_ms is not None else None
    if elapsed is None and not cleaned and ttft is None:
        raise ValueError("没有可保存的耗时")
    trace_id = _text_or_none(trace_id)
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            turn = None
            if trace_id:
                turn = conn.execute(
                    """SELECT id, timings_json FROM turn
                        WHERE conversation_id = ? AND trace_id = ?
                        ORDER BY turn_no DESC
                        LIMIT 1""",
                    (conversation_id, trace_id),
                ).fetchone()
            if turn is None:
                turn = conn.execute(
                    """SELECT id, timings_json FROM turn
                        WHERE conversation_id = ?
                        ORDER BY turn_no DESC
                        LIMIT 1""",
                    (conversation_id,),
                ).fetchone()
            if turn is None:
                conn.execute("COMMIT")
                return None
            timings_json = None
            if cleaned or ttft is not None:
                obj = _timings_obj(turn["timings_json"])
                if cleaned:
                    obj["tools"] = cleaned
                if ttft is not None:
                    obj["ttftMs"] = ttft
                timings_json = json.dumps(obj, ensure_ascii=False)
            if elapsed is not None and timings_json is not None:
                conn.execute(
                    "UPDATE turn SET elapsed_ms = ?, timings_json = ? WHERE id = ?",
                    (elapsed, timings_json, turn["id"]),
                )
            elif elapsed is not None:
                conn.execute(
                    "UPDATE turn SET elapsed_ms = ? WHERE id = ?",
                    (elapsed, turn["id"]),
                )
            else:
                conn.execute(
                    "UPDATE turn SET timings_json = ? WHERE id = ?",
                    (timings_json, turn["id"]),
                )
            conn.execute("COMMIT")
        except Exception:
            _rollback(conn)
            raise
    return {"id": turn["id"], "elapsedMs": elapsed, "tools": cleaned, "ttftMs": ttft}


def _settings_text(settings):
    if settings is None:
        return None
    if not isinstance(settings, dict):
        raise ValueError("settings 必须是对象")
    cleaned, _changed = _redact(settings)
    return json.dumps(cleaned, ensure_ascii=False)


def create_conversation(session_id, user_id, agent_code, contract, env, settings):
    """新建一段对话。已有相同 session_id 时返回原来的那条，不另开。"""
    now = _now_iso()
    session_id = _text_or_none(session_id)
    settings_text = _settings_text(settings)
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            if session_id:
                existing = conn.execute(
                    "SELECT * FROM conversation WHERE session_id = ?",
                    (session_id,),
                ).fetchone()
                if existing is not None:
                    conn.execute("COMMIT")
                    return dict(existing), False
            conversation_id = "conv-" + uuid.uuid4().hex
            conn.execute(
                """INSERT INTO conversation (
                     id, session_id, user_id, agent_code, contract, env,
                     created_at, updated_at, settings_json
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    conversation_id, session_id, _text_or_none(user_id),
                    _text_or_none(agent_code), _text_or_none(contract),
                    _text_or_none(env), now, now, settings_text,
                ),
            )
            conn.execute("COMMIT")
        except Exception:
            _rollback(conn)
            raise
    row = read_conversation(conversation_id)
    return row, True


def update_conversation(conversation_id, fields):
    """更新会话身份和设置。不改已有轮次。"""
    if not conversation_id or not os.path.isfile(HISTORY_DB):
        return None
    if not isinstance(fields, dict):
        raise ValueError("请求体必须是对象")
    assignments = []
    values = []
    if "sessionId" in fields or "session_id" in fields:
        assignments.append("session_id = ?")
        values.append(_text_or_none(fields.get("sessionId", fields.get("session_id"))))
    if "userId" in fields or "user_id" in fields:
        assignments.append("user_id = ?")
        values.append(_text_or_none(fields.get("userId", fields.get("user_id"))))
    if "agentCode" in fields or "agent_code" in fields:
        assignments.append("agent_code = ?")
        values.append(_text_or_none(fields.get("agentCode", fields.get("agent_code"))))
    if "contract" in fields:
        assignments.append("contract = ?")
        values.append(_text_or_none(fields.get("contract")))
    if "env" in fields:
        assignments.append("env = ?")
        values.append(_text_or_none(fields.get("env")))
    if "settings" in fields:
        assignments.append("settings_json = ?")
        values.append(_settings_text(fields.get("settings")))
    if not assignments:
        return read_conversation(conversation_id)
    assignments.append("updated_at = ?")
    values.append(_now_iso())
    values.append(conversation_id)
    with _lock:
        conn = _db()
        _begin_transaction(conn)
        try:
            cur = conn.execute(
                "UPDATE conversation SET " + ", ".join(assignments) + " WHERE id = ?",
                values,
            )
            if cur.rowcount == 0:
                conn.execute("COMMIT")
                return None
            conn.execute("COMMIT")
        except sqlite3.IntegrityError:
            _rollback(conn)
            raise ValueError("sessionId 已属于另一段对话")
        except Exception:
            _rollback(conn)
            raise
    return read_conversation(conversation_id)


def _tool_rows(tools):
    if isinstance(tools, list):
        items = [(seq, item, None) for seq, item in enumerate(tools)]
    elif isinstance(tools, dict):
        items = [(seq, item, key) for seq, (key, item) in enumerate(tools.items())]
    else:
        return []
    rows = []
    for seq, item, key in items:
        tool_call_id = _tool_call_id(item, allow_id=True)
        if tool_call_id is None and key is not None:
            tool_call_id = str(key)
        rows.append((
            seq,
            item.get("tool") if isinstance(item, dict) else None,
            tool_call_id,
            _success_int(item.get("success")) if isinstance(item, dict) else None,
            _item_json(item),
        ))
    return rows
