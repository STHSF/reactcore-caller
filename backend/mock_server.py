#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ReactCore 本地 mock 服务（仅 Python 标准库）。

按《ReactCore接口文档》里的样例报文回放 11 个接口，用于在连不上测试环境时
演示 / 验证「ReactCore 可视化调用页面」。只监听 127.0.0.1。

用法：
  python3 mock_server.py                 # 默认 127.0.0.1:18080
  python3 mock_server.py --port 18081
  页面顶部 BASE 选择「本地 mock」，或手动填 http://127.0.0.1:18080

约定（仅为 mock 演示用，真实服务没有这些行为）：
  - 正式契约 / 兼容契约：body 里带 "mockSlow": true 时，帧间隔拉长到约 2.5 秒，便于点「停止生成」；
    带 "mockError": true 时，正式契约最后发 error 帧而不是 done。
  - agentCode / agentId 为 lingxi-guard 时，回放文档里的「拒答样例」。
  - 取消：traceId 为空 -> 400；命中 mock 里仍在进行的流 -> 204；否则 -> 404。
  - 轨迹：traceId 为 01M9CV8JBY78330VX0NY1W4V7M -> 200（文档中的成功结构，字段名为 messages，OpenAI 风格）；
    mock 对话轮次产生的 traceId -> 200（按该轮请求与回放的工具生成，字段与文档成功结构一致）；
    其余 -> 404（Spring 默认错误体）。
    查询参数 extras：默认 keep 保留 messages 内部扩展字段 name/is_error/image_count；extras=drop 只输出 OpenAI 标准字段。
    查询参数 full：默认 false，响应与不带该参数时一致（不含 rounds，也不含已删除的 messagesFull）。
    full=true 追加 rounds[]，并为 modelCalls 补 tools 快照与 metadata。mockScenario=fullfail 时多一条 metadata.success=false 的模型调用。
    轨迹查询参数（仅 mock）：?mockTrace404=1 总是 404；?mockTrace503=1 返回 503（未配置数据源）；
    ?mockTraceLate=1 模拟落库延迟：同一 traceId 前 2 次查询返回 404，之后返回 200。
  - SFT：GET /api/agent/trace/{traceId}/sft 返回 text/plain JSONL，带 Content-Disposition。
    文档样例 traceId 回放 mock-data/sft_doc.jsonl；对话轮次 traceId 按该轮 messages 生成。
    无轨迹 404；?mockScenario=503 为 503 空体；?mockScenario=503json 回放文档里那份带 message 的 503（与「空体」表述不一致，仅供对照）。
    metadata.success=false 的模型调用不写入 JSONL。extras 只剥离 messages 内扩展字段，保留 __meta__。
  - 会话目录 GET /internal/sessions：默认返回文档样例；?mockScenario=empty 空数据；?mockScenario=503 未配置数据源。
    支持 userId 过滤与 limit 钳制到 1~200。
  - GET /internal/agents：文档正文没有响应样例。默认返回按「编码+展示名」编写的 mock 目录；?mockScenario=503 返回 503。
  - POST/GET /internal/feedback：文档正文没有字段说明。GET 返回 mock 占位条目；POST 把 JSON 对象记在内存里。?mockScenario=503 返回 503。
  - 预览：?mockDisabled=1 -> 404（模拟开关未开）。
  - MCP：带 ?mockGateway=1 -> 403 网关样式（模拟经网关对外访问）。
  - 工具场景（仅 mock，用于演示 toolCalls 与工具卡片的对应）：请求体 "mockTools" 或 query 中写 [mock:xxx]：
      twice = 正式契约同一工具 skill_load 调用两次（step 1、2）；two = 两个不同工具；
      extra = 轨迹 toolCalls 多一条没有对应流式工具卡片的记录；tools = 兼容契约轨迹带 toolCalls（兼容契约本身没有工具帧）。
  - 调试场景（仅 mock）：请求体 "mockScenario"（对话接口）或查询参数 ?mockScenario=（轨迹 / 预览 / MCP / 取消）
    选择 mock-data/ 里的样例，页面「本地 mock」下的场景下拉框会带上它；消息里的 [mock:scenario=xxx] 也可以。
    对话：doc（文档样例流）/ guard（拒答）/ error（error 终帧）/ thinkblanks（思考分片带大量空行）/
          compat（兼容契约样例）/ compatguard / compatblanks，以及已有的工具场景 twice 等。
    轨迹：doc200（文档成功结构原文，含 "..."）/ doc200filled（mock 补全）/ 404 / 503。
    会话目录：doc（文档样例）/ empty / 503。
    取消：204 / 400 / 404（强制返回该状态码，无响应体；204 不会中止任何流）。
    预览：firstTurn / base / disabled（404）。MCP：gateway（403）。
    mockScenario 优先于消息里的 [mock:xxx] 标记；不带 mockScenario 时行为与以前一致。
  - 样例文件在 mock-data/ 目录；缺失时使用 mock_server.py 内置的同样内容。
  - 每一轮对话生成新的 traceId（accepted.traceId / 兼容契约帧 id），便于区分多轮；
    收到的对话请求体会打印到 stderr（[mock] chat ... / [mock] compat ...），便于核对 sessionId 等多轮参数。
  - 工具帧只含文档样例中的字段（tool / step / toolUseId / success），不额外编造 input / output。
