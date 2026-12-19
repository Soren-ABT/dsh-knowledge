<div align="center">

# dsh-knowledge

**在 DeepSeek Harness 里搜索自己的文档，沿引用读回原文。**

[![Release](https://img.shields.io/github/v/release/Soren-ABT/dsh-knowledge?color=176858&label=release&logo=github)](https://github.com/Soren-ABT/dsh-knowledge/releases/latest)
[![npm version](https://img.shields.io/npm/v/dsh-knowledge?color=ba4a3a&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![npm monthly downloads](https://img.shields.io/npm/dm/dsh-knowledge?color=ba4a3a&label=downloads&logo=npm)](https://www.npmjs.com/package/dsh-knowledge)
[![CI](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Soren-ABT/dsh-knowledge/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0-48576a)](./LICENSE)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com/)
[![DSH CLI · Node.js 24.9+](https://img.shields.io/badge/Node.js-24.9%2B-39734b?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5-17658a?logo=sqlite&logoColor=white)](https://www.sqlite.org/fts5.html)

**简体中文** · [English](./README.en.md) · [安装](#安装并试用) · [性能实测](#性能实测) · [更新说明](./docs/releases/v0.6.0.md)

把本地文件夹、网页和笔记接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。默认在本机用 SQLite 检索，无需模型密钥。需要语义搜索时，可按库选择本地模型、Ollama 或 OpenAI 兼容服务。

<img width="1000" alt="DSH 知识库的资料管理与预览面板" src="https://github.com/user-attachments/assets/8fab3aed-709e-4a59-87fa-c1a52c29c11e" />

</div>

---

> 对比两版采购手册。哪一版改了审批额度？把新旧条款和各自的例外情况一起列出来。

- **持续同步**　跟踪目录变更，原地刷新网页。更新失败时，上一版文档仍可检索。
- **查到原文**　结合中英文关键词、完整型号和向量检索。扫描件可用本地 OCR，复杂表格和公式可选 [MinerU](./docs/mineru-self-hosted.md)。
- **限定范围**　按对话选择知识库。15 个工具支持检索、续读、核对来源和管理资料。

## 性能实测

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

## 安装并试用

使用 Node.js 24.9.0 或更高版本和 DSH `0.2.2-rc.5`。启动一次目标 profile 后退出 DSH，再把下面的条目合并到这个 profile 的 `pnpm-workspace.yaml`。例如 `web` 默认使用 `~/.dsh/profiles/web/pnpm-workspace.yaml`。如果设置了 `DSH_HOME`，请用它替换 `~/.dsh`。

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

下载 [0.6.0 安装包](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.0/dsh-knowledge-0.6.0.tgz) 和 [SHA-256 校验文件](https://github.com/Soren-ABT/dsh-knowledge/releases/download/v0.6.0/dsh-knowledge-0.6.0.tgz.sha256)。在下载目录执行以下命令。示例使用 `web`，请替换为实际 profile。

```sh
dsh plugin --profile web add ./dsh-knowledge-0.6.0.tgz
```

重启 DSH Web 服务并刷新页面。npm 上线后，也可用 `dsh plugin --profile web add dsh-knowledge@0.6.0` 安装同一版本。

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

| 使用场景 | 配置 |
| --- | --- |
| 本机离线查资料 | 使用默认关键词检索。要启用语义检索、重排或扫描件识别，可先在「本地模型」中下载对应模型，此后在本机运行。 |
| 已有推理服务 | 向量检索支持 OpenAI 兼容接口和 Ollama，重排可使用兼容的远程 rerank 接口。图像或表格描述可选配视觉模型。送往远程服务的内容取决于所启用的处理步骤。 |
| 不同项目需要不同设置 | 在全局配置中设置默认值，再按库覆盖分块、检索模式、模型或自动检索权重。更换向量模型后可重建该库索引。 |

“发票审批”也能找到“财务收到发票后交经理审批”这样的分散表述。中文短词也可以分开查询，例如“发票 审批”。命中任一词的块可进入候选，命中更多不同词的块排在前面。多个查询变体共享一次 SQLite 向量扫描。

查型号、接口或配置时，尽量写出完整名称。比较文档时可以问“比较 /v1/report/list 和 /v2/report/list，两者每页分别返回多少条？”。系统会尝试为最多三个明确列出的对象分别查找材料，长段落优先展示命中位置附近的原文。自动补充的背景可能只涉及相近主题，核对具体数值或结论时请查看来源。[中文原文检索测评](./benchmarks/zh-evidence/README.md)

<details>
<summary>大库加速、模型设置与调用范围</summary>

大库已启用向量检索时，可在「全局默认 → 召回与上下文 → 向量索引」选择「INT8 筛选与原向量复算」。默认仍为精确扫描。第一次符合条件的查询会触发所有库的后台建索引，每条 D 维向量需额外约 D + 7 字节，另计 SQLite 表和页开销。指定文档范围、索引尚未就绪或无法排除漏选时，系统直接扫描原向量。高度重复的语料可能更慢。切回精确扫描会清理派生索引，原向量保留，SQLite 文件大小可能不会立即缩小。

在「召回测试」勾选「本次强制精确扫描」，或给 `knowledge_search`、`POST /knowledge/search` 传入 `exactVector: true`，可用同一问题核对结果。[向量测评与复现方法](./benchmarks/README.md#performance-and-resource-checks)

对话调用范围支持全部库、固定选中的库和全不选。选择“全部”后，新建的库也会纳入范围。逐个勾选只会保存当时选中的库。嵌入与图片描述各自选择 Ollama 时，设置页才会向该项配置的地址获取模型列表。

单库的「允许本知识库使用重排」默认开启，重排模型留空会继承全局模型。要单独关闭某个库的重排，取消勾选该项（单库配置 `rerankEnabled: false`），已配置的模型会保留。

跨库检索时，只有各库的嵌入服务、模型、地址和密钥一致，才会共用查询向量。配置不一致时会回退到关键词检索。重排也会检查各库的设置，避免把不同库的文档片段发送给未经该库配置的服务。

</details>

<details>
<summary>导入进度、中断恢复与同名替换</summary>

文件上传响应中的 `indexingStatus: "queued"` 表示已入队，响应的 `id` 可用于查询 `GET /knowledge/documents/:id`。嵌入中断时，文档和状态接口会给出失败原因；文档的 `embeddingProgress` 记录已完成块数和总数。全文仍可检索，已完成的向量批次保存在 SQLite 暂存区。重建同一文档会复用相同模型和文本的向量，完整索引一次发布。

上传同名文件时选择替换（`conflict: "replace"`），旧版文档在新版索引发布前仍可检索。如果新版解析或向量化失败，旧版原文和索引会保留。

面板顶部的「索引活动」在库级别显示实时进度：已嵌入文件数、每个文件的解析/嵌入阶段与耗时；即使目录折叠或进入子文件夹也保持可见。处理中点「停止处理」会中止当前嵌入请求，并在下一个文件或批次开始前停下。目录同步结果记为 `cancelled`，已完成的向量批次保留；停止后重新扫描即可继续，不会损坏该库。HTTP 接口为 `GET /knowledge/bases/<库 ID>/indexing-activity` 和 `POST /knowledge/bases/<库 ID>/cancel-indexing`。停止只作用于该库；服务端会立即停止发起新工作，但已经发给远程嵌入服务的单次请求可能尚未返回。

</details>

## Agent 可以做什么

`knowledge_search` 接受 `baseId` 或 `baseIds`。例如，先用 `knowledge_list_bases` 取得库 ID，再把搜索限制在两个库，同时排除标题含“目录”的文档。

```json
{"query":"退货期限","baseIds":["<手册库 ID>","<条款库 ID>"],"titleExcludes":["目录"],"groupByDocument":true}
```

`knowledge_search` 和 `POST /knowledge/search` 的可选参数 `groupByDocument` 默认为 `false`，同一文档可返回多个分块。设为 `true`，或在「召回测试」勾选「按文档分组」，会按最终排名保留每篇文档的首个命中，再取前 `topK` 条。候选池有上限，返回的文档数可能少于 `topK`。

省略库参数时使用面板启用的范围。显式传入 `baseIds: []` 会返回空结果。永久删除由 DSH 请求确认。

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

- 大目录每页显示 100 条，批量选择只对当页有效，翻页或筛选会清空勾选。预览按标签加载，窗口隐藏时暂停轮询。
- 在较大的 SQLite 库中，中文和英文辅助索引会在命中适用查询时按需构建。首次查询和后台构建期间仍可检索，完成后排名可能变化。两种索引会占用额外磁盘空间，旧库首次打开还会更新文档位置索引。详见[模块职责和生命周期](./docs/architecture.md)。
- 源码开发可先运行 `node scripts/doctor.mjs`。如果桌面安装占用了相邻的 DSH 路径，可按[贡献指南](./CONTRIBUTING.md)使用隔离检查。
- DSH 打包安装测试在 Windows 和 Ubuntu 上使用 `0.2.2-rc.5` 启动安装后的插件。Intel Mac 可使用关键词检索或远程模型。
- 备份时一并保存 DSH 的 storage-domain 元数据、分块 SQLite、`knowledge-raw` 原文和 `knowledge-artifacts` 解析产物。
- 恢复到新知识库时，会保留目录层级、已有原文件和结构化解析证据。磁盘路径绑定和定时同步设置不会复制。如需继续同步，请在新库重新绑定路径并设置同步周期。
- [检索评测](./benchmarks/README.md)在内存和 SQLite 两个后端分别用 24 篇合成文档测试关键词检索。用例包括 41 个中英文问题、21 个中文改写和 16 个用于检查自动检索误注入的负例，其中 4 个含有容易混淆的词语或编号。结果仅反映该测试集的检索表现，无法推断真实资料上的模型回答质量。
- [版本记录](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全问题报告](./SECURITY.md) · [AGPL-3.0 许可](./LICENSE)
