#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ReactCore 可视化调用页面 —— 本机页面服务 + 转发代理（仅 Python 标准库）。

  python3 server.py                 # 打开 http://127.0.0.1:8788/
  python3 server.py --port 9000
  python3 server.py --mock          # 同时在 127.0.0.1:18080 启动本地 mock

工作方式：
  - GET  /                返回 index.html 等静态文件
  - *    /__proxy__/<路径> 转发到请求头 X-Upstream-Base 指定的 BASE + <路径>
                     （不按接口白名单过滤，文档里的 11 个 ReactCore 路径都会原样转发）
  - *    /__api__/samples… 本机样本沉淀读写（落盘到 data/samples.json）
  - *    /__api__/cases…   本机 Case 池读写（落盘到 data/cases.json）
  - *    /__api__/evals…   本机离线评测读写（落盘到 data/evals.json）
  - 对话 POST /api/agent/chat 与 /compat 结束后，把该轮写入 data/history/history.sqlite；
    轨迹与 /sft 的代理响应再追加快照。写入失败只记日志，不改变返回给页面的响应。
  - GET  /__api__/history…  只读查看上述 SQLite（页面「对话历史」）
  浏览器只访问 127.0.0.1 上的本服务（同源），由本服务去请求 BASE，因此不存在浏览器跨域（CORS）问题。
  SSE 响应逐块透传，同时留一份给会话历史；响应状态码和响应头（含 MCP 的 Mcp-Session-Id）原样带回。
  只监听 127.0.0.1，不对外网开放。转发时不使用系统 http_proxy（等同 curl 的 --noproxy '*'）。
