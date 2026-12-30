# 自适应检索、拒答和小预算证据实验

2026-12-26 · dsh-knowledge 本地开发版 · [全部盲测配置](results.md) · [初始方案](protocol.md) · [第二次独立出题方案](verification-protocol.md) · [本地阅读器附加对照](reader-protocol.md)

**本次最强结果来自强向量模型。** MedicalRetrieval 全部 1,000 个 dev 查询上，预训练 Yuan 2.0 中文模型配合穷举检索得到 nDCG@10 **0.76588**、Recall@10 **0.887**。在核查的 MTEB 快照中，同任务最高记录为 0.76268 和 0.887。分差只有 0.00320，且双方使用同一家族模型。没有外部逐题配对结果，无法确认优势显著。本文不主张通用 SOTA，也没有向榜单提交分数。[公开原始分数](https://raw.githubusercontent.com/embeddings-benchmark/results/5df684cba21ab4706f6c06550e536d93c0cbc7ed/results/IEITYuan__Yuan-embedding-2.0-zh/b5ebcace6f4fc6e5a4d1852557eb2dc2d1040cee/MedicalRetrieval.json) · [纳入的记录](public/records.json)

**工程上优先解决了排序漂移和强制语义的时延。** 第二次盲测中，自适应混合多跳保留了普通多跳全部 64 题的前五名顺序，强制改写改变了 48 题的顺序。自适应均时比强制改写下降 70.7%，但仍比普通多跳慢。短预算多跳完整率和拒答识别率都低，保留所有开关的可选性质。

## 选择配置

|场景|建议|边界|
|---|---|---|
|已有本地 BGE，问单条事实|从普通 hybrid 开始。词面证据弱且正文很长时可以试 adaptive|对照中普通 hybrid 在 128 token 显示完整证据 24/48，自适应 23/48|
|需要链式引用|开启 multiHop 与 groupByDocument，优先给 640 token，不能增加时给 256，再按引用续读|128 token 只适合快速定位，无法保证三处证据全部出现|
|只想降低强制改写开销|用 adaptive 替代 semantic。速度优先可只开普通多跳|自适应影响选句，保持普通混合检索名次。纯词法的英文联合排序是另一条路径|
|固定小候选集的英文关联问题|单库 lexical，adaptive、multiHop、groupByDocument 均开启|训练任务与公开验证均为给定候选选支持文档。限制见下文|
|中文语义召回，允许独立本地模型|专用库切换到 Yuan，重建向量并选 vector|强向量下三种融合均有损失。无自动切换或改写既有索引|
|缺材料时需要明确提示|可试 requireEvidence，保留查看候选及放宽重试的路径|误拒仍多，不能把 insufficient 当成全库无答案。阅读器需另行开启|

原生知识搜索工具的调用示例

```json
{
  "query": "材料怎么寄回，包裹费用由谁承担？",
  "mode": "hybrid", "adaptive": true, "multiHop": true,
  "topK": 5, "groupByDocument": true, "maxTokens": 256
}
```

使用本机已有、与目标模型匹配的 tokenizer.json 和 tokenizer_config.json，在启动宿主前设置 `DSH_KNOWLEDGE_TOKENIZER_DIR`。本次按 DeepSeek V4 的普通文本编码，所有可见引用、标题、提示、告警及续读文字均计入。结构化返回字段、工具定义、外层聊天协议、历史和生成没有计入。未配置精确计数器时仍会使用估算，不能套用这里的零超限结论。

> 归档说明（2026-12-30）　公开版 `public/bge-ecom.json` 与 `public/bge-med.json` 的 `checkout` 字段只保留快照目录名。`checksums.json` 校验公开副本，原始快照的摘要保留在 `public/strong/r4-check/report.json` 中。分数、输入和冻结记录未变。

## 两次独立盲测

出题由两个不同的隔离会话完成，不继承开发消息、历史套题或代码上下文。每次都先固定评测计划和输入，随后锁定源码、编译模块、评分器及题库，对照与候选统一运行。仅看聚合结果。R4 设计时已知 R3 汇总，R4 换全新问题。新增阅读器与 R4 主对照共用试题。两套均为中英合成数据，作者独立于实现，未经外部人工裁定。现在公开材料用于审计或回归，今后不再视为新盲测。切勿将这些合成题或公开 dev/test 标签用于检索分支。

|轮次|文档 / 块|有答案 / 无答案|改写 / 二来源 / 三来源 / 普通|必需原文|输入锁与报告|
|---|---:|---:|---:|---:|---|
|R3|94 / 120|48 / 16|16 / 12 / 4 / 16|68|[锁](r3/lock.json) · [基线](r3/before-blind.json) · [候选](r3/frozen-blind.json)|
|R4|64 / 195|48 / 16|16 / 8 / 8 / 16|72|[锁](r4/lock.json) · [R3 对照](r4/before-blind.json) · [R4](r4/frozen-blind.json) · [阅读器](r4/reader-blind.json)|

两套语料均通过[一致性检查](r4/input-check.json)，每条原文都在指定正文内，未在第二份正文或任何标题中出现。每题的目标来自不同文档。两次均使用真实 KnowledgeService、全新 SQLite、BGE-small-zh-v1.5 CPU q8、固定 UUID 序列、相同语料次序和前五个不同文档。每组预热后每题轮换执行三次检索，时间按 192 次调用计。只在第一次按每档预算单独渲染并评分。检索用时不含渲染、首次加载和外层模型生成。受同时运行的其他工作负载影响，绝对时间不宜当作服务承诺。

R4 主要结果如下。文档齐全指前五已包含所有所需文档。显示完整要求对应 docId 的显示区内能逐字找到该来源指定的整段原文，三档预算依次为 128 / 256 / 640。识别率只按明确标为证据不足的题目计算。报告中的 first 为首条是否属于任一正确来源。

|系统|命中文档 /72|文档齐全 /48|显示完整 /48|多跳完整 /16|拒绝无答案 /16|误拒 /48|检索均时 / P95 ms|
|---|---:|---:|---:|---:|---:|---:|---:|
|R3 自适应多跳|69|45|19 / 29 / 38|0 / 5 / 7|0|0|23.29 / 55.38|
|R4 普通混合|63|40|24 / 28 / 34|0 / 2 / 5|0|0|10.78 / 16.14|
|R4 普通多跳|69|45|21 / 30 / 38|2 / 5 / 7|0|0|14.18 / 19.93|
|R4 强制语义多跳|67|43|20 / 30 / 38|2 / 5 / 9|0|0|95.05 / 153.66|
|R4 自适应多跳|69|45|21 / 29 / 38|2 / 5 / 7|0|0|27.87 / 48.03|
|再加证据筛选|62|38|25 / 32 / 36|2 / 5 / 7|2|2|29.05 / 52.31|
|筛选再加本地阅读器|60|36|24 / 31 / 34|2 / 5 / 7|5|4|78.28 / 244.19|

- 自适应多跳首条命中 44/48，强制语义 43/48。仅看改写组的完整原文，前者 7 / 11 / 15，后者 6 / 10 / 13，普通多跳 7 / 12 / 15。强制语义在 640 token 的多跳组多答齐两题。尚未证明自适应定位普遍提高召回。
- R3 独立套题上，基线普通多跳到当轮自适应多跳的文档齐全从 39 降至 38，低预算完整原文从 16 增至 22，640 档从 36 降至 35。128 档完整多跳从 0 增至 3。R3 的自适应只触发 1/64，R4 新套题触发 42/64。不能把两套不同题的命中差当成版本提升。
- R4 的多跳组共需 40 处原文。自适应多跳找回 38 处对应文档，14/16 题文档齐全，但只显示了 16 / 24 / 30 处原文。渲染还需均值 4.93 / 8.66 / 11.20 ms。R3 和 R4 合计 4,224 份显示文本，Python tokenizers 0.20.3 独立复核结果与 JS 计数逐项一致，无超限。
- 冻结后另做了一次[引用成本诊断](costs.json)，仅用退役套题的指定短引文、轮换的同分布 UUID、最短锚点和续读入口。R4 双来源组合有 1,891/2,072 次能放入 128，三来源的原文中位数 64，带引用中位数 161，范围 142–199，无一次能放入 128。到 256 全部可装下。模拟没有计算更多上下文、真实桥接说明等成本，也没有调用检索。2,072 个组合共享 8 道题，不能当成 2,072 个独立样本。双来源和 256 档仍有明显选句损失。

## 自适应改写和证据筛选的实现边界

1. `adaptive` 优先于 `semantic`。原问题照常检索，按词面支持、窗口长度、向量命中、精确编号、问题类型、语言和可用模型决定是否值得再算一次。提取末尾问句时只复用原文，按模型选择查询指令。改写向量与原向量按 70% / 30% 混合用于定位，最多四个候选片段和一个改写共用一个已预热本地批次，返回 `semanticFocus` 和对应块。远程嵌入、截止时间受限、未找到合适窗口时跳过附加推理。原生工具对 fullContext 或精确计数下至少 384 token 的输出也跳过这次定位。评测为直接调用 service.search，三个预算共享一次检索，不含这项工具层节省。
2. 小预算先为可能相连的来源保留证据位置，验证原文中的桥接词和严格编号边界，再把剩余额度用于增加上下文和引用字段。每次对整个拼接结果重算。安全锚点不会截成另一个文档编号，只有同库、原文可核的链接才有 hop 标记。
3. `requireEvidence` 按来源检查精确键、计量、时间、主体、确切引语、未公布状态和来源间关系。有比较条件时同库检查覆盖。状态 candidate 只表示存在候选，insufficient 表示这次证据不够，unavailable 表示通道不可用。筛选会移除部分结果，R4 有 61/64 题的前五序列因此改变，不能把排序保护推广到筛选后的列表。
4. 仅在显式设置 `DSH_KNOWLEDGE_QA_DIR` 且启用筛选时，允许[本地 XLM-R 阅读器](https://huggingface.co/onnx-community/xlm-roberta-base-squad2-distilled-ONNX/tree/484112fae76dde6ad01b640192d559cbc2d488e1)再检查至多两个独立来源。所需文件为 tokenizer.json、tokenizer_config.json 和 onnx/model_quantized.onnx，启动读取时验证大小及 SHA-256。用 CPU q8，最大长度 512，比较抽取片段与空答案分差，低于 −3 的候选剔除。多跳组合、复杂分析题和缺少词面锚点时跳过。检查后重读证据并核对一致性。R4 触发 14/64，正确拒答比简单筛选多 3 题，误拒多 2 题，完整文档从 38/48 降至 36/48。热态 P95 244.19 ms 包含未触发样本，开发机另测一次冷启动约 1.91 秒。默认关闭。
5. [额外的无答案分类实验](answerability.py)只用 [SQuAD 2.0](https://rajpurkar.github.io/SQuAD-explorer/) 和 [DuReader-Checklist](https://github.com/baidu/DuReader/tree/master/DuReader-Checklist) 的 train 数据。英文按文章划分 366 / 76 组，训练和预留共 108,298 / 22,021 条，中文按正文划分 2,350 / 602 组，2,381 / 619 条。两者 ROC AUC 分别为 0.674 和 0.732。[训练记录](r4/answers.txt)中保留了不同阈值表现。开发套题增加一个误拒且没有多识别无答案题，未将该分类器装入运行时。给定单段的可回答性和开放库能否找到答案是不同问题。

## 中文公开检索

每行均按完整 dev、单文档单块、全库精确扫描计分，每题一个标注目标，取前 40 名。商品 100,902 篇，医疗 100,999 篇，各 1,000 题。命中率和排序质量分开列示。公开集结果过去已知，商品前 500 题曾用于开发，所有数字都按公开回归处理。[商品 BGE](public/bge-ecom.json) · [医疗 BGE](public/bge-med.json) · [Yuan 协议](public/strong/protocol.json) · [商品全表](public/strong/result-ecom.json) · [医疗全表](public/strong/result-med.json)

|系统|商品 nDCG@10|商品 R@10|医疗 nDCG@10|医疗 R@10|
|---|---:|---:|---:|---:|
|改动前词法|0.54264|0.677|0.36863|0.434|
|R3 词法|0.56259|0.700|0.36839|0.433|
|BGE q8 纯向量|0.56483|0.723|0.48992|0.576|
|改动前 BGE 等权融合|0.59560|0.753|0.48666|0.575|
|R3 BGE 等权融合|0.60589|0.764|0.48675|0.575|
|Yuan 等权融合|0.73354|0.902|0.71828|0.847|
|Yuan 带原查询，向量权重 1|0.71786|0.895|0.67507|0.833|
|Yuan 带原查询，向量权重 2|0.75476|0.917|0.75429|0.863|
|Yuan 纯向量|**0.76077**|**0.921**|**0.76588**|**0.887**|
|所查快照最高记录|0.78806|0.933|0.76268|0.887|

**分开看实现和模型贡献。** 商品后 500 题上，词法 nDCG@10 从 0.53157 到 0.54300，R@10 从 0.656 到 0.670。BGE 等权融合 R@10 从 0.742 到 0.748，增量 95% 区间为 [−0.008, 0.020]，R@40 从 0.854 到 0.850。医疗词法少中一题，混合 nDCG 增量 0.00009 的 95% 区间为 [−0.00016, 0.00042]。只靠分词和融合没有稳定提高医疗召回。Yuan 后 500 道商品题 nDCG@10 为 0.74544，R@10 为 0.916。两套完整任务的 Yuan R@40 分别为 0.974、0.957。绝大部分提升来自编码器。每个模型在这里都是固定配置，未把测试标签传入任何路由器，也未在运行时自动选择最高分列。

**核实对照条件。** [MTEB 结果仓库快照](https://github.com/embeddings-benchmark/results/tree/5df684cba21ab4706f6c06550e536d93c0cbc7ed)有商品 101、医疗 99 份评分记录，其中 72、69 份明确使用已核对的两个版本之一。旧版和新版的 ID、正文、查询、相关性标注及顺序逐项相同，新增标题均为空白。[六张表核对](public/strong/revision-check/report.json) · [模型修订核对](public/strong/revision-check/model-report.json)。商品最高来自 [QZhou-Embedding-Zh](https://raw.githubusercontent.com/embeddings-benchmark/results/5df684cba21ab4706f6c06550e536d93c0cbc7ed/results/Kingsoft-LLM__QZhou-Embedding-Zh/0321ccb126413d1e49c5ce908e802b63d35f18e2/EcomRetrieval.json)，医疗最高来自 [Yuan-embedding-2.0-zh](https://raw.githubusercontent.com/embeddings-benchmark/results/5df684cba21ab4706f6c06550e536d93c0cbc7ed/results/IEITYuan__Yuan-embedding-2.0-zh/b5ebcace6f4fc6e5a4d1852557eb2dc2d1040cee/MedicalRetrieval.json)。旧医疗修订最高为 [Ops-MoA-Yuan](https://raw.githubusercontent.com/embeddings-benchmark/results/5df684cba21ab4706f6c06550e536d93c0cbc7ed/results/OpenSearch-AI__Ops-MoA-Yuan-embedding-1.0/23712d0766417b0eb88a2513c6e212a58b543268/MedicalRetrieval.json)。同款 [Yuan 的商品记录](https://raw.githubusercontent.com/embeddings-benchmark/results/5df684cba21ab4706f6c06550e536d93c0cbc7ed/results/IEITYuan__Yuan-embedding-2.0-zh/b5ebcace6f4fc6e5a4d1852557eb2dc2d1040cee/EcomRetrieval.json) 为 0.75851 / 0.922，本地 nDCG 较高但少召回一题。不同 MTEB 版本、批次、数值精度和预处理都可能造成小差异。模型两个提交的 14 份共有文件对象一致，新提交增加了两份 safetensors，未读取旧 pickle 逐张量验证。不掌握原始预训练数据，也无法排除公开集污染或更新的榜单记录。

**数值复核。** CUDA 下用 FP16 BERT、带 attention mask 的 FP32 均值池化、投影至 1,792 维并 L2 归一。全量查询和语料先用 NumPy float32 矩阵乘法穷举，随后用原生 SQLite 的 ChunkDatabase.vectorMany exact 在相同向量上重算，每 120 题抽一次单查比对。R3 的 2,000 题前十 ID 与顺序均与矩阵相同。商品前 40 顺序全同，医疗有两题在第 11–40 名内换序，集合相同。最大绝对分差小于 0.00000063。所有五组四指标按五位小数一致。[SQLite 商品](public/strong/plugin-check/ecom.json) · [SQLite 医疗](public/strong/plugin-check/med.json)。最终服务同批次重编码 2,000 条查询后向量的 SHA-256 与原实验完全一致。[查询复核](r4/service-vectors.json)。这些复算共用输入，不能算成额外的独立样本。10 万文档的批量检索没有涵盖上传、分块、网络和渲染的端到端耗时。

**最终插件交叉复核。** [R4 冻结源码另建两库](public/strong/r4-check/report.json)，按每批 24 题扫描并复核两套共 80,000 个前 40 候选。与 R3 原生实现相比，词法及向量的有序文档 ID 与浮点分数流摘要完全相同。五套配置和商品的前后 500 题统计均复现。[R4 商品明细](public/strong/r4-check/ecom/summary.json) · [R4 医疗明细](public/strong/r4-check/med/summary.json)。完整批量向量扫描分别约 250.5 和 243.0 秒，仍有成本，不能将小库的二十多毫秒套用到这里。

## 英文公开检索和多跳

[BEIR 回归](public/english.json)只用 TRAIN 做过选型。R3 在单词屈折和短英文查询上拓展已有英文索引的使用范围，并在混合汉字和拉丁文本上增加有界检索。NFCorpus test 323 题 nDCG@10 从 0.313038 增至 0.321436，配对增量 95% 区间 [0.00205, 0.01535]。R@10 从 0.152256 到 0.155245，增量区间 [0.000432, 0.006163]。P95 从 5.52 降至 3.50 ms。SciFact test 300 题前 40 名无变化，nDCG@10 0.692872，R@10 0.806167，P95 从 25.96 增至 35.44 ms，平均耗时差异的区间跨零。没有将这两套结果当作 R4 的独立测量。

### 联合选择两份材料

在单库、分组、单条英文自然问题、无活跃嵌入或外部重排、无受限调用且 topK 为 2–16 时，自适应多跳可用本地 LambdaRank 一次比较文档对。最多 16 个候选。小型库或小型白名单允许检查主通道无命中文档的首块。约束词、标题交叉引用、问题不同方面的覆盖和稀有词等组成 196 个对称数值特征。训练和推理不输入文档 ID、顺序、题号或数据集名称。重排不伪造主通道得分，`pairRanked` 仅描述联合排序。返回前复查作用域、排除条件和实时上下文。

[HotpotQA distractor 的 TRAIN 分片](https://huggingface.co/datasets/hotpotqa/hotpot_qa/tree/1908d6afbbead072334abe2965f91bd2709910ab/distractor)用于拟合和选型。86,351 题产生 3,857,344 个训练文档对，另 4,096 题用于早停。最终 244 棵树，选型集首对命中 3,917/4,096。该数字受选型影响。[日志](r3/fit.txt) · [训练代码](fit.py) · [特征生成](examples.mjs)

[公开验证协议](r4/hop/PROTOCOL.md)固定每题自带的候选段落并打乱顺序，全部 7,405 题，每题两个支持标题。按不同文档计分，前二完全匹配要求前两条正好是两个正确来源。前五齐全允许额外三个来源。SQLite 使用实际词法检索，元数据和窗口由 MemoryStore 提供。对照共 59,240 次主检索，无通道警告。[R3 结果](r3/hop/report.json) · [R4 结果及配对区间](r4/hop/report.json)

|后端|模式|EM@2|F1@2|前五齐全|
|---|---|---:|---:|---:|
|SQLite|普通多跳|40.027%|66.383%|72.559%|
|SQLite|R3 自适应|94.558%|97.049%|99.271%|
|SQLite|R4 自适应|94.193%|96.847%|98.893%|
|MemoryStore|普通多跳|43.052%|68.832%|77.380%|
|MemoryStore|R3 自适应|94.639%|97.070%|99.352%|
|MemoryStore|R4 自适应|94.274%|96.887%|98.974%|

R4 要求无主通道得分的新来源能支持问题或提供独立链接。保守门槛使两后端的 EM@2 各少 27 题，降低 0.365 个百分点，配对 95% 区间 [−0.513, −0.230]。前五齐全各少 28 题，降低 0.378 个百分点，区间 [−0.527, −0.243]。相较于普通多跳，R4 SQLite 的 EM@2 仍多 4,011 题。没有按具体错题放宽门槛。

仅适用于固定候选英文段落选择，不推断 [HotpotQA](https://hotpotqa.github.io/) 开放域表现、答案或句级支持事实分数。[Beam Retrieval 表 3](https://aclanthology.org/2024.naacl-long.96.pdf#page=7)报告段落 EM 97.52%、F1 98.68%。[GenDec 表 2](https://arxiv.org/pdf/2402.11166#page=7)报告 98.02% 和 99.17%，其输出数量和计分定义未确认与固定前二相同。不能用本次前五数据与这些前二或段落 EM 直接比较。

## 安装模型与复核

### 强中文向量

[下载与版本](https://huggingface.co/IEITYuan/Yuan-embedding-2.0-zh/tree/fb4ab1ed9d3447b64c79e305c8913340327668b5)需遵循上游条款。包中只有服务脚本，未打包模型权重。另用独立 Python 环境，本次 CUDA 运行使用 PyTorch 2.11.0+cu128、transformers 4.49.0、tokenizers 0.21.4、numpy 和 safetensors。本机启动示例，其中 MODEL_DIR 指向受信任的模型目录。

```powershell
python scripts/local-yuan.py "$env:MODEL_DIR" --device cuda --check
python scripts/local-yuan.py "$env:MODEL_DIR" --device cuda --port 8109
```

脚本按内置摘要验证七个文件，仅读取本地 safetensors，不执行仓库模型代码。服务只监听 127.0.0.1，只支持 /v1/embeddings，拒绝浏览器 Origin，未实现多用户认证。仅适用于受信任的单机环境。停用时在启动窗口按 Ctrl+C。**每条输入超过 512 个模型 token 会截断**，索引长文应先分块。换模型使用新库或重建全部文档向量，避免与 BGE 旧向量混用。不要给本机服务配置真实云端密钥。

```json
{
  "embeddingProvider": "openai",
  "embeddingBaseUrl": "http://127.0.0.1:8109/v1",
  "embeddingModel": "IEITYuan/Yuan-embedding-2.0-zh",
  "embeddingApiKey": "",
  "embeddingBatchSize": 32,
  "searchMode": "vector"
}
```

插件对回环地址的请求绕过环境代理，不跟随重定向。[接口实测](r4/frozen-smoke-yuan.json)中 24 次单条请求的中位数 29.84 ms、P95 36.08 ms，包含回环传输和编码，不含向量检索。设备、批次和文本长度均会改变延迟。

### 回放范围

在插件根目录使用 Node 24 运行。校验默认只读取聚合报告和摘要，不执行题库代码。仅对原始冻结构建额外传入 `--package` 对照编译模块。源码持续变化时，重新构建的产物可能与封存版本不同。

```powershell
node benchmarks/adaptive-retrieval/verify.mjs
node benchmarks/adaptive-retrieval/quote-cost.mjs "$env:DSH_KNOWLEDGE_TOKENIZER_DIR"
$lock = Get-Content -Raw benchmarks/adaptive-retrieval/r4/lock.json | ConvertFrom-Json
node scripts/benchmark-adaptive.mjs --root . `
  --records benchmarks/adaptive-retrieval/r4/sealed/records.mjs `
  --sha256 $lock.files.'sealed/records.mjs' `
  --local-models "$env:LOCAL_MODELS" --tokenizer "$env:DSH_KNOWLEDGE_TOKENIZER_DIR" `
  --python "$env:PYTHON_EXE"
```

LOCAL_MODELS 下需有 Xenova/bge-small-zh-v1.5 的本地缓存，PYTHON_EXE 指向装有 tokenizers 的解释器。回放前自行核对模型文件与对应 JSON 的摘要。可选阅读器另加 `--reader-only` 和目录。题库通过模块导入，只运行受信任文件。回放是回归测试。r3、r4 中的 cjs 文件保存原始实验编排和相对路径，依赖当时的外部快照，不作为安装入口。

如需训练文档对模型，使用完整源代码，安装 numpy、pyarrow、LightGBM 4.6，准备空工作目录并将上述两个 TRAIN 分片按顺序放为 public-train0.parquet、public-train1.parquet。以绝对路径分别运行 `python <源码目录>/benchmarks/adaptive-retrieval/fit.py extract` 和 `python <源码目录>/benchmarks/adaptive-retrieval/fit.py fit`。输入先核对 SHA-256，导出文件只写工作目录。阅读器分类实验另用对应官方训练档案，文件名、校验值和分组代码见 answerability.py。

### 可复现性记录

- R3 源码清单摘要从 7c1ea34d… 到 bcd3d0ff…，R4 为 f3aaa337…，完整摘要见 [R3 清单](r3/frozen.hashes.json) 和 [R4 清单](r4/frozen.hashes.json)。冻结前工作区同时有目录索引、缓存、UI 和证据核验相关改动，跨快照差值不能完全归因于单一功能。主要自适应与强制语义的比较使用相同构建。
- R3 中文首次运行因两快照向量扫描文件摘要不同在计分前停止，另行[锁定复核](public/supplement-lock.json)，全量核对两版向量候选顺序及分数。R3 多跳首次构建有导入别名冲突，在计分前只修改评测打包别名并[记录恢复](r3/hop/import-recovery.json)。两套盲测均一次执行通过前后锁检查。
- R4 在隔离快照中通过类型、依赖架构、构建、打包、worker、宿主加载和原有预算回归。第一次冻结版全测中有一次临时端口被 fetch 拒绝，同一用例单跑及原样全量重跑通过 108 个文件、1,419 项测试。另一个含后续工作区改动的快照通过 1,423 项测试。本文检索分数和可安装包绑定前者。

## 研究取舍

参考了[何时改写查询](https://aclanthology.org/2024.emnlp-main.746/)、[Q-PRM](https://aclanthology.org/2025.findings-emnlp.817/)、[EXIT](https://aclanthology.org/2025.findings-acl.253/)、[IterCOMP](https://aclanthology.org/2026.acl-long.1559/)、[MTRAG-UN](https://aclanthology.org/2026.findings-acl.503/) 和[按成本选证据](https://aclanthology.org/2026.findings-emnlp.413/)。这里分别检验了是否值得做额外推理、文档之间的关系、可归因短引文及拒答代价。实现采用本地有界定位、单次文档对排序和精确计数，没有复刻这些论文的全套系统或借用其指标。
