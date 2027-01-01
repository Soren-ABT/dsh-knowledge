<div align="center">

# dsh-knowledge

**在 DeepSeek Harness 里搜索自己的文档，沿引用读回原文。**

[![Release](https://img.shields.io/github/v/release/Soren-ABT/dsh-knowledge?color=176858&label=release&logo=github)](https://github.com/Soren-ABT/dsh-knowledge/releases/latest)
[![npm version](https://img.shields.io/npm/v/dsh-knowledge?color=ba4a3a&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![npm monthly downloads](https://img.shields.io/npm/dm/dsh-knowledge?color=ba4a3a&label=downloads&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![CI](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0-48576a)](./LICENSE)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com/)
[![DSH CLI · Node.js 24.22.3 to 24.x or 26.13.1+](https://img.shields.io/badge/Node.js-24.22.3%20to%2024.x%20%7C%2026.13.1%2B-39734b?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-17658a?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)

**简体中文** · [English](./README.en.md) · [安装](#安装并试用) · [性能实测](#性能实测) · [更新说明](./docs/releases/v0.6.3.md)

把本地文件夹、网页和笔记接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。默认在本机用 SQLite 检索，无需模型密钥。可[直接从 Hugging Face 下载嵌入模型、重排模型或分词器](./docs/local-models.md)，在 DSH 主机上离线使用。已有 Ollama 或 OpenAI 兼容服务也可按库选用。

<img width="1000" alt="DSH 知识库的资料管理与预览面板" src="https://github.com/user-attachments/assets/8fab3aed-709e-4a59-87fa-c1a52c29c11e" />

</div>

> **[0.6.3 正式版](https://github.com/Soren-ABT/dsh-knowledge/releases/tag/v0.6.3)**　可从回答打开原文、浏览上下文和 PDF 原页。已有知识库可直接沿用。[升级说明](./docs/releases/v0.6.3.md)

---

> 对比两版采购手册。哪一版改了审批额度？把新旧条款和各自的例外情况一起列出来。

- **持续同步**　跟踪目录变更，原地刷新网页。更新失败时，上一版文档仍可检索。
- **查到原文**　结合中英文关键词、完整型号和向量检索。扫描件可用本地 OCR，复杂表格和公式可选 [MinerU](./docs/mineru-self-hosted.md)。
- **限定范围**　按对话选择知识库。15 个工具支持检索、续读、核对来源和管理资料。

### 在回答下核对原文

回答用引号逐字引用一段材料，且能在本轮检索记录中唯一定位时，可点「原句匹配」直接查看原句和上下文。最多展示三句。纯编号、近似改写和出现多次的句子不做自动定位。原句相同也可能被误读，请核对它适用的对象和条件。

新会话里的知识库检索可以在回答下方显示「本轮检索」。它只列出本轮返回的片段，可能包含旧版本或反例。点文件名查看高亮原文，再用「返回回答」回到刚才的位置。在窄窗口里，摘录会在可关闭的阅读层打开。旧会话缺少定位信息时不会自动补链。关闭 `autoRetrieveCitation` 会同时隐藏自动注入资料的入口，手动工具检索仍保留来源。

有版本记录、保留副本和来源摘要的 PDF 可以按需显示原页。预览限 24 MiB，一次一页，先核对原始字节。没有页码时，仅对不超过 24 页的小文件尝试寻找唯一的完整片段。重复句、短片段和扫描件可能需要手动翻页。原件变化时请重新检索。查看原文无需额外模型调用。

## v0.6.3 更新重点

- **沿用已有知识库**　0.6.3 面向 DSH `0.4.0-rc.2`。从 0.6.2 升级时保留原来的 profile 和 `DSH_HOME`，无需重建 SQLite 索引。仍在使用旧宿主时，请保留原有插件版本。
- **导入与检索**　按需读取目录，复用 SQLite 查询语句，减少分块和检索时的重复计算。网页改名或重新分块不会推迟首次定时刷新。
- **本地模型**　在[本地模型管理](./docs/local-models.md)中分别下载和验证兼容的 Hugging Face 嵌入模型、重排模型和分词器。
- **文档解析**　[MinerU](./docs/mineru-self-hosted.md) 兼容 DocVortex 2.0 和 2.1。托管 Basic 可自动选择 CUDA 进行版面分析，设备不可用时回退到 CPU，也可手动选择「仅 CPU」。

### 检索与阅读选项

- **控制检索长度**　给 `knowledge_search` 设置 `maxTokens`，优先查看相关原句和来源。需要前后文时用 `fullContext: true`，也可以沿引用续读。
- **追踪文中引用**　在「召回测试」里启用自适应混合排序、追踪同库引用或筛除弱证据。大库可选用紧凑向量缓存。
- **浏览大目录**　按标题、文件名或网址筛选，展开来源详情，拖动分隔条调整面板宽度。

[逐项证据核验](./benchmarks/semantic/README.md#可选的逐项证据核验)默认关闭。启用后，当前问题和获准知识库中的候选原文会发送给指定模型服务，可能产生费用。可选的 [Rust 向量加速](./docs/architecture.md#adaptive-ranking-and-native-vectors)需在本机编译。

## 性能实测

下表记录 0.6.1 对 0.6.0 的改进。使用相同的测试文档 ID 比较 0.6.1 和 0.6.2，103 道题的检索结果、可见引文和 token 数逐项一致。[升级验证](./docs/releases/v0.6.2.md)

| 四组合成回归题 | 0.6.0 | 0.6.1 |
| --- | ---: | ---: |
| 默认搜索找齐证据 | 73/74 | **74/74** |
| 搜索输出总量（同一 BPE 分词器复算） | 106,852 token | **43,868 token** |
| 自动背景找齐证据 | 62/74 | **69/74** |
| 缺资料仍附加背景 | 18/29 | **2/29** |

只统计 74 道有答案题的可见搜索文字。另有 29 道缺资料题。默认预算按字符估算，配置匹配的本地分词器可严格限制长度，也可能减少展示的证据。测试未测最终回答准确率和 API 费用。[逐组结果、局限与复现](./benchmarks/v0.6.1.md)

<details>
<summary>历史实测 · 0.6.0 与 Beta.2 的速度、内存和中文检索对照</summary>

| 同机实测 | 0.6.0-beta.2 | 0.6.0 正式版 | 较 Beta.2 |
| --- | ---: | ---: | ---: |
| 百万向量 · 默认精确 P50 | 2268.2 ms | **958.4 ms** | 2.37× |
| 百万向量 · 精确扫描峰值 RSS | 173.2 MiB | **61.3 MiB** | −64.6% |
| 百万向量 · 可选 INT8 P50 | 2268.2 ms （精确） | **192.1 ms** | 11.81× |
| 万篇目录 · 首次读取 | 115.95 ms | **78.86 ms** | −32.0% |
| 万篇目录 · 重复读取 P50 | 152.729 ms | **1.037 ms** | 147.28× |
| 新增一篇短文本 · P50 | 24.061 ms | **0.732 ms** | 32.87× |
| 组装 64 个证据窗口 · P50 | 18.614 ms | **4.262 ms** | 4.37× |
| 面板脚本 · 未压缩传输 | 424.7 KiB | **275.7 KiB** | −35.1% |
| 中文检索 · nDCG@10 | 0.45322 | **0.65403** | +0.20081 |

Windows x64 · Ryzen 9 8945HX · Node.js 24.16。目录使用 10 万分块和模拟元数据，热读缓存约多用 0.69 MiB JS 堆。向量为 128 维，36 个热查询的前十名全部同序，INT8 另需约 130 MiB 磁盘。

T2Retrieval 共 22,812 道开发题，中文词法检索 P50 从 13.01 增至 16.07 ms。默认精确向量首问中位数从 1.81 增至 2.09 秒。表中向量耗时为热查询，不含模型推理。[首问、P95、代价与复现](./benchmarks/v0.6.0.md)

</details>

## 安装并试用

使用 DSH `0.4.0-rc.2` 和 Node.js `^24.22.3 || >=26.13.1`。启动一次目标 profile 后退出 DSH，再把下面的条目合并到这个 profile 的 `pnpm-workspace.yaml`。例如 `web` 默认使用 `~/.dsh/profiles/web/pnpm-workspace.yaml`。如果设置了 `DSH_HOME`，请用它替换 `~/.dsh`。

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

以下方式任选其一。将 `web` 换成实际使用的 profile。升级前先备份知识库。使用 GitHub 附件时，下载 [0.6.3 安装包](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.3/dsh-knowledge-0.6.3.tgz) 和 [SHA-256 校验文件](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.3/dsh-knowledge-0.6.3.tgz.sha256)。核对摘要后在下载目录执行以下命令。

```sh
dsh plugin --profile web add ./dsh-knowledge-0.6.3.tgz
```

若使用的 npm 源已提供 0.6.3，也可以直接安装指定版本。

```sh
dsh plugin --profile web add dsh-knowledge@0.6.3
```

安装后重启 DSH Web 服务并刷新页面。

1. 打开侧边栏底部的「知识库」，新建一个库并导入一份熟悉的资料。支持 PDF、Word、PowerPoint、Excel、EPUB、Markdown、HTML、CSV、JSON 和纯文本等格式。
2. 在「召回测试」中输入资料里的一句话，查看命中段落和相邻原文。关键词检索可直接使用。
3. 启用这个库，在对话中问一个需要查证的问题，例如“手册里的退货期限是几天？请引用条款，并读一下后面的例外情况”。

文档列表的「全选」只勾选当前目录中显示的条目。删除目录会连同子目录和文件一起删除，请核对确认提示。按 Esc 可关闭当前菜单或对话框，在知识库主面板按 Esc 可返回 DSH。

<details>
<summary>链接本地插件（#104）</summary>

运行 `dsh plugin --profile <profile> add link:/path/to/dsh-knowledge`，将路径换成已构建插件的根目录。重启 DSH 后刷新页面。

链接目录需要包含 `lib/`，并能解析插件的运行依赖。`@deepseek-ai/cordis`、`@deepseek-ai/dsh-storage-domain`、`@deepseek-ai/dsh-tools` 和 `zod` 这四个 peer 依赖在安装时标为可选，运行时由 DSH 提供。开发者可在插件项目中运行 `npm run smoke:linked` 验证链接加载。参见 [#104](https://github.com/Soren-ABT/dsh-knowledge/issues/104)。

</details>

## 检索与模型配置

在「设置 → 本地模型」里，中文检索可先试 `Xenova/bge-small-zh-v1.5`。要添加其他仓库，在「从 Hugging Face 添加模型」中选择用途，填入 `owner/model` 并确认下载。嵌入与重排需要兼容的 q8 ONNX 文件，通过验证后可在知识库中选用。只选「分词器」会下载两份 JSON 文件，可直接试分词。已有向量的库切换模型时，请先重建副本。[兼容要求、离线验证与迁移](./docs/local-models.md)

| 使用场景 | 配置 |
| --- | --- |
| 本机离线查资料 | 使用默认关键词检索。要启用语义检索、重排或扫描件识别，可先在「本地模型」中下载对应模型，此后在本机运行。 |
| 已有推理服务 | 向量检索支持 OpenAI 兼容接口和 Ollama，重排可使用兼容的远程 rerank 接口。图像或表格描述可选配视觉模型。送往远程服务的内容取决于所启用的处理步骤。 |
| 不同项目需要不同设置 | 在全局配置中设置默认值，再按库覆盖分块、检索模式、模型或自动检索权重。更换向量模型后可重建该库索引。 |

“发票审批”也能找到“财务收到发票后交经理审批”这样的分散表述。中文短词也可以分开查询，例如“发票 审批”。命中任一词的块可进入候选，命中更多不同词的块排在前面。多个查询变体共享一次 SQLite 向量扫描。

查型号、接口或配置时，尽量写出完整名称。比较文档时可以问“比较 /v1/report/list 和 /v2/report/list，两者每页分别返回多少条？”。系统会尝试为最多三个明确列出的对象分别查找材料，长段落优先展示命中位置附近的原文。自动补充的背景可能只涉及相近主题，核对具体数值或结论时请查看来源。[中文原文检索测评](./benchmarks/zh-evidence/README.md)

<details>
<summary>大库加速、模型设置与调用范围</summary>

插件在磁盘数据库达到 4,096 个分块后，按需启动只读线程处理词法检索。中文索引就绪后，“报销”这类双字查询会先从索引选出候选，再核对原文。首次查询可能需要启动线程或等待扫描，索引会在后台构建。

频繁查询同一个向量库时，可在「全局默认 → 召回与上下文 → 向量索引」选择「精确检索与紧凑内存缓存」。首次查询需建缓存，矩阵最多使用 256 MiB，空闲约一分钟后释放。缓存会用原向量复算候选，必要时回退到完整扫描。此选项无需安装 Rust。

大库已启用向量检索时，可在「全局默认 → 召回与上下文 → 向量索引」选择「INT8 筛选与原向量复算」。默认仍为精确扫描。第一次符合条件的查询会触发所有库的后台建索引，每条 D 维向量需额外约 D + 7 字节，另计 SQLite 表和页开销。排除少量文档时可复用已就绪的索引，对受影响的页用原向量补查。只查指定文档、排除范围过大、索引尚未就绪或无法排除漏选时，系统直接扫描原向量。高度重复的语料可能更慢。切回精确扫描会清理派生索引，原向量保留，SQLite 文件大小可能不会立即缩小。

在「召回测试」勾选「本次强制精确扫描」，或给 `knowledge_search`、`POST /knowledge/search` 传入 `exactVector: true`，可用同一问题核对结果。[向量测评与复现方法](./benchmarks/README.md#performance-and-resource-checks)

对话调用范围支持全部库、固定选中的库和全不选。选择“全部”后，新建的库也会纳入范围。逐个勾选只会保存当时选中的库。嵌入与图片描述各自选择 Ollama 时，设置页才会向该项配置的地址获取模型列表。

单库的「允许本知识库使用重排」默认开启，重排模型留空会继承全局模型。要单独关闭某个库的重排，取消勾选该项（单库配置 `rerankEnabled: false`），已配置的模型会保留。

跨库检索时，只有各库的嵌入服务、模型、地址和密钥一致，才会共用查询向量。配置不一致时会回退到关键词检索。重排也会检查各库的设置，避免把不同库的文档片段发送给未经该库配置的服务。

</details>

<details>
<summary>导入进度、中断恢复与同名替换</summary>

启用「URL 自动刷新」后，首次检查的间隔从抓取网页时算起。修改标题或用已有正文重新分块不会推迟首次检查。感谢 [InfiniteScope 在 #129 中提交的修复](https://github.com/Soren-ABT/dsh-knowledge/pull/129)。

文件上传响应中的 `indexingStatus: "queued"` 表示已入队，响应的 `id` 可用于查询 `GET /knowledge/documents/:id`。嵌入中断时，文档和状态接口会给出失败原因；文档的 `embeddingProgress` 记录已完成块数和总数。全文仍可检索，已完成的向量批次保存在 SQLite 暂存区。重建同一文档会复用相同模型和文本的向量，完整索引一次发布。

上传同名文件时选择替换（`conflict: "replace"`），旧版文档在新版索引发布前仍可检索。如果新版解析或向量化失败，旧版原文和索引会保留。

</details>

## Agent 可以做什么

`knowledge_search` 接受 `baseId` 或 `baseIds`。例如，先用 `knowledge_list_bases` 取得库 ID，再把搜索限制在两个库，同时排除标题含“目录”的文档。

```json
{"query":"退货期限","baseIds":["<手册库 ID>","<条款库 ID>"],"titleExcludes":["目录"],"groupByDocument":true}
```

`knowledge_search` 和 `POST /knowledge/search` 的可选参数 `groupByDocument` 默认为 `false`，同一文档可返回多个分块。设为 `true`，或在「召回测试」勾选「按文档分组」，会按最终排名保留每篇文档的首个命中，再取前 `topK` 条。候选池有上限，返回的文档数可能少于 `topK`。

省略库参数时使用面板启用的范围。显式传入 `baseIds: []` 会返回空结果。永久删除由 DSH 请求确认。

### 控制模型读到的检索内容

查具体条款时，可以先给原生工具 `knowledge_search` 一个小预算。下面的调用搜索两个说法，合并排名后展示相关原句和来源。

```json
{"query":"设备维修期内运费谁承担","extraQueries":["保修寄送费用"],"maxTokens":640}
```

搜索的 `maxTokens` 接受 128–8192 的整数，默认上限 8192，包含引用和续读提示。将宿主环境变量 `DSH_KNOWLEDGE_TOKENIZER_DIR` 设为「本地模型」中可信分词器卡片显示的绝对路径，也可使用含匹配的 `tokenizer.json` 和 `tokenizer_config.json` 的自备目录。重启宿主后，搜索、锚定续读、证据块读取和自动背景会按本地分词器复核整条可见文本。未设置时沿用估算。对话外层格式、工具定义和结构化数据另计。配置错误时会报错。

需要沿原文引用查第二篇资料时，可在召回面板勾选「追踪文中引用」。面板的语义选项对应 `adaptive: true`。要强制调整查询向量，可通过搜索工具或 HTTP 请求单独传入 `semantic: true`。

```json
{"query":"设备的维修流程引用了哪份寄件规定，谁负责付运费？","mode":"hybrid","semantic":true,"multiHop":true,"groupByDocument":true,"topK":5}
```

`semantic` 强制调整查询向量，需要可用的向量模型。`adaptive: true` 优先于 `semantic`，保留原始查询向量，允许在本地调整候选名次。需要保持普通混合检索顺序时，请关闭这两个选项。长窗口的本地语句定位仍以 `semanticFocus` 标注，不向远程嵌入服务发送文档正文。

自适应混合排序保留一次查询向量调用，每路最多使用 40 条候选。通用路径要求至少 40 条向量命中、10 条词法命中和完整兼容的候选向量。使用完整 1,792 维 `IEITYuan/Yuan-embedding-2.0-zh` 时，专用路径可处理只有 1 条词法命中的情况。中文编号和引文还会核对原顺序前 50 名中各个已识别字面条件的首次命中位置。显式非中性权重、MMR、外部重排等设置会沿用原流程。`scoreKind: "adaptive_fusion"` 表示已调整相对顺序。原始相似度和词法分数仍分别保留。

一般 `multiHop` 查询最多追查两条同库词法线索。启用邻段时会将读取半径扩到至少三段，仍受内部窗口预算约束。二跳命中的 `hop` 记录来源块和词法分数类型。单库英文词法问题同时开启 `adaptive`、`multiHop` 和按文档分组时，还可使用文档对或图排序。`pairRanked` 表示启用了最多 16 篇的联合排序。`graphRanked` 与 `scoreKind: "graph_fusion"` 表示使用了标题和正文线索，可能找回首轮之外的来源。

图排序适合每篇一块、8 至 16,384 篇、总计至多 1,400 万字符的库。请使用 2 至 16 的 `topK`，不传过滤器和截止时间，关闭重排器。可选的本机神经模型需另行准备，在宿主启动前将 `DSH_KNOWLEDGE_GRAPH_DIR` 指向匹配模型包的绝对路径，设 `DSH_KNOWLEDGE_GRAPH_MODE=contextual`。设备默认使用 CPU，支持 DirectML 的 Windows 主机可设 `DSH_KNOWLEDGE_GRAPH_DEVICE=dml`。只有 `graphReader` 与 `graphContextual` 都为真时，才确认完整模型已参与。冷启动需要为文档编码，失败时可退回内置排序。[完整条件、文件摘要和降级行为](./benchmarks/recall-lab/local-retrieval.md)

```json
{"query":"Which lake feeds the river that runs through the capital?","mode":"lexical","adaptive":true,"multiHop":true,"groupByDocument":true,"topK":5}
```

中文问题可以使用混合检索与同库线索追查。

```json
{"query":"材料怎么寄回，包裹费用由谁承担？","mode":"hybrid","adaptive":true,"multiHop":true,"groupByDocument":true,"topK":5,"maxTokens":256}
```

`requireEvidence: true` 可主动筛除弱证据，可能漏掉同义转述或间接证据。`evidenceStatus` 中 `candidate` 表示存在候选，`insufficient` 表示当前候选不足，`unavailable` 表示检索不可用。后两种情况下请勿据此推断整个知识库都没有答案。所有开关默认关闭。[历史合成评测、公开集对照和本地模型配置](https://github.com/Soren-ABT/dsh-knowledge/blob/v0.6.1/benchmarks/adaptive-retrieval/findings.md)

`maxTokens` 和 `fullContext` 仅影响原生工具显示。在预算允许时，传入 `fullContext: true` 展开原始窗口，或用 `knowledge_get_document` 的 `documentId` 和 `anchorChunkId` 续读。`knowledge_list_bases` 和 `knowledge_list_documents` 在长列表末尾给出下一页的 `offset`。[预算评测](./benchmarks/evidence-budget/findings.md) · [独立保留集与公开集结果](./benchmarks/semantic-retrieval/findings.md)

<details>
<summary>按用途查看 15 个模型工具</summary>

| 用途 | 工具 |
| --- | --- |
| 浏览知识库、文档和统计 | `knowledge_list_bases`、`knowledge_list_documents`、`knowledge_stats` |
| 检索、续读和核对证据 | `knowledge_search`、`knowledge_get_document`、`knowledge_read_document`、`knowledge_read_evidence` |
| 添加资料和刷新 URL | `knowledge_add_document`、`knowledge_import_url`、`knowledge_refresh_url` |
| 重建文档或知识库索引 | `knowledge_reindex_document`、`knowledge_reindex_base` |
| 创建知识库或删除资料 | `knowledge_create_base`、`knowledge_delete_document`、`knowledge_delete_base` |

</details>

## 运行与维护

- 大目录每页显示 100 条，批量选择只对当页有效，翻页或筛选会清空勾选。预览按标签加载，窗口隐藏时暂停轮询。持久库空闲且文档清单未变化时，面板可复用已显示的清单，跳过整份清单的下载。
- 在较大的 SQLite 库中，中文和英文辅助索引会在命中适用查询时按需构建。首次查询和后台构建期间仍可检索，完成后排名可能变化。两种索引会占用额外磁盘空间，旧库首次打开还会更新文档位置索引。详见[模块职责和生命周期](./docs/architecture.md)。
- 源码开发可先运行 `node scripts/doctor.mjs`。如果桌面安装占用了相邻的 DSH 路径，可按[贡献指南](./CONTRIBUTING.md)使用隔离检查。
- DSH 打包安装测试在 Windows 和 Ubuntu 上使用 `0.4.0-rc.2` 启动安装后的插件。Intel Mac 可使用关键词检索或远程模型。
- 备份时一并保存 DSH 的 storage-domain 元数据、分块 SQLite、`knowledge-raw` 原文和 `knowledge-artifacts` 解析产物。
- 恢复到新知识库时，会保留目录层级、已有原文件和结构化解析证据。磁盘路径绑定和定时同步设置不会复制。如需继续同步，请在新库重新绑定路径并设置同步周期。
- [检索评测](./benchmarks/README.md)在内存和 SQLite 两个后端分别用 24 篇合成文档测试关键词检索。用例包括 41 个中英文问题、21 个中文改写和 16 个用于检查自动检索误注入的负例，其中 4 个含有容易混淆的词语或编号。结果仅反映该测试集的检索表现，无法推断真实资料上的模型回答质量。
- [版本记录](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全问题报告](./SECURITY.md) · [AGPL-3.0 许可](./LICENSE)