"""
import argparse
import json
import re
import os
import socket
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs, unquote

GROUPS = ("refer", "data", "aux", "methods")
MOCK_DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "mock-data")


def load_mock_file(name):
    """读取 mock-data/ 下的样例文件；不存在或损坏时返回 None，调用方改用内置内容。"""
    try:
        with open(os.path.join(MOCK_DATA_DIR, name), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def load_sse_frames(name, trace_id):
    data = load_mock_file(name)
    if not isinstance(data, dict) or not isinstance(data.get("frames"), list):
        return None
    try:
        return [(float(d), str(t).replace("{{TRACE_ID}}", trace_id)) for d, t in data["frames"]]
    except Exception:
        return None

# ---------------------------------------------------------------- 样例报文
OFFICIAL_TRACE = "01M9C9XKZMYK0CJAMDV903XN1N"
COMPAT_TRACE = "01M9CV47Q99K99DVAT4GXDA322"
TRACE_OK_ID = "01M9CV8JBY78330VX0NY1W4V7M"

NORMAL_ANSWER = "**100℃**(标准大气压101.325 kPa下,水在100摄氏度沸腾)。"
REFUSAL_ANSWER = ("这个问题超出了证券金融咨询的范围，我这边不方便回答哦。\n\n"
                  "灵犀专注于国泰海通证券的行情查询、个股/基金/行业分析、业务规则与投教等服务，"
                  "如果您有相关金融问题，欢迎随时向我提问。\n\n"
                  "**您想了解一下大盘最新行情走势吗？**")


CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def new_trace_id():
    """生成 ULID 样式的 26 位 traceId（仅 mock 用）。"""
    import random
    return "".join(random.choice(CROCKFORD) for _ in range(26))


def j(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


MOCK_SCENARIOS = ("twice", "two", "extra", "tools", "userid", "keyed", "badid", "nested")


CHAT_DEBUG_SCENARIOS = ("doc", "guard", "error", "thinkblanks", "compat", "compatguard", "compatblanks")


def picked_scenario(body, qs=None):
    """仅 mock：请求体 mockScenario、查询参数 mockScenario，或消息中的 [mock:scenario=xxx]。"""
    sc = str((body or {}).get("mockScenario") or "").strip()
    if not sc and qs:
        sc = str((qs.get("mockScenario") or [""])[0]).strip()
    if not sc:
        m = re.search(r"\[mock:scenario=([A-Za-z0-9_-]+)\]", json.dumps(body or {}, ensure_ascii=False))
        if m:
            sc = m.group(1)
    return sc.lower()


def mock_scenario(body):
    """仅 mock：请求体 mockTools 或 query 中的 [mock:xxx] 选择工具场景。
    twice = 同一工具调用两次；two = 两个不同工具；extra = 轨迹里多一条没有对应流式工具卡片的 toolCall；
    tools = 兼容契约轨迹中带 toolCalls；
    userid = 轨迹 toolCalls 的 id 字段拼写为 tool_user_id；keyed = toolCalls 为以 toolUseId 为键的对象；
    badid = 轨迹多一条 id 对不上任何流式工具、但工具名相同的记录；nested = id 与结果放在子对象 / JSON 字符串里。"""
    sc = str((body or {}).get("mockTools") or "")
    if sc in MOCK_SCENARIOS:
        return sc
    text = json.dumps(body or {}, ensure_ascii=False)
    for k in MOCK_SCENARIOS:
        if "[mock:%s]" % k in text:
            return k
    return ""


def tool_pair(tool, step, call_id, n):
    return [
        (0.7 if n == 0 else 0.4, "id:%d\nevent:tool_start\ndata:%s\n\n" % (124 + 10 * n, j(
            {"tool": tool, "step": step, "toolUseId": call_id}))),
        (0.9, "id:%d\nevent:tool_end\ndata:%s\n\n" % (126 + 10 * n, j(
            {"tool": tool, "success": True, "step": step, "toolUseId": call_id}))),
    ]


def official_frames(trace_id, guard, error, scenario="", debug=""):
    """返回 [(延迟秒, 原始帧文本)]，帧文本含结尾空行。"""
    frames = [
        (0.1, "event:accepted\ndata:%s\n\n" % j({"traceId": trace_id})),
        (0.5, "id:1\nevent:progress\ndata:%s\n\n" % j({"text": "准备完成，开始处理"})),
        (0.6, "id:2\nevent:thinking\ndata:%s\n\n" % j({"text": "The"})),
        (0.3, "id:3\nevent:thinking\ndata:%s\n\n" % j({"text": " user asks about the boiling point of water."})),
        (0.3, "id:4\nevent:thinking\ndata:%s\n\n" % j({"text": " I should answer concisely."})),
    ]
    if guard:
        # 拒答样例（lingxi-guard 触发红线，done 帧）
        frames.append((0.6, "id:55\nevent:done\ndata:%s\n\n" % j({"answer": REFUSAL_ANSWER})))
        return frames
    if debug == "thinkblanks":
        loaded = load_sse_frames("official_think_blanks.sse.json", trace_id)
        if loaded:
            return loaded
        frames = list(frames[:2]) + [
            (0.6, "id:2\nevent:thinking\ndata:%s\n\n" % j({"text": "\n" * 12 + "The user asks about the boiling point of water." + "\n" * 8})),
            (0.4, "id:3\nevent:thinking\ndata:%s\n\n" % j({"text": "\n" * 6})),
            (0.4, "id:4\nevent:thinking\ndata:%s\n\n" % j({"text": "   \n\n\n\nI should check whether a skill is needed." + "\n" * 12})),
        ]
        frames += tool_pair("skill_load", 1, "call_62fcdf2862c64305b56f05f6", 0)
        frames += [
            (0.4, "id:5\nevent:thinking\ndata:%s\n\n" % j({"text": "\n" * 6 + "skill_load finished, now I can answer." + "\n" * 12})),
            (0.4, "id:6\nevent:thinking\ndata:%s\n\n" % j({"text": "\n" * 20})),
        ]
        frames += [
            (0.5, "id:40\nevent:content\ndata:%s\n\n" % j({"text": "水在标准大气压下"})),
            (0.4, "id:41\nevent:content\ndata:%s\n\n" % j({"text": "的沸点是100摄氏度。"})),
            (0.5, "id:55\nevent:done\ndata:%s\n\n" % j({"answer": NORMAL_ANSWER})),
        ]
        return frames
    frames += tool_pair("skill_load", 1, "call_62fcdf2862c64305b56f05f6", 0)
    if scenario == "twice":
        frames += tool_pair("skill_load", 2, "call_7a1d0c9e5b3f4e2a8d6c1b0f", 1)
    elif scenario == "two":
        frames += tool_pair("lingxi-refer-knowledge_search", 2, "call_3e9b8a7c6d5e4f3a2b1c0d9e", 1)
    frames += [
        # content 分片的 id 故意小于 tool 帧、且 done 的 id 为 55（与文档样例一致：id 是帧序，可能不按到达顺序递增）
        (0.5, "id:40\nevent:content\ndata:%s\n\n" % j({"text": "水在标准大气压下"})),
        (0.4, "id:41\nevent:content\ndata:%s\n\n" % j({"text": "的沸点是100摄氏度。"})),
    ]
    if error:
        frames.append((0.5, "id:56\nevent:error\ndata:%s\n\n" % j({"message": "模型调用失败：上游超时（mock 演示）"})))
    else:
        frames.append((0.5, "id:55\nevent:done\ndata:%s\n\n" % j({"answer": NORMAL_ANSWER})))
    return frames


def sse_data_lines(text):
    """把含换行的裸文本写成多条 data: 行（SSE 中同一事件的多条 data 行按换行连接）。"""
    return "".join("data:%s\n" % ((" " + ln) if ln else "") for ln in text.split("\n"))


def compat_blank_frames(trace_id):
    """兼容契约：思考内容带大量空行（mock 调试数据）。"""
    tid = trace_id
    fin = {"data": {"data": {"readMessage": COMPAT_READ_MESSAGE}, "type": 0}, "replaceMap": {}}
    th1 = "thinking:" + "\n" * 10 + " This is a simple factual question about the boiling point of water." + "\n" * 8 + "It does not need tools." + "\n" * 10
    th2 = "thinking:" + "\n" * 15
    return [
        (0.2, "event:message\nid:%s\ndata:progress: 第1步完成\n\n" % tid),
        (0.6, "event:message\nid:%s\n%s\n" % (tid, sse_data_lines(th1))),
        (0.4, "event:message\nid:%s\n%s\n" % (tid, sse_data_lines(th2))),
        (0.6, "event:message\nid:%s\ndata:您好,我是国泰海通证券的智能服务机器人\"灵犀\"...\ndata:\ndata:如果您想了解**期货品种行情...\n\n" % tid),
        (0.6, "event:message\nid:%s\ndata:finish: %s\n\n" % (tid, j(fin))),
        (0.2, "event:execution_terminal\nid:%s\ndata:%s\n\n" % (tid, j({"traceId": tid, "outcome": "SUCCEEDED", "reasonCode": "COMPLETED"}))),
    ]


COMPAT_READ_MESSAGE = ("您好,我是国泰海通证券的智能服务机器人\"灵犀\"，很高兴为您服务。"
                       "水在标准大气压（101.325 kPa）下的沸点是100℃。")
COMPAT_REFUSAL = ("您好,我是国泰海通证券的智能服务机器人\"灵犀\"。"
                  "这个问题超出了证券金融咨询的范围，我这边不方便回答哦。\n\n"
                  "如果您想了解**期货品种行情**、个股或基金分析，欢迎随时向我提问。")


def compat_frames(trace_id, guard, debug=""):
    tid = trace_id
    if debug in ("compatblanks", "thinkblanks") and not guard:
        loaded = load_sse_frames("compat_think_blanks.sse.json", trace_id)
        if loaded:
            return loaded
        return compat_blank_frames(trace_id)
    read_msg = COMPAT_REFUSAL if guard else COMPAT_READ_MESSAGE
    # 文档信封：{"data":{"data":{"readMessage":"您好,我是..."},"type":0},"replaceMap":{}}
    finish_env = {"data": {"data": {"readMessage": read_msg}, "type": 0}, "replaceMap": {}}
    frames = [
        (0.2, "event:message\nid:%s\ndata:progress: 第1步完成\n\n" % tid),
        (0.6, "event:message\nid:%s\ndata:thinking: This is a simple factual question about the boiling point of water.\n\n" % tid),
    ]
    if guard:
        frames.append((0.6, "event:message\nid:%s\ndata:您好,我是国泰海通证券的智能服务机器人\"灵犀\"。\n"
                            "data:\n"
                            "data:如果您想了解**期货品种行情**...\n\n" % tid))
    else:
        frames.append((0.6, "event:message\nid:%s\ndata:您好,我是国泰海通证券的智能服务机器人\"灵犀\"...\n"
                            "data:\n"
                            "data:如果您想了解**期货品种行情...\n\n" % tid))
    frames += [
        (0.6, "event:message\nid:%s\ndata:finish: %s\n\n" % (tid, j(finish_env))),
        (0.2, "event:execution_terminal\nid:%s\ndata:%s\n\n" % (tid, j(
            {"traceId": tid, "outcome": "SUCCEEDED", "reasonCode": "COMPLETED"}))),
    ]
    return frames


# mock 对话轮次登记：traceId -> {"contract", "body", "guard", "error", "tools": [...], "cancelled": bool, "lookups": int}
CHAT_TRACES = {}
CHAT_TRACES_LOCK = threading.Lock()


def remember_chat_trace(trace_id, contract, body, guard, error=False, scenario=""):
    with CHAT_TRACES_LOCK:
        CHAT_TRACES[trace_id] = {"contract": contract, "body": body, "guard": guard, "error": error,
                                 "tools": [], "cancelled": False, "lookups": 0, "scenario": scenario}


def chat_trace_body(trace_id, rec):
    body = rec["body"] or {}
    if rec["contract"] == "official":
        session = body.get("sessionId")
        agent = body.get("agentCode")
        query = body.get("query")
        if rec["guard"]:
            reply = REFUSAL_ANSWER
        elif rec["error"]:
            reply = None
        else:
            reply = NORMAL_ANSWER
    else:
        ext = body.get("extend") if isinstance(body.get("extend"), dict) else {}
        session = ext.get("sessionId")
        agent = body.get("agentId")
        inputs = body.get("inputs") if isinstance(body.get("inputs"), list) else []
        query = next((i.get("text") for i in inputs if isinstance(i, dict) and i.get("type") == "text"), None)
        reply = COMPAT_REFUSAL if rec["guard"] else COMPAT_READ_MESSAGE
    if rec["cancelled"]:
        end_reason = "CANCELLED"
        reply = None
    elif rec["error"]:
        end_reason = "ERROR"
    else:
        end_reason = "FINISHED"
    tools = list(rec["tools"])
    sc = rec.get("scenario") or ""
    if rec["contract"] == "compat":
        # 兼容契约没有工具帧；场景 tools 时轨迹里仍给出 toolCalls（仅文档字段）
        if sc == "tools" and not rec["guard"]:
            tools = [{"trace_id": trace_id, "turn": 1, "tool": "skill_load", "success": True,
                      "tool_use_id": "call_compat_tools_1",
                      "mock_result": mock_tool_result("skill_load", 1, "call_compat_tools_1")},
                     {"trace_id": trace_id, "turn": 2, "tool": "lingxi-refer-knowledge_search", "success": True,
                      "tool_use_id": "call_compat_tools_2",
                      "mock_result": mock_tool_result("lingxi-refer-knowledge_search", 2, "call_compat_tools_2")}]
    elif sc == "extra" and tools:
        tools.append({"trace_id": trace_id, "turn": 2, "tool": "lingxi-data-quote_query", "success": False,
                      "tool_use_id": "call_extra_not_streamed",
                      "mock_result": mock_tool_result("lingxi-data-quote_query", 2, "call_extra_not_streamed")})
    elif sc == "twice" and len(tools) > 1:
        tools.reverse()   # 轨迹顺序与流式顺序相反：只有按 toolUseId 匹配才能把结果放到正确的卡片下
    elif sc == "badid" and tools:
        tools.append({"trace_id": trace_id, "turn": 1, "tool": tools[0].get("tool"), "success": True,
                      "tool_use_id": "call_unknown_id",
                      "mock_result": mock_tool_result(tools[0].get("tool"), 1, "call_unknown_id")})
    elif sc == "nested":
        tools = [{"trace_id": trace_id, "turn": t.get("turn"), "tool": t.get("tool"), "success": t.get("success"),
                  "detail": {"tool_use_id": t.get("tool_use_id") or t.get("tool_user_id")},
                  "payload_json": json.dumps({"mock_result": t.get("mock_result")}, ensure_ascii=False)}
                 for t in tools]
    if sc == "keyed":
        tools = {(t.get("tool_use_id") or t.get("tool_user_id") or ("item%d" % i)): {k: v for k, v in t.items() if k not in ("tool_use_id", "tool_user_id")}
                 for i, t in enumerate(tools)}
    tool_list = list(tools.values()) if isinstance(tools, dict) else list(tools)
    out = {
        "traceId": trace_id,
        "session_id": session,
        "user_id": body.get("userId"),
        "agent_code": agent,
        "query": query,
        "reply": reply,
        "end_reason": end_reason,
        "steps": 2 if tool_list else 1,
        "tool_call_count": len(tool_list),
        "prompt_tokens": 1234,
        "completion_tokens": 56,
        "duration_ms": 4800,
        # mock 补全：以前这里是空对象 / 空数组。内容为 mock 模拟，不是真实库里的数据。
        "state": {
            "mcp.loaded": ["lingxi-refer-*"],
            "mock.note": "mock 补全：对话轮次轨迹的 state，模拟内容，不是真实库数据",
            "mock.contract": rec["contract"],
            "mock.end_reason": end_reason,
        },
        "messages": mock_messages(query, reply, tool_list, agent),
        "modelCalls": mock_model_calls(trace_id, 2 if tool_list else 1),
        "toolCalls": tools,
    }
    prof = body.get("profile") if isinstance(body.get("profile"), dict) else {}
    hm = str(prof.get("historyMode") or "").strip()
    if hm:
        out["profile"] = {"historyMode": hm}
        out["state"]["conversation.historyMode"] = hm
        out["state"]["conversation.chainTurns"] = 1 if hm.lower() == "full" else 0
    if "historyTurns" in prof:
        out["state"]["conversation.historyTurns"] = prof.get("historyTurns")
    if reply and not rec["guard"] and not rec["error"] and not rec["cancelled"]:
        tool_name = "skill_load"
        if tool_list and isinstance(tool_list[0], dict) and tool_list[0].get("tool"):
            tool_name = tool_list[0]["tool"]
        out["refer"] = ("[START_REFERENCE]\n[1] %s·沸点\n【mock】标准大气压下水的沸点为 100℃。\n[END_REFERENCE]"
                        % tool_name)
        out["referList"] = [{
            "index": 1,
            "title": "%s·沸点" % tool_name,
            "content": "【mock】标准大气压下水的沸点为 100℃。",
        }]
    return out


def mock_messages(query, reply, tools, agent):
    """mock 补全的可重放消息链（OpenAI Chat Completions 风格；模拟内容，不是真实库数据）。"""
    msgs = [{"role": "system", "content": "【mock 补全】你是灵犀（agent_code=%s）的系统提示词，模拟内容。" % (agent or "")},
            {"role": "user", "content": query if query is not None else ""}]
    for t in tools:
        if not isinstance(t, dict):
            continue
        detail = t.get("detail") if isinstance(t.get("detail"), dict) else {}
        cid = t.get("tool_use_id") or t.get("tool_user_id") or detail.get("tool_use_id") or detail.get("tool_user_id")
        name = t.get("tool") or "unknown_tool"
        args = json.dumps({"q": "mock", "tool": name}, ensure_ascii=False)
        call = {"type": "function", "function": {"name": name, "arguments": args}}
        if cid:
            call["id"] = cid
        msgs.append({
            "role": "assistant",
            "content": "【mock 补全】调用工具 %s" % name,
            "reasoning_content": "【mock 补全】思考：准备调用 %s。" % name,
            "tool_calls": [call],
        })
        tm = {
            "role": "tool",
            "content": "【mock 补全】工具 %s 的模拟返回" % name,
            "name": name,
            "is_error": t.get("success") is False,
            "image_count": 0,
        }
        if cid:
            tm["tool_call_id"] = cid
        # 若 toolCalls 条目没有 mock_result，页面可从 messages[].content 取工具结果
        res = t.get("mock_result")
        if res is not None:
            tm["content"] = res if isinstance(res, str) else json.dumps(res, ensure_ascii=False)
        msgs.append(tm)
    msgs.append({
        "role": "assistant",
        "content": reply if reply is not None else "【mock 补全】本轮没有最终回答（已取消或出错）",
        "reasoning_content": "【mock 补全】整理最终回答。",
    })
    return msgs


def mock_model_calls(trace_id, n):
    base = datetime(2026, 12, 9, 7, 28, 1, tzinfo=timezone.utc)
    out = []
    for i in range(n):
        st = base.timestamp() + i * 3
        out.append({
            "trace_id": trace_id,
            "turn": i + 1,
            "model": "step1d-prod",
            "start_time": datetime.fromtimestamp(st, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000+00:00"),
            "end_time": datetime.fromtimestamp(st + 2.3, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.300+00:00"),
            "reasoning_content": "【mock 补全】turn%d 思考链（模拟内容）。" % (i + 1),
        })
    return out


TRACE_EXTRAS_DROP_KEYS = ("name", "is_error", "image_count")


def apply_trace_extras(data, extras):
    """extras=drop 时从 messages[] 去掉内部扩展字段；keep / 省略则保留。"""
    if not isinstance(data, dict):
        return data
    out = json.loads(json.dumps(data))  # deep copy via JSON
    return _strip_trace_extras(out, extras)


def _strip_message(msg):
    if not isinstance(msg, dict):
        return msg
    return {k: v for k, v in msg.items() if k not in TRACE_EXTRAS_DROP_KEYS}


def _strip_trace_extras(out, extras):
    mode = (extras or "keep").strip().lower() or "keep"
    if mode != "drop" or not isinstance(out, dict):
        return out
    if isinstance(out.get("messages"), list):
        out["messages"] = [_strip_message(m) for m in out["messages"]]
    if isinstance(out.get("rounds"), list):
        for rd in out["rounds"]:
            if isinstance(rd, dict) and isinstance(rd.get("messages"), list):
                rd["messages"] = [_strip_message(m) for m in rd["messages"]]
    return out


def _tools_snapshot(trace):
    names = []
    for t in trace.get("toolCalls") or []:
        if isinstance(t, dict) and t.get("tool") and t["tool"] not in names:
            names.append(t["tool"])
    if not names:
        names = ["lingxi-data-finance_query"]
    return [{"type": "function", "function": {"name": n, "parameters": {}}} for n in names]


def _incremental_messages(messages):
    """rounds[].messages：从最后一条 user 起截尾，并去掉末尾悬空的 tool_calls assistant。"""
    if not isinstance(messages, list):
        return []
    start = 0
    for i, m in enumerate(messages):
        if isinstance(m, dict) and m.get("role") == "user":
            start = i
    tail = list(messages[start:])
    while tail:
        last = tail[-1]
        if isinstance(last, dict) and last.get("role") == "assistant" and last.get("tool_calls"):
            tail.pop()
            continue
        break
    return tail


def _enrich_full(out, with_failed):
    tools = _tools_snapshot(out)
    mcs = []
    for mc in out.get("modelCalls") or []:
        if not isinstance(mc, dict):
            mcs.append(mc)
            continue
        step = dict(mc)
        step.setdefault("tools", tools)
        if not isinstance(step.get("metadata"), dict):
            step["metadata"] = {"success": True, "error": None}
        mcs.append(step)
    if with_failed:
        base = dict(mcs[-1]) if mcs else {
            "trace_id": out.get("traceId"), "turn": 1, "model": "step1d-prod",
            "start_time": "...", "end_time": "...",
        }
        base["metadata"] = {"success": False, "error": "mock：上游超时，SFT 导出会过滤此行"}
        base["reasoning_content"] = "【mock】失败重试，不应进入微调样本"
        mcs.append(base)
    out["modelCalls"] = mcs
    out["rounds"] = [{
        "traceId": out.get("traceId"),
        "turnNo": 1,
        "messages": _incremental_messages(out.get("messages")),
        "modelCalls": mcs,
    }]
    out.pop("messagesFull", None)


def apply_trace_view(data, extras, full=False, with_failed=False):
    """不带 full 时去掉 rounds / messagesFull；full=true 追加微调全量视图。"""
    if not isinstance(data, dict):
        return data
    out = json.loads(json.dumps(data))
    out.pop("messagesFull", None)
    if full:
        _enrich_full(out, with_failed)
    else:
        out.pop("rounds", None)
    return _strip_trace_extras(out, extras)


def _sft_rows_from_trace(trace):
    """按落库链切到每个完成体 assistant；metadata.success=false 的模型调用不产出行。"""
    messages = trace.get("messages") if isinstance(trace.get("messages"), list) else []
    calls = trace.get("modelCalls") if isinstance(trace.get("modelCalls"), list) else []
    assistants = [i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "assistant"]
    rows = []
    step = 0
    for idx, mc in enumerate(calls):
        meta = mc.get("metadata") if isinstance(mc, dict) else None
        if isinstance(meta, dict) and meta.get("success") is False:
            continue
        step += 1
        if idx < len(assistants):
            prefix = messages[:assistants[idx] + 1]
        else:
            prefix = list(messages)
        turn_no = 1
        tools = None
        if isinstance(mc, dict):
            if isinstance(mc.get("turn"), int):
                turn_no = mc["turn"]
            if mc.get("tools"):
                tools = mc["tools"]
        row = {
            "messages": prefix,
            "__meta__": {
                "traceId": trace.get("traceId"),
                "turnNo": turn_no,
                "step": step,
                "prefixSource": "run-chain",
            },
        }
        if tools:
            row["tools"] = tools
        rows.append(row)
    if not rows and messages:
        rows.append({
            "messages": messages,
            "__meta__": {
                "traceId": trace.get("traceId"),
                "turnNo": 1,
                "step": 1,
                "prefixSource": "run-chain",
            },
        })
    return rows


def _jsonl(rows):
    return "".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows)


def load_sft_doc(trace_id, extras):
    try:
        with open(os.path.join(MOCK_DATA_DIR, "sft_doc.jsonl"), encoding="utf-8") as f:
            raw = f.read()
    except Exception:
        raw = ""
    raw = raw.replace("{{TRACE_ID}}", trace_id)
    rows = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except Exception:
            continue
    if (extras or "keep").strip().lower() == "drop":
        for row in rows:
            if isinstance(row.get("messages"), list):
                row["messages"] = [_strip_message(m) for m in row["messages"]]
    return _jsonl(rows)


FEEDBACK_ITEMS = []
FEEDBACK_LOCK = threading.Lock()


def _feedback_seed():
    return {
        "id": "fb-mock-1",
        "traceId": TRACE_OK_ID,
        "vote": "up",
        "issue": "",
        "_mock说明": "文档只在接口一览写了赞/踩/问题，没有字段样例。vote=up 表示赞、down 表示踩，issue 表示问题文本，均为 mock 占位。",
    }


def feedback_get():
    with FEEDBACK_LOCK:
        items = [_feedback_seed()] + list(FEEDBACK_ITEMS)
    return {
        "_mock说明": "文档正文没有 /internal/feedback 的响应样例。items 是 mock 演示，不代表真实契约。",
        "items": items,
    }


def feedback_post(body):
    if not isinstance(body, dict):
        return 400, {"message": "请求体需为 JSON 对象（mock；文档未规定字段）"}
    item = dict(body)
    item.pop("_mock说明", None)
    if not item.get("id"):
        item["id"] = "fb-" + uuid.uuid4().hex[:8]
    with FEEDBACK_LOCK:
        FEEDBACK_ITEMS.append(item)
    return 200, {
        "_mock说明": "文档未给出写入后的响应字段。ok / item 仅为 mock 演示。",
        "ok": True,
        "item": item,
    }


def agents_body(scenario):
    sc = (scenario or "").strip().lower()
    if sc == "503":
        data = load_mock_file("agents_503.json")
        return 503, (data if isinstance(data, dict) else {"message": "agent 目录查询未启用：未配置数据源"})
    data = load_mock_file("agents_200.json")
    if isinstance(data, dict):
        return 200, data
    return 200, {
        "_mock说明": "文档未给出响应样例。以下按「编码+展示名」由 mock 编写。",
        "agents": [
            {"agentCode": "lingxi", "name": "灵犀"},
            {"agentCode": "lingxi-guard", "name": "灵犀（红线）"},
        ],
    }


def sessions_catalog():
    """默认目录：文档样例会话 + 一条明确标为 mock 的额外会话（使 total 与条数一致）。"""
    data = load_mock_file("sessions_200.json")
    doc_sessions = []
    if isinstance(data, dict) and isinstance(data.get("sessions"), list) and data["sessions"]:
        doc_sessions = list(data["sessions"])
    else:
        doc_sessions = [{
            "sessionId": "dbg-verify",
            "userId": "debug",
            "turnCount": 2,
            "latestTurnNo": 2,
            "lastSeenAtMs": 1797212984424,
            "agentCode": "lingxi",
            "active": False,
        }]
    extra = {
        "sessionId": "mock-session-demo",
        "userId": "ops",
        "turnCount": 1,
        "latestTurnNo": 1,
        "lastSeenAtMs": 1797212900000,
        "agentCode": "lingxi",
        "active": True,
        "_mock说明": "mock 补全：额外会话，仅用于演示 userId/limit 过滤，不是真实库数据",
    }
    # 文档样例 total=2 但只列了 1 条；默认回放补一条 mock 会话，使 total==len(sessions)
    return doc_sessions + [extra]


def sessions_body(user_id=None, limit=30, scenario=""):
    sc = (scenario or "").strip().lower()
    if sc == "503":
        data = load_mock_file("sessions_503.json")
        return 503, (data if isinstance(data, dict) else {"message": "会话目录查询未启用：未配置数据源"})
    if sc == "empty":
        data = load_mock_file("sessions_empty.json")
        return 200, (data if isinstance(data, dict) else {
            "total": 0, "sessions": [], "notes": ["无会话数据或数据源不可读"]
        })
    if sc == "doc":
        data = load_mock_file("sessions_200.json")
        if not isinstance(data, dict):
            data = {
                "total": 2,
                "sessions": [{
                    "sessionId": "dbg-verify", "userId": "debug", "turnCount": 2,
                    "latestTurnNo": 2, "lastSeenAtMs": 1797212984424,
                    "agentCode": "lingxi", "active": False,
                }],
                "notes": [],
            }
        items = list(data.get("sessions") or [])
        uid = (user_id or "").strip()
        try:
            lim = int(limit) if limit is not None and str(limit).strip() != "" else 30
        except Exception:
            lim = 30
        if lim < 1: lim = 1
        if lim > 200: lim = 200
        # 无过滤且 limit 足够大：原样返回文档样例（含 total=2 / 仅 1 条 sessions）
        if not uid and lim >= len(items):
            return 200, data
        if uid:
            items = [s for s in items if str(s.get("userId") or "") == uid]
        items = items[:lim]
        notes = [] if items else ["无会话数据或数据源不可读"]
        return 200, {"total": len(items), "sessions": items, "notes": notes}

    items = sessions_catalog()
    uid = (user_id or "").strip()
    if uid:
        items = [s for s in items if str(s.get("userId") or "") == uid]
    try:
        lim = int(limit) if limit is not None and str(limit).strip() != "" else 30
    except Exception:
        lim = 30
    if lim < 1:
        lim = 1
    if lim > 200:
        lim = 200
    items = items[:lim]
    # 按 lastSeenAtMs 倒序（文档：后端已按此倒序）
    items = sorted(items, key=lambda s: int(s.get("lastSeenAtMs") or 0), reverse=True)
    notes = []
    if not items:
        notes = ["无会话数据或数据源不可读"]
    return 200, {"total": len(items), "sessions": items, "notes": notes}


TRACE_OK = {
    "traceId": TRACE_OK_ID,
    "session_id": "resp-demo",
    "user_id": "ops",
    "agent_code": "lingxi",
    "query": "请详细分析贵州茅台2025年的财务状况...",
    "reply": "完整终答文本",
    "end_reason": "FINISHED",
    "steps": 3,
    "tool_call_count": 2,
    "prompt_tokens": 12345,
    "completion_tokens": 2345,
    "duration_ms": 8765,
    "state": {"mcp.loaded": ["lingxi-refer-*"]},
    "messages": [
        {"role": "system", "content": "..."},
        {"role": "user", "content": "用户问题"},
        {"role": "assistant", "content": "", "reasoning_content": "模型思考链全文（见下方说明）",
         "tool_calls": [{"id": "call_xxx", "type": "function",
                         "function": {"name": "foo", "arguments": "{\"q\":\"x\"}"}}]},
        {"role": "tool", "tool_call_id": "call_xxx", "content": "工具结果",
         "name": "foo", "is_error": False},
    ],
    "modelCalls": [
        {"trace_id": "...", "turn": 1, "model": "step1d-prod", "start_time": "...", "end_time": "...",
         "reasoning_content": "模型思考链全文"}
    ],
    "toolCalls": [
        {"trace_id": "...", "turn": 1, "tool": "lingxi-refer-knowledge_search", "success": True}
    ],
}

def trace_ok_filled():
    data = load_mock_file("trace_doc_200_filled.json")
    if isinstance(data, dict):
        return data
    return TRACE_OK


def trace_ok_doc():
    data = load_mock_file("trace_doc_200.json")
    if isinstance(data, dict):
        return data
    return TRACE_OK


PREVIEW_SYSTEM_FIRST = ("你是灵犀。\n\n【思考效率】内部思考控制在300字左右(约6个要点),想清结构即开始作答。\n\n"
                        "<available_skills>\n...技能目录...\n</available_skills>\n\n"
                        "<available_mcp_tools>\n...工具目录...\n</available_mcp_tools>")
PREVIEW_SYSTEM_BASE = "你是灵犀。\n\n【思考效率】内部思考控制在300字左右(约6个要点),想清结构即开始作答。"


def preview_body(agent, mode, query):
    if mode == "firstTurn":
        return {
            "agentCode": agent,
            "mode": "firstTurn",
            "system": PREVIEW_SYSTEM_FIRST,
            "messages": [
                {"role": "system", "content": "你是灵犀。\n\n【思考效率】...\n\n<available_skills>...\n\n<available_mcp_tools>..."},
                {"role": "user", "content": query or "水沸腾多少度"},
            ],
            "fragments": [
                {"tag": "agent_system_prompt", "order": 110, "chars": 12},
                {"tag": "thinking_hints", "order": 205, "chars": 44},
            ],
            "reminders": {
                "available_skills": "...技能目录...",
                "available_mcp_tools": "...工具目录...",
            },
            "notes": [
                "只跑 PromptAssemblyHook 标记的 Hook；MethodPreload/McpDisclosure/Preflight/审核/落库/观测类不参与",
                "不含会话历史与 ContextManager 折叠产物",
                "beforeModel 目录提醒取自当前缓存快照，实际首轮可能因工具解锁而变化",
                "不调 LLM、不注册工具 schema",
            ],
        }
    return {
        "agentCode": agent,
        "mode": "base",
        "system": PREVIEW_SYSTEM_BASE,
        "messages": [{"role": "system", "content": PREVIEW_SYSTEM_BASE}],
        "fragments": [
            {"tag": "agent_system_prompt", "order": 110, "chars": 12},
            {"tag": "thinking_hints", "order": 205, "chars": 44},
        ],
        "reminders": {},
        "notes": [
            "只跑 PromptAssemblyHook 标记的 Hook；MethodPreload/McpDisclosure/Preflight/审核/落库/观测类不参与",
            "不含会话历史与 ContextManager 折叠产物",
            "beforeModel 目录提醒取自当前缓存快照，实际首轮可能因工具解锁而变化",
            "不调 LLM、不注册工具 schema",
        ],
    }


def record_tool_frame(trace_id, text):
    """记录 mock 正式契约发出的 tool_end，作为该轮轨迹的 toolCalls。

    除文档样例字段（trace_id、turn、tool、success）外，mock 额外给出：
      - tool_use_id：等于该轮 tool_start / tool_end 帧里的 toolUseId（场景 userid 时字段名拼作 tool_user_id）；
      - mock_result：mock 模拟的工具执行结果。接口文档的 toolCalls 样例没有给出结果字段名，
        所以 mock_result 这个名字只是 mock 自己用的，不代表真实后端的字段名。
    """
    if "event:tool_end" not in text:
        return
    try:
        payload = json.loads(text.split("data:", 1)[1].strip())
    except Exception:
        return
    with CHAT_TRACES_LOCK:
        rec = CHAT_TRACES.get(trace_id)
        if rec is not None:
            id_key = "tool_user_id" if rec.get("scenario") == "userid" else "tool_use_id"
            item = {"trace_id": trace_id, "turn": payload.get("step", 1),
                    "tool": payload.get("tool"), "success": payload.get("success"),
                    id_key: payload.get("toolUseId")}
            item["mock_result"] = mock_tool_result(payload.get("tool"), payload.get("step", 1), payload.get("toolUseId"))
            rec["tools"].append(item)


def mock_tool_result(tool, step, call_id):
    """mock 模拟的工具执行结果（mock-only），内容随 toolUseId 不同，便于核对结果是否挂在正确的工具下面。"""
    return {"mock": True, "tool": tool, "step": step, "toolUseId": call_id,
            "text": "mock 模拟结果：%s 第 %s 步（%s）执行完成" % (tool, step, call_id)}


def mark_cancelled(trace_id):
    with CHAT_TRACES_LOCK:
        rec = CHAT_TRACES.get(trace_id)
        if rec is not None:
            rec["cancelled"] = True


def spring_404(path):
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + \
        "%03d+00:00" % (datetime.now(timezone.utc).microsecond // 1000)
    return {"timestamp": ts, "status": 404, "error": "Not Found", "path": path}


# ---------------------------------------------------------------- 活跃流登记
ACTIVE = {}  # traceId -> threading.Event（被 set 表示已取消）
ACTIVE_LOCK = threading.Lock()


def register(trace_id):
    ev = threading.Event()
    with ACTIVE_LOCK:
        ACTIVE[trace_id] = ev
    return ev


def unregister(trace_id):
    with ACTIVE_LOCK:
        ACTIVE.pop(trace_id, None)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ReactCoreMock/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[mock] %s %s\n" % (self.address_string(), fmt % args))

    # ---- helpers
    def _read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n > 0 else b""

    def _send(self, status, body=b"", ctype="application/json;charset=UTF-8", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False, indent=2).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        if body or status != 204:
            self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _json_body(self):
        raw = self._read_body()
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return None

    # ---- routing
    def do_GET(self):
        u = urlsplit(self.path)
        path = u.path
        qs = parse_qs(u.query)
        if path.startswith("/api/agent/trace/") and path.rstrip("/").endswith("/sft"):
            tid = unquote(path[len("/api/agent/trace/"):])
            if tid.endswith("/sft"):
                tid = tid[:-len("/sft")].rstrip("/")
            return self._send_sft(path, tid, qs)
        if path.startswith("/api/agent/trace/"):
            tid = unquote(path[len("/api/agent/trace/"):])
            dbg = picked_scenario(None, qs)
            extras = (qs.get("extras") or ["keep"])[0]
            full = str((qs.get("full") or ["false"])[0]).strip().lower() in ("1", "true", "yes")
            if dbg in ("full", "fullfail"):
                full = True
            def send_trace(body):
                return self._send(200, apply_trace_view(body, extras, full, with_failed=(dbg == "fullfail")))
            if dbg == "doc200":
                return send_trace(trace_ok_doc())
            if dbg in ("doc200filled",):
                return send_trace(trace_ok_filled())
            if dbg == "404":
                return self._send(404, spring_404(path))
            if dbg == "503":
                return self._send(503, {"message": "执行轨迹查询未启用：未配置数据源"})
            if dbg in ("full", "fullfail"):
                return send_trace(trace_ok_doc())
            if tid == TRACE_OK_ID:
                return send_trace(trace_ok_doc())
            if qs.get("mockTrace503", ["0"])[0] == "1":
                return self._send(503, {"message": "执行轨迹查询未启用：未配置数据源"})
            with CHAT_TRACES_LOCK:
                rec = CHAT_TRACES.get(tid)
                if rec is not None:
                    rec["lookups"] += 1
                    lookups = rec["lookups"]
                    tbody = chat_trace_body(tid, rec)
            if rec is None or qs.get("mockTrace404", ["0"])[0] == "1":
                return self._send(404, spring_404(path))
            if qs.get("mockTraceLate", ["0"])[0] == "1" and lookups <= 2:
                return self._send(404, spring_404(path))
            sys.stderr.write("[mock] trace %s -> 200 (lookup %d)\n" % (tid, lookups))
            return send_trace(tbody)
        if path == "/internal/agents":
            status, body = agents_body(picked_scenario(None, qs))
            return self._send(status, body)
        if path == "/internal/feedback":
            dbg = picked_scenario(None, qs)
            if dbg == "503":
                data = load_mock_file("feedback_503.json")
                return self._send(503, data if isinstance(data, dict) else {"message": "反馈查询未启用：未配置数据源"})
            return self._send(200, feedback_get())
        if path == "/internal/sessions":
            dbg = picked_scenario(None, qs)
            user_id = (qs.get("userId") or [""])[0]
            limit = (qs.get("limit") or ["30"])[0]
            status, body = sessions_body(user_id, limit, dbg)
            return self._send(status, body)
        if path == "/internal/prompt/preview":
            dbg = picked_scenario(None, qs)
            if qs.get("mockDisabled", ["0"])[0] == "1" or dbg == "disabled":
                return self._send(404, spring_404(path))
            agent = (qs.get("agentCode") or [""])[0]
            if not agent:
                return self._send(400, {"message": "agentCode 必填（mock）"})
            mode = (qs.get("mode") or ["base"])[0] or "base"
            if dbg in ("firstturn", "base"):
                mode = "firstTurn" if dbg == "firstturn" else "base"
            query = (qs.get("query") or [""])[0]
            return self._send(200, preview_body(agent, mode, query))
        if path == "/internal/react-metrics":
            return self._send(200, {"reactcore.trace.written": 11}, ctype="application/json")
        if path == "/":
            return self._send(200, {"mock": "ReactCore", "hint": "请通过页面或代理访问各接口"}, ctype="application/json;charset=UTF-8")
        return self._send(404, spring_404(path))

    def _send_sft(self, path, tid, qs):
        dbg = picked_scenario(None, qs)
        extras = (qs.get("extras") or ["keep"])[0]
        if dbg == "503":
            return self._send(503, b"", ctype="text/plain;charset=UTF-8")
        if dbg == "503json":
            return self._send(503, {"message": "执行轨迹查询未启用：未配置数据源"})
        if dbg == "404" or not tid:
            return self._send(404, spring_404(path))
        use_doc = dbg in ("", "doc", "keep", "drop") and (tid == TRACE_OK_ID or dbg == "doc")
        if use_doc:
            text = load_sft_doc(tid, extras)
            if not text.strip():
                return self._send(404, spring_404(path))
            return self._send_sft_body(tid, text)
        body = None
        if dbg == "doc200filled":
            body = trace_ok_filled()
        elif tid == TRACE_OK_ID or dbg in ("full", "fullfail", "doc200"):
            body = trace_ok_doc()
        else:
            with CHAT_TRACES_LOCK:
                rec = CHAT_TRACES.get(tid)
            if rec is not None:
                body = chat_trace_body(tid, rec)
        if body is None:
            return self._send(404, spring_404(path))
        viewed = apply_trace_view(body, extras, full=True, with_failed=(dbg == "fullfail"))
        rows = _sft_rows_from_trace(viewed)
        if not rows:
            return self._send(404, spring_404(path))
        return self._send_sft_body(tid, _jsonl(rows))

    def _send_sft_body(self, tid, text):
        safe = "".join(ch for ch in tid if ch.isalnum() or ch in "-_") or "trace"
        return self._send(200, text, ctype="text/plain;charset=UTF-8", extra={
            "Content-Disposition": 'attachment; filename="sft-%s.jsonl"' % safe,
        })

    def do_POST(self):
        u = urlsplit(self.path)
        path = u.path
        qs = parse_qs(u.query)
        if path == "/internal/feedback":
            dbg = picked_scenario(None, qs)
            if dbg == "503":
                data = load_mock_file("feedback_503.json")
                return self._send(503, data if isinstance(data, dict) else {"message": "反馈查询未启用：未配置数据源"})
            body = self._json_body()
            if body is None:
                return self._send(400, {"message": "请求体不是合法 JSON（mock；文档未规定字段）"})
            status, payload = feedback_post(body)
            return self._send(status, payload)
        if path == "/api/agent/chat":
            body = self._json_body()
            if body is None:
                return self._send(400, {"message": "请求体不是合法 JSON（mock）"})
            if not str(body.get("query") or "").strip():
                return self._send(400, {"message": "query 必填（mock）"})
            dbg = picked_scenario(body, qs)
            guard = body.get("agentCode") == "lingxi-guard" or dbg == "guard"
            err = bool(body.get("mockError")) or dbg == "error"
            trace_id = new_trace_id()
            if dbg in MOCK_SCENARIOS:
                scenario = dbg
            elif dbg:
                scenario = ""
            else:
                scenario = mock_scenario(body)
            remember_chat_trace(trace_id, "official", body, guard, err, scenario)
            sys.stderr.write("[mock] chat %s\n" % json.dumps(body, ensure_ascii=False))
            return self._stream(official_frames(trace_id, guard, err, scenario, dbg),
                                trace_id, slow=bool(body.get("mockSlow")))
        if path == "/api/agent/chat/compat":
            body = self._json_body()
            if body is None:
                return self._send(400, {"message": "请求体不是合法 JSON（mock）"})
            dbg = picked_scenario(body, qs)
            guard = (body.get("agentId") == "lingxi-guard" or dbg in ("guard", "compatguard")) and dbg not in ("compat", "compatblanks", "thinkblanks", "tools")
            trace_id = new_trace_id()
            if dbg in MOCK_SCENARIOS:
                scenario = dbg
            elif dbg:
                scenario = ""
            else:
                scenario = mock_scenario(body)
            remember_chat_trace(trace_id, "compat", body, guard, scenario=scenario)
            sys.stderr.write("[mock] compat %s\n" % json.dumps(body, ensure_ascii=False))
            return self._stream(compat_frames(trace_id, guard, dbg), trace_id, slow=bool(body.get("mockSlow")))
        if path == "/api/agent/chat/cancel":
            body = self._json_body() or {}
            dbg = picked_scenario(body, qs)
            if dbg in ("204", "400", "404"):
                # 仅 mock：强制返回指定状态码，无响应体；204 不会中止任何进行中的流
                return self._send(int(dbg))
            tid = str(body.get("traceId") or "").strip()
            if not tid:
                return self._send(400)
            with ACTIVE_LOCK:
                ev = ACTIVE.get(tid)
            if ev is None:
                return self._send(404)
            ev.set()
            return self._send(204)
        if path.startswith("/mcp/"):
            group = path[len("/mcp/"):]
            if qs.get("mockGateway", ["0"])[0] == "1" or picked_scenario(None, qs) == "gateway":
                return self._send(403, {"error": "mcp endpoint is loopback-only"})
            if group not in GROUPS:
                return self._send(404, spring_404(path))
            body = self._json_body() or {}
            method = body.get("method")
            rid = body.get("id")
            if method == "initialize":
                sid = "mcp-session-" + uuid.uuid4().hex[:12]
                return self._send(200, {"jsonrpc": "2.0", "id": rid, "result": {
                    "protocolVersion": "2025-03-26", "capabilities": {},
                    "serverInfo": {"name": "lingxi-" + group, "version": "1.0.0"}}},
                    extra={"Mcp-Session-Id": sid})
            sid = self.headers.get("Mcp-Session-Id")
            if not sid:
                return self._send(400, {"jsonrpc": "2.0", "id": rid,
                                        "error": {"code": -32000, "message": "缺少 Mcp-Session-Id（mock）"}})
            if method == "tools/list":
                return self._send(200, {"jsonrpc": "2.0", "id": rid, "result": {"tools": [
                    {"name": "lingxi-%s-mock_tool" % group,
                     "description": "mock 占位：文档未给出 tools/list 的响应样例",
                     "inputSchema": {"type": "object", "properties": {}}}
                ]}})
            return self._send(200, {"jsonrpc": "2.0", "id": rid,
                                    "error": {"code": -32601, "message": "Method not found（mock）"}})
        self._read_body()
        return self._send(404, spring_404(path))

    # ---- SSE
    def _stream(self, frames, trace_id, slow=False):
        cancel_ev = register(trace_id)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream;charset=UTF-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            factor = 4.0 if slow else 1.0
            for delay, text in frames:
                # 分段睡眠，便于及时响应取消
                waited = 0.0
                total = delay * factor
                while waited < total:
                    if cancel_ev.is_set():
                        mark_cancelled(trace_id)
                        return  # 取消后原流直接关闭，没有正常 done（与文档实测一致）
                    step = min(0.1, total - waited)
                    time.sleep(step)
                    waited += step
                if cancel_ev.is_set():
                    mark_cancelled(trace_id)
                    return
                self.wfile.write(text.encode("utf-8"))
                self.wfile.flush()
                record_tool_frame(trace_id, text)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            unregister(trace_id)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser(description="ReactCore 本地 mock（仅 127.0.0.1）")
    ap.add_argument("--port", type=int, default=18080)
    args = ap.parse_args()
    srv = Server(("127.0.0.1", args.port), Handler)
    print("ReactCore mock 已启动：http://127.0.0.1:%d  （仅本机可访问）" % args.port, flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
