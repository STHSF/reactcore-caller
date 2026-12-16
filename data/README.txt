样本沉淀数据目录
================
samples.json、cases.json、evals.json、monitor.json、experiments.json
              是首次启动时种进 SQLite 的初始数据，界面上标「示例」的不是线上指标。
              服务启动后，页面读写的是 history/history.sqlite，不再把这些 json 当作存储。
              请勿把数据库密码写入这些文件。

history/       SQLite 文件为 history/history.sqlite。
               里面有对话历史，也有页面设置、调试表单，以及样本、Case、评测、监控、实验。
               这是运行时文件，不提交到仓库。请勿把数据库密码写入此库。
