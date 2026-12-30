# R4 HotpotQA 已公开开发集的文档级多跳回归

本实验沿用 [R3 协议](../../semantic-r3/hop/PROTOCOL.md)、R2 [MemoryStore 协议](../../semantic-r2/external-hop/PROTOCOL.md)和 [SQLite 协议](../../semantic-r2/external-hop-sqlite/PROTOCOL.md)。这批题已有历史结果，仅检验固定候选内的英文支持文档排序。它不衡量开放域检索、句级引用、生成式问答或真实并发。两后端使用相同问题，不能重复计算样本数。

## 输入与隔离

复用 [HotpotQA distractor validation Parquet](https://huggingface.co/datasets/hotpotqa/hotpot_qa/blob/1908d6afbbead072334abe2965f91bd2709910ab/distractor/validation-00000-of-00001.parquet)、R2 读取器、配对计算和数据锁。源文件 SHA-256 为 c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6。按原始顺序纳入全部 7,405 题。每题保留全部候选，按 hotpot-20261226/、从零起的行号、斜线、从零起的候选编号拼接结果的 SHA-256 字典升序固定排列。每篇文档一个片段，以原题名同时作为文档标题和 context，原句依序直接相连作为正文。支持标题只在检索后用于评分。不保存、打印或查看逐题文本、目标、排名和得分。

以 semantic-r3/frozen 为 before、semantic-r4/frozen 为 frozen，从各自源码独立构建 KnowledgeSearch、MemoryStore 和 ChunkDatabase。两个引擎均在 esbuild 的 banner 中显式导入 createRequire as __r3CreateRequire，避免与依赖重名。编译后检查语法和导出，再读取问题。基准引擎必须与 R3 导入修复记录中实际加载的字节完全相同，SHA-256 为 cdcbf3f5d24b446e05bc8c61d3f4df5a705d8c939df134a929af1739b9e50269。本轮无需加载钩子。

按题、按版本重建内存候选库。先用 MemoryStore 检索，再从同批片段新建 SQLite 内存库，调用 prepareWordIndex 后接入 retrievalLane。后者的元数据和上下文仍由 MemoryStore 提供。主词法通道必须成功，向量通道必须关闭，不接受检索警告。每题关闭 SQLite。两个版本的执行顺序及每个版本两选项的顺序均按题号奇偶交替。

## 固定组合与指标

两个后端分别比较 R3 普通多跳（before）、R3 自适应多跳（beforeAdaptive）、R4 普通多跳（ordinary）、R4 自适应多跳（adaptive）。所有请求均为原始问题、lexical、multiHop 开启、topK 5、按文档分组、阈值 0。禁用向量、外部重排、MMR 和邻段。仅两组自适应传入 adaptive=true，允许引擎按规则启用内置英文文档对排序。单独记录实际语义路径、pairRanked 题数及带 hop 命中的题数。

为观察零分文档门槛的影响，按组汇总前二及前五中含有零分文档的题数、零分文档总数、其中命中支持标题的文档数。零分指命中记录的 score 严格等于 0，仅代表主通道分数。未列为支持标题的文档未必完全无关。支持标题在检索完成后才参与汇总。

主指标为前五包含全部支持标题的题目比例 all5，同时报告命中题数和题数 n_queries。前二取同一检索的前两篇。保留 R2 的 all2、recall2、recall5。新增 EM@2 为前二标题集合与全部支持标题集合完全一致的题目比例，F1@2 为两集合交集大小的两倍除以两集合大小之和，按题宏平均。原字符串精确匹配，标题去重，缺失来源保留在分母。

各后端单独比较 R4 普通减 R3 普通、R4 自适应减 R3 自适应、R4 自适应减 R4 普通。报告配对差值和改善、持平、退步数。沿用 R2 按题配对有放回抽样 10,000 次，xorshift32 种子 20261226，双侧 95% 线性插值百分位区间，未对多重比较校正。要求 R3 两组评分、原有通道计数及数据分布与 R3 已公开汇总完全一致。R4 各组结果无论升降均报告。

冻结前只允许合成自检 node run.mjs --selftest 和哈希核验。待 semantic-r4/lock.json 确认后执行 node run.mjs --freeze、node run.mjs --run、node run.mjs --verify。最后一步重新构建和核验引擎、锁及汇总，仅检查结果，不重跑题目。工作目录为当前目录，Python 默认为 D:/Miniconda3/envs/amc/python.exe，可通过 HOTPOT_PYTHON 指定同版本环境。运行前后核验源码、脚本、引擎、数据及历次锁文件哈希。输入不符或检索出错即停止，不跳题，不按评测结果改配置。正式输出文件采用独占创建。
