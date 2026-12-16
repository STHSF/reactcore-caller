样本沉淀数据目录
================
samples.json  由 server.py 自动读写。Chatbot 每一轮结束（成功 / 失败 / 停止）后会写入一条样本；
              若稍后查到轨迹，会补写该样本的 traceSummary。
请勿把数据库密码写入此文件。删除样本请用页面「样本沉淀」标签，或直接编辑本文件后重启服务。

cases.json    由 server.py 自动读写。Case 池条目（来自样本沉淀手动加入，或 Chatbot 反馈）。
              支持人工归因：分类、原因、备注、状态（待归因 / 已归因 / 已忽略）。

evals.json     离线评测：评测集 suites 与回测运行 runs。由 server.py 读写。

monitor.json   在线监控：固定巡检 Query、巡检历史与周期设置。由 server.py 读写。

experiments.json  对比实验（AB/影子）记录。由 server.py 读写。
monitor.json 的 alerts  在线监控告警记录。

history/       对话历史 SQLite，文件为 history/history.sqlite。
               server.py 在对话请求结束后写入，和上面的 json 样本分开。
               这是运行时文件，不提交到仓库。请勿把数据库密码写入此库。