"""
import argparse
import http.client
import json
import os
import socket
import ssl
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit, unquote

import history_store

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BACKEND_DIR)
FRONTEND_DIR = os.path.join(ROOT, "frontend")
DATA_DIR = os.path.join(ROOT, "data")
SAMPLES_PATH = os.path.join(DATA_DIR, "samples.json")
CASES_PATH = os.path.join(DATA_DIR, "cases.json")
EVALS_PATH = os.path.join(DATA_DIR, "evals.json")
MONITOR_PATH = os.path.join(DATA_DIR, "monitor.json")
EXPERIMENTS_PATH = os.path.join(DATA_DIR, "experiments.json")
PROXY_PREFIX = "/__proxy__"
SAMPLES_API = "/__api__/samples"
CASES_API = "/__api__/cases"
EVALS_API = "/__api__/evals"
MONITOR_API = "/__api__/monitor"
EXPERIMENTS_API = "/__api__/experiments"
HISTORY_API = "/__api__/history"
CASE_CATEGORIES = {
    "": "未分类",
    "intent": "意图识别",
    "tool_failure": "Skill/Tool 调用失败",
    "context": "上下文管理异常",
    "harness": "其他 Harness 异常",
}
CASE_STATUSES = ("pending", "attributed", "ignored")
# sample：观测样本。feedback：用户反馈。monitor：巡检或监控。rule：规则筛选。random：本机随机抽样。
CASE_SOURCES = ("sample", "feedback", "monitor", "rule", "random")
CASE_POOLS = ("", "good", "bad")
CASE_ASSETS = ("", "golden", "challenge", "error")
CASE_LAYERS = ("", "intent", "planning", "tool", "context", "knowledge", "model", "rubric")
CASE_LOOPS = ("", "agent", "eval")
CASE_LOOP_STEPS = ("", "fix", "retest", "ship", "add_sample", "fix_rubric", "rerun")
SUITE_KINDS = ("", "e2e", "process")
SUITE_LAYERS = ("", "e2e", "planning", "capability", "knowledge")
SUITE_ASSETS = ("", "golden", "challenge", "error", "mixed")
RUBRIC_GATES = ("must", "bonus", "veto")
RUBRIC_CHECKS = ("manual", "not_fail", "contains", "tools", "absent")
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/eval.html": ("eval.html", "text/html; charset=utf-8"),
    "/eval-ui.css": ("eval-ui.css", "text/css; charset=utf-8"),
    "/eval-ui.js": ("eval-ui.js", "text/javascript; charset=utf-8"),
    "/eval-host.js": ("eval-host.js", "text/javascript; charset=utf-8"),
    "/css/app.css": ("css/app.css", "text/css; charset=utf-8"),
    "/js/app.js": ("js/app.js", "text/javascript; charset=utf-8"),
}
HOP_BY_HOP = {
    "server", "date",  # 本服务自己会发这两个头，避免重复
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
    "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
}
# 请求方向额外去掉：让上游返回未压缩内容，便于逐块透传
DROP_REQ = HOP_BY_HOP | {"accept-encoding", "x-upstream-base", "origin", "referer"}

_samples_lock = threading.Lock()
_cases_lock = threading.Lock()
_evals_lock = threading.Lock()
_monitor_lock = threading.Lock()
_experiments_lock = threading.Lock()


def _ensure_data_dir():
    os.makedirs(DATA_DIR, exist_ok=True)


def _empty_store():
    return {"version": 1, "samples": []}


def _load_samples_unlocked():
    _ensure_data_dir()
    if not os.path.exists(SAMPLES_PATH):
        return _empty_store()
    try:
        with open(SAMPLES_PATH, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return _empty_store()
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return _empty_store()
        samples = obj.get("samples")
        if not isinstance(samples, list):
            samples = []
        return {"version": int(obj.get("version") or 1), "samples": samples}
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return _empty_store()


def _save_samples_unlocked(store):
    _ensure_data_dir()
    tmp = SAMPLES_PATH + ".tmp"
    data = json.dumps(store, ensure_ascii=False, indent=2)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, SAMPLES_PATH)



def _empty_cases_store():
    return {"version": 1, "cases": []}


def _load_cases_unlocked():
    _ensure_data_dir()
    if not os.path.exists(CASES_PATH):
        return _empty_cases_store()
    try:
        with open(CASES_PATH, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return _empty_cases_store()
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return _empty_cases_store()
        cases = obj.get("cases")
        if not isinstance(cases, list):
            cases = []
        return {"version": int(obj.get("version") or 1), "cases": cases}
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return _empty_cases_store()


def _save_cases_unlocked(store):
    _ensure_data_dir()
    tmp = CASES_PATH + ".tmp"
    data = json.dumps(store, ensure_ascii=False, indent=2)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, CASES_PATH)


def _secret_walk(obj):
    def walk(v):
        if isinstance(v, dict):
            for k, vv in v.items():
                lk = str(k).lower().replace("-", "_")
                if any(x in lk for x in ("password", "passwd", "db_pass", "dbpass")):
                    raise ValueError("不允许包含密码相关字段：%s" % k)
                if isinstance(vv, str) and (("Root" + "@") in vv and ("12" + "3456") in vv):
                    raise ValueError("不允许包含数据库密码明文")
                walk(vv)
        elif isinstance(v, list):
            for vv in v:
                walk(vv)
    walk(obj)


def _enum(value, allowed, name, default=""):
    if value is None or value == "":
        return default
    if value not in allowed:
        raise ValueError("%s 不合法" % name)
    return value


def _sanitize_case(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("Case 必须是 JSON 对象")
    _secret_walk(obj)
    allow = {
        "id", "createdAt", "updatedAt", "source", "sampleId", "turnId",
        "category", "status", "reason", "note", "feedback", "snapshot",
        "suggestedCategory", "suggestedReason", "suggestedAt", "suggestedRule",
        "pool", "asset", "layer", "fixAction", "owner", "loop", "loopStep",
        "suiteId", "itemId", "example", "signalRef",
    }
    out = {k: obj[k] for k in allow if k in obj}
    if "example" in out:
        out["example"] = bool(out["example"])
    if not partial:
        if out.get("source") not in CASE_SOURCES:
            raise ValueError("source 必须是 sample / feedback / monitor / rule / random")
        st = out.get("status") or "pending"
        if st not in CASE_STATUSES:
            raise ValueError("status 必须是 pending / attributed / ignored")
        out["status"] = st
        cat = out.get("category")
        if cat is None:
            cat = ""
        if cat not in CASE_CATEGORIES:
            raise ValueError("category 不合法")
        out["category"] = cat
        out["pool"] = _enum(out.get("pool"), CASE_POOLS, "pool")
        out["asset"] = _enum(out.get("asset"), CASE_ASSETS, "asset")
        out["layer"] = _enum(out.get("layer"), CASE_LAYERS, "layer")
        out["loop"] = _enum(out.get("loop"), CASE_LOOPS, "loop")
        out["loopStep"] = _enum(out.get("loopStep"), CASE_LOOP_STEPS, "loopStep")
        if "snapshot" in out and out["snapshot"] is not None and not isinstance(out["snapshot"], dict):
            raise ValueError("snapshot 必须是对象")
        if "feedback" in out and out["feedback"] is not None and not isinstance(out["feedback"], dict):
            raise ValueError("feedback 必须是对象或 null")
    else:
        if "status" in out and out["status"] not in CASE_STATUSES:
            raise ValueError("status 必须是 pending / attributed / ignored")
        if "category" in out:
            cat = out["category"]
            if cat is None:
                cat = ""
            if cat not in CASE_CATEGORIES:
                raise ValueError("category 不合法")
            out["category"] = cat
        if "source" in out and out["source"] not in CASE_SOURCES:
            raise ValueError("source 必须是 sample / feedback / monitor / rule / random")
        for key, allowed, default in (
            ("pool", CASE_POOLS, ""),
            ("asset", CASE_ASSETS, ""),
            ("layer", CASE_LAYERS, ""),
            ("loop", CASE_LOOPS, ""),
            ("loopStep", CASE_LOOP_STEPS, ""),
        ):
            if key in out:
                out[key] = _enum(out.get(key), allowed, key, default)
        if "snapshot" in out and out["snapshot"] is not None and not isinstance(out["snapshot"], dict):
            raise ValueError("snapshot 必须是对象")
        if "feedback" in out and out["feedback"] is not None and not isinstance(out["feedback"], dict):
            raise ValueError("feedback 必须是对象或 null")
    for key in ("fixAction", "owner", "suiteId", "itemId", "signalRef"):
        if key in out and out[key] is not None:
            out[key] = str(out[key])
    return out


def _match_case(c, q):
    if q.get("category"):
        want = q["category"][0]
        got = c.get("category") or ""
        if want == "uncategorized":
            if got:
                return False
        elif got != want:
            return False
    if q.get("status"):
        if str(c.get("status") or "") != q["status"][0]:
            return False
    if q.get("source"):
        if str(c.get("source") or "") != q["source"][0]:
            return False
    if q.get("pool"):
        if str(c.get("pool") or "") != q["pool"][0]:
            return False
    if q.get("asset"):
        if str(c.get("asset") or "") != q["asset"][0]:
            return False
    if q.get("layer"):
        if str(c.get("layer") or "") != q["layer"][0]:
            return False
    if q.get("keyword"):
        kw = q["keyword"][0].strip().lower()
        if kw:
            snap = c.get("snapshot") if isinstance(c.get("snapshot"), dict) else {}
            fb = c.get("feedback") if isinstance(c.get("feedback"), dict) else {}
            blob = " ".join([
                str(c.get("id") or ""),
                str(c.get("sampleId") or ""),
                str(c.get("turnId") or ""),
                str(c.get("reason") or ""),
                str(c.get("note") or ""),
                str(snap.get("query") or ""),
                str(snap.get("answer") or ""),
                str(snap.get("traceId") or ""),
                str(snap.get("sessionId") or ""),
                str(fb.get("text") or ""),
                str(c.get("layer") or ""),
                str(c.get("fixAction") or ""),
                str(c.get("owner") or ""),
                str(c.get("pool") or ""),
                str(c.get("asset") or ""),
            ]).lower()
            if kw not in blob:
                return False
    return True


def _case_stats(cases):
    by_cat = {k: 0 for k in CASE_CATEGORIES}
    by_status = {k: 0 for k in CASE_STATUSES}
    by_source = {k: 0 for k in CASE_SOURCES}
    by_pool = {k: 0 for k in CASE_POOLS}
    by_asset = {k: 0 for k in CASE_ASSETS}
    by_layer = {k: 0 for k in CASE_LAYERS}
    by_loop = {k: 0 for k in CASE_LOOPS}
    for c in cases:
        cat = c.get("category") or ""
        if cat not in by_cat:
            by_cat[cat] = 0
        by_cat[cat] = by_cat.get(cat, 0) + 1
        st = c.get("status") or "pending"
        if st in by_status:
            by_status[st] += 1
        src = c.get("source") or ""
        if src in by_source:
            by_source[src] += 1
        pool = c.get("pool") or ""
        if pool in by_pool:
            by_pool[pool] += 1
        asset = c.get("asset") or ""
        if asset in by_asset:
            by_asset[asset] += 1
        layer = c.get("layer") or ""
        if layer in by_layer:
            by_layer[layer] += 1
        loop = c.get("loop") or ""
        if loop in by_loop:
            by_loop[loop] += 1
    return {
        "caseCount": len(cases),
        "pendingCount": by_status.get("pending", 0),
        "attributedCount": by_status.get("attributed", 0),
        "ignoredCount": by_status.get("ignored", 0),
        "byCategory": {
            "uncategorized": by_cat.get("", 0),
            "intent": by_cat.get("intent", 0),
            "tool_failure": by_cat.get("tool_failure", 0),
            "context": by_cat.get("context", 0),
            "harness": by_cat.get("harness", 0),
        },
        "bySource": by_source,
        "byPool": {"unset": by_pool.get("", 0), "good": by_pool.get("good", 0), "bad": by_pool.get("bad", 0)},
        "byAsset": {
            "unset": by_asset.get("", 0),
            "golden": by_asset.get("golden", 0),
            "challenge": by_asset.get("challenge", 0),
            "error": by_asset.get("error", 0),
        },
        "byLayer": {k: by_layer.get(k, 0) for k in CASE_LAYERS},
        "byLoop": {k: by_loop.get(k, 0) for k in CASE_LOOPS},
        "categoryLabels": {("uncategorized" if k == "" else k): v for k, v in CASE_CATEGORIES.items()},
    }



def _empty_evals_store():
    return {"version": 1, "suites": [], "runs": []}


def _load_evals_unlocked():
    _ensure_data_dir()
    if not os.path.exists(EVALS_PATH):
        return _empty_evals_store()
    try:
        with open(EVALS_PATH, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return _empty_evals_store()
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return _empty_evals_store()
        suites = obj.get("suites") if isinstance(obj.get("suites"), list) else []
        runs = obj.get("runs") if isinstance(obj.get("runs"), list) else []
        return {"version": int(obj.get("version") or 1), "suites": suites, "runs": runs}
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return _empty_evals_store()


def _save_evals_unlocked(store):
    _ensure_data_dir()
    tmp = EVALS_PATH + ".tmp"
    data = json.dumps(store, ensure_ascii=False, indent=2)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, EVALS_PATH)


def _sanitize_metric(obj):
    if not isinstance(obj, dict):
        raise ValueError("Metric 必须是对象")
    _secret_walk(obj)
    name = str(obj.get("name") or "").strip()
    if not name:
        raise ValueError("Metric 必须有名称")
    return {
        "id": str(obj.get("id") or ""),
        "name": name,
        "note": str(obj.get("note") or ""),
    }


def _sanitize_rubric(obj):
    if not isinstance(obj, dict):
        raise ValueError("Rubric 必须是对象")
    _secret_walk(obj)
    text = str(obj.get("text") or "").strip()
    if not text:
        raise ValueError("Rubric 必须有可回答是/否的检查项")
    gate = obj.get("gate") or "must"
    if gate not in RUBRIC_GATES:
        raise ValueError("Rubric gate 必须是 must / bonus / veto")
    check = obj.get("check") or "manual"
    if check not in RUBRIC_CHECKS:
        raise ValueError("Rubric check 必须是 manual / not_fail / contains / tools / absent")
    return {
        "id": str(obj.get("id") or ""),
        "text": text,
        "gate": gate,
        "check": check,
        "expect": str(obj.get("expect") or ""),
        "metricId": str(obj.get("metricId") or ""),
    }


def _sanitize_eval_item(obj):
    if not isinstance(obj, dict):
        raise ValueError("评测条目必须是对象")
    _secret_walk(obj)
    out = {}
    for k in (
        "id", "query", "expectNote", "expectContains", "expectTools", "expectNotFail",
        "source", "sourceId", "createdAt", "expectedBehavior", "initialEnv", "example",
    ):
        if k in obj:
            out[k] = obj[k]
    if not str(out.get("query") or "").strip():
        raise ValueError("评测条目必须有问题 query")
    out["query"] = str(out["query"]).strip()
    if "expectedBehavior" in out and out["expectedBehavior"] is not None:
        out["expectedBehavior"] = str(out["expectedBehavior"])
    if "initialEnv" in out and out["initialEnv"] is not None:
        out["initialEnv"] = str(out["initialEnv"])
    if "example" in out:
        out["example"] = bool(out["example"])
    if "metrics" in obj and obj["metrics"] is not None:
        if not isinstance(obj["metrics"], list):
            raise ValueError("metrics 必须是数组")
        out["metrics"] = [_sanitize_metric(m) for m in obj["metrics"]]
    if "rubrics" in obj and obj["rubrics"] is not None:
        if not isinstance(obj["rubrics"], list):
            raise ValueError("rubrics 必须是数组")
        out["rubrics"] = [_sanitize_rubric(r) for r in obj["rubrics"]]
    if "expectTools" in out and out["expectTools"] is not None:
        if isinstance(out["expectTools"], str):
            out["expectTools"] = [x.strip() for x in out["expectTools"].split(",") if x.strip()]
        if not isinstance(out["expectTools"], list):
            raise ValueError("expectTools 必须是数组")
        out["expectTools"] = [str(x) for x in out["expectTools"] if str(x).strip()]
    if "expectNotFail" in out:
        out["expectNotFail"] = bool(out["expectNotFail"])
    if "expectContains" in out and out["expectContains"] is not None:
        out["expectContains"] = str(out["expectContains"])
    if "expectNote" in out and out["expectNote"] is not None:
        out["expectNote"] = str(out["expectNote"])
    src = out.get("source") or "manual"
    if src not in ("manual", "sample", "case"):
        raise ValueError("source 必须是 manual / sample / case")
    out["source"] = src
    return out


def _sanitize_suite(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("评测集必须是对象")
    _secret_walk(obj)
    allow = {
        "id", "name", "createdAt", "updatedAt", "items", "note",
        "kind", "layer", "owner", "asset", "fixedEnv", "example",
    }
    out = {k: obj[k] for k in allow if k in obj}
    if "example" in out:
        out["example"] = bool(out["example"])
    if "kind" in out:
        out["kind"] = _enum(out.get("kind"), SUITE_KINDS, "kind")
    if "layer" in out:
        out["layer"] = _enum(out.get("layer"), SUITE_LAYERS, "layer")
    if "asset" in out:
        out["asset"] = _enum(out.get("asset"), SUITE_ASSETS, "asset")
    for key in ("owner", "fixedEnv", "note"):
        if key in out and out[key] is not None:
            out[key] = str(out[key])
    if not partial:
        if not str(out.get("name") or "").strip():
            raise ValueError("评测集名称不能为空")
        out["name"] = str(out["name"]).strip()
        items = out.get("items") if isinstance(out.get("items"), list) else []
        out["items"] = [_sanitize_eval_item(it) for it in items]
    else:
        if "name" in out:
            if not str(out.get("name") or "").strip():
                raise ValueError("评测集名称不能为空")
            out["name"] = str(out["name"]).strip()
        if "items" in out:
            if not isinstance(out["items"], list):
                raise ValueError("items 必须是数组")
            out["items"] = [_sanitize_eval_item(it) for it in out["items"]]
    return out


def _sanitize_run(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("回测运行必须是对象")
    _secret_walk(obj)
    allow = {
        "id", "suiteId", "suiteName", "versionLabel", "env", "base", "agentCode",
        "systemPrompt", "skills", "contract", "startedAt", "finishedAt", "status",
        "results", "summary", "error", "trials", "decision", "decisionReason",
        "criteriaSnapshot", "compareTo", "example", "fixed",
    }
    out = {k: obj[k] for k in allow if k in obj}
    if "example" in out:
        out["example"] = bool(out["example"])
    if "trials" in out and out["trials"] is not None:
        try:
            out["trials"] = max(1, min(5, int(out["trials"])))
        except (TypeError, ValueError):
            raise ValueError("trials 必须是 1 到 5 的整数")
    if "decision" in out and out["decision"] not in (None, "", "release", "block", "pending"):
        raise ValueError("decision 必须是 release / block / pending")
    if "criteriaSnapshot" in out and out["criteriaSnapshot"] is not None and not isinstance(out["criteriaSnapshot"], list):
        raise ValueError("criteriaSnapshot 必须是数组")
    if "fixed" in out and out["fixed"] is not None and not isinstance(out["fixed"], dict):
        raise ValueError("fixed 必须是对象")
    if "summary" in out and out["summary"] is not None and not isinstance(out["summary"], dict):
        raise ValueError("summary 必须是对象")
    if not partial:
        if not out.get("suiteId"):
            raise ValueError("缺少 suiteId")
        if not str(out.get("versionLabel") or "").strip():
            raise ValueError("缺少版本标签 versionLabel")
        out["versionLabel"] = str(out["versionLabel"]).strip()
        st = out.get("status") or "running"
        if st not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        out["status"] = st
        if "results" in out and out["results"] is not None and not isinstance(out["results"], list):
            raise ValueError("results 必须是数组")
    else:
        if "status" in out and out["status"] not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        if "results" in out and out["results"] is not None and not isinstance(out["results"], list):
            raise ValueError("results 必须是数组")
    return out


def _eval_stats(store):
    return {
        "suiteCount": len(store.get("suites") or []),
        "runCount": len(store.get("runs") or []),
        "itemCount": sum(len(s.get("items") or []) for s in (store.get("suites") or [])),
    }


def _now_iso():
    # 本地时区偏移
    t = time.time()
    lt = time.localtime(t)
    off = -time.timezone if (lt.tm_isdst == 0 or time.altzone is None) else -time.altzone
    if hasattr(time, "localtime"):
        # Python 3: 用 strftime 带偏移更稳
        pass
    sign = "+" if off >= 0 else "-"
    oh, om = divmod(abs(off) // 60, 60)
    return time.strftime("%Y-%m-%dT%H:%M:%S", lt) + ("%s%02d:%02d" % (sign, oh, om))


def _sanitize_sample(obj):
    """只保留已知字段，去掉可能误带的敏感信息。"""
    if not isinstance(obj, dict):
        raise ValueError("样本必须是 JSON 对象")
    # 拒绝明显的密码字段
    def walk(v, path=""):
        if isinstance(v, dict):
            for k, vv in v.items():
                lk = str(k).lower().replace("-", "_")
                if any(x in lk for x in ("password", "passwd", "db_pass", "dbpass")):
                    raise ValueError("样本中不允许包含密码相关字段：%s" % k)
                if isinstance(vv, str) and (("Root" + "@") in vv and ("12" + "3456") in vv):
                    raise ValueError("样本中不允许包含数据库密码明文")
                walk(vv, path + "." + str(k))
        elif isinstance(v, list):
            for i, vv in enumerate(v):
                walk(vv, "%s[%d]" % (path, i))
    walk(obj)

    out = {}
    # 允许的顶层字段
    allow = {
        "id", "savedAt", "updatedAt", "turnId",
        "sessionId", "userId", "agentCode", "contract", "env", "base",
        "query", "answer", "traceId", "status", "elapsedMs",
        "tools", "thinking", "traceSummary", "notes", "httpStatus",
        "context", "constraints", "rubricNote", "versionLabel",
        "traceDetail", "example",
    }
    for k in allow:
        if k in obj:
            out[k] = obj[k]
    if "status" in out and out["status"] not in ("success", "failure", "stopped"):
        raise ValueError("status 必须是 success / failure / stopped")
    if "tools" in out and out["tools"] is not None and not isinstance(out["tools"], list):
        raise ValueError("tools 必须是数组")
    if "traceSummary" in out and out["traceSummary"] is not None and not isinstance(out["traceSummary"], dict):
        raise ValueError("traceSummary 必须是对象或 null")
    if "traceDetail" in out and out["traceDetail"] is not None and not isinstance(out["traceDetail"], dict):
        raise ValueError("traceDetail 必须是对象或 null")
    if "example" in out:
        out["example"] = bool(out["example"])
    for key in ("context", "constraints", "rubricNote", "versionLabel"):
        if key in out and out[key] is not None:
            out[key] = str(out[key])
    return out


def _match_sample(s, q):
    if q.get("sessionId"):
        if str(s.get("sessionId") or "") != q["sessionId"][0]:
            return False
    if q.get("agentCode"):
        if str(s.get("agentCode") or "") != q["agentCode"][0]:
            return False
    if q.get("status"):
        if str(s.get("status") or "") != q["status"][0]:
            return False
    if q.get("keyword"):
        kw = q["keyword"][0].strip().lower()
        if kw:
            blob = " ".join([
                str(s.get("query") or ""),
                str(s.get("answer") or ""),
                str(s.get("thinking") or ""),
                str(s.get("traceId") or ""),
                str(s.get("sessionId") or ""),
                str(s.get("agentCode") or ""),
                str(s.get("context") or ""),
                str(s.get("constraints") or ""),
                str(s.get("rubricNote") or ""),
                str(s.get("versionLabel") or ""),
            ]).lower()
            if kw not in blob:
                return False
    return True


def _stats(samples):
    n = len(samples)
    by_status = {"success": 0, "failure": 0, "stopped": 0}
    tool_ok = 0
    tool_fail = 0
    prompt_tokens = 0
    completion_tokens = 0
    token_samples = 0
    for s in samples:
        st = s.get("status")
        if st in by_status:
            by_status[st] += 1
        for t in (s.get("tools") or []):
            if not isinstance(t, dict):
                continue
            if t.get("success") is True:
                tool_ok += 1
            elif t.get("success") is False:
                tool_fail += 1
        ts = s.get("traceSummary")
        if isinstance(ts, dict) and (
            ts.get("prompt_tokens") is not None or ts.get("completion_tokens") is not None
        ):
            token_samples += 1
            try:
                prompt_tokens += int(ts.get("prompt_tokens") or 0)
            except (TypeError, ValueError):
                pass
            try:
                completion_tokens += int(ts.get("completion_tokens") or 0)
            except (TypeError, ValueError):
                pass
    return {
        "sampleCount": n,
        "successCount": by_status["success"],
        "failureCount": by_status["failure"],
        "stoppedCount": by_status["stopped"],
        "toolSuccessCount": tool_ok,
        "toolFailureCount": tool_fail,
        "promptTokensSum": prompt_tokens,
        "completionTokensSum": completion_tokens,
        "tokenSampleCount": token_samples,
    }


def _empty_monitor_store():
    return {
        "version": 1,
        "queries": [],
        "runs": [],
        "settings": {"intervalSec": 0, "autoEnabled": False},
        "alerts": [],
    }


def _load_monitor_unlocked():
    _ensure_data_dir()
    if not os.path.exists(MONITOR_PATH):
        return _empty_monitor_store()
    try:
        with open(MONITOR_PATH, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return _empty_monitor_store()
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return _empty_monitor_store()
        queries = obj.get("queries") if isinstance(obj.get("queries"), list) else []
        runs = obj.get("runs") if isinstance(obj.get("runs"), list) else []
        settings = obj.get("settings") if isinstance(obj.get("settings"), dict) else {}
        out = _empty_monitor_store()
        out["version"] = int(obj.get("version") or 1)
        out["queries"] = queries
        out["runs"] = runs
        out["settings"] = {
            "intervalSec": int(settings.get("intervalSec") or 0),
            "autoEnabled": bool(settings.get("autoEnabled")),
        }
        alerts = obj.get("alerts") if isinstance(obj.get("alerts"), list) else []
        out["alerts"] = alerts
        return out
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return _empty_monitor_store()


def _save_monitor_unlocked(store):
    _ensure_data_dir()
    tmp = MONITOR_PATH + ".tmp"
    data = json.dumps(store, ensure_ascii=False, indent=2)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, MONITOR_PATH)


def _sanitize_monitor_query(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("巡检 Query 必须是对象")
    _secret_walk(obj)
    allow = (
        "id", "query", "expectNote", "expectContains", "expectTools", "expectNotFail", "createdAt",
        "patrolKind", "frequency", "sampleDesc", "alertRule", "example",
    )
    out = {k: obj[k] for k in allow if k in obj}
    if "example" in out:
        out["example"] = bool(out["example"])
    if "patrolKind" in out and out["patrolKind"] not in (None, "", "core", "skill", "safety", "custom"):
        raise ValueError("patrolKind 必须是 core / skill / safety / custom")
    if "frequency" in out and out["frequency"] not in (None, "", "daily", "hourly", "manual"):
        raise ValueError("frequency 必须是 daily / hourly / manual")
    for key in ("sampleDesc", "alertRule", "expectNote"):
        if key in out and out[key] is not None:
            out[key] = str(out[key])
    if not partial:
        if not str(out.get("query") or "").strip():
            raise ValueError("巡检 Query 不能为空")
        out["query"] = str(out["query"]).strip()
    else:
        if "query" in out:
            if not str(out.get("query") or "").strip():
                raise ValueError("巡检 Query 不能为空")
            out["query"] = str(out["query"]).strip()
    if "expectTools" in out and out["expectTools"] is not None:
        if isinstance(out["expectTools"], str):
            out["expectTools"] = [x.strip() for x in out["expectTools"].split(",") if x.strip()]
        if not isinstance(out["expectTools"], list):
            raise ValueError("expectTools 必须是数组")
        out["expectTools"] = [str(x) for x in out["expectTools"] if str(x).strip()]
    if "expectNotFail" in out:
        out["expectNotFail"] = bool(out["expectNotFail"])
    if "expectContains" in out and out["expectContains"] is not None:
        out["expectContains"] = str(out["expectContains"])
    if "expectNote" in out and out["expectNote"] is not None:
        out["expectNote"] = str(out["expectNote"])
    return out


def _sanitize_monitor_run(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("巡检运行必须是对象")
    _secret_walk(obj)
    allow = {
        "id", "startedAt", "finishedAt", "status", "trigger", "env", "base",
        "agentCode", "systemPrompt", "skills", "contract", "intervalSec",
        "results", "summary", "error", "example", "note",
    }
    out = {k: obj[k] for k in allow if k in obj}
    if not partial:
        st = out.get("status") or "running"
        if st not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        out["status"] = st
        tr = out.get("trigger") or "manual"
        if tr not in ("manual", "interval"):
            raise ValueError("trigger 必须是 manual / interval")
        out["trigger"] = tr
        if "results" in out and out["results"] is not None and not isinstance(out["results"], list):
            raise ValueError("results 必须是数组")
    else:
        if "status" in out and out["status"] not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        if "trigger" in out and out["trigger"] not in ("manual", "interval"):
            raise ValueError("trigger 必须是 manual / interval")
        if "results" in out and out["results"] is not None and not isinstance(out["results"], list):
            raise ValueError("results 必须是数组")
    if "example" in out:
        out["example"] = bool(out["example"])
    if "note" in out and out["note"] is not None:
        out["note"] = str(out["note"])
    if "summary" in out and out["summary"] is not None and not isinstance(out["summary"], dict):
        raise ValueError("summary 必须是对象")
    return out


def _sanitize_monitor_settings(obj):
    if not isinstance(obj, dict):
        raise ValueError("settings 必须是对象")
    out = {}
    if "intervalSec" in obj:
        try:
            out["intervalSec"] = max(0, int(obj.get("intervalSec") or 0))
        except (TypeError, ValueError):
            raise ValueError("intervalSec 必须是整数秒")
    if "autoEnabled" in obj:
        out["autoEnabled"] = bool(obj.get("autoEnabled"))
    return out


def _monitor_stats(store):
    return {
        "queryCount": len(store.get("queries") or []),
        "runCount": len(store.get("runs") or []),
    }


def _empty_experiments_store():
    return {"version": 1, "experiments": []}


def _load_experiments_unlocked():
    _ensure_data_dir()
    if not os.path.exists(EXPERIMENTS_PATH):
        return _empty_experiments_store()
    try:
        with open(EXPERIMENTS_PATH, "r", encoding="utf-8") as f:
            raw = f.read().strip()
        if not raw:
            return _empty_experiments_store()
        obj = json.loads(raw)
        if not isinstance(obj, dict):
            return _empty_experiments_store()
        exps = obj.get("experiments") if isinstance(obj.get("experiments"), list) else []
        return {"version": int(obj.get("version") or 1), "experiments": exps}
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return _empty_experiments_store()


def _save_experiments_unlocked(store):
    _ensure_data_dir()
    tmp = EXPERIMENTS_PATH + ".tmp"
    data = json.dumps(store, ensure_ascii=False, indent=2)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, EXPERIMENTS_PATH)


def _sanitize_experiment(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("实验记录必须是对象")
    _secret_walk(obj)
    allow = {
        "id", "mode", "name", "query", "startedAt", "finishedAt", "status",
        "primary", "variant", "primaryResult", "variantResult", "expectContains",
        "expectTools", "expectNotFail", "note", "error", "example", "localOnly",
    }
    out = {k: obj[k] for k in allow if k in obj}
    if not partial:
        mode = out.get("mode") or "ab"
        if mode not in ("ab", "shadow"):
            raise ValueError("mode 必须是 ab / shadow")
        out["mode"] = mode
        if not str(out.get("query") or "").strip():
            raise ValueError("缺少 query")
        out["query"] = str(out["query"]).strip()
        st = out.get("status") or "running"
        if st not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        out["status"] = st
    else:
        if "mode" in out and out["mode"] not in ("ab", "shadow"):
            raise ValueError("mode 必须是 ab / shadow")
        if "status" in out and out["status"] not in ("running", "done", "error"):
            raise ValueError("status 必须是 running / done / error")
        if "query" in out:
            if not str(out.get("query") or "").strip():
                raise ValueError("query 不能为空")
            out["query"] = str(out["query"]).strip()
    if "expectTools" in out and out["expectTools"] is not None:
        if isinstance(out["expectTools"], str):
            out["expectTools"] = [x.strip() for x in out["expectTools"].split(",") if x.strip()]
        if not isinstance(out["expectTools"], list):
            raise ValueError("expectTools 必须是数组")
        out["expectTools"] = [str(x) for x in out["expectTools"] if str(x).strip()]
    if "expectNotFail" in out:
        out["expectNotFail"] = bool(out["expectNotFail"])
    if "example" in out:
        out["example"] = bool(out["example"])
    if "localOnly" in out:
        out["localOnly"] = bool(out["localOnly"])
    return out


def _sanitize_alert(obj, partial=False):
    if not isinstance(obj, dict):
        raise ValueError("告警必须是对象")
    _secret_walk(obj)
    allow = {"id", "createdAt", "type", "message", "detail", "status", "ackedAt", "source"}
    out = {k: obj[k] for k in allow if k in obj}
    if not partial:
        if not str(out.get("type") or "").strip():
            raise ValueError("缺少 type")
        out["type"] = str(out["type"]).strip()
        if not str(out.get("message") or "").strip():
            raise ValueError("缺少 message")
        out["message"] = str(out["message"]).strip()
        st = out.get("status") or "open"
        if st not in ("open", "acked"):
            raise ValueError("status 必须是 open / acked")
        out["status"] = st
    else:
        if "status" in out and out["status"] not in ("open", "acked"):
            raise ValueError("status 必须是 open / acked")
    return out


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ReactCoreCaller/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[caller] %s %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------ helpers
    def _read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n > 0 else b""

    def _json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _text(self, status, text, ctype="text/plain; charset=utf-8"):
        data = text.encode("utf-8") if isinstance(text, str) else text
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ------------------------------------------------------------ static
    def _serve_static(self):
        path = urlsplit(self.path).path
        if path not in STATIC:
            return self._json(404, {"error": "not found"})
        fname, ctype = STATIC[path]
        try:
            with open(os.path.join(FRONTEND_DIR, fname), "rb") as f:
                data = f.read()
        except OSError:
            return self._json(404, {"error": "index.html 不存在"})
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ------------------------------------------------------------ samples API
    def _samples_api(self):
        parts = urlsplit(self.path)
        path = parts.path
        q = parse_qs(parts.query or "")
        method = self.command

        # /__api__/samples 或 /__api__/samples/
        if path.rstrip("/") == SAMPLES_API:
            if method in ("GET", "HEAD"):
                with _samples_lock:
                    store = _load_samples_unlocked()
                    items = [s for s in store["samples"] if _match_sample(s, q)]
                    # 时间倒序
                    items = sorted(items, key=lambda s: s.get("savedAt") or "", reverse=True)
                    stats = _stats(items)
                return self._json(200, {"samples": items, "stats": stats, "total": len(items)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    sample = _sanitize_sample(body)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not sample.get("id"):
                    sample["id"] = "s-" + uuid.uuid4().hex[:16]
                if not sample.get("savedAt"):
                    sample["savedAt"] = _now_iso()
                sample["updatedAt"] = sample.get("updatedAt") or sample["savedAt"]
                with _samples_lock:
                    store = _load_samples_unlocked()
                    # 同 id 则替换
                    store["samples"] = [s for s in store["samples"] if s.get("id") != sample["id"]]
                    store["samples"].append(sample)
                    _save_samples_unlocked(store)
                return self._json(201, {"ok": True, "sample": sample})
            return self._json(405, {"error": "method not allowed"})

        # /__api__/samples/stats
        if path.rstrip("/") == SAMPLES_API + "/stats":
            if method not in ("GET", "HEAD"):
                return self._json(405, {"error": "method not allowed"})
            with _samples_lock:
                store = _load_samples_unlocked()
                items = [s for s in store["samples"] if _match_sample(s, q)]
                stats = _stats(items)
            return self._json(200, stats)

        # /__api__/samples/export
        if path.rstrip("/") == SAMPLES_API + "/export":
            if method not in ("GET", "HEAD"):
                return self._json(405, {"error": "method not allowed"})
            with _samples_lock:
                store = _load_samples_unlocked()
                items = [s for s in store["samples"] if _match_sample(s, q)]
                items = sorted(items, key=lambda s: s.get("savedAt") or "", reverse=True)
                payload = {"exportedAt": _now_iso(), "count": len(items), "samples": items}
            data = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Content-Disposition", 'attachment; filename="reactcore-samples.json"')
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(data)
            return

        # /__api__/samples/{id}
        prefix = SAMPLES_API + "/"
        if not path.startswith(prefix):
            return self._json(404, {"error": "not found"})
        sid = unquote(path[len(prefix):]).strip("/")
        if not sid or "/" in sid or sid in ("stats", "export"):
            return self._json(404, {"error": "not found"})

        if method in ("GET", "HEAD"):
            with _samples_lock:
                store = _load_samples_unlocked()
                for s in store["samples"]:
                    if s.get("id") == sid:
                        return self._json(200, s)
            return self._json(404, {"error": "样本不存在"})

        if method == "PATCH":
            try:
                body = json.loads(self._read_body().decode("utf-8") or "{}")
            except (UnicodeDecodeError, json.JSONDecodeError) as e:
                return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
            if not isinstance(body, dict):
                return self._json(400, {"error": "请求体必须是 JSON 对象"})
            # 补写轨迹摘要时只允许部分字段
            patch_allow = {
                "traceSummary", "traceId", "tools", "answer", "thinking", "notes", "status", "elapsedMs",
                "context", "constraints", "rubricNote", "versionLabel", "traceDetail", "example",
            }
            patch = {k: body[k] for k in patch_allow if k in body}
            try:
                # 用临时对象走一遍 sanitize 的敏感检查
                _sanitize_sample(dict(patch, id=sid, status=patch.get("status", "success")))
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            with _samples_lock:
                store = _load_samples_unlocked()
                found = None
                for i, s in enumerate(store["samples"]):
                    if s.get("id") == sid:
                        s = dict(s)
                        s.update(patch)
                        s["updatedAt"] = _now_iso()
                        store["samples"][i] = s
                        found = s
                        break
                if found is None:
                    return self._json(404, {"error": "样本不存在"})
                _save_samples_unlocked(store)
            return self._json(200, {"ok": True, "sample": found})

        if method == "DELETE":
            with _samples_lock:
                store = _load_samples_unlocked()
                before = len(store["samples"])
                store["samples"] = [s for s in store["samples"] if s.get("id") != sid]
                if len(store["samples"]) == before:
                    return self._json(404, {"error": "样本不存在"})
                _save_samples_unlocked(store)
            return self._json(200, {"ok": True, "id": sid})

        return self._json(405, {"error": "method not allowed"})


    # ------------------------------------------------------------ cases API
    def _cases_api(self):
        parts = urlsplit(self.path)
        path = parts.path
        q = parse_qs(parts.query or "")
        method = self.command

        if path.rstrip("/") == CASES_API:
            if method in ("GET", "HEAD"):
                with _cases_lock:
                    store = _load_cases_unlocked()
                    items = [c for c in store["cases"] if _match_case(c, q)]
                    items = sorted(items, key=lambda c: c.get("updatedAt") or c.get("createdAt") or "", reverse=True)
                    stats = _case_stats(items)
                return self._json(200, {"cases": items, "stats": stats, "total": len(items)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    case = _sanitize_case(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _cases_lock:
                    store = _load_cases_unlocked()
                    # 去重：同 sampleId+source=sample，或同 turnId+source=feedback
                    existing = None
                    for c in store["cases"]:
                        if case.get("id") and c.get("id") == case.get("id"):
                            existing = c
                            break
                        if case.get("source") == "sample" and case.get("sampleId") and c.get("source") == "sample" and c.get("sampleId") == case.get("sampleId"):
                            existing = c
                            break
                        if case.get("source") == "feedback" and case.get("turnId") and c.get("source") == "feedback" and c.get("turnId") == case.get("turnId"):
                            existing = c
                            break
                    if existing is not None:
                        # 合并更新快照 / 反馈，保留归因
                        merged = dict(existing)
                        for k in ("snapshot", "feedback", "sampleId", "turnId"):
                            if case.get(k) is not None:
                                merged[k] = case[k]
                        if case.get("note") and not merged.get("note"):
                            merged["note"] = case["note"]
                        merged["updatedAt"] = _now_iso()
                        store["cases"] = [merged if x.get("id") == existing.get("id") else x for x in store["cases"]]
                        _save_cases_unlocked(store)
                        return self._json(200, {"ok": True, "case": merged, "deduped": True})
                    if not case.get("id"):
                        case["id"] = "c-" + uuid.uuid4().hex[:16]
                    if not case.get("createdAt"):
                        case["createdAt"] = _now_iso()
                    case["updatedAt"] = case.get("updatedAt") or case["createdAt"]
                    if "reason" not in case:
                        case["reason"] = ""
                    if "note" not in case:
                        case["note"] = ""
                    if "feedback" not in case:
                        case["feedback"] = None
                    if "snapshot" not in case:
                        case["snapshot"] = {}
                    store["cases"].append(case)
                    _save_cases_unlocked(store)
                return self._json(201, {"ok": True, "case": case})
            return self._json(405, {"error": "method not allowed"})

        if path.rstrip("/") == CASES_API + "/stats":
            if method not in ("GET", "HEAD"):
                return self._json(405, {"error": "method not allowed"})
            with _cases_lock:
                store = _load_cases_unlocked()
                items = [c for c in store["cases"] if _match_case(c, q)]
                stats = _case_stats(items)
            return self._json(200, stats)

        prefix = CASES_API + "/"
        if not path.startswith(prefix):
            return self._json(404, {"error": "not found"})
        cid = unquote(path[len(prefix):]).strip("/")
        if not cid or "/" in cid or cid == "stats":
            return self._json(404, {"error": "not found"})

        if method in ("GET", "HEAD"):
            with _cases_lock:
                store = _load_cases_unlocked()
                for c in store["cases"]:
                    if c.get("id") == cid:
                        return self._json(200, c)
            return self._json(404, {"error": "Case 不存在"})

        if method == "PATCH":
            try:
                body = json.loads(self._read_body().decode("utf-8") or "{}")
            except (UnicodeDecodeError, json.JSONDecodeError) as e:
                return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
            try:
                patch = _sanitize_case(body, partial=True)
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            # 归因字段
            allowed = {
                "category", "status", "reason", "note", "feedback", "snapshot",
                "pool", "asset", "layer", "fixAction", "owner", "loop", "loopStep",
                "suiteId", "itemId", "example", "signalRef", "source",
                "suggestedCategory", "suggestedReason", "suggestedAt", "suggestedRule",
            }
            patch = {k: patch[k] for k in allowed if k in patch}
            with _cases_lock:
                store = _load_cases_unlocked()
                found = None
                for i, c in enumerate(store["cases"]):
                    if c.get("id") == cid:
                        c = dict(c)
                        c.update(patch)
                        c["updatedAt"] = _now_iso()
                        store["cases"][i] = c
                        found = c
                        break
                if found is None:
                    return self._json(404, {"error": "Case 不存在"})
                _save_cases_unlocked(store)
            return self._json(200, {"ok": True, "case": found})

        if method == "DELETE":
            with _cases_lock:
                store = _load_cases_unlocked()
                before = len(store["cases"])
                store["cases"] = [c for c in store["cases"] if c.get("id") != cid]
                if len(store["cases"]) == before:
                    return self._json(404, {"error": "Case 不存在"})
                _save_cases_unlocked(store)
            return self._json(200, {"ok": True, "id": cid})

        return self._json(405, {"error": "method not allowed"})

    # ------------------------------------------------------------ evals API
    def _evals_api(self):
        parts = urlsplit(self.path)
        path = parts.path
        q = parse_qs(parts.query or "")
        method = self.command

        if path.rstrip("/") == EVALS_API:
            if method in ("GET", "HEAD"):
                with _evals_lock:
                    store = _load_evals_unlocked()
                    suites = sorted(store["suites"], key=lambda s: s.get("updatedAt") or s.get("createdAt") or "", reverse=True)
                    runs = sorted(store["runs"], key=lambda r: r.get("startedAt") or "", reverse=True)
                    stats = _eval_stats(store)
                return self._json(200, {"suites": suites, "runs": runs, "stats": stats})
            return self._json(405, {"error": "method not allowed"})

        # /__api__/evals/suites
        if path.rstrip("/") == EVALS_API + "/suites":
            if method in ("GET", "HEAD"):
                with _evals_lock:
                    store = _load_evals_unlocked()
                    suites = sorted(store["suites"], key=lambda s: s.get("updatedAt") or s.get("createdAt") or "", reverse=True)
                return self._json(200, {"suites": suites, "total": len(suites)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    suite = _sanitize_suite(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not suite.get("id"):
                    suite["id"] = "suite-" + uuid.uuid4().hex[:12]
                now = _now_iso()
                suite["createdAt"] = suite.get("createdAt") or now
                suite["updatedAt"] = now
                if "items" not in suite:
                    suite["items"] = []
                with _evals_lock:
                    store = _load_evals_unlocked()
                    store["suites"] = [s for s in store["suites"] if s.get("id") != suite["id"]]
                    store["suites"].append(suite)
                    _save_evals_unlocked(store)
                return self._json(201, {"ok": True, "suite": suite})
            return self._json(405, {"error": "method not allowed"})

        # /__api__/evals/runs
        if path.rstrip("/") == EVALS_API + "/runs":
            if method in ("GET", "HEAD"):
                with _evals_lock:
                    store = _load_evals_unlocked()
                    runs = store["runs"]
                    if q.get("suiteId"):
                        sid = q["suiteId"][0]
                        runs = [r for r in runs if r.get("suiteId") == sid]
                    runs = sorted(runs, key=lambda r: r.get("startedAt") or "", reverse=True)
                return self._json(200, {"runs": runs, "total": len(runs)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    run = _sanitize_run(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not run.get("id"):
                    run["id"] = "run-" + uuid.uuid4().hex[:12]
                now = _now_iso()
                run["startedAt"] = run.get("startedAt") or now
                if "results" not in run:
                    run["results"] = []
                with _evals_lock:
                    store = _load_evals_unlocked()
                    suite = next((s for s in store["suites"] if s.get("id") == run.get("suiteId")), None)
                    if suite is None:
                        return self._json(404, {"error": "评测集不存在"})
                    if not run.get("suiteName"):
                        run["suiteName"] = suite.get("name") or ""
                    store["runs"].append(run)
                    _save_evals_unlocked(store)
                return self._json(201, {"ok": True, "run": run})
            return self._json(405, {"error": "method not allowed"})


        if path.startswith(EVALS_API + "/suites/"):
            rest = unquote(path[len(EVALS_API + "/suites/"):]).strip("/")
            parts2 = rest.split("/") if rest else []
            if not parts2 or not parts2[0]:
                return self._json(404, {"error": "not found"})
            sid = parts2[0]
            if len(parts2) >= 2 and parts2[1] == "items":
                if len(parts2) == 2 and method == "POST":
                    try:
                        body = json.loads(self._read_body().decode("utf-8") or "{}")
                    except (UnicodeDecodeError, json.JSONDecodeError) as e:
                        return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                    try:
                        item = _sanitize_eval_item(body)
                    except ValueError as e:
                        return self._json(400, {"error": str(e)})
                    if not item.get("id"):
                        item["id"] = "ei-" + uuid.uuid4().hex[:12]
                    item["createdAt"] = item.get("createdAt") or _now_iso()
                    with _evals_lock:
                        store = _load_evals_unlocked()
                        suite = None
                        for i, s in enumerate(store["suites"]):
                            if s.get("id") == sid:
                                suite = dict(s)
                                items = list(suite.get("items") or [])
                                items.append(item)
                                suite["items"] = items
                                suite["updatedAt"] = _now_iso()
                                store["suites"][i] = suite
                                break
                        if suite is None:
                            return self._json(404, {"error": "评测集不存在"})
                        _save_evals_unlocked(store)
                    return self._json(201, {"ok": True, "item": item, "suite": suite})
                if len(parts2) >= 3 and method == "PATCH":
                    iid = parts2[2]
                    try:
                        body = json.loads(self._read_body().decode("utf-8") or "{}")
                    except (UnicodeDecodeError, json.JSONDecodeError) as e:
                        return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                    if not isinstance(body, dict):
                        return self._json(400, {"error": "请求体必须是 JSON 对象"})
                    with _evals_lock:
                        store = _load_evals_unlocked()
                        found_suite = None
                        found_item = None
                        for i, s in enumerate(store["suites"]):
                            if s.get("id") != sid:
                                continue
                            items = list(s.get("items") or [])
                            for j, it in enumerate(items):
                                if it.get("id") != iid:
                                    continue
                                merged = dict(it)
                                merged.update(body)
                                merged["id"] = iid
                                try:
                                    cleaned = _sanitize_eval_item(merged)
                                except ValueError as e:
                                    return self._json(400, {"error": str(e)})
                                cleaned["id"] = iid
                                cleaned["createdAt"] = it.get("createdAt") or cleaned.get("createdAt") or _now_iso()
                                items[j] = cleaned
                                s2 = dict(s)
                                s2["items"] = items
                                s2["updatedAt"] = _now_iso()
                                store["suites"][i] = s2
                                found_suite = s2
                                found_item = cleaned
                                break
                            break
                        if found_item is None:
                            return self._json(404, {"error": "条目不存在"})
                        _save_evals_unlocked(store)
                    return self._json(200, {"ok": True, "item": found_item, "suite": found_suite})
                if len(parts2) >= 3 and method == "DELETE":
                    iid = parts2[2]
                    with _evals_lock:
                        store = _load_evals_unlocked()
                        found = False
                        for i, s in enumerate(store["suites"]):
                            if s.get("id") != sid: continue
                            items = [it for it in (s.get("items") or []) if it.get("id") != iid]
                            if len(items) == len(s.get("items") or []):
                                return self._json(404, {"error": "条目不存在"})
                            s2 = dict(s); s2["items"] = items; s2["updatedAt"] = _now_iso()
                            store["suites"][i] = s2; found = True; break
                        if not found: return self._json(404, {"error": "评测集不存在"})
                        _save_evals_unlocked(store)
                    return self._json(200, {"ok": True, "id": iid})
                return self._json(405, {"error": "method not allowed"})
            if len(parts2) != 1:
                return self._json(404, {"error": "not found"})
            if method in ("GET", "HEAD"):
                with _evals_lock:
                    store = _load_evals_unlocked()
                    for s in store["suites"]:
                        if s.get("id") == sid: return self._json(200, s)
                return self._json(404, {"error": "评测集不存在"})
            if method == "PATCH":
                try: body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try: patch = _sanitize_suite(body, partial=True)
                except ValueError as e: return self._json(400, {"error": str(e)})
                with _evals_lock:
                    store = _load_evals_unlocked(); found = None
                    for i, s in enumerate(store["suites"]):
                        if s.get("id") != sid: continue
                        s2 = dict(s)
                        for k in ("name", "note", "items", "kind", "layer", "owner", "asset", "fixedEnv", "example"):
                            if k in patch: s2[k] = patch[k]
                        s2["updatedAt"] = _now_iso(); store["suites"][i] = s2; found = s2; break
                    if found is None: return self._json(404, {"error": "评测集不存在"})
                    _save_evals_unlocked(store)
                return self._json(200, {"ok": True, "suite": found})
            if method == "DELETE":
                with _evals_lock:
                    store = _load_evals_unlocked()
                    before = len(store["suites"])
                    store["suites"] = [s for s in store["suites"] if s.get("id") != sid]
                    if len(store["suites"]) == before: return self._json(404, {"error": "评测集不存在"})
                    _save_evals_unlocked(store)
                return self._json(200, {"ok": True, "id": sid})
            return self._json(405, {"error": "method not allowed"})

        if path.startswith(EVALS_API + "/runs/"):
            rid = unquote(path[len(EVALS_API + "/runs/"):]).strip("/")
            if not rid or "/" in rid: return self._json(404, {"error": "not found"})
            if method in ("GET", "HEAD"):
                with _evals_lock:
                    store = _load_evals_unlocked()
                    for r in store["runs"]:
                        if r.get("id") == rid: return self._json(200, r)
                return self._json(404, {"error": "回测运行不存在"})
            if method == "PATCH":
                try: body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try: patch = _sanitize_run(body, partial=True)
                except ValueError as e: return self._json(400, {"error": str(e)})
                with _evals_lock:
                    store = _load_evals_unlocked(); found = None
                    for i, r in enumerate(store["runs"]):
                        if r.get("id") != rid: continue
                        r2 = dict(r)
                        for k in (
                            "status", "results", "summary", "finishedAt", "error", "suiteName",
                            "versionLabel", "env", "base", "agentCode", "systemPrompt", "skills", "contract",
                            "trials", "decision", "decisionReason", "criteriaSnapshot", "compareTo", "example", "fixed",
                        ):
                            if k in patch: r2[k] = patch[k]
                        store["runs"][i] = r2; found = r2; break
                    if found is None: return self._json(404, {"error": "回测运行不存在"})
                    _save_evals_unlocked(store)
                return self._json(200, {"ok": True, "run": found})
            if method == "DELETE":
                with _evals_lock:
                    store = _load_evals_unlocked()
                    before = len(store["runs"])
                    store["runs"] = [r for r in store["runs"] if r.get("id") != rid]
                    if len(store["runs"]) == before: return self._json(404, {"error": "回测运行不存在"})
                    _save_evals_unlocked(store)
                return self._json(200, {"ok": True, "id": rid})
            return self._json(405, {"error": "method not allowed"})

        return self._json(404, {"error": "not found"})


    # ------------------------------------------------------------ proxy
    def _proxy(self):
        base = (self.headers.get("X-Upstream-Base") or "").strip()
        if not base:
            return self._json(400, {"proxyError": True, "message": "缺少 X-Upstream-Base（页面顶部的 BASE）"})
        b = urlsplit(base)
        if b.scheme not in ("http", "https") or not b.hostname:
            return self._json(400, {"proxyError": True, "message": "BASE 必须是 http:// 或 https:// 开头的地址：%s" % base})

        rest = self.path[len(PROXY_PREFIX):] or "/"
        if not rest.startswith("/"):
            rest = "/" + rest
        target_path = b.path.rstrip("/") + rest  # rest 里可能带 ?query

        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n > 0 else None

        capture = None
        try:
            capture = history_store.begin_proxy(self.command, rest, body, base)
        except Exception as exc:
            history_store.log_failure("begin", exc)

        headers = {}
        for k, v in self.headers.items():
            if k.lower() in DROP_REQ:
                continue
            headers[k] = v
        headers["Host"] = b.netloc
        headers["Accept-Encoding"] = "identity"

        port = b.port or (443 if b.scheme == "https" else 80)
        conn = None
        upstream_status = None
        aborted = False

        def save_history():
            if capture is None:
                return
            try:
                capture.finish(upstream_status, aborted)
            except Exception as exc:
                history_store.log_failure("finish", exc)

        try:
            try:
                if b.scheme == "https":
                    conn = http.client.HTTPSConnection(b.hostname, port, timeout=30, context=ssl.create_default_context())
                else:
                    conn = http.client.HTTPConnection(b.hostname, port, timeout=30)
                conn.request(self.command, target_path, body=body, headers=headers)
                resp = conn.getresponse()
            except (socket.timeout, TimeoutError) as e:
                upstream_status = 504
                return self._json(504, {"proxyError": True, "message": "连接 BASE 超时：%s://%s（%s）" % (b.scheme, b.netloc, e)})
            except (ConnectionRefusedError, socket.gaierror, OSError) as e:
                upstream_status = 502
                return self._json(502, {"proxyError": True, "message": "无法连接 BASE %s://%s：%s" % (b.scheme, b.netloc, e)})

            upstream_status = resp.status
            # 流式阶段不设读超时：SSE 可能长时间没有数据
            try:
                if conn.sock is not None:
                    conn.sock.settimeout(None)
            except OSError:
                pass

            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                if k.lower() in HOP_BY_HOP:
                    continue
                self.send_header(k, v)
            self.send_header("X-Proxy-Target", b.scheme + "://" + b.netloc + target_path.split("?")[0])
            # 不回传 Content-Length：用 chunked 编码逐块发出，结束时写终止块
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            while True:
                chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(65536)
                if not chunk:
                    break
                if capture is not None:
                    try:
                        capture.feed(chunk)
                    except Exception as exc:
                        history_store.log_failure("feed", exc)
                if self.command != "HEAD":
                    self.wfile.write(b"%X\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
            if self.command != "HEAD":
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # 浏览器中止了请求（如点了停止生成）。状态要在连接断开之后再落库。
            aborted = True
            self.close_connection = True
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            save_history()


    def _monitor_api(self):
        parts = urlsplit(self.path)
        path = parts.path
        method = self.command

        if path.rstrip("/") == MONITOR_API:
            if method in ("GET", "HEAD"):
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    queries = list(store["queries"])
                    runs = sorted(store["runs"], key=lambda r: r.get("startedAt") or "", reverse=True)
                    settings = store.get("settings") or {"intervalSec": 0, "autoEnabled": False}
                    stats = _monitor_stats(store)
                alerts = sorted(store.get("alerts") or [], key=lambda a: a.get("createdAt") or "", reverse=True)
                return self._json(200, {
                    "queries": queries,
                    "runs": runs,
                    "settings": settings,
                    "stats": stats,
                    "alerts": alerts,
                })
            return self._json(405, {"error": "method not allowed"})

        if path.rstrip("/") == MONITOR_API + "/settings":
            if method == "PATCH":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    patch = _sanitize_monitor_settings(body)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    st = dict(store.get("settings") or {})
                    st.update(patch)
                    store["settings"] = {
                        "intervalSec": int(st.get("intervalSec") or 0),
                        "autoEnabled": bool(st.get("autoEnabled")),
                    }
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "settings": store["settings"]})
            return self._json(405, {"error": "method not allowed"})

        if path.rstrip("/") == MONITOR_API + "/queries":
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    q = _sanitize_monitor_query(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not q.get("id"):
                    q["id"] = "mq-" + uuid.uuid4().hex[:12]
                q["createdAt"] = q.get("createdAt") or _now_iso()
                if "expectNotFail" not in q:
                    q["expectNotFail"] = True
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    store["queries"].append(q)
                    _save_monitor_unlocked(store)
                return self._json(201, {"ok": True, "query": q})
            return self._json(405, {"error": "method not allowed"})

        if path.startswith(MONITOR_API + "/queries/"):
            qid = unquote(path[len(MONITOR_API + "/queries/"):]).strip("/")
            if not qid or "/" in qid:
                return self._json(404, {"error": "not found"})
            if method == "DELETE":
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    before = len(store["queries"])
                    store["queries"] = [x for x in store["queries"] if x.get("id") != qid]
                    if len(store["queries"]) == before:
                        return self._json(404, {"error": "巡检 Query 不存在"})
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "id": qid})
            if method == "PATCH":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    patch = _sanitize_monitor_query(body, partial=True)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    found = None
                    for i, x in enumerate(store["queries"]):
                        if x.get("id") != qid: continue
                        x2 = dict(x)
                        for k in (
                            "query", "expectNote", "expectContains", "expectTools", "expectNotFail",
                            "patrolKind", "frequency", "sampleDesc", "alertRule", "example",
                        ):
                            if k in patch: x2[k] = patch[k]
                        store["queries"][i] = x2; found = x2; break
                    if found is None:
                        return self._json(404, {"error": "巡检 Query 不存在"})
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "query": found})
            return self._json(405, {"error": "method not allowed"})

        if path.rstrip("/") == MONITOR_API + "/runs":
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    run = _sanitize_monitor_run(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not run.get("id"):
                    run["id"] = "mr-" + uuid.uuid4().hex[:12]
                run["startedAt"] = run.get("startedAt") or _now_iso()
                if "results" not in run:
                    run["results"] = []
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    store["runs"].append(run)
                    store["runs"] = sorted(store["runs"], key=lambda r: r.get("startedAt") or "")[-100:]
                    _save_monitor_unlocked(store)
                return self._json(201, {"ok": True, "run": run})
            return self._json(405, {"error": "method not allowed"})

        if path.startswith(MONITOR_API + "/runs/"):
            rid = unquote(path[len(MONITOR_API + "/runs/"):]).strip("/")
            if not rid or "/" in rid:
                return self._json(404, {"error": "not found"})
            if method in ("GET", "HEAD"):
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    for r in store["runs"]:
                        if r.get("id") == rid: return self._json(200, r)
                return self._json(404, {"error": "巡检运行不存在"})
            if method == "PATCH":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    patch = _sanitize_monitor_run(body, partial=True)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    found = None
                    for i, r in enumerate(store["runs"]):
                        if r.get("id") != rid: continue
                        r2 = dict(r)
                        for k in ("status", "results", "summary", "finishedAt", "error",
                                  "env", "base", "agentCode", "systemPrompt", "skills",
                                  "contract", "intervalSec", "trigger", "example", "note"):
                            if k in patch: r2[k] = patch[k]
                        store["runs"][i] = r2; found = r2; break
                    if found is None:
                        return self._json(404, {"error": "巡检运行不存在"})
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "run": found})
            if method == "DELETE":
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    before = len(store["runs"])
                    store["runs"] = [r for r in store["runs"] if r.get("id") != rid]
                    if len(store["runs"]) == before:
                        return self._json(404, {"error": "巡检运行不存在"})
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "id": rid})
            return self._json(405, {"error": "method not allowed"})


        if path.rstrip("/") == MONITOR_API + "/alerts":
            if method in ("GET", "HEAD"):
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    alerts = sorted(store.get("alerts") or [], key=lambda a: a.get("createdAt") or "", reverse=True)
                return self._json(200, {"alerts": alerts, "total": len(alerts)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                # support batch: {alerts:[...]} or single alert
                items = body.get("alerts") if isinstance(body, dict) and isinstance(body.get("alerts"), list) else [body]
                created = []
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    alerts = list(store.get("alerts") or [])
                    for raw in items:
                        try:
                            a = _sanitize_alert(raw, partial=False)
                        except ValueError as e:
                            return self._json(400, {"error": str(e)})
                        if not a.get("id"):
                            a["id"] = "al-" + uuid.uuid4().hex[:12]
                        a["createdAt"] = a.get("createdAt") or _now_iso()
                        # dedupe open alerts of same type+message
                        exists = next((x for x in alerts if x.get("status") == "open" and x.get("type") == a.get("type") and x.get("message") == a.get("message")), None)
                        if exists:
                            created.append(exists)
                            continue
                        alerts.append(a)
                        created.append(a)
                    store["alerts"] = sorted(alerts, key=lambda a: a.get("createdAt") or "")[-200:]
                    _save_monitor_unlocked(store)
                return self._json(201, {"ok": True, "alerts": created})
            return self._json(405, {"error": "method not allowed"})

        if path.startswith(MONITOR_API + "/alerts/"):
            aid = unquote(path[len(MONITOR_API + "/alerts/"):]).strip("/")
            if not aid or "/" in aid:
                return self._json(404, {"error": "not found"})
            if method == "PATCH":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    patch = _sanitize_alert(body, partial=True)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _monitor_lock:
                    store = _load_monitor_unlocked()
                    found = None
                    alerts = list(store.get("alerts") or [])
                    for i, a in enumerate(alerts):
                        if a.get("id") != aid:
                            continue
                        a2 = dict(a)
                        for k in ("status", "ackedAt", "message", "detail"):
                            if k in patch:
                                a2[k] = patch[k]
                        if a2.get("status") == "acked" and not a2.get("ackedAt"):
                            a2["ackedAt"] = _now_iso()
                        alerts[i] = a2
                        found = a2
                        break
                    if found is None:
                        return self._json(404, {"error": "告警不存在"})
                    store["alerts"] = alerts
                    _save_monitor_unlocked(store)
                return self._json(200, {"ok": True, "alert": found})
            return self._json(405, {"error": "method not allowed"})

        return self._json(404, {"error": "not found"})



    def _experiments_api(self):
        parts = urlsplit(self.path)
        path = parts.path
        method = self.command

        if path.rstrip("/") == EXPERIMENTS_API:
            if method in ("GET", "HEAD"):
                with _experiments_lock:
                    store = _load_experiments_unlocked()
                    exps = sorted(store["experiments"], key=lambda e: e.get("startedAt") or "", reverse=True)
                return self._json(200, {"experiments": exps, "total": len(exps)})
            if method == "POST":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    exp = _sanitize_experiment(body, partial=False)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                if not exp.get("id"):
                    exp["id"] = "ex-" + uuid.uuid4().hex[:12]
                exp["startedAt"] = exp.get("startedAt") or _now_iso()
                with _experiments_lock:
                    store = _load_experiments_unlocked()
                    store["experiments"].append(exp)
                    store["experiments"] = sorted(store["experiments"], key=lambda e: e.get("startedAt") or "")[-100:]
                    _save_experiments_unlocked(store)
                return self._json(201, {"ok": True, "experiment": exp})
            return self._json(405, {"error": "method not allowed"})

        if path.startswith(EXPERIMENTS_API + "/"):
            eid = unquote(path[len(EXPERIMENTS_API + "/"):]).strip("/")
            if not eid or "/" in eid:
                return self._json(404, {"error": "not found"})
            if method in ("GET", "HEAD"):
                with _experiments_lock:
                    store = _load_experiments_unlocked()
                    for e in store["experiments"]:
                        if e.get("id") == eid:
                            return self._json(200, e)
                return self._json(404, {"error": "实验不存在"})
            if method == "PATCH":
                try:
                    body = json.loads(self._read_body().decode("utf-8") or "{}")
                except (UnicodeDecodeError, json.JSONDecodeError) as e:
                    return self._json(400, {"error": "请求体不是合法 JSON：%s" % e})
                try:
                    patch = _sanitize_experiment(body, partial=True)
                except ValueError as e:
                    return self._json(400, {"error": str(e)})
                with _experiments_lock:
                    store = _load_experiments_unlocked()
                    found = None
                    for i, e in enumerate(store["experiments"]):
                        if e.get("id") != eid:
                            continue
                        e2 = dict(e)
                        for k in ("status", "finishedAt", "primary", "variant", "primaryResult", "variantResult",
                                  "name", "note", "error", "expectContains", "expectTools", "expectNotFail", "query", "mode",
                                  "example", "localOnly"):
                            if k in patch:
                                e2[k] = patch[k]
                        store["experiments"][i] = e2
                        found = e2
                        break
                    if found is None:
                        return self._json(404, {"error": "实验不存在"})
                    _save_experiments_unlocked(store)
                return self._json(200, {"ok": True, "experiment": found})
            if method == "DELETE":
                with _experiments_lock:
                    store = _load_experiments_unlocked()
                    before = len(store["experiments"])
                    store["experiments"] = [e for e in store["experiments"] if e.get("id") != eid]
                    if len(store["experiments"]) == before:
                        return self._json(404, {"error": "实验不存在"})
                    _save_experiments_unlocked(store)
                return self._json(200, {"ok": True, "id": eid})
            return self._json(405, {"error": "method not allowed"})

        return self._json(404, {"error": "not found"})

    # ------------------------------------------------------------ history viewer (read-only)
    def _history_body(self):
        try:
            raw = self._read_body().decode("utf-8") or "{}"
            body = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._json(400, {"error": "请求体不是合法 JSON：%s" % exc})
            return None
        if not isinstance(body, dict):
            self._json(400, {"error": "请求体必须是 JSON 对象"})
            return None
        return body

    def _history_api(self):
        path = urlsplit(self.path).path.rstrip("/")
        prefix = HISTORY_API + "/"
        try:
            if path == HISTORY_API and self.command == "POST":
                body = self._history_body()
                if body is None:
                    return
                settings = body.get("settings") if isinstance(body.get("settings"), dict) else {}
                session_id = body.get("sessionId") or settings.get("sessionId")
                conversation, created = history_store.create_conversation(
                    session_id,
                    body.get("userId") or settings.get("userId"),
                    body.get("agentCode") or settings.get("agentCode"),
                    body.get("contract") or settings.get("contract"),
                    body.get("env") or settings.get("env"),
                    settings,
                )
                return self._json(201 if created else 200, {"ok": True, "created": created, "conversation": conversation})
            if path == HISTORY_API and self.command in ("GET", "HEAD"):
                return self._json(200, history_store.read_history_index())
            if path == HISTORY_API:
                return self._json(405, {"error": "method not allowed"})
            if not path.startswith(prefix):
                return self._json(404, {"error": "not found"})
            conversation_id = unquote(path[len(prefix):]).strip("/")
            if conversation_id.endswith("/stop") and self.command == "POST":
                conversation_id = conversation_id[: -len("/stop")].strip("/")
                if not conversation_id or "/" in conversation_id:
                    return self._json(404, {"error": "not found"})
                marked = history_store.mark_latest_turn_stopped(conversation_id)
                if marked is None:
                    return self._json(404, {"error": "会话不存在或还没有轮次"})
                return self._json(200, {"ok": True, "turn": marked})
            if not conversation_id or "/" in conversation_id:
                return self._json(404, {"error": "not found"})
            if self.command == "PATCH":
                body = self._history_body()
                if body is None:
                    return
                conversation = history_store.update_conversation(conversation_id, body)
            elif self.command in ("GET", "HEAD"):
                conversation = history_store.read_conversation(conversation_id)
            else:
                return self._json(405, {"error": "method not allowed"})
        except ValueError as exc:
            return self._json(400, {"error": str(exc)})
        except Exception as exc:
            history_store.log_failure("read", exc)
            return self._json(500, {"error": "读取对话历史失败"})
        if conversation is None:
            if not os.path.isfile(history_store.HISTORY_DB):
                return self._json(200, {
                    "empty": True,
                    "dbExists": False,
                    "path": "data/history/history.sqlite",
                    "conversation": None,
                })
            return self._json(404, {"error": "会话不存在"})
        return self._json(200, {"empty": False, "dbExists": True, "conversation": conversation})

    # ------------------------------------------------------------ dispatch
    def _dispatch(self):
        path = urlsplit(self.path).path
        if path.startswith(PROXY_PREFIX + "/") or path == PROXY_PREFIX:
            return self._proxy()
        if path.startswith(SAMPLES_API):
            return self._samples_api()
        if path.startswith(CASES_API):
            return self._cases_api()
        if path.startswith(EVALS_API):
            return self._evals_api()
        if path.startswith(MONITOR_API):
            return self._monitor_api()
        if path.startswith(EXPERIMENTS_API):
            return self._experiments_api()
        if path.startswith(HISTORY_API):
            return self._history_api()
        if self.command in ("GET", "HEAD"):
            return self._serve_static()
        return self._json(405, {"error": "method not allowed"})

    do_GET = _dispatch
    do_HEAD = _dispatch
    do_POST = _dispatch
    do_PUT = _dispatch
    do_DELETE = _dispatch
    do_PATCH = _dispatch


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_mock(port):
    sys.path.insert(0, BACKEND_DIR)
    import mock_server
    srv = mock_server.Server(("127.0.0.1", port), mock_server.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print("ReactCore mock 已启动：http://127.0.0.1:%d" % port, flush=True)


def main():
    ap = argparse.ArgumentParser(description="ReactCore 可视化调用页面（本机代理，仅 127.0.0.1）")
    ap.add_argument("--port", type=int, default=8788, help="页面端口，默认 8788")
    ap.add_argument("--mock", action="store_true", help="同时启动本地 mock（127.0.0.1:18080）")
    ap.add_argument("--mock-port", type=int, default=18080)
    args = ap.parse_args()
    _ensure_data_dir()
    try:
        history_store.init()
    except Exception as exc:
        history_store.log_failure("init", exc)
    if not os.path.exists(SAMPLES_PATH):
        with _samples_lock:
            _save_samples_unlocked(_empty_store())
    if not os.path.exists(CASES_PATH):
        with _cases_lock:
            _save_cases_unlocked(_empty_cases_store())
    if not os.path.exists(EVALS_PATH):
        with _evals_lock:
            _save_evals_unlocked(_empty_evals_store())
    if not os.path.exists(MONITOR_PATH):
        with _monitor_lock:
            _save_monitor_unlocked(_empty_monitor_store())
    if not os.path.exists(EXPERIMENTS_PATH):
        with _experiments_lock:
            _save_experiments_unlocked(_empty_experiments_store())
    if args.mock:
        start_mock(args.mock_port)
    srv = Server(("127.0.0.1", args.port), Handler)
    print("ReactCore 可视化调用页面：http://127.0.0.1:%d/  （仅本机可访问，Ctrl+C 退出）" % args.port, flush=True)
    print("样本沉淀数据文件：%s" % SAMPLES_PATH, flush=True)
    print("Case 池数据文件：%s" % CASES_PATH, flush=True)
    print("离线评测数据文件：%s" % EVALS_PATH, flush=True)
    print("在线监控数据文件：%s" % MONITOR_PATH, flush=True)
    print("对比实验数据文件：%s" % EXPERIMENTS_PATH, flush=True)
    print("对话历史数据库：%s" % history_store.HISTORY_DB, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
