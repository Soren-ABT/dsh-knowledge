# HotpotQA 已公开开发集的文档级多跳回归

本实验沿用 R2 [MemoryStore 协议](../../semantic-r2/external-hop/PROTOCOL.md)和 [SQLite 协议](../../semantic-r2/external-hop-sqlite/PROTOCOL.md)。这批题已有历史结果，仅检验固定候选内的英文支持文档排序。它不衡量开放域检索、句级引用、生成式问答或真实并发。两后端使用相同问题，不能重复计算样本数。

## 输入与隔离

复用 [HotpotQA distractor validation Parquet](https://huggingface.co/datasets/hotpotqa/hotpot_qa/blob/1908d6afbbead072334abe2965f91bd2709910ab/distractor/validation-00000-of-00001.parquet)、R2 读取器、配对计算和数据锁。源文件 SHA-256 为 c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6。按原始顺序纳入全部 7,405 题。每题保留全部候选，按 hotpot-20261226/、从零起的行号、斜线、从零起的候选编号拼接结果的 SHA-256 字典升序固定排列。每篇文档一个片段，以原题名同时作为文档标题和 context，原句依序直接相连作为正文。支持标题只在检索后用于评分。不保存、打印或查看逐题文本、目标、排名和得分。

从 R3 before 和 frozen 源码独立构建 KnowledgeSearch、MemoryStore 和 ChunkDatabase。按题、按版本重建内存候选库。先用 MemoryStore 检索，再从同批片段新建 SQLite 内存库，调用 prepareWordIndex 后接入 retrievalLane。后者的元数据和上下文仍由 MemoryStore 提供。主词法通道必须成功，向量通道必须关闭，不接受检索警告。每题关闭 SQLite。两版本执行顺序和冻结版两选项顺序均按题号奇偶交替。

## 固定组合与指标

两个后端分别比较 before 多跳、frozen 多跳、frozen 自适应多跳。所有请求均为原始问题、lexical、multiHop 开启、topK 5、按文档分组、阈值 0。禁用向量、重排、MMR 和邻段。仅最后一个组合传入 adaptive=true，记录实际语义路径。词法模式下未加载向量模型，两个冻结组合可能完全一致。

主指标为前五包含全部支持标题的题目比例 all5，同时报告命中题数和题数 n_queries。前二取同一检索的前两篇。保留 R2 的 all2、recall2、recall5。新增 EM@2 为前二标题集合与全部支持标题集合完全一致的题目比例，F1@2 为两集合交集大小的两倍除以两集合大小之和，按题宏平均。原字符串精确匹配，标题去重，缺失来源保留在分母。

各后端单独报告冻结多跳减 before 多跳、冻结自适应多跳减 before 多跳、冻结自适应多跳减冻结多跳的逐题差值、改善、持平和退步数。沿用 R2 按题配对有放回抽样 10,000 次，xorshift32 种子 20261226，双侧 95% 线性插值百分位区间，未对多重比较校正。提供旧版与 R2 多跳已公开汇总的实际差异，R3 before 以本轮清单为准。

冻结前只允许合成自检和哈希核验。待总锁确认后执行 node run.mjs --freeze 和 node run.mjs --run。工作目录为当前目录，Python 默认为 D:/Miniconda3/envs/amc/python.exe，可通过 HOTPOT_PYTHON 指定同版本环境。运行前后核验源码、脚本、引擎、数据及锁文件哈希。输入不符或检索出错即停止，不跳题，不按评测结果改配置。输出文件采用独占创建。
