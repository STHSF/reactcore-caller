mock-data/ —— 本地 mock 调试数据样例文件
======================================================================

这些文件是 mock_server.py 回放的样例报文，便于直接查看 / 对照《ReactCore接口文档》。
mock_server.py 启动和每次请求时从本目录读取；文件缺失或损坏时改用 mock_server.py 内置的同样内容。
所有内容都是 mock 调试数据，不是从真实后端或数据库取回的报文（本机连不上内网测试环境）。

文件格式：
  *.sse.json  SSE 帧流：[{"frames": [[发送前延迟秒, SSE 帧原文], ...]}]，{{TRACE_ID}} 回放时替换为本轮 traceId。
  其他 .json  普通 JSON 响应体。

文件说明（「文档原文」= 内容来自接口文档样例；「mock」= mock 编写或补全）：
  official_doc.sse.json           正式契约文档样例流：accepted / progress / thinking / tool_start / tool_end / content / done。
                                  文档只给出了部分帧（accepted、progress、thinking 的第一片 "The"、tool_start、tool_end、done），
                                  其余 thinking / content 分片和帧序是 mock 补的。场景 doc 或默认。
  official_guard.sse.json         正式契约 lingxi-guard 拒答：done 帧 answer 为文档拒答样例原文。场景 guard。
  official_error.sse.json         正式契约 error 终帧。文档只给了 error 的载荷结构 {"message":"..."}，message 文本是 mock 演示文字。场景 error。
  official_think_blanks.sse.json  正式契约思考分片带大量空行（mock 调试数据），用于复查思考框空白。场景 thinkblanks。
  compat_doc.sse.json             兼容契约文档样例流：progress / thinking / 多行答案分片 / finish / execution_terminal。
                                  帧结构与 progress、thinking、答案分片、finish 信封结构、execution_terminal 来自文档；
                                  finish 的 readMessage 全文是 mock 补的（文档以 "您好,我是..." 省略）。场景 compat。
  compat_guard.sse.json           兼容契约拒答，readMessage 为 mock 编写。场景 compatguard。
  compat_think_blanks.sse.json    兼容契约思考带大量空行（mock 调试数据）；空行按 SSE 规则写成空的 data: 行。场景 thinkblanks / compatblanks。
  trace_doc_200.json              完整轨迹 200 成功结构，文档原文（保留 "..."）；字段名为 messages（OpenAI 风格，含 reasoning_content / tool_call_id）。场景 doc200；直接查 01M9CV8JBY78330VX0NY1W4V7M 也返回它。
  trace_doc_200_filled.json       在文档成功结构骨架上，把 "..." 省略处补成可读的 mock 调试内容；messages 为 OpenAI 风格，含 reasoning_content 与 extras 扩展字段。
                                  带 _mock说明 字段。场景 doc200filled。
  trace_404.json                  轨迹 404，Spring Boot 默认错误体（文档原文，timestamp 为响应时的当前时间）。
  trace_503.json                  轨迹 503 {"message": "执行轨迹查询未启用：未配置数据源"}（文档原文）。
  preview_first_turn.json         预览 firstTurn 样例（文档原文，含 "..." 省略）。
  preview_base.json               预览 base 样例（按文档说明：mode 为 base，messages 只有 system，reminders 为 {}）。
  preview_404.json                预览开关未开 404（Spring 默认错误体）。
  metrics.json                    {"reactcore.trace.written": 11}（文档原文）。
  mcp_initialize.json             MCP initialize 响应（文档原文），响应头 Mcp-Session-Id。
  mcp_tools_list_placeholder.json MCP tools/list 的 mock 占位：文档没有给出 tools/list 响应样例。
  mcp_403.json                    网关对外访问 MCP 的 403 {"error":"mcp endpoint is loopback-only"}（文档原文）。
  cancel_status.json              取消接口状态码说明（204 / 400 / 404，均无响应体）。

对话轮次的轨迹（mock 对话产生的 traceId）由 mock_server.py 按该轮请求和实际发出的 tool_end 动态生成，
其中 toolCalls 带 tool_use_id（或 tool_user_id）和 mock_result（mock 模拟的执行结果，文档未给出结果字段名），
state / messages_json / modelCalls 的时间为 mock 补全的模拟内容。
  sessions_200.json              会话目录文档样例（total=2，sessions 仅列 dbg-verify 一条）。场景 doc。
  sessions_empty.json            空数据：total=0、sessions=[]、notes=["无会话数据或数据源不可读"]。场景 empty。
  sessions_503.json              503 {"message": "会话目录查询未启用：未配置数据源"}。场景 503。
  sft_doc.jsonl                  微调样本 JSONL。第 1 行按文档示例；第 2 行 tool 消息带 name/is_error，用来看 extras=drop。
                                 {{TRACE_ID}} 回放时替换。文档没有把这两行写成完整文件，长文本仍用省略。
  agents_200.json                GET /internal/agents 的 mock。文档没有响应样例，字段按「编码+展示名」编写。
  agents_503.json                agent 目录 503。文档没给响应体，message 按同类接口的写法补。
  feedback_503.json              反馈接口 503。同样是 mock 补的 message，不是文档原文。

轨迹 extras=drop：mock 会从 messages[] 去掉 name / is_error / image_count；extras=keep 或省略则保留。
对话轮次轨迹字段名为 messages（不再使用 messages_json）；assistant.tool_calls 为 OpenAI 风格；
tool 消息用 tool_call_id；modelCalls / assistant 消息含 reasoning_content（mock 补全）。
toolCalls 仍可带 tool_use_id（或 tool_user_id）和 mock_result，便于与流式 toolUseId 对应。
