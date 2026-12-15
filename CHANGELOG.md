# 更新日志

## 未发布

- 按《Agent 评测全览》重做评测信息架构：总览里的双环，以及观测基建、离线评测 / 回测、在线评测和在线监控、Case 挖掘与归因
- 评测体系改到独立页面 eval.html，调用页只保留接口调试和对话
- 调用页按新接口文档对齐 11 个接口：补上微调样本 /sft、agent 目录、调试台反馈；正式契约可填 profile（thinking / historyMode / historyTurns 等）；轨迹支持 full 与 referList

## v1.1.0

- 评测体系第 5 步：对比实验、告警、自动归因、Case 回流
- 评测体系第 4 步：在线监控与巡检
- 评测体系第 3 步：离线评测 / 回测
- 评测体系第 2 步：Case 池与人工归因
- 评测体系第 1 步：样本沉淀

## v1.0.0

- 修复执行过程空白
- 折叠 modelCalls 中其他过长字段
- 折叠较长的 reasoning_content
- 按新接口文档核对报文

## v0.2.0

- 增加 mock 调试数据
- 修复思考过程空白
- 收紧过长展示
- 按 toolUseId 对应工具结果
- 展示 toolCalls
- Chatbot 接入完整轨迹
- 增加 Chatbot 界面

## v0.1.0

- 初始可视化调用页面
